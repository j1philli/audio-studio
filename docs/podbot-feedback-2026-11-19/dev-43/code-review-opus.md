# DEV-43 code review: opus

Range `7c05fef..HEAD` (9de5f38), branch `episode-archive-2026-12-05`. I read PLAN.md (the agreed plan and As built), the
service, console and studio diffs, and traced every spend chokepoint and every non-owner write surface. Tests I ran (all
fakes): `episode-archive`, `console-archive`, `mcp-registry`, `migrations`, `production-list`, `resource-scope`,
`episode-delete`, `production`, `provider-production`, `provider-recovery`, `takes`, `span-retake`,
`transcription-groups`, `provider-api`, plus `studio/tests/episode-archive` and `navigation-catalog`. All pass
(56 service and 9 studio tests).

**Verdict: no blocking findings.** The money gate is placed correctly. The agent gate cannot be bypassed. Archive never
deletes anything. Two should-fix items need attention before deploy.

## What I verified (no finding)

- **Spend chokepoints.**
  - `generate` checks the archive before `livePronunciations` and again inside the now-`.immediate()` enqueue transaction.
  - `resume` checks inside its transaction.
  - Retake runs the early check after the replay lookup, and the check again inside both enqueue transactions.
  - `TaskJournal.queue` checks after the exact-replay return. It is the only path that inserts `provider_tasks`, so it
    covers `queue_provider_task`, provider "again", transcription queue and retry, and `ProviderJobs.enqueue`/`requestAgain`.
    `coordinator.queue` only quotes locally before that, with no network call.
  - `TrialJobs.queue` has no episode.
- **Nothing else moves work forward.** Nothing outside `resume` moves `held` to `queued` (worker.ts:432 only goes the
  other way). Archive refuses `queued`, `submitting`, `waiting` and `downloading`, so no archived episode can drift into
  `held`.
- **Agent writes outside MCP.** The only non-owner HTTP write surface is `/v1/sync/*`. For agents it allows only uploads
  and reads: "Use your scoped MCP tools for episode sync decisions". So the registry gate can't be bypassed over HTTP.
  Every propose/generate tool is classified. Every write tool registered outside the three main files is `read`.
- **Nested transactions.** The provider-line enqueue inside generate's `.immediate()` transaction (journal `.immediate()`
  becomes a savepoint) still passes `provider-production`.
- **Cleanup and migration.** Archive never touches tombstones, renders, sync GC or retention. v14 is additive.
  0.17.1 refuses v14 (migrations.ts at main:381). `.tools/rollback/rollback.py` and `deploy-27.Dockerfile` exist in the
  main checkout.

## Findings

### should-fix

