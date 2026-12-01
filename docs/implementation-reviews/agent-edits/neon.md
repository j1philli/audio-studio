# Neon Recommendation: Agent Edits & Cloud Versions

## Root Cause
Agent edits (`propose_sync_edits`, `match_music_levels`) always save **retained** branches (`service/sync-api.ts:296`, `mayPublish = false`), while `studio/sync-auto.ts` only follows `cloud_heads`. Multi-retake runs also break lineage (`service/sync-api.ts:174` checks `audioRevision - 1`, leaving `base: null` when retakes jump 14→21→27), the app never calls `/choose`, and Cloud versions hides authorship as `"Other device or agent"` (`studio/sync-workbench.ts:202`) behind a 3-step Compare → Adopt → Share flow.

## 1. What "Apply All Pending Agent Changes" Means
Each `cloud_versions` row is a complete immutable snapshot. The **service**—not the client—must compute active pending tips (it sees the full DAG beyond 100-row pages, `agent_connections` labels, and `owner_devices` names):

- **Chains (Jace 1):** Drop unapplied ancestors of another unapplied branch. An 8-step Grokbot chain collapses to **1 tip** (`v8`, `stepCount: 8`); applying `v8` applies all 8 steps atomically.
- **Restarts & new generations (Jace 2):** Fix `prepare()` (`service/sync-api.ts:174`) to link `base` to `sync.generation:${episode}:latest`. Per agent (`device`), only the **newest unapplied tip** (`v8c`) is active; older siblings (`v8a`, `v8b`) become `superseded`. Server `Generated performances N` rows with an agent child fold under that tip.
- **Multiple agents:** Track one tip per agent. Disjoint diffs vs `head` merge in one tap (**Apply all**, `parents: [head, tipA, tipB]`); overlapping diffs open Compare.

**Merge `agentInbox` / `service/approval.ts`?** **Yes.** Unify `agent_proposals` (`service/agents.ts`, `studio/members-proposals.contract`) onto retained cloud branches with optional `explanation`/`operations` metadata so Grokbot and the assistant share one inbox. Keep `service/approval.ts` only as an optional server-side verifier for future auto-apply.

## 2. When Josh Edited After the Agent's Base
1. **No owner edits since agent's base** (or `head` is an unmodified earlier generation like `Gen 14`, tip on `Gen 27`): fast-forward via `POST /v1/sync/episodes/:id/choose` (no duplicate snapshot upload).
2. **Non-overlapping owner edits** (local unshared or on `head`): run `mergeTimeline` (`studio/sync-merge.ts`) against `commonAncestor`. With zero conflicts, auto-merge locally and `publish` (`base: currentHead, parents: [currentHead, agentTip]`).
3. **Overlapping edits (or ambiguous base with manual edits):** never overwrite silently; route directly to **Compare** filtered to conflicting passages (`Keep mine` / `Keep Grokbot's`), then publish on confirm.
4. **Notes & playhead:** Preserved intact (`members-delivery.contract`); playhead clamps to `[0, duration]`.

## 3. Banner, Listen-Before-Apply, Undo & Device Follow
- **Where:** Top of episode workspace (`studio/app.contract:662`, replacing `approved-edit-banner`), on Edit, Review, and Agents, fed by `autoSync`'s 30 s / on-open refresh (`studio/members-autosync.contract`).
- **Copy:** Clean: **`Grokbot has updates ready`** (`8 updates ready`) / `J2 v8c names: master -6 dB, name retakes · 5m ago · 14 MB` → **`Apply`** (primary), **`Listen`**, **`Compare`**, **`×`**. Conflict: **`Grokbot has updates · 2 conflicts with your edits`** → **`Review & merge`**, **`Listen`**.
- **Listen-before-apply:** Downloads missing delta audio inline, then runs A/B preview (`studio/sources-audition.ts:242`) at the first changed clip (or playhead for whole-mix edits) with **`Current | Grokbot`**, **`Apply`**, and **`Stop`**.
- **On tap (`Apply`):** Pause playback → `downloadBranchAudio` (delta only) → recheck under `syncLock` + `withSyncProject` → `/choose` or `/publish` → `commitSyncApply` (restore point + `commit(..., true)` history step) → toast **`Applied Grokbot's changes · Undo`**.
- **Undo & propagation:** **Undo (⌘Z)** reverts the local `Document`; `documentPrint !== sharedDocument` makes `autoSync` publish the revert 3 s later as the new `cloud_head`. All other devices follow both Apply and Undo automatically (`studio/sync-auto.ts:108`).

