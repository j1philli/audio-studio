# DEV-44 Slice 1 Code Review (neon)

Reviewed commit `1d38836` via `git diff 658a0b6 1d38836` and `git show 1d38836:<path>`. Verified by code reading and `bun test` on `studio/tests/live-merge.test.ts` and `service/{live-episode,console-history,migrations,resource-scope,agent-edits,sync-api}.test.ts` (39/39 pass).

## Blocking

1. **Anchored review notes break stale device merges and wedge retries** — `service/sync-edits.ts:252-277, 320-324, 761-767`; `service/sync-api.ts:226-229`
   - `assess` merges notes via `landReview`, then `snapshotFor` commits onto `h.document` without importing `t.document`'s states (`importBranchHistory`), while `mergeReview` keeps only `local.contexts`. Any stale publish with a new/edited anchored note fails `validateCloudSnapshot` (`checkNote`) inside `applyOne` → `versions.publish` with an uncaught HTTP 400 *after* `tip` is saved in `cloud_requests`; every retry fails identically.
   - `landReview` also sets `c.allowBoth ? 'both' : 'remote'`. In `studio/sync-review.ts:104`, `allowBoth` is `!!mine && !!theirs` for edits to the same note, duplicating it (`entity:copy`, losing context) instead of letting the arriving edit win.
   - **Fix:** Call `importBranchHistory` before `commit` in `snapshotFor`; pick `'remote'` in `landReview`; validate/catch inside `assess` so unmergeable snapshots fall back to Compare.

2. **Fast-forward `restore` fails exact retries with `request_key_reused` and skips validation** — `service/sync-api.ts:371-395`; `service/sync-edits.ts:677-680`
   - On `isAncestor(head, version)`, `SyncApi.restore` skips `restoreInput.parse` and stores raw `input` in `cloud_actions` (missing default `mode: 'replace'`, raw key order, `device ?? ''`). Once live moves to `version`, an exact retry falls through to `AgentEdits.restore`, which parses `restoreInput` — `prior.payload !== body` throws `409 request_key_reused`. Fast-forward also calls `recordChoice` and ignores `by` (recording the old author, not the restorer).
   - **Fix:** Parse `restoreInput` once in `AgentEdits.restore` and handle fast-forward inside its `action` callback with `by`.

