# DEV-44 Plan Review — neon

Moving to one live version per episode via one server `commit` directly solves the Teferi Part 2 split. Several concrete compatibility, schema, and edge-case bugs must be fixed before coding.

## Blocking

1. **[blocking] Extending `GET /v1/sync/episodes/:id/history` breaks 0.18.0 apps.**
   - `studio/sync-client.ts:21-43,360-363` (`refreshSync`/`entry`) parses `/history` and each item with Zod `.strict()`. Adding `liveLog`, `liveEditing`, or per-item `aside` throws `ZodError` on every `refreshSync`/`autoSync` cycle on shipped Mac/iPhone builds.
   - **Fix:** Keep `/v1/sync/episodes/:id/history` at its exact 0.18.0 schema. Put `liveLog`, `aside`, and `liveEditing` on a new route (or opt-in `?format=live`); `/v1/library` (`studio/sources-production.ts:167`) is non-strict and can carry `liveEditing: true`.

2. **[blocking] `propose_sync_edits` and `match_music_levels` cannot make `baseVersion`/`versionId` optional without `episodeId`.**
   - `service/sync-api.ts:1052-1089`, `service/mcp/registry.ts:428`: neither accepts `episodeId`, and both derive SEC-7 scope and the DEV-43 archive gate from `baseVersion`/`versionId`.
   - **Fix:** Add optional `episodeId`, require at least one of `{episodeId, baseVersion|versionId}` (verify match if both passed), update `scope`, and define `live === null` (seed first generation if `ready_for_review`, else `not_ready`).

3. **[blocking] `adopt_line_take` has five transaction/model defects.**
   - `service/takes.ts:696-738`, `service/sync-api.ts:355`, `service/sync.ts:130,241-252`, `service/marker-anchors.ts:68`:
     1. `audio.registerFile` is async and must run *before* the `.immediate()` transaction (`CloudVersions.publish` calls `audio.assertReady`); re-check `assertAgentMayChange` inside the transaction.
     2. On failed/partial episodes (before `resume_episode`), `episodeProject(ep)` cannot build a timeline — update `episode_lines` only and return `liveVersion: null`.
     3. Freezing `audioRevision` as "read-only" (§2) breaks the per-line `take_adoptions.revision` guard for 0.18.0 `/adopt` (`studio/sources-takes.ts:298-302`).
     4. `episode_lines` drifts after `revert`, `restore`, or an app `adoptLocalTake`+publish; `takes.ts:715` (`if (line.jobId === input.takeId) return`) then turns re-adoption into a no-op and breaks `list_line_takes`/`expectedTakeId`/span-retake splices.
     5. Replacing integer generation keys (`server-sync:generation:<int>`) with a hash breaks `CloudVersions.generations` (`Number(key.split(':')[2])`), `MarkerAnchors.track`, `backfillMarkers`, `graph()`, and 0.18.0 rollback.
   - **Fix:** Register audio outside the retryable transaction; allow `live === null` on non-ready episodes; keep incrementing `episode_audio_revisions` (deprecated in MCP) and backfill/guard `NULL` in `take_adoptions.revision`; sync `episode_lines` when `live` changes a line's take (or check the live clip before early-returning); keep an integer generation key since `prepare` publishes only the first generation.

4. **[blocking] Agent `revert_sync_change` has author-spoofing & scope/archive holes; HTTP `/choose` bypasses `commit`.**
   - `service/sync-edits.ts:601` hardcodes `{kind: 'owner', id: v.device}`; `service/sync-api.ts:1187-1198` requires `device` with no `scope`/`archived` rule. `POST /v1/sync/episodes/:id/choose` (`sync-api.ts:277,828`) still calls `CloudVersions.choose`, jumping `cloud_heads` backwards unlogged.
   - **Fix:** For `revert_sync_change` and `restore_episode_version`, make `device` optional for agents (always use `principal.id` and `kind: 'agent'`), set `scope: v => [{episode: v.episodeId}, {version: v.version}]`, set `archived: 'refused'`, and add `revert_sync_change` to the archive-gate test inventory. Route `SyncApi.choose` through `commit` (replace mode), and document `/retain` (`sync-api.ts:823`) and no-shared-base `/publish` as the only non-live writes.

## Should-Fix

