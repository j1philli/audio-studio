# DEV-44 Plan Review (Argon)

The direction—one live timeline per episode with linear history, restore, and revert—is right, but there are five **blocking** issues in backwards compatibility, ripple merging, marker anchors, MCP schemas, and take adoption that will break 0.18.0 apps or corrupt timelines if built as written.

## Blocking

1. **0.18.0 apps crash on extra keys in `GET /v1/sync/episodes/:id/history` (`studio/sync-client.ts:21-43, 360-363`).**
   - **Problem:** Installed 0.18.0 apps call `/v1/sync/episodes/:id/history` inside `refreshSync` (`versionPage`) and parse the reply with Zod `.strict()` on both the outer object (`{head, items, hasMore, next}`) and each `entry`. Adding `liveLog`, `liveEditing: true`, `liveVersion`, or per-item `aside` to that response (§4, §5) causes every 0.18.0 `refreshSync` and `autoSync` cycle to fail with `unrecognized_keys`.
   - **Fix:** Keep `GET /v1/sync/episodes/:id/history` strictly to its 0.18.0 schema unless an opt-in query parameter (`?live=1`) or a new route (`/v1/sync/episodes/:id/live-history`) is requested by 0.19.0 apps, the web console, and MCP `list_sync_versions`.

2. **`mergeTimeline` with `choices = 'remote'` corrupts rippled timelines and splits (`studio/sync-merge.ts:49, 64`).**
   - **Problem:** `mergeTimeline` groups `['assetId', 'sourceStart', 'sourceEnd', 'start', 'end', 'text']` into a single `'performance and timing'` conflict using absolute `start`/`end`. When a take adoption or ripple trim on line 2 shifts `start`/`end` of lines 3..N:
     - If `tip` rippled line 2 and `live` adopted a take on line 10, line 10 conflicts in `'performance and timing'`; choosing `'remote'` **reverts `live`'s adopted take (`assetId`, `text`) on line 10 and every downstream line back to `base`**.
     - If `live` rippled line 2 (+3 s) and `tip` edited or rippled line 10, choosing `'remote'` snaps lines 10..N back to un-rippled `base`-relative times, colliding line 10 over line 9 and recording 90+ false `overwrote` items.
     - If `live` and `tip` independently split different clips, both new pieces get the same `nextId` (`studio/model.ts:363`), conflicting at `clip:<id>:new` (`allowBoth: true`); `choice = 'remote'` deletes `live`'s split piece.
   - **Fix:** Factor out upstream ripple shifts before comparing clip placement (separating intrinsic performance `assetId`/`sourceStart`/`sourceEnd`/`text` and relative gaps from cumulative ripple deltas, as `rebaseGeneration` does), and choose `'both'` for `clip:*:new` when two independent additions collide on ID.

3. **Marker anchors corrupt on three-way merges (`service/sync-api.ts:511`, `service/sync-edits.ts:232`, `service/marker-anchors.ts:92-111`).**
   - **Problem:** `proposeEdits` settles markers on `tip` before merging, shifting `m.at` whenever an upstream line ripples. When `snapshotFor` then calls `this.settle(episode, live.project, merged)`, `merged.m.at` (from `tip`) differs from `live.m.at`. `MarkerAnchors.settle` (`Math.abs(before.at - m.at) > EPSILON` at line 106) treats that difference as an intentional manual marker move, skips resolving `m` to its anchored line in `merged`, and permanently re-anchors `m` to the wrong line on the next `track()`.
   - **Fix:** Do not run `anchors.settle` on `tip` before merging. In `LiveEpisode.commit`, a marker follows its line anchor unless `live` or `tip` explicitly moved it relative to its anchor in `base`; update `sync_marker_anchors` inside the commit transaction.

4. **`propose_sync_edits` and `match_music_levels` have no `episodeId` when `baseVersion`/`versionId` is omitted (`service/sync-api.ts:1051-1089`, `service/resource-scope.ts:116`).**
   - **Problem:** §5 makes `baseVersion` and `versionId` optional (default: live), but neither tool accepts `episodeId` today—both derive the episode, SEC-7 `scope`, and DEV-43 `archivedTarget` exclusively from the version hash.
   - **Fix:** Add `episodeId: uuidArg().optional()` to both tools, require at least one of `episodeId` or `baseVersion`/`versionId` (verifying `episodeOf(version) === episodeId` when both are sent), and update `scope` to return `{episode}` and/or `{version}`.

5. **`adopt_line_take` before `ready_for_review` or before first `prepare`, and async audio registration (`service/takes.ts:696`, `service/sync-api.ts:355`, `service/agent-adopt.test.ts:111`).**
   - **Problem:**
     - Agents call `adopt_line_take` to replace a failed line *before* `resume_episode` (`status !== 'ready_for_review'`), when held lines have no audio and no cloud snapshot can be built.
     - §5 deprecates `prepare_sync_episode`, yet §2 says the first generation only becomes live "on the first `prepare`". Calling `adopt_line_take` or `propose_sync_edits` (default `baseVersion`) right after `generate_episode` will find `live === null`.
     - `worker.ts` does not register take WAVs in `sync_audio`; `audio.registerFile` is async and cannot run inside `Takes.adopt`'s synchronous `.immediate()` transaction.
   - **Fix:** Add `LiveEpisode.ensureLive(episode)` to materialize the first generation (and seed `sync_marker_anchors`) whenever `status === 'ready_for_review'` and `live === null`. In `adopt_line_take`, if `status !== 'ready_for_review'`, update `episode_lines` only and return `liveVersion: null`; otherwise call `ensureLive`, `await audio.registerFile` outside the transaction, then commit the take edit and `episode_lines` together.

