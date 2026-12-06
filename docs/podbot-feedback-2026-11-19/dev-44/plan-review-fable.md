# DEV-44 plan review: Fable

Reviewed Dec 6 2026 against the worktree at d595467. Plan review only; I ran one throwaway `mergeTimeline` script and no tests.

**Verdict:** the model is right, and slice 1 does fix the Teferi split. Four things must change before building: 1 to 4 below.

## Blocking

**1. Last-arrival-wins per item breaks the layout after a ripple** (`studio/sync-merge.ts`, group `performance and timing`).
- Clip times are absolute, and `start`/`end` share one group with `assetId`. A retake or trim that ripples changes that group on every later clip.
- I ran `mergeTimeline(base, live, tip)` with every conflict set to `remote`:
  - Base A 0–10, B 10–20, C 20–30. Live retook A two seconds longer (A 0–12, B 12–22, C 22–32). A stale device trimmed B by a second (B 10–19, C 19–29).
  - Result: A 0–12, **B 10–19**, C 19–29. A and B overlap by two seconds, and the ad break lands at 19. The merge's validity check only tests clips against their recordings, so this publishes.
  - If the device instead trimmed A, its whole group wins and the retake is silently undone.
- Today these cases wait as `overlap`; forced choices have only ever come from a person in Compare. "In production since Nov 23" covers clean merges only.
- **Fix:** in `commit`, resolve a timing-only conflict by replaying the arriving side's length changes onto live (the `shift` approach in `sync-rebase.ts`), and apply last-wins only to real same-item edits. Check the result for new overlaps on a lane. Say what `commit` does when the merge throws (`Recording identity collision`, limits) or when `commonAncestor` returns null for a criss-cross.
- The same applies to **revert through `commit`** (`sync-edits.ts` `revert`): forced, it rolls back every later ripple. Keep its overlap refusal and offer restore.

**2. `episode_lines` stays a second source of truth.**
- The plan says take choice lives in the timeline, but only MCP adoption writes both. Three paths change the take in live without touching `episode_lines`:
  - revert or restore of a version with different takes;
  - a device publish of a locally adopted take (`adoptLocalTake` edits the timeline; `publishTake` is a separate call that may never come);
  - a last-wins overwrite of a retaken line.
- `list_line_takes`, the new generation hash and the next adoption then disagree with what plays. This is T2's cause, mirrored.
- **Fix:** `commit` derives line→take from the resulting live (`app:/data/<job>.wav` on whole-line clips) and updates `episode_lines` in the same transaction. `/adopt` becomes a no-op acknowledgement.

**3. `rebaseGeneration` is the wrong tool for a one-line adoption.**
- It needs two full generation layouts (`episodeProject`, loudness measurement, `registerFile`), all async. That can't be "one transaction".
- It returns null when live trimmed, split or re-took that line, or shares its recording (`sync-rebase.ts:56–58`). The plan doesn't say what `adopt_line_take` does then. Either it refuses, or bookkeeping moves and live doesn't (path A again).
- **Fix:** register the take's audio first, then run the app's own `replaceTake(live, clip, asset, …, ripple)` and `anchors.settle` inside `commit`. Define the split-line case: refuse with a code, and change nothing.

**4. Old-app replies: a replayed publish reads as a conflict.**
- `CloudVersions.result` computes `published: head === version`. After a server merge that is never true.
- So a retry under the same request key (`publish`'s `prior` branch) and `/resolve` both answer `published: false`. In `publishOnce` and `resolveOnce`, 0.18.0 then sets `mergeParents: [version]`, shows "Both branches kept" and opens Compare.
- **Fix:** `published` = the version is an ancestor of live, on all three paths. Add a lost-reply test.

## Should-fix

**5. "No Compare on 0.18.0" is wrong for the common case.** `syncOnce` returns `conflict` on the device when `state.head !== state.base` and it has local edits (`sync-auto.ts:127`), before any publish. The server merge only helps in the race between refresh and publish. More writers moving live (every MCP adoption) makes this more frequent, not less. Path F is fixed by slice 2, not slice 1; say so.

**6. `prepare`'s `seed` for old apps.** `refreshSync` calls `/prepare` every cycle, and a device with no base adopts `seed` when its document holds that project (`sync-client.ts:386`). Today `seed` is usually the generation. If it becomes live, a device opened from generated audio no longer matches, keeps a null base and lands in Compare. Keep `seed` as the newest generation in live's ancestry, and test a fresh 0.18.0 open against an edited live. I didn't trace how the apps open an episode, so confirm this path is reachable.

**7. Notes in merged versions.** `snapshotFor` keeps live's `review`. A merged device publish drops the device's newer notes from the live version, so `get_sync_version` and `get_sync_review_note` show stale notes until that device publishes again. Take the review from the arriving device. Also state which review `restore` in `replace` mode keeps (live's).

**8. One adoption, one full snapshot.** Seventeen retakes make seventeen versions of up to 3 MB each. On each device that is seventeen fast-forwards, and `KEPT_BACKUPS = 10` flushes every restore point. Accept a list in `adopt_line_take`, and check disk growth against the 102 GB volume.

**9. The counter must keep counting.** `publishTake` sends `expectedAudioRevision`, and the per-line guard needs `take_adoptions.revision` to compare with. "Read-only" contradicts that, and a rollback to 0.18 also needs it to have moved. Null legacy rows count as old.

**10. Agent `restore` in `replace` mode** discards every human edit in one call. Require `expectedLiveVersion` from agents. For connections with `auto_apply` off, keep them waiting until Josh confirms each; a report alone silently widens what he switched off.

**11. `episode_live_log` is over-built.** `cloud_branch_state` already holds author, `applied_as`, `previous`, `applies` and `reverted_by` for every head move, and restore now makes a new version. History is live's first-parent chain joined to it; `overwrote` is one nullable column. A second log can drift.

## Nits

- `/retain` (`sources-transcription.ts:127`) is a deliberate non-live device write. Name it as an exception, and keep its versions out of "Not in live".
- Render and `create_episode_context` on an episode with no live still use `generated-audio`. Make the first generation live there too.
- `propose` marks the author's older waiting edits `replaced`. New always-applied edits must not do that to legacy waiting ones.
- `generations()` parses the key's third part as a number. Prefix the hash (`h…`) so a rolled-back 0.18 never reads one as a revision.

## Missing tests

- Finding 1's fixture: a retake plus a stale rippled trim, asserting no overlap and that the retake survives.
- Revert and restore across an adoption, then `list_line_takes`.
- A replayed publish and `/resolve` after a merge.
- 0.18.0 with a local edit while live moves.
- A fresh 0.18.0 open against an edited live.
- Adoption of a split or trimmed line.
- A rollback to 0.18 followed by `prepare` on an episode with 0.19 adoptions: no second ripple.