5. **[should-fix] 0.18.0 stale-publish compatibility has four gaps.**
   - `studio/sync-auto.ts:127` returns `'conflict'` (Compare) *before* `POST /publish` when `state.head !== state.base`; concurrent offline 0.18.0 edits still hit Compare until Slice 2 updates `sync-auto.ts`.
   - `CloudVersions.result` (`service/sync.ts:201`) checks `head === version`: on lost-reply retry or `POST /resolve` (`studio/sync-client.ts:843-858`) after a stale-base merge or `followMarkers`, it returns `published: false`, forcing Compare. **Fix:** persist `theirs` (satisfying `cacheOwnPublication`'s hash check at `sync-client.ts:280-303`) and return `published: head === version || isAncestor(version, head)`.
   - `AgentEdits.snapshotFor` (`service/sync-edits.ts:235`) copies `live.snapshot.review` only, dropping notes from stale device publishes. **Fix:** run `mergeReview` (`studio/sync-review.ts:42`) on device merges, while keeping `live.snapshot.review` on `restore` (`replace`) so restoring an old mix never wipes newer notes.
   - 0.18.0 shows "Saved to cloud" before fast-forwarding, so an edit before the next tick (or while playing) hits Compare. In Slice 2, fast-forward immediately when `result.head !== result.version`, and keep sending `expectedAudioRevision` to `/adopt` when `!liveEditing` (`service/takes.ts:701`).

6. **[should-fix] `mergeTimeline` (`choices = remote`) edge cases: ripple, markers, throws, `revert`, `previousAuthor`.**
   - `studio/sync-merge.ts:49`: per-clip `performance and timing` last-arrival-wins corrupts concurrent ripples (Line 1 +2s in `live`, Line 2 +1s in `tip` → `tip` wins 2..N while `live` keeps Line 1 → 2s speech overlap).
   - `studio/sync-merge.ts:36,139,175` still throws on asset collisions, >7200s duration, or bad bounds; define the error/fallback and handle no-op merges so `theirs` isn't stranded aside.
   - `service/sync-edits.ts:232` / `marker-anchors.ts:106`: `anchors.settle(episode, live, merged)` mistakes a `tip`-won marker conflict for a deliberate hand move, letting `track()` re-anchor it wrongly; compare against `base` instead.
   - Keep `revert` returning `reverted: false` on overlap (`sync-edits.ts:576`, matching 0.18.0 UI copy) and point forced rollbacks to `restore_episode_version`. Clarify `overwrote[].previousAuthor` (`live`'s author vs per-clip history).

7. **[should-fix] `rebaseGeneration` is the wrong primitive for one-line `adopt_line_take`.**
   - `studio/sync-rebase.ts:34-61` needs two full `episodeProject` layouts, returns `null` if the line was trimmed/split/modified on `live`, and can shift untouched clips if loudness/loops recomputed.
   - **Fix:** Build a single-line helper on `replaceTake` (`studio/model.ts:482`) with `EPSILON = 2/44100` ripple, `anchors.settle(episode, null, ...)`, explicit trimmed/split/deleted handling, and optional spanning-bed stretch.

8. **[should-fix] Migration v15 rollback idempotency and pre-v15 history.**
   - `service/migrations.ts`: on `15 → 14 → 15`, guard `ALTER TABLE take_adoptions ADD COLUMN revision` with `PRAGMA table_info`, and insert `migrated` only if the latest `episode_live_log` row is absent or `!= cloud_heads.version`.
   - Keep writing `cloud_branch_state` in `commit` for 0.18.0 apps/rollback. Backfill linear ancestors or merge pre-v15 `cloud_versions` ancestors in History so existing episodes' history (e.g., T2's `911cf70d`) isn't hidden.

## Nits

9. **[nit] Hide dead `autoApply` on 0.18.0; small API/test edges.**
   - Omitting `autoApply` from `AgentTokens.view()` (`service/agent-tokens.ts:67`) makes 0.18.0 (`studio/sources-agent.ts:152`) hide the retired toggle automatically.
   - Specify `restore_episode_version {mode: 'merge'}` error (`no_shared_base`) for unshared aside versions, dynamic `isLive` when `render.version === null`, and `liveLog` pagination (`episode_live_log` is justified to avoid re-merging/decoding 3 MB snapshots on read).
   - Add tests for 0.18.0 strict `/history`, `/resolve` after stale-base merge, `adopt_line_take` on partial episodes and re-adopt after revert, `revert_sync_change` archive gate/agent author, and `restore` keeping `live` notes.
