# DEV-43 plan review: Opus

Reviewed PLAN.md against the code at b46690f. Nothing is blocking. Three should-fix decisions change the scope (1, 2, 5). The rest are gaps to close in the plan.

## 1. Device publishes: allow them (should-fix, the big one)

`studio/sync-auto.ts` + `sync-client.ts`: an installed 0.17.x app with unshared edits on an archived episode does **not** just "show the refusal". It loops:
- Cycle A: `prepareSync` mints a new `crypto.randomUUID()` key and `syncHash`es every media file. `publishOnce` re-hashes them, re-POSTs `/v1/sync/uploads` (an ungated route), marks the publication `attempted`, then gets a 409. `settlePending` rethrows because its `state` predates `attempted`.
- Cycle B: `settlePending` → publish 409 → `resolveSync` → `CloudVersions.resolve` inserts a `cloud_retired` row, and the app clears `pending` ("Publication retired").
- This repeats on `pollAutoSync`'s 30 s timer while the episode is open. Every minute there is a full media re-hash on the phone and a new server row, with no end.

**Fix:** narrow the gate to what archive protects: **money and agents**. Allow owner/device `publish`, `choose`, `apply`, `revert`, `dismiss` and app `adopt`. These are free, owner-initiated and reversible. That removes the loop, the new-app "edits stay on this device" status, and the §3 "New app, archived episode open" work. If the team keeps the block, the plan must state the loop's real cost and add a test that bounds it.

Even under the current plan, `dismiss` (`SyncEdits.dismiss`) is wrongly listed as a "head move". It only marks proposals `dismissed`, and it is how the owner tidies an archived episode.

## 2. Held lines make archiving impossible (should-fix)

`store.applyFishQuote` and `worker.ts:432` park lines in `held` indefinitely: over the limit, or "another line requires review". `held` reserves credits (`FISH_HELD`). The abandoned half-generated episodes most worth archiving are exactly these. The plan refuses archive on `queued`/`held`, so the only exits are resume (which spends) or delete.

**Fix:** offer `releaseUnsubmitted: true` (app: "Archive and release N reserved lines"). It cancels never-submitted `queued`/`held` jobs as `deleteEpisode` does (`settleFish(job, 0)`). It also **deletes their `episode_lines` rows**, so a later `generate` queues them again. Without that, cancelled lines stay stuck behind a row that `generate` skips. Keep refusing `submitting`/`waiting`/`downloading`/`needs_review`, external jobs, and non-terminal provider tasks (`queued`/`pending`/`uncertain`).

## 3. Gate gaps (should-fix)

