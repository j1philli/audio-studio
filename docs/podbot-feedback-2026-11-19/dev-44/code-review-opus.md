# DEV-44 slice 1 code review: opus

**Scope:** commit `1d38836` only. I read it with `git show` and `git diff 658a0b6 1d38836`. I ran tests on a `git archive` copy of the commit in my scratchpad, so I didn't touch the worktree.

**Test runs:**
- The commit's suites pass: 37 tests in live-episode, agent-edits, agent-edits-app, console-history, live-merge and migrations.
- I wrote scratch tests, outside the repo, to reproduce the findings tagged **verified**.

## Blocking

**1. A take choice made only in production is silently undone by the next live move (verified).**
- Where: `Takes.followLive` (`service/takes.ts`), called from `SyncApi.onLive`.
- Scenario:
  - Line 1 is adopted in production only. That happens with adoptions made before the deploy (the T2 pattern: adopt, no prepare). It also happens with an installed app's `/adopt` before its publish arrives.
  - Then an agent sets the gain on line 3.
  - Result: `episode_lines` for line 1 goes back to the take live plays.
  - `prepare` no longer rebases the newer generation onto live (`sync-api.ts` `prepare`), so that take never reaches live.
- My scratch test showed: "REVERTED to live take", and after prepare, "live plays: old".
- `stampLive` reaches the same path from `GET …/live` and from the **read-scope** `get_episode_history`. A read can therefore rewrite takes and bump `audioRevision`, archived episodes included.
- Fix, in three parts:
  1. **One-time reconcile at boot:** for each episode whose production takes differ from live's, land them with `adoptOnLive`. Before deploying, check prod for episodes in that state.
  2. **In `followLive`:** skip a line whose newest `take_adoptions` row is newer than live's previous move.
  3. **On read paths:** never call `followLive` from `stampLive`. Stamp only.

## Should-fix

**2. A ripple on one side counts as a content edit, so the other side's trim on that clip is dropped (verified).**
- Where: `mergeOntoLive` (`studio/sync-merge.ts`).
- Cause: `start` and `end` are in the "performance and timing" group. A clip that only moved conflicts with a trim on the other side, and the arriving side wins.
- Reproduction: the shipped fixture with the sides swapped.
  - Live trims line 2 by 1 s. The tip is a stale retake of line 1 that ripples by +2 s.
  - Result: line 2's `sourceEnd` goes back to 4, so live's trim is lost. Live's −1 s ripple is still applied to line 3, so line 2 now butts against line 3 (the gap is gone).
  - Both clips are reported in `overwrote`, although the tip never edited line 2.
- Fix: merge content (`assetId`, `sourceStart`, `sourceEnd`, `text`) separately from placement, then compose `start` = base + dl + dt.
- This blocks slice 2, where stale device edits are submitted.

**3. A new piece from a split doesn't inherit live's shift, so a split refuses (verified).**
- Where: `mergeOntoLive`.
- Scenario: the tip splits line 2 while live has a +2 s retake ripple. The merge throws "spoken lines over each other (2|4)".
- Cause: clip `4` exists only in the tip and keeps its base place, while its parent gets the +2 s.
- This is the T2 class (a retake plus a later edit) ending in Compare.
- Fix: give a clip that's new in the tip the live shift of the clip it was split from. Failing that, use the shift of the nearest preceding base clip.

**4. Retrying a fast-forward restore fails with `request_key_reused` (verified).**
- Where: `SyncApi.restore`.
- Scenario:
  - The first call takes the fast-forward branch and stores the **raw** input as the payload.
  - On retry, live is now that version, so the call goes to `edits.restore`.
  - `edits.restore` compares the **parsed** payload, which has `mode:'replace'` added and its keys in a different order.
  - The MCP retry returns "This request key already names a different decision".
- `choose` happens to pass the same order, so it isn't affected.
- Other problems on the fast-forward path:
  - It doesn't validate its input, so `device` and `requestKey` can be `''`.
  - It skips `ensure`.
  - It attributes the move to the target version's original author, not the restorer.
- Fix: parse with `restoreInput` once, before branching. Store that same object on both paths. Insert a restorer row.