## Should-Fix

6. **0.18.0 client-side conflict gate and merged device publish identity (`studio/sync-auto.ts:127`, `studio/sync-client.ts:269, 280`, `service/sync.ts:195`, `service/sync-edits.ts:235`).**
   - **Problem:** `syncOnce` in 0.18.0 calls `refreshSync` first and stops at `if (state.head !== state.base) return done('conflict')` (`sync-auto.ts:127`) before `prepareSync`, so offline/concurrent 0.18.0 device edits still enter Compare unless already in flight or shared via "Share now" (Slice 2 must remove that gate when `state.base !== null`). When a stale-base publish does reach the server, `cacheOwnPublication` checks `cloudVersionHash` against the device's unmerged payload, so the server must store `V_theirs` in `cloud_versions`/`cloud_requests` and `V_merged` (`parents: [live, V_theirs]`) as `head`, returning `{version: V_theirs, head: V_merged, published: true}`. Update `CloudVersions.result` so retries and `/resolve` report `published: isAncestor(version, head)`. Also merge `tip.snapshot.review` and history states in `snapshotFor` so a merged device publish does not drop review notes or `get_sync_review_note` anchors.

7. **Per-line `/adopt` guard needs `audioRevision` to keep incrementing, and `episode_lines` must track `live` (`service/takes.ts:701-725`).**
   - **Problem:** If `audioRevision` is "read-only" (§2), comparing `take_adoptions.revision` against 0.18.0's `expectedAudioRevision` cannot detect same-line conflicts. Also, app publishes without `/adopt`, app Undo, `revert`, and `restore` leave `episode_lines` out of sync with `live`. Finally, 0.19.0 apps talking to an 0.18.0 server must still send `expectedAudioRevision` (`takes.ts:701`).
   - **Fix:** Keep incrementing `episode_audio_revisions` on adoptions, write the new value to `take_adoptions.revision` (backfilling existing rows in v15), and refuse `/adopt` only when `MAX(take_adoptions.revision) > expectedAudioRevision` on that line. Sync `episode_lines` from clip assets inside `LiveEpisode.commit`.

8. **Use `replaceTake` instead of `rebaseGeneration` for `adopt_line_take`, and guard `backfillMarkers` (`studio/sync-rebase.ts:57`, `service/sync-api.ts:228`).**
   - **Problem:** `rebaseGeneration` builds two full `episodeProject` layouts and returns `null` if `live` trimmed or changed the line (`sync-rebase.ts:57`). Also, running `backfillMarkers` against a fresh `episodeProject(ep)` after `/adopt` (before the app publishes) shifts markers early and causes a double ripple.
   - **Fix:** Apply one-line take adoption on `live` with `replaceTake(..., true)` (`studio/model.ts:482`) + `anchors.settle(episode, null, project)`. Run `backfillMarkers` only when `sync_marker_anchors` has no rows for the episode.

9. **`restore_episode_version` merge mode and agent `revert_sync_change` (`service/sync-api.ts:1188`, `service/sync-edits.ts:544, 601`).**
   - **Problem:** On an ancestor of `live`, `commonAncestor(live, version) === version`, making `mergeTimeline(version, live, version)` a no-op; `mode: "merge"` is valid only for `aside` versions. For `revert_sync_change`, make `device` and `expectedHead` optional for agents, record `authorFor(device)` instead of hardcoded `kind: 'owner'` (`sync-edits.ts:601`), keep `revert` clean-only so later edits on the same clip are not overwritten, and set SEC-7 `scope: v => [{episode: v.episodeId}, {version: v.version}]` on both `revert_sync_change` and `restore_episode_version`.

10. **Drop `episode_live_log` in favor of `cloud_branch_state` columns, and preserve `production.list()`'s 1-query budget (`service/production-list.test.ts:118`).**
    - **Problem:** Seeding `episode_live_log` with one `migrated` row per episode (§3) hides all pre-v15 history (and any edits made during a `--schema 14` rollback) from `liveLog`. Also, `production.list()` is tested to run in 1 SQL query (`production-list.test.ts:118`); calling `isAncestor` per episode for `asideVersions` breaks that invariant.
    - **Fix:** Add nullable `kind`, `summary`, and `overwrote` columns to `cloud_branch_state` instead of a second table, compute `asideVersions` in SQL from `cloud_branch_state`, and guard `ALTER TABLE` with `PRAGMA table_info` so `migrate 15 → schema 14 → migrate 15` is idempotent.
