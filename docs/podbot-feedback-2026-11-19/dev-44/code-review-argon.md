# DEV-44 Slice 1 Code Review — Argon

**Model:** `gemini-pro-orchestrator-argon` (Orchestrator Argon)  
**Commit reviewed:** `1d38836` (`one-live-episode-2026-12-06`)  
**Verification:** All findings below were verified by reading the commit at `1d38836` (`git show 1d38836:<path>`) and running `bun test` on `./studio/tests/live-merge.test.ts`, `./service/live-episode.test.ts`, and `./service/console-history.test.ts`.

---

## Blocking

### 1. `mergeOntoLive` bundles clip content with `start`/`end`, so ripples erase content edits on `live`, same-line duration edits double-ripple, and split continuations collide (`studio/sync-merge.ts:47, 204-237`)
- **Failure scenario A (Ripple on `tip` erases retake/trim on `live`):** In `mergeTimeline` (`studio/sync-merge.ts:47`), `['assetId', 'sourceStart', 'sourceEnd', 'start', 'end', 'text']` form a single conflict group `'performance and timing'`. If `live` adopts a retake or trim on line 2 (`assetId` or `sourceEnd` changes) while a stale device publish `tip` trims or retakes line 1 with ripple (shifting line 2's `start`/`end` without changing line 2's content), line 2 conflicts on `'performance and timing'`. `mergeOntoLive` resolves every non-`allowBoth` conflict to `'remote'` (`tip`, line 207), wiping out `live`'s retake/trim on line 2 while keeping `live`'s ripple on line 3. Even when `live` edits line 1 and `tip` edits line 2, `overwrote` falsely lists every rippled downstream clip (`['2', '3']` in `studio/tests/live-merge.test.ts:55`).
- **Failure scenario B (Double ripple on same-clip duration change):** If both `live` and `tip` change line 1's duration (e.g., `live` adopts a +2 s take so lines `2..N` have `dl = +2`, and `tip` adopts a +3 s take so lines `2..N` have `dt = +3`), `tip`'s take replaces `live`'s on line 1, but `mergeOntoLive` (`studio/sync-merge.ts:218-225`) adds `dl + dt = +5 s` to lines `2..N` (or adds two negative shifts when both takes are shorter, creating a false speech-overlap refusal).
- **Failure scenario C (Split continuation left unshifted):** If `live` ripples at `t < 10` (`dl = +2`) and `tip` splits clip `'3'` (`10..14`) into `'3'` (`10..12`) and new clip `'4'` (`12..14`), `'3'` shifts by `+2` to `12..14` while `'4'` is absent from `base`/`live` (`!before || !mine`, line 217) and stays at `12..14` on top of `'3'`, throwing a speech-overlap refusal.
- **Fix:** Split content (`assetId`, `sourceStart`, `sourceEnd`, `text`) from placement (`start`, `end`) in `mergeTimeline` so a pure shift never overwrites content or reports `overwrote`; subtract replaced upstream duration deltas from `dl` so same-clip duration changes do not double-ripple; shift new split pieces by their parent clip's `dl`; and re-check `project.duration <= 7200` after shift composition (`studio/sync-merge.ts:227-229`).

