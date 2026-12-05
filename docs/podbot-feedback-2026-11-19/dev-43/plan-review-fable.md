# DEV-43 plan review (Fable)

Read against the code at b46690f. I ran no tests; every finding below comes from reading the code.

**Verdict:** the data model, v14 and the money rules are sound. The sync section needs a decision before building (finding 1), and three rules make the feature weaker than it looks (2–4).

## Blocking

**1. The old-app claim in §3 is wrong: a refused publish with `resolve` allowed makes installed apps flap and retire keys forever.**
`studio/sync-auto.ts` `settlePending` calls `resolveSync` after any failed publish it had already attempted. Under the plan, `resolve` stays allowed, so `CloudVersions.resolve` (`service/sync.ts:175`) inserts a `cloud_retired` row and the app clears its pending publication. `settlePending` then returns `'shared'` because `base === head`, although nothing was shared. The next cycle prepares a new request key and the pattern repeats.
- On 0.17.x with one unshared edit on an archived episode: the status alternates between the refusal and "shared", and one `cloud_retired` row is added about every minute (two 30 s cycles).
- New apps hit the same loop whenever their cached `archivedAt` is stale (archived from another device or by an agent).
- "`retain` stays allowed, so device edits can always be kept" does not hold: no autosync path calls `retain` after a refusal.

Fix, pick one:
- **A (recommended): don't gate owner device sync** (`publish`, `choose`, `retain`, `resolve`). It spends nothing and it is the only channel that gets a device's edits onto the server. Keep the gate on spending, draft content and agent edits. Old apps then need no special handling, and an agent archiving an episode can't strand a phone's unsynced edits.
- **B (keep the block):** `resolve` must refuse an *absent* key while archived (answer only when it arrived), as a tombstone already does through `assertEpisode`. Old apps then hold one key with a steady error and publish after unarchive. New `sync-auto.ts` must not call `resolveSync` on `episode_archived`.

## Should-fix

**2. Episodes most likely to be archived can't be.** The busy list includes `held` and `needs_review`. Neither advances by itself: the worker picks only `queued`, `waiting` and `downloading` (`service/worker.ts:421`), and `resume`, the only exit from `held`, is gated. A failed line puts its siblings in `held`, and I found no path that takes a Fish `needs_review` job terminal except `repairDownload`. The check also covers superseded takes in `episode_takes`. So a stalled or once-uncertain episode is refused forever.
Fix: refuse only states that advance without the owner (`queued`, `submitting`, `waiting`, `downloading`; tasks `queued`, `submitting`). Allow `held` and `needs_review`, return `heldCredits` in the reply, and state the invariant as "nothing is submitted while archived" instead of "holds 0 credits".

**3. `unarchive_episode` at `propose` scope makes the write gate a one-call detour for agents.** The refusal text tells the caller to unarchive and retry, so Pod Bot will. Fix: agents archive directly, but unarchive only episodes an agent archived (`actor != 'owner'`); an owner-archived episode returns a refusal naming the app. Otherwise say plainly in the plan that the gate is not a spending control. This is Josh's call.

**4. Unclassified write paths.** The plan's lists miss these; each needs a stated rule and a test:
- Spend: `ProviderTasks.again` (`request_provider_task_again`) and `TranscriptionGroups.retry`. The gate must resolve the episode through the context (`agents.context(v.context).episode`), not a route id.
- Moves a job back in flight: `worker.repairDownload` (`repair_job_audio`, `/v1/jobs/{id}/refetch`). I'd allow it; it restores retained audio.
- Legacy proposals: `agents.decide` with `accepted`, and `approval.grant`. Gate accept; allow reject.
- Must stay allowed, say so: `prepare` (opening an archived episode on a new device seeds a null head, `sync-api.ts:374`), `retake/resolve`, `provider-tasks/{id}/settle|recover|cancel`, agent-note dismiss, `create_episode_context`, `check_episode_lines`, `/approval` (show-level).
- `dismiss_sync_edits` moves no head. Allow it, or explain the refusal.
- `generate` calls `livePronunciations`, which rewrites `episodes.data`, before any gate (`production.ts:1800`). Check first.

**5. Close the same race for delete.** `generate` and `takes.request` await the Fish schema, then enqueue in a transaction that never re-reads the tombstone (`production.ts:1867`, `takes.ts:665`). A delete landing in that window gets queued, paid lines. Put one `assertWritable` (not deleted, not archived) in both transactions.

**6. `navigationIndex` skips cloud rows for downloaded and open episodes** (`knownSources`, `studio/navigation.ts:157`). Archive state must be looked up by source for sessions and the current project too, or those stay in **Episodes**.

**7. `list_episodes` filter belongs in SQL.** The unscoped path pages with `LIMIT` (`production.list`); filtering after the query gives short or empty pages with a non-null cursor.

## Decisions asked for

- **Read-only quoting:** agree, allow it with `archived: true`.
- **`list_episodes` default `include`:** agree.
- **Archive directly, not propose:** agree for archive; see 3 for unarchive.
- **autoApply-off refusal:** drop it. That flag only governs timeline edits; such a connection can already retake, adopt and delete. It adds an error code and tests for no protection.
- **v14 vs unversioned:** keep v14. It matches v2–v13, the failure without `--schema 13` is loud and harmless, and `rollback.py` already supports it. Put the exact rollback command in the deploy notes.

## UI (nits)

- An always-open **Archived** section between Drafts and **This show** pushes Script & cast down by one row per archived episode. Use one "Archived · N" row under **This show** that opens its own list.
- The "No episodes yet" text on the show page will show for a show whose episodes are all archived.
- Console: render titles with `textContent`; agents write them.

## Missing tests

- The 0.17.x autosync loop against an archived episode (`service/autosync-fixture.ts`): status steady, no `cloud_retired` growth, publishes after unarchive.
- An inventory test that fails when an MCP tool or owner route has no archive classification.
- Archive committing while `generate` awaits the schema: zero jobs, zero reservation.
- `user_version` set to 13, then `migrate`: rows kept. An archived row with a queued job (reachable after rollback): lists, unarchives and finishes.
- `list_episodes` `exclude`/`only` across a page boundary, scoped and unscoped.
- Library refresh clears a cached `archiving` flag when the server stops sending it.

## Over-built

- Tests asserting cleanup code doesn't mention `episode_archives`.
- `archivedAt` and `archivedBy` on stale-pronunciation and music-usage rows; `archived` is enough.