## 4. Cloud Versions Face Lift (`studio/app.contract:1689-1804`)
Use the app's inset-grouped `list` (`HostCard` / `GroupedCard`); drop stale copy (`"stays on this device until you share it"`), raw UUIDs, and hashes:
1. **Header:** **`Cloud versions`** + **`Refresh`**.
2. **Sync status card:** Plain state (`Synced across your devices · 2m ago`, `Syncing…`, `Conflict with Josh's iPhone`); show `Retry`/`Compare` only when needed; hide manual `"Share this edit"` when healthy.
3. **`Ready to apply`** (hidden when empty): One card per active agent tip — label, **who · when** (`Grokbot · Today 3:16 PM`), **what changed** (`Master -6 dB · 4 retakes · 8 steps`), primary **`Apply`**, secondary **`Listen` / `Compare` / `Dismiss`**, plus `Show 7 earlier steps` disclosure.
4. **`Current version`:** Green **`Current`** badge, label, author (`Josh's MacBook Pro`, `Grokbot (applied)`, `Audio Studio`), timestamp.
5. **`History`:** Earlier versions and superseded/dismissed attempts, tucking raw intermediate `Generated performances` behind a toggle. Primary action: **`Listen`** or tap to inspect & **`Restore`** (syncs everywhere, replacing `"Use cloud locally · keep both histories"`).
6. **`Maintenance` (bottom):** `Local restore points` (`Listen` / `Restore`) and `Verify cloud recordings`.

## 5. Service & Protocol Changes
- **Migration v11 (`service/migrations.ts`):** Companion tables `cloud_version_meta(version, actor_kind, actor_name, audio_revision, summary_json)` and `cloud_branch_decisions(episode, version, status, resolved_by_version, actor, created)` keep `cloud_versions` immutable and hash-compatible.
- **Attribution (`service/http/owner-routes.ts:139`, `service/sync-api.ts`):** Pass `Caller.device` (`service/http/auth.ts:10`) into `SyncApi.fetch` to store real names (`principal.label`, `device.name`, `'Audio Studio'`).
- **Lineage (`service/sync-api.ts:174`):** Base `prepare()` on `sync.generation:${episode}:latest`.
- **Decisions & agent feedback (`service/sync.ts`, `service/sync-api.ts`):** On `choose()` or owner merge `publish()`, mark tip + ancestors `'applied'` (`resolved_by_version`), older same-agent tips `'superseded'`, and log `branch_applied` in `agent_activity`. Add `POST /v1/sync/episodes/:id/dismiss`. Return `actor`, `status`, `summary`, and `pendingAgents[]` on `GET /v1/sync/episodes/:id` and `list_sync_versions` (`service/sync-api.ts:586`) so MCP agents see immediately when work is applied or dismissed.
- **Client `/choose` (`studio/sync-client.ts`, `studio/sources-sync.ts`):** Retry-safe `chooseSync` with persisted `pendingChoice` (`requestKey`, recovered via `resolve(kind: 'choose')` in `service/sync.ts:173`).

## 6. Future Auto-Apply for Trusted Agents
**Opt-in only (default off), per connection and show** (`autoApply: 'off' | 'mix_only' | 'all'`). Guardrails: (1) optimistic concurrency (`head` must be an ancestor of `base`, else fall back to pending); (2) `'mix_only'` + clipping audit before `'all'`; (3) playing devices defer fast-forward, keep a restore point, and show `"Updated by Grokbot · Undo"`; (4) instant kill switch via toggle/revoke.

## 7. Edge Cases & Fixture Tests (No Live Calls)
- **Retake downloads:** `downloadAudioFiles` (`studio/sync-client.ts:562`) already deduplicates by SHA-256 and resumes 4 MiB parts; show delta MB and hold `wakelock="screen"`.
- **Playing on arrival/apply:** Arrival never pauses; Apply pauses cleanly keeping playhead; other playing devices defer until paused (`sync-auto.ts:107`).
- **Offline & lost replies:** Offline edits merge/conflict on reconnect; lost `/choose` replies recover via `resolve(kind: 'choose')`.
- **Two agents:** Disjoint tips merge via `mergeTimeline`; overlapping tips route to Compare.

**Fixture tests** (`createService` + in-memory `Storage`, per `service/episode-autosync.test.ts`): (1) 8-step chain collapses to 1 tip, `/choose` propagates to device 2 keeping notes; (2) Jace 2 replay (`audioRevision` 1→14→21→27, `v8a/v8b/v8c`) links lineage, surfaces only `v8c`, downloads delta WAVs; (3) owner edit after base auto-merges when disjoint, opens Compare on overlap; (4) Undo propagates revert + dropped `/choose` settles via `resolve`; (5) playing device defers update + two agents (disjoint merge vs overlap Compare).

## Build First (Ranked)
1. **Service lineage, actor metadata & pending-tip API** (`service/migrations.ts`, `service/sync.ts`, `service/sync-api.ts`, `service/http/owner-routes.ts`).
2. **Client one-tap Apply via retry-safe `/choose` + clean 3-way auto-merge** (`studio/sync-client.ts`, `studio/sources-sync.ts`, `studio/sync-auto.ts`).
3. **Episode banner with inline Listen-before-apply & Undo toast** (`studio/app.contract`, `studio/members-sync.contract`, `studio/members-autosync.contract`).
4. **Cloud versions inset-grouped face lift** (`studio/app.contract:1689-1804`, `studio/sync-workbench.ts`, `studio/shapes.contract`).
5. **Unify `agent_proposals` onto cloud branches & add offline fixture tests** (`service/agents.ts`, `service/agent-edits.test.ts`).