1. **`heldCredits` adds Fish credits to OpenAI/xAI micro-dollars.**
   - **Where:** `service/episode-archive.ts:90`.
   - **Problem:** `HELD_CREDITS_SQL` sums `jobs.reserved` (Fish credits) with `provider_tasks.reserved`. The second is
     micro-dollars (`TaskJournal.setLimit`: "micro-dollar budget"; caps up to 1e9). The total reaches the MCP output
     ("Credits still held…"), `/v1/library`, the console and the app (`studio/navigation.ts:51`, "N credits held for
     review").
   - **Scenario:** an archived episode has one unsettled `completed` OpenAI transcription reserving 40,000 µ$ ($0.04). The
     app and console say "40,000 credits held for review", and Pod Bot reads `heldCredits: 40000` as Fish credits.
   - **Fix:** report the two separately, for example `heldCredits` (Fish, jobs only) and `heldProviderMicros`. Or drop the
     provider part, since running tasks already refuse the archive.

2. **The owner POST route inventory from the plan wasn't built.**
   - **Where:** PLAN.md:26 says "Owner POST routes are pinned in a second list". Only the MCP `archived rules` snapshot
     exists (`service/mcp-registry.test.ts:110`).
   - **Why it matters:** the owner spend gate lives in the domain methods, so a future owner route that reaches Fish
     another way gets no forced decision. Example: a new `/v1/jobs/{id}/requeue` that calls `store.update(id,'queued')`
     would spend on an archived episode with no failing test.
   - **Fix:** pin each owner POST route's archive class (`spend-gated` / `allowed`) in a snapshot. Add one
     `409 episode_archived` assertion each for `/v1/provider-tasks`, `/v1/transcriptions`, `/v1/transcriptions/{id}/retry`
     and `/v1/provider-tasks/{id}/again`. Today these are covered only through `journal.queue` directly
     (`episode-archive.test.ts:320`).

### nit

3. **`episode_held` advice is a dead end for OpenAI/xAI lines.**
   - **Where:** `service/episode-archive.ts:191`.
   - **Problem:** the message says "delete the episode to release". `deleteEpisode` refuses external `held` jobs as busy
     (`service/production.ts:650`).
   - **Fix:** say "resume" only, or word it by provider.
4. **The agent gate fails open; the scope check fails closed.**
   - **Where:** `service/mcp/registry.ts:499`.
   - **Problem:** `checkArchived` returns when `resources` is absent, while `checkScope` refuses. Production always passes
     `resources` (server.ts:286), so this is latent only.
   - **Fix:** refuse non-owner `refused` tools when `resources` is missing.
5. **A repeat generate on a fully queued archived episode now gets 409.**
   - **Where:** `service/production.ts:1836`.
   - **Problem:** the early check runs before the `!open.length → return episode` no-op. A lost-reply retry of an earlier
     generate now gets a 409 instead of the episode. Nothing is spent, but the idempotency the tool describes breaks.
   - **Fix:** move the early check after the no-op returns (still before `livePronunciations`). If not, note this in the
     tool description.
6. **The refusal points 0.17.x users at an app screen they don't have.**
   - **Where:** `service/episode-archive.ts:58`.
   - **Problem:** the text names "Library › its show › Archived" first. Installed 0.17.x apps have no such screen, and the
     plan said the step for them is "web console or an updated app".
   - **Fix:** name the web console first.
7. **An agent's label can read like the owner.**
   - **Where:** `service/episode-archive.ts:151` and `:195`.
   - **Problem:** `archivedBy` is the connection's label, so a connection labelled "Owner" shows "Archived … · by Owner"
     to people. `actor` still tells them apart server-side.
   - **Fix:** suffix agent labels (for example "Pod Bot (agent)") or reserve "Owner".
8. **Show-page search hides archived matches.**
   - **Where:** `studio/app.contract` around line 540.
   - **Problem:** searching inside a show for an archived title says "Nothing in this show matches" even though the
     episode is under Archived.
   - **Fix:** add "…or open Archived" when an archived item matches.
9. **Some episodes have no Archive control in the app.**
   - **Where:** `studio/app.contract:581`.
   - **Problem:** Archive is offered only in the Episodes row menu. A cloud episode still in server `draft` status is
     listed under Drafts, whose menu has no Archive, so it can only be archived from the console.
   - **Fix:** probably fine as is; say so in PLAN.
10. **Test gaps.**
    - The agent-refusal test (`episode-archive.test.ts:350`) covers only `episode`-target tools. Add one tool per other
      target kind: `create_edit_proposal` (context), `propose_sync_edits` (version), `request_provider_task_again` (task)
      and `adopt_line_take`. That exercises `ResourceIndex.episodeOf` for each kind.
    - The stale-pronunciation test (`:438`) loops over arrays that may be empty, so it can pass vacuously. Assert that `b`
      has at least one item.
    - No test checks the `heldCredits` units (finding 1).

## Summary by focus

1. **Money:** sound. Every enqueue path checks inside its reserving transaction, and the early checks come before any
   write or Fish call. The only defect is the units in `heldCredits` (finding 1).
2. **Agent gate and SEC-7:** sound. Archived checks run after the scope check, the classifications match the plan, and
   `owner_archived` works.
3. **Nothing lost:** sound.
4. **Sync and old apps:** owner sync is allowed and tested with no `cloud_retired` loop. The `archiving` flag clears on
   every refresh.
5. **Migration:** fine.
6. **UI:** archive state is matched by `episode:<id>` everywhere. Minor nits above.
7. **API shape:** the filter is applied before LIMIT, the SEC-7 cursor is looked up among all episodes, and the default
   is `include`. Fine.
8. **Tests:** findings 2 and 10.