### 2. `AgentEdits.snapshotFor` merges review notes without `importBranchHistory`, crashing `applyOne` inside `validateCloudSnapshot` (`service/sync-edits.ts:256-280, 323-325, 370`)
- **Failure scenario:** A device makes a local edit (creating revision `r` in `t.document.states`), attaches a review note anchored to `r` (`note.anchor.revision = r` or in `t.snapshot.review.contexts`), and publishes on a stale base. `assess` merges the note via `landReview`, but `snapshotFor` commits `settled` onto `h.document` without calling `importBranchHistory(h.document, t.document, review, h.snapshot.review, t.snapshot.review)`, and `mergeReview` (`studio/sync-review.ts:171`) keeps only `contexts: local.contexts`. When `applyOne` calls `this.versions.publish` (`service/sync-edits.ts:370`, outside `assess`'s `try/catch`), `validateCloudSnapshot` (`studio/sync-format.ts:163-179`) throws `'The heard review revision is absent from this archive.'` (or reference mismatch), failing `POST .../publish` with an unhandled error. Also, `AgentEdits.restore` in `merge` mode (`service/sync-edits.ts:716`) omits `landReview` altogether.
- **Fix:** Run `importBranchHistory` in `snapshotFor` whenever merging review notes from another branch (including `restore` in `merge` mode), and validate the snapshot inside `assess`'s `try/catch`.

### 3. Fast-forward `SyncApi.restore` breaks retry safety (`409 request_key_reused`), skips `restoreInput` validation, and drops caller authorship (`service/sync-api.ts:374-398`)
- **Failure scenario:** When `head` is an ancestor of `value.version` (`value.version !== head`), `SyncApi.restore` takes the fast-forward branch (`:378-396`), stores raw `JSON.stringify(input)` in `cloud_actions`, and moves `head` to `value.version`. On a same-key retry after a lost reply, `head === value.version`, so `value.version !== head` (`:382`) is `false`. Execution falls through to `this.edits.restore(episode, input, by)` (`service/sync-edits.ts:680-683`), which parses `v = restoreInput.parse(value)` (inserting default `mode: 'replace'` and reordering keys). Because `JSON.stringify(v) !== prior.payload`, `this.action` throws `409 Conflict` (`request_key_reused`). The fast-forward branch also ignores `by`, attributing an agent's fast-forward restore to the target version's original author (e.g. `server`).
- **Fix:** Move the fast-forward branch inside `AgentEdits.restore`'s `this.action` callback after `restoreInput.parse(value)` and record `by`.

### 4. `match_music_levels` is not retry-safe when `versionId` is omitted (`service/sync-api.ts:999-1108`)
- **Failure scenario:** Calling `match_music_levels({episodeId, requestKey})` resolves `versionId` to current live `L0` (`:1012`), applies gain operations via `proposeEdits({baseVersion: L0, requestKey})`, and moves live to `L1`. A same-key retry resolves `versionId` to the new live `L1` (where music gains already match), computes `operations = []`, and returns `{versionId: L1, operations: [], proposal: null}` instead of the first reply — or, if `L1` changed meanwhile, calls `proposeEdits` with `baseVersion: L1 !== L0` and throws `409 request_key_reused`.
- **Fix:** Wrap `matchMusicLevels` in `this.edits.action` (keyed by the caller's input before `ensureLive`) or look up an existing `'propose'` action under `(episode, device, requestKey)` before resolving `versionId`.

### 5. On-demand live seeding never initializes `sync_marker_anchors`, and `snapshotFor` settles merge markers against `b.project` instead of `h.project` (`service/marker-anchors.ts:61, 86-97`, `service/sync-edits.ts:325, 716`)
- **Failure scenario A:** `MarkerAnchors.track` returns empty `rows` whenever `!rows.size && this.versions.generations(episode).length` (`service/marker-anchors.ts:61`). When a generated episode is seeded via `ensureLive` or `POST .../prepare` without calling deprecated `prepare_sync_episode`, `prepareGeneration` creates a generation (`generations().length === 1`) without writing `sync_marker_anchors`, permanently disabling marker following on `adopt_line_take`, `propose_sync_edits`, and `followMarkers`.
- **Failure scenario B:** `assess` (`:325`) and `restore` (`:716`) pass `b.project` as `base` to `snapshotFor` -> `MarkerAnchors.settle`. When `live` (`h.project`) already rippled marker `m` and `tip` left `m` at `b.project`'s time, `mergeTimeline` picks `h.project`'s `m.at`. `settle` then sees `|b.m.at - landed.m.at| > EPSILON`, assumes `tip` hand-placed `m`, and skips settling `m` for `tip`'s ripple.
- **Fix:** Populate initial marker anchors when `prepareGeneration` seeds live (`:503`), and in merge `settle` check whether `tip` moved `m` relative to `b.project` rather than comparing `landed.project` (which carries `h.project`'s time) against `b.project`.

---

## Should-Fix

### 6. Pre-DEV-44 legacy retry in `SyncApi.proposeEdits` omits required `message` field (`service/sync-api.ts:664-666, 1319-1325`)
- **Failure scenario:** Retrying a legacy `requestKey` returns `{...legacy, ...this.edits.view(legacy.version), liveVersion: legacy.head, overwrote: []}` without `message`, failing MCP `proposalOutput` Zod validation (`message: zv4.string()`).
- **Fix:** Add `message: proposalMessage(view.state, principal ? principal.autoApply !== false : null, false)`.

### 7. Stale device publish that assesses as `already` returns `published: false` and lands in `aside` (`service/sync-api.ts:229-231, 885, 953`, `service/sync-edits.ts:326, 359-362`)
- **Failure scenario:** When a stale device publish `T` produces no diff from `head` (`snapshotFor` returns `null`), `applyOne` marks `T` `applied` (`applied_as = head`) without adding `T` to `head`'s `parents`. `this.versions.result(T)` then checks `isAncestor(T, head)` (`false`), returning `published: false, conflict: true` (triggering Compare on 0.18) and listing `T` in `aside`.
- **Fix:** Treat a version whose `cloud_branch_state.applied_as` is in `ancestors(head)` as in-live in `CloudVersions.result`, `liveSummary`, and `liveHistory`.

### 8. `ensureLive` hardcodes `owner = true`, bypassing DEV-43 post-await archive check for agents, and `prepare_sync_episode` skips `assertLiveWriter` (`service/sync-api.ts:442, 481, 1012, 1522`)
- **Failure scenario:** When an agent triggers `ensureLive` and the episode is archived while `prepareGeneration` awaits `measureLoudness` or `registerFile`, `if (!owner) this.production.assertAgentMayChange(episode)` (`:481`) is skipped because `ensureLive` passed `owner = true`, publishing a seed version and setting `cloud_heads` on the archived episode. Also, `prepare_sync_episode` (`:1522`) never calls `assertLiveWriter`, allowing an `autoApply: false` connection to seed live and publish marker backfill versions.
- **Fix:** Pass `owner` to `ensureLive(episode, owner)`, re-check `assertAgentMayChange` after `matchMusicLevels` measurements even when `operations.length === 0`, and call `sync.assertLiveWriter(c.principal ?? null)` in `prepare_sync_episode`.

### 9. `Takes.followLive` overwrites 0.18 `/adopt` choices before the app's timeline publish lands and runs outside the head-move transaction (`service/sync-api.ts:126-140`, `service/takes.ts:710-740, 1155-1204`)
- **Failure scenario:** An 0.18 app calls `POST /v1/episodes/:id/adopt` (updating `episode_lines` to Take 2) before its next sync cycle publishes the timeline. Any unrelated live move (e.g. an agent gain edit) runs `followLive` over the full `live` snapshot (still on Take 1), reverting `episode_lines` back to Take 1 and bumping `take_adoptions.revision`. Also, `AgentEdits.revert`/`restore` do not pass `by` to `onLive`, dropping `agent_activity` rows when agent reverts/restores change takes.
- **Fix:** Project only lines whose clip asset changed between `move.previous` and `move.version` (except on initial seed/stamp), and pass `by` to `onLive` in `revert` and `restore`.

### 10. `AgentEdits.restore` (`merge` mode) ignores declared `base` after criss-cross merges and refuses `head === null` (`service/sync-edits.ts:690, 699`)
- **Failure scenario:** Unlike `assess` (`:306-310`), `restore` in `merge` mode calls `commonAncestor(head, v.version)` without preferring `declared && isAncestor(declared, head)`. Also, when `head === null` (e.g. promoting a retained branch with `expectedLiveVersion: null`), `restore` and `choose` throw `409 not_ready` (`:690`).
- **Fix:** Use the declared-base check from `assess` in `restore`, and allow fast-forward `restore` when `head === null && expectedLiveVersion === null`.

---

## Nits

- **`liveSummary` and `liveHistory` edge cases (`service/sync-api.ts:873-945`):** `liveSummary` does not call `stampLive`/`edits.ensure`, so `liveUpdatedBy` is `null` before `liveHistory` is called; `liveHistory` (`:940`) drops pre-v15 generations once their state becomes `'reverted'`; and an unknown `before` query param on `GET .../live` (`findIndex` = `-1`, `start = 0` at `:943`) silently returns page 1 again.
- **Owner `adopt_line_take` authorship and error code (`service/sync-api.ts:799, 830`):** Owner MCP adoptions publish as `this.device` (`serverDevice`), recording `author.kind = 'server'` ("Audio Studio") instead of `'owner'`; and all `replaceTake` errors (including `> 7200 s` duration) are reported as `code: 'line_split'`.