3. **`liveHistory` (`GET /live`, `get_episode_history`) mutates state on read** — `service/sync-api.ts:140-150, 896-900`
   - `liveHistory` calls `stampLive` → `onLive`, which (a) stamps pre-v15 heads with `live_at = Date.now()` (displaying today's date for old versions) and (b) runs `Takes.followLive`, silently reverting `episode_lines` and bumping `audioRevision` on a read-only `GET` for any pre-v15 episode whose production takes are ahead of `cloud_heads`.
   - **Fix:** Stamp unrecorded heads at startup/migration with `version.created`, and never run `followLive` from `liveHistory`.

4. **`mergeOntoLive` shift composition breaks on equal deltas, double-ripples same-clip edits, and skips the 7200 s cap** — `studio/sync-merge.ts:213-229`
   - *Equal shifts:* line 221 (`Math.abs(mine.start - theirs.start) <= EPSILON`) skips `before + dl + dt` when live and tip independently ripple a downstream clip equally (e.g. live +1 s on line 1, tip +1 s on line 2 → line 3 shifts +1 s instead of +2 s, overlapping line 2 and falsely refusing).
   - *Double ripple:* if both sides retake/trim the *same* clip differently (live −0.5 s, tip −1.0 s), tip wins on line 1, yet downstream clips get `dl + dt = −1.5 s` (overlapping line 1 → refusal; if both lengthened, a silent gap of `|dl|`).
   - *Cap:* line 227 updates `duration` after `mergeTimeline`'s `> 7200` check, letting shifted clips past 7200 s fail `validateCloudSnapshot` in `applyOne`.
   - **Fix:** Exclude discarded live deltas of overwritten clips from downstream `dl`, don't skip equal independent ripples, and re-check `duration <= 7200`.

5. **Markers stop following lines on merges after any live ripple** — `service/sync-edits.ts:322, 711`; `service/marker-anchors.ts:95-106`
   - `assess` and `restore(mode: 'merge')` pass `b.project` to `settle`. When live rippled a marker (`9.5 → 11.5`) and `tip` didn't touch it (`9.5`), `mergeTimeline` carries `11.5`; `settle` sees `|b.at - m.at| > EPSILON`, assumes a manual move, and leaves it orphaned at `11.5` instead of following `tip`'s trims.
   - **Fix:** Detect intentional marker moves by comparing `t.project` vs `b.project`, not `landed.project` vs `b.project`.

## Should-fix

6. **Concurrent identical edits on a stale publish return `published: false`** — `service/sync-edits.ts:323, 359`; `service/sync-api.ts:226-229`; `service/sync.ts:200-210`
   - When `tip` merges to live verbatim, `snapshotFor` returns `null`, no merge version is published, and `versions.result(tip)` returns `published: false, conflict: true` on publish, retry, and `/resolve`, opening Compare and leaving `tip` in `aside`.
   - **Fix:** Count `cloud_branch_state.state = 'applied'` (with `applied_as` in live) as `inLive`, or publish a parent-linking merge.

7. **Archive/autoApply gaps on seeding and `prepare_sync_episode`** — `service/sync-api.ts:435-441, 478, 1510-1520`
   - `ensureLive` hardcodes `prepareGeneration(episode, true)`, bypassing line 478's post-await `assertAgentMayChange` if archived mid-await. `prepare_sync_episode` moves live (seed + `backfillMarkers`) without `assertLiveWriter`.
   - **Fix:** Pass `owner` to `ensureLive` and call `assertLiveWriter` in `prepare_sync_episode`.

8. **Headless `adoptOnLive` isn't retry-safe, ignores `expectedTakeId`, and swallows `ensureLive` errors** — `service/sync-api.ts:767-788`
   - When `!head` (or any throw from `ensureLive`), `adoptOnLive` loops `takes.adopt` outside `edits.action` without checking `expectedTakeId`, so retries overwrite newer takes and failures leave partial writes.
   - **Fix:** Wrap headless batches in one transaction + `edits.action`, enforce `expectedTakeId`, and fall back only on expected not-ready/missing-audio errors.

9. **`onLive` + `followLive` run outside the head transaction, swallow errors, and omit non-agent activity** — `service/sync-api.ts:115-138`; `service/takes.ts:215-256`
   - `versions.publish`/`moveHead` commits before `onLive` stamps `live_*` and runs `followLive` (in a separate `try/catch` transaction). `followLive` logs `agent_activity` only for `by?.kind === 'agent'`, dropping owner `adopt_line_take` logs and agent revert/restore take changes (`LiveHook` omits `by`).
   - **Fix:** Run head move, `live_*`, and `followLive` in one `.immediate()` transaction; log `agent_activity` whenever `by` is provided.

10. **`match_music_levels` retries fail with `request_key_reused` if live moved** — `service/sync-api.ts:996-1105`
    - Omitting `versionId` resolves `ensureLive` and forwards it as `baseVersion` into `proposeEdits`'s `cloud_actions` payload; a retry after live moves sends a new `baseVersion` → `409 request_key_reused`.
    - **Fix:** Key `cloud_actions` on caller-supplied `v.versionId ?? null` (or wrap `matchMusicLevels` in `edits.action`).

11. **`SyncApi.choose` breaks `/resolve {kind: 'choose'}` and `cloud_retired`** — `service/sync-api.ts:345-369`; `service/sync.ts:175-196`
    - `choose` writes to `cloud_actions`, while `resolve` checks `cloud_choices` and fences `cloud_retired(..., 'choose')`, reporting `{arrived: false, retired: true}` for a landed `/choose`.
    - **Fix:** Keep `choose` and `resolve` on the same table and enforce `cloud_retired`.

12. **`/retain` pins leak into `aside` and `asideVersions`** — `service/sync-api.ts:566, 950`
    - `liveSummary`/`liveHistory` exclude only `inLive` and `generations`, exposing transcription `/retain` pins in "Set aside" (PLAN.md §9: hidden from live history).
    - **Fix:** Filter `mayPublish=false` `/retain` rows out of `aside` and `asideVersions`.

## Nits & Test Gaps

- **False `overwrote` noise (nit):** `studio/sync-merge.ts:236` lists every rippled downstream clip in `overwrote`; `service/sync-api.ts:690-704` flags clips whose live JSON changed (e.g. ripple) when the agent edited only `gain`.
- **Minor nits:** `adopt_line_take` (`service/mcp/tools.ts:1049`) ignores top-level `expectedTakeId` with `adoptions`; `adoptOnLive` (`service/sync-api.ts:822`) maps all `replaceTake` errors to `line_split` and allows duplicate `lineId`s; `SyncApi.publish` (`service/sync-api.ts:226`) doesn't retry transient `applyOne` `Conflict` (0.18 `settlePending` → `/resolve` opens Compare).
- **Test gaps:** Missing tests for (1) 0.18 stale publish → merge → fast-forward without Compare (PLAN.md §7; absent from `agent-edits-app.test.ts`), (2) stale merge with anchored notes, (3) equal-delta and same-clip double-ripple merges, (4) fast-forward `restore` retry, (5) marker settling after live ripple, and (6) v15 re-migration after real 0.18 publish/choose/adopt writes during `--schema 14`.
