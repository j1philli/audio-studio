# DEV-44 plan review (opus)

Reviewed `PLAN.md` against the code at `d595467`. The direction is right. Four things would break as written: three blocking, and one should-fix that changes the plan's main compatibility claim.

## Blocking

**B1. Last-arrival-wins per item breaks timing when edits ripple** (`studio/sync-merge.ts` `mergeTimeline`; `LiveEpisode.commit`).
- "performance and timing" is one group per clip, and each clip is chosen separately. When both sides rippled, taking `remote` for each conflicting clip mixes two layouts.
- I checked this with `mergeTimeline`. Live had a retake on line 1 that was 1.2 s longer. An offline device had trimmed 0.5 s before line 2. With every conflict set to `remote`, line 1 ends at 5.2 and line 2 starts at 3.5: a 1.7 s overlap. `mergeTimeline` accepts it, because it checks each clip against its recording but never checks clips against each other.
- **Fix:**
  - When only a clip's position changed, compose the shift (`live.start + (tip.start − base.start)`) instead of picking a side.
  - For MCP edits, replay the operations on live. `proposeEdits` has them, so there is nothing to merge.
  - Add a check after the merge for overlapping speech and markers. Decide what happens when it fails.

**B2. The server merge drops the arriving device's notes** (`AgentEdits.snapshotFor`: `review = local.snapshot.review`).
- A merged commit keeps live's notes only. Today a stale device publish keeps its notes on a branch, and Compare merges them (`sync-workbench.ts` → `mergeReview`).
- After a server merge, the 0.18 app fast-forwards and keeps its own notes locally. `syncOnce` compares `documentPrint` (the timeline only), so it never publishes them again.
- So Josh's notes never reach live or Pod Bot (`get_sync_review_note`).
- **Fix:** `commit` three-way merges the review too: `mergeReview(base.review, live.review, tip.review)`, with `remote` wins. Add a test with notes on both sides.

**B3. A retry or `/resolve` reports "not published" after a merge** (`CloudVersions.result`: `published: head === version`).
- A merged publish leaves live at the merged version, not the device's. A lost reply answered by `request`, `resolve` or the `prior` branch of `publish` then says `published: false`.
- `publishOnce` and `resolveOnce` then set `mergeParents: [version]` and "Both branches kept · compare". That's a false conflict.
- **Fix:** `published = isAncestor(version, live)`, or `applied_as` from `cloud_branch_state`, in every reply. Test a lost reply after a merge.

## Should-fix

**S1. Installed 0.18 apps never send a stale publish from `syncOnce`** (`sync-auto.ts:120`).
- Each cycle, `refreshSync` sets `head` first. With local edits and `head !== base`, `syncOnce` returns `'conflict'` before it publishes.
- So an offline device, or Josh editing while Pod Bot edits, still gets Compare on 0.18. Only a race between refresh and publish reaches the new merge.
- **Fix:**
  - Say so in the plan.
  - Slice 2 must publish on a stale base instead of returning `conflict`.
  - The compatibility test must drive `syncOnce`, not only `publishOnce`.

**S2. `episode_lines` drifts from live** (`takes.ts` `adopt`, `spanPlan`, `list`).
- These change a line's take in live without touching `episode_lines`: revert, restore, a device publish that wins a clip, and an app adopt whose `/adopt` was refused.
- Then `list_line_takes.adopted`, the span-retake base (`spanPlan` uses `line.jobId`) and any rebuilt generation all describe a non-live episode. That's a second state again.
- **Fix:**
  - Read the current take from live (clip `assetId` → job). Or reconcile `episode_lines` inside the `commit` transaction.
  - Also move `get_episode` ad-break times (`production.ts:1601`) and `name-clips.ts:134` from `episodeProject(ep)` to live once live exists. T2 showed these differ by about 2 s.

**S3. One-line adoption: use `replaceTake`, not `rebaseGeneration`.**
- `rebaseGeneration` needs whole parent and generation layouts. It returns null when the live line was trimmed or split, or already holds a take other than the parent's. That happens exactly in the drift cases of S2.
- **Fix:**
  - Use `model.ts replaceTake(live, clip, asset, …, ripple)`, the app's own adoption code.
  - Add `ripple?` to `adopt_line_take`. An adoption the line already holds is a no-op.
  - Register the take's WAV (`registerFile`, which is async) before the transaction.
  - Double ripple: none if `/adopt` stays bookkeeping only. Keep `Takes.adopt` split so the HTTP route can never commit.

**S4. The per-line `/adopt` guard needs the counter to keep counting.**
- "Deprecated, read-only counter" contradicts the guard. Old apps send the global counter, so `take_adoptions.revision` must keep recording increments, MCP adoptions included.
- **Fix:** backfill existing rows by their order within each episode, so a null revision doesn't silently pass the guard.

**S5. `/retain` is a path the plan doesn't list** (`sync-api.ts:823`, `sources-transcription.ts:127`).
- Transcription keeps a non-live source archive on purpose.
- **Fix:**
  - List it as an archive-only exception.
  - Exclude these versions, replaced attempts and superseded `server-sync:rebase` versions from "aside", so "Not in live" isn't full of noise.
  - Show "Bring into live · replace" on an old generation only with a warning: replace would discard every edit.

**S6. Seed and first join** (`refreshSync`, `sync-client.ts:386`).
- 0.18 apps adopt `prepare.seed` as their base when it matches a local state. If `prepare` returns live instead of the generation, a fresh device built from the generation gets no base, and its first publish becomes a first-join Compare.
- **Fix:** keep `seed` as the generation, or as any ancestor of live that matches.
- Also, `commonAncestor` returns null on criss-cross merges, and server merges now create those. Pick the newest common ancestor instead of falling back to Compare.

**S7. Migration and rollback.**
- v15 must run again safely after a rollback to 14:
  - guard the `ADD COLUMN`;
  - write the `migrated` rows idempotently;
  - add rows for heads moved by 0.18 in the meantime.
- Generation identity: `generations()` and `graph()` parse `server-sync:generation:<n>`. A hash key would silently drop parent links and the backfill's `laidOut`. Keep the counter key.

**S8. `prepare` called by apps.**
- 0.18 apps POST `/prepare` on every refresh.
- **Fix:** keep the marker backfill commit on MCP `prepare_sync_episode` only, as today. Otherwise live can move under a device every cycle.
- Say what `backfillMarkers` uses as its generation once later generations aren't published.

**S9. MCP for agents.**
- `restore_episode_version` and `revert_sync_change` for agents should **require** `expectedLiveVersion`, so a blind restore can't wipe edits that arrived meanwhile.
- Revert overlaps: say whether they still refuse (they should) or whether the revert wins.
- `merge` mode on a version already in live is a no-op: allow it for aside versions only.

## Nits

- `episode_live_log` is mostly derivable: walk `base` from live (parents are sorted, so walk `base`, not `parents[0]`), and `cloud_branch_state` already has author, `previous` and `applies`. Adding `kind` and `overwrote` columns there makes the log unnecessary and leaves no gaps after a rollback.
- `commit` after 3 failed retries: say what the device and agent get back.

## Slices

The slice 1 / slice 2 split is sound only if B1–B3 and S2 are in slice 1. S1 means slice 2 is required, not optional, for Josh's own concurrent edits.