- **`prepare_sync_episode` → `SyncApi.backfillMarkers`** publishes with `mayPublish=true`, so an agent call moves the head. Gate the agent tool. Keep the app's `POST …/prepare` allowed: opening an episode needs it.
- **`request_provider_task_again`** spends. List it explicitly with `tasks.queue` and `transcriptions.queue`, and check inside each insert transaction.
- **Stays allowed but is unlisted** (call these out so a shared helper doesn't catch them): `agents.decide` (`POST /v1/agent-proposals/{id}/decision`; the outbox must drain), retake `takes.resolve` (fence), `create_episode_context`, `check_episode_lines` (free, local), `repair_job_audio`, and the sync `ancestor` route.
- **Check order:** `generate` and `takes.request` call `livePronunciations` (which writes `episodes.data`) and then `await fishSpeech({live:true})` (network) before their enqueue transactions. Add an early `assertNotArchived` that fails fast, *and* keep the in-transaction re-check. Make `generate`'s enqueue transaction `.immediate()` to match retake.
- **Coverage test:** replace "a test per path" with an **inventory test**. Enumerate every `defineTool` whose access ≠ `read`, plus every owner `POST` route, and assert each one is either refused on an archived episode or on an explicit allow-list. New tools then fail CI until they are classified.

## 4. Offline outbox is over-built (should-fix / scope)

`deleteCloudEpisode` and `deleteShow` are online-only. Do the same for archive: the control is disabled offline, and the call is idempotent to a target state. That drops:
- `archiveIntents` in `production.json`;
- "Waiting to sync";
- the overlay in `navigationIndex`;
- `archive_changed`, and the flush-before-refresh step (an extra round trip on every `refreshProduction`).

Keep `ifArchivedAt` optional on MCP, or drop it. A target-state operation doesn't need compare-and-set.

## 5. Migration and rollback (nit)

v14 is right. Precedent exists for unversioned tables (`transcription_groups`), but ARCH-4 is the direction, and forgetting `--schema 13` fails loudly, with the data untouched.

Add a test: migrate to v14, archive, set `user_version=13`, queue a job (the rollback window), migrate again. Assert that:
- the rows survive;
- `resume` is refused with the archive message;
- `unarchive` still works.

The plan's claim "an archived episode holds 0 credits" doesn't hold after a rollback. Say so in the plan.

## 6. Agent API

- `list_episodes` default `include`: agree.
- Filter placement (should-fix): put the filter in the `list()` SQL (a `LEFT JOIN episode_archives`) before `LIMIT`. In the SEC-7 path, apply it before `findIndex(before)`. Otherwise:
  - the unscoped path returns short or empty pages;
  - the scoped path throws `invalid_cursor` when the cursor episode is archived between pages.
  - Use the same join for `/v1/library`, not a per-episode lookup.
- Direct archive under `propose`, not a proposal: agree. Exempt `unarchive_episode` from the autoApply-off refusal (nit). It only makes things more visible. Otherwise the plan's own refusal text ("…or `unarchive_episode`") points a no-autoApply agent at a second refusal.
- Agent `add_review_note` (nit): it changes no audio and spends nothing. Allow it, or say why not.
- The `archived` fields on stale-pronunciation and music-usage rows (nit, over-built): exclude archived episodes from `list_stale_pronunciations` suggestions instead. Acting on them is refused anyway.

## 7. UI (should-fix: one gap, one placement)

- **Gap:** `navigationIndex` lists `library.sessions` (downloaded copies, "On this device") and the current project *before* cloud episodes, and skips the cloud row by `knownSources`. A downloaded archived episode therefore stays in **Episodes**. Join sessions to `library.episodes`' `archivedAt` by episode id, and test it.
- **Placement:** a full Archived list below Drafts is still front and centre on iPhone. Use one `NavigationRow` "Archived · n" that opens an archived-list route, or a collapsed section. Mac can show it inline.
- **Nits:**
  - A show with only archived episodes shows "No episodes yet. Start one…" and `ShowLibraryRow` says "No episodes yet". Add "· n archived".
  - The episode-row menu (`episode-row-menu`) gains Archive: fine. Consider a non-destructive leading swipe.

## 8. Missing tests (beyond the above)

- An old-app autosync fixture against an archived episode. This bounds §1, or proves publishes succeed.
- Delete an archived episode (the tombstone wins, and it leaves the Archived section); archive a deleted one (`episode_deleted`).
- Show delete with archived episodes.
- Idempotent replay of `generate` on a fully queued archived episode (it currently returns early).

## Top findings

1. Blocking publishes makes the installed apps loop: a re-hash and a new retired-key row every minute. Allow owner/device sync writes, and gate only spending and agents.
2. `held` lines make the episodes most worth archiving un-archivable. Add an opt-in release that also clears their `episode_lines` rows.
3. `prepare_sync_episode` moves the head through `backfillMarkers`, and `request_provider_task_again` spends: both ungated. Add an inventory test over all non-read tools and owner POST routes.
4. The offline outbox and compare-and-set are over-built. Delete is online-only; archive should be too.
5. A downloaded copy of an archived episode stays in Episodes (`navigationIndex` sessions-first).