**5. A stale absolute `timing` op lands a new speech overlap with no warning (verified).**
- Where: `landOperations`.
- Scenario:
  - A device moves line 1 later.
  - The agent, using `baseVersion` = l0, moves line 2 earlier.
  - The edit lands: line 1 ends at 22.536 and line 2 starts at 22.386. `overwrote` is `[]`.
  - Before DEV-44, this edit would have waited.
- Fix: when `moved`, apply mergeOntoLive's new-overlap check, refusing with `would_overlap`. Or translate timing ops by live's shift for that clip.

**6. The take projection isn't in the live move's transaction, and its errors are swallowed.**
- Where: `onLive` (verified by reading the code).
- `publish`, the stamp and `followLive` run separately, and `catch {}` drops any failure. Live can move while `episode_lines` don't follow, and the reply still reports success.
- Plan §4 says "in the same transaction".
- Fix: wrap the publish, the stamp and `followLive` in one `db.transaction`. At minimum, log `log.warn`.

**7. First-open devices get an off-lineage seed, which can double-ripple (unverified).**
- Where: `prepare` now returns `seed` = the bare generation N, not a branch built on live.
- Scenario:
  - A 0.18 app opens from generated audio after adoptions.
  - Its document doesn't fingerprint-match live, because `replaceTake`'s layout ≠ `episodeProject`'s.
  - So it takes generation N as its base. Its next stale publish merges from generation 1.
  - Each adopted line has then shifted on both sides. Unless the starts are exactly equal, the shifts are **added**.
  - Shorter takes overlap, so the merge is refused. Longer takes double the gaps silently.
- Fix: when live exists, return `seed` = live if live plays the current takes. Otherwise build the seed on live, as `rebasedOnHead` did.
- Verify with takes of different lengths. The fixture WAV makes every take the same length.

## Nits

- `overwrote` is noisy:
  - The live-merge test expects clip `3`, which only shifted.
  - `landOperations` lists clips that live merely rippled.
  - The console then says "replaced N newer changes".
- `landOperations` maps *any* non-Domain error to `clip_not_in_live` when `moved`, a gain range error included.
- Equal-shift shortcut: `|mine.start − theirs.start| ≤ ε` drops one shift when both sides moved a clip by the same amount for different reasons. The tip's own trim ripple is lost, leaving a gap.
- `prepare_sync_episode` from an auto-apply-off connection can still seed live. There is no `assertLiveWriter`.
- The `adoptOnLive` production-only fallback:
  - ignores `expectedTakeId` and `requestKey`;
  - isn't atomic per batch;
  - its `catch` falls back on *any* seed error.
- `Takes.adopt`'s same-job shortcut still compares against production, not live (plan §4).
- Owner MCP clients share `this.device` as the action namespace for adopt keys.
- After a rollback window, a 0.18 `choose` can jump live back to an id that already has `live_at`. `stampLive` doesn't restamp it, so history order puts the current live deep in the list.

## Checked and OK

- **Master-gain fix:** `unresolved` is now computed after the master pick, and it's tested.
- **`CloudVersions.result`:** `published` means in live (live or an ancestor) on the reply, a retry and `/resolve`.
- **0.18 client:**
  - It sets `base` = `version` and `head` = the merge.
  - It doesn't call `/choose`.
  - `/history` keeps its shape.
- **Rollback to 0.18:** its inserts into `cloud_branch_state` and `take_adoptions` name their columns, so the v15 columns don't break them.
- **v15:** guarded `ALTER`s. The backfill fills NULLs only. The adopt guard treats NULL as changed. It's re-run after `--schema 14`, and that's tested.
- **`author()`:** an agent can't spoof it (the principal wins, and `device` is overwritten).
- **`restore` and `revert`:** they scope both the episode and the version, and both have `archived: 'refused'`. `edits.restore` refuses a version from another episode. Agents need `expectedLiveVersion`.
- **`/retain`:** never lands (`owner=false`).

## Tests to add

- Finding 2's reverse fixture (trim on live, ripple on the tip).
- A split merged with a ripple.
- A fast-forward restore retried over MCP.
- A stale `timing` op that overlaps.
- A production-only adoption followed by an unrelated live edit, and by a `get_episode_history` read.
- Takes of different lengths through `prepare` with a first-open device.
