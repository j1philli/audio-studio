# DEV-43: archive episodes (plan)

**Status:** agreed after plan review, Dec 5 2026 (Opus, Sol, Fable). Branch `episode-archive-2026-12-05` from `main` 7c05fef (live: MCP 0.17.1, deploy-27, schema 13).
**Approval:** Josh via Pod Bot, Dec 5 12:20 PM America/Edmonton: "give audio studio the ability to archive episodes in the apps. Just a way to organize episodes that don't need to be front and center but we want the server to retain as an archive". Planning and building on a branch only. No deploy, merge or install.

## Agreed plan (after plan reviews by Opus, Sol and Fable, Dec 5)

This section overrides the draft below wherever they differ. The reviews are in [plan-review-*.md](.).

### Decisions
1. **Storage:** an additive table `episode_archives(episode PK, archived, actor, label)` in migration **v14**.
   - A row means "archived now". Unarchive removes the row, and each change is logged in `events` and `agent_activity`.
   - Tombstones are untouched. An archived episode can still be deleted. A deleted episode refuses archive and unarchive (`episode_deleted`).
   - All three reviewers chose v14 over an unversioned table. The rollback is below.
2. **What archive blocks: starting paid or provider work, and agent writes.** Owner edits (device sync and the rest) are not blocked.
   - **Spend gate (everyone, owner included):** `generate`, `resume`, retake request, provider tasks (`queue_provider_task`, `request_provider_task_again`) and transcriptions (queue and retry). The check runs **early**, before `livePronunciations` and the Fish schema await. It runs **again inside the enqueue transaction**; generate's becomes `.immediate()`. That second check also tests the tombstone, which closes the same delete race.
   - **Agent write gate:** every non-read MCP tool aimed at an archived episode is refused for agent credentials. That includes `prepare_episode` with `episodeId`, `create_edit_proposal`, `propose_sync_edits`, `match_music_levels`, `prepare_sync_episode` (its marker backfill moves the head), `adopt_line_take` and `set_episode_markup_overrides`. Exempt, each for its stated reason:
     - `archive_episode` and `unarchive_episode`;
     - `delete_episode` (it already has its own rules);
     - `add_review_note` (it changes no audio and spends nothing);
     - `repair_job_audio` (it restores retained audio);
     - `cancel_provider_task` (it releases credits).
   - **Allowed for the owner:** device sync (`publish`, `retain`, `choose`, `resolve`, `apply`, `revert`, `dismiss`, `prepare`), draft updates, take adoption, proposal decisions and approvals, notes, listening, renders, audits, quotes, and job repair, settle, recover and cancel.
   - **Why device sync stays allowed:** all three reviewers traced installed 0.17.x apps. Refused publishes make `settlePending` → `resolveSync` retire the key and re-prepare every cycle. That means endless `cloud_retired` rows and media re-hashing, and a false "shared" status. It also stranded the phone's edits off the server.
   - **The rule in one line:** archive freezes spending and agents, not the owner's own edits.
   - **Inventory:** every non-read MCP tool must declare `archived: 'refused' | 'allowed' | 'none'`, or the registry refuses to start. An inventory test pins each tool's class. Owner POST routes are pinned in a second list.
3. **Archiving with work in flight**, decided per state so nothing is stranded:
   - **Refused (`episode_busy`):** jobs `queued`, `submitting`, `waiting` or `downloading` (they advance by themselves; wait for them). Also non-terminal provider tasks (cancel them, or wait).
   - **Refused:** jobs `held`. Their only exits are resume (spend-gated) and delete, so archiving would strand the reserved credits. The message says to resume or delete first.
   - **Allowed:** jobs `needs_review`. Their exits (owner repair, settle, review) stay available while archived, so archive changes nothing about them. The reply and the lists report `heldCredits`, so the hold stays visible.
   - **Not adopted from Opus:** "archive and release held lines". It would need held lines to be re-queueable (`jobs.request_key` is UNIQUE per line, so a released line couldn't be generated again). That is a money-path change, outside this feature.
4. **Online only, like delete:** no offline outbox. Both Opus and Sol flagged it as over-built, and Sol raised an ABA gap.
   - Archive and unarchive are idempotent target-state calls. When two devices race, the last request wins, and every change is logged with who made it.
   - Offline, the apps still show the cached archived state (from the last `/v1/library`), and the Archive control reports "Connect to your service to archive". This is consistent with how episode delete and show delete work today.
5. **Agents:**
   - `archive_episode` and `unarchive_episode` act directly at `propose` scope, within the SEC-7 episode scope. They are idempotent and return `{episodeId, archived, archivedAt, archivedBy, changed, heldCredits}`.
   - **An agent may unarchive only an episode an agent archived** (Fable). For an episode the owner archived, it gets `owner_archived`, which says to ask the owner to unarchive it in the app or web console. This keeps the gate from being a one-call detour, and it can be relaxed later if Josh wants.
   - The draft's autoApply-off refusal is dropped (Fable and Opus). That flag governs timeline edits only.
6. **`list_episodes`:**
   - `archived: "include" | "exclude" | "only"`, **default `include`**. All three reviewers agree: Pod Bot expects every episode, and silently hiding them looks like a delete.
   - The filter is applied in SQL before `LIMIT`, and before the cursor lookup on the SEC-7 path.
   - Items gain `archived`, `archivedAt`, `archivedBy` and `heldCredits`. `get_episode` gains the same.
   - `list_stale_pronunciations` leaves archived episodes out of its suggestions, since acting on them is refused. Its rows carry `archived` when a caller asks about one by id.
7. **The apps (Mac and iPhone share the contract):**
   - **Library › *show*:** Episodes and the counts leave out archived episodes. A single row, **"Archived · N"**, sits in the show's **This show** section and opens a new route, **Library › *show* › Archived** (`/shows/:show/archived`). That route lists the archived episodes, with Unarchive in each row's long-press / right-click menu (and Delete).
   - **Episode rows:** the long-press menu on a live episode row gains **Archive episode** (no confirmation, since it is reversible).
   - **Matching:** the archive state is matched by **episode id** for every row, including downloaded copies, the current episode and linked drafts (all three reviewers caught that `navigationIndex` lists sessions first).
   - **Search and empty shows:** Library search still finds archived episodes, with the status "Archived". A show whose episodes are all archived says "All episodes are archived" instead of "No episodes yet".
   - **An open archived episode:** its Produce section shows "Archived" with an **Unarchive** button. Its editing timeline and sync stay as they are.
   - **Older services:** the controls appear only when `/v1/library` reports `archiving: true`. A refresh without the flag clears it.
8. **Web console:** a new **Episodes** section lists the live episodes by show, each with **Archive**, and an **Archived** `<details>` holds **Unarchive**. Titles are set with `textContent`.
9. **Quote** stays allowed. Its reply carries `archived: true`, and a note says generating needs unarchive first. Not adopted from Sol: skipping `livePronunciations`' write when archived. That write mirrors the show's current picks (show data, not episode content), and skipping it would price stale picks.
10. **Version 0.18.0**, schema 14.

### Rollback
- 0.17.1 refuses a database at `user_version` 14. Roll back with `python3 .tools/rollback/rollback.py --dockerfile .tools/rollback/deploy-27.Dockerfile --schema 13`.
- 0.17.1 ignores `episode_archives`: archived episodes look normal, and spending on them is allowed again. Nothing is lost.
- Redeploying 0.18 re-runs v14 (`IF NOT EXISTS`), which keeps the rows.
- **After a rollback window, an archived episode may hold work that started during the rollback.** The worker finishes it, and the "nothing new starts while archived" rule resumes. There is a test for this sequence: migrate to 13, then to 14.

### Compatibility
- **New server with installed 0.17.x apps:**
  - The apps still see archived episodes in their normal lists. `/v1/library` keeps listing them, and the extra fields are ignored.
  - Their sync and edits keep working.
  - Spending on an archived episode gets `409 episode_archived` with the unarchive step. On those apps the step is "web console or an updated app".
  - Nothing can silently unarchive, because only the explicit routes and tools change the state.
- **New apps with an old server:** no `archiving` flag, so no controls and one list, as today.


## As built (Dec 5)

Commits on `episode-archive-2026-12-05` after `main` 7c05fef: 92ad39a (service), 7c3b2a2 (web console), b96ac86 (Mac and iPhone), 9de5f38 (docs), 5ece71e (code review fixes; see [code-review-summary.md](code-review-summary.md)).

**Service (MCP 0.18.0, schema 14).**
- `service/episode-archive.ts`: `EpisodeArchives.archive/unarchive` (immediate transactions, idempotent, logged to `events` and `agent_activity`), `assertMayStart` (tombstone, then archive), `HELD_CREDITS_SQL`, and the refusal texts. The table is declared in `service/migrations.ts` (v14).
- **Spend gate:** `Production.generate` (early, and inside its enqueue transaction, now `.immediate()`; a repeated call on an archived episode whose lines are all queued returns it), `resume` (inside its transaction), `Takes` retake (early, and inside both enqueue transactions), the provider quote (early) and `TaskJournal.queue` (in the reserving transaction: provider tasks, "again" and transcription chunks), and `TranscriptionGroups.queue` (early).
- **In flight at archive time (as reviewed):** refused while jobs are running or provider tasks queued/submitting (`episode_busy`), and while a line's *current* take is held (`episode_held`, "resume first"). Held alternate takes, which resume never sends, do not block. The owner archiving an episode an agent archived makes it the owner's.
- **Holds:** `heldCredits` is Fish credits (lines awaiting review, held alternates); `heldProviderMicroUSD` is unsettled OpenAI/xAI work in micro-dollars. Both null unless archived, on `get_episode`, `list_episodes` and `/v1/library`.
- **Agent gate:** `ToolDefinition.archived` is required on every propose/generate tool; the registry refuses to start otherwise, and a `refused` tool must have a scope resolver. `ToolRegistry.checkArchived` runs after the SEC-7 scope check for non-owner callers (and fails closed without a resource index). Agent sync writes that follow an await (`prepare_sync_episode`, `propose_sync_edits`, `match_music_levels`) check again right before they write. The classification is pinned by the `archived rules` snapshot in `service/mcp-registry.test.ts`, and every owner POST route by its archive class in `service/resource-scope.test.ts`.
- **Creator attribution:** `prepare_episode` records an agent creator with the insert only, so a replay of an owner's draft never makes the agent its creator (and so able to delete it). This hole predates DEV-43.
- **Routes:** `POST /v1/episodes/{id}/archive` and `/unarchive` (owner, body `{}`); `/v1/library` reports `archiving: true` and each episode's `archived`, `archivedAt`, `archivedBy`, `heldCredits` (null unless archived).
- **Agent tools:** `archive_episode`, `unarchive_episode` (propose access, episode scope, idempotent); `list_episodes` `archived: include|exclude|only` (default include); `get_episode` and `list_episodes` items carry the archive fields; `quote_episode` carries `archived` and `archivedNote`.
- **Stale pronunciations:** a show-wide scan skips archived episodes; a scan for one episode id is unchanged.
- **Cleanup is untouched:** the render LRU (`renders.ts`), sync-audio GC and the apps' `retention.ts` never read the archive, so archived episodes are kept and cleaned exactly as live ones.

**Web console** (`service/console.html`): an **Episodes** section (shown only when `/v1/library` says `archiving`) lists live episodes by show with **Archive**, and a collapsed **Archived (N)** list with **Unarchive**.

**Mac and iPhone** (one contract):
- **Library › *show*:** the Episodes and Drafts sections and the counts leave archived episodes out. The **This show** section gains an **Archived** row (with the count; shown when the show has any) that opens **Library › *show* › Archived** (`/shows/:show/archived`). A show with only archived episodes says "Every episode of this show is archived. Open Archived below to see them."
- **Archive:** the long-press (right-click) menu of a cloud episode row in a show's Episodes has **Archive episode**, and so does a prepared draft's row menu in the show's Drafts; both only when the service reports `archiving`. No confirmation: it is reversible.
- **Archived list:** rows say "Archived Dec 5, 2026 · by Owner" (plus "· N credits held for review" when any are). Tapping opens the episode as usual. Long press › **Unarchive episode**. Not built: Delete in this menu (unarchive, then delete from Episodes).
- **Library:** shows' rows add "· N archived"; Continue editing leaves archived episodes out; search still finds them, with the archived line as their status. A show's own search says when its only match is under Archived.
- **Produce:** an open archived episode shows a card with the archived line, what is paused, and **Unarchive** (one state for the open episode: `navigation.openArchived`).
- **Cache:** the archive state survives a library refresh that began before it (an archive sequence in the cached library) and a repeated draft save.
- **Offline:** archive and unarchive say the service can't be reached and change nothing (the usual unreachable message, not a custom one). An older service's 404 says "Update your service to archive episodes."
- Data: `studio/navigation.ts` (`archivedNote`, archive state matched by episode id), `studio/sources-production.ts` (`setEpisodeArchived`), `studio/members-cleanup.contract` (`episodeArchived`, `archiveEpisode`, `unarchiveEpisode`).

**Tests:** `service/episode-archive.test.ts`, `service/console-archive.test.ts`, `studio/tests/episode-archive.test.ts`, plus updated inventory snapshots (`mcp-registry`, `resource-scope`), `migrations.test.ts`, `production-list.test.ts` and `navigation-catalog.test.ts`. The contract tests have no stand-in service with archived episodes, so the archive screens are covered by the contract build and the unit tests, not by a native UI test.

## Deploy and rollback (for Josh's go; nothing here is approved yet)

1. **Before:** idle check (no jobs `queued`/`submitting`/`waiting`/`downloading`, no provider tasks `queued`/`submitting`); disk check (about 2 GB per deploy on the 48 GB root); a backup snapshot of `/data/studio.sqlite` (the deploy-27 rollback Dockerfile and the backup tool, as for deploy-27).
2. **Deploy** 0.18.0 by the usual `ship.sh` path. Migration v14 creates one empty table; it rewrites nothing.
3. **Rehearsal checks** (section 9 below): `user_version` 14, `tools/list` has the two tools at 0.18.0, `/health` ok, the web console shows Episodes. Archive and unarchive one episode from the console; check the event log.
4. **Rollback:** from the main checkout (`~/Documents/Dev/audio-studio`, where the git-ignored `.tools/rollback` lives): `python3 .tools/rollback/rollback.py --dockerfile .tools/rollback/deploy-27.Dockerfile --schema 13`. 0.17.1 ignores the table (archived episodes look live, and spending on them is allowed again); nothing is lost; redeploying 0.18 keeps the rows.
5. **Apps:** installed 0.17.x apps keep working against 0.18 (they list archived episodes as usual; spending on one gets a 409 naming the unarchive step). The archive screens need a Mac and iPhone install of this build, which is a separate go.

---

# Draft (superseded where the agreed plan differs)

## 1. Data model and migration

- New table, migration **v14** (additive): `episode_archives(episode TEXT PRIMARY KEY, archived INTEGER NOT NULL, actor TEXT NOT NULL, label TEXT NOT NULL)`. A row means "archived now". Unarchive removes the row. Each change is also written to `events` (`episode_archived` / `episode_unarchived`) and `agent_activity` (with who did it), so the history stays.
- Not a tombstone. `episode_tombstones` keeps its meaning (deleted: hidden everywhere, refuses all work). Archive never touches it. An archived episode can still be deleted. A deleted episode can't be archived or unarchived (`episode_deleted`).
- Not in `episodes.data`. Several paths rewrite that JSON (`updateDraft`, `livePronunciations`), and an old build would drop the field on rollback.
- **Rollback:** an old build refuses a newer `user_version` ("Upgrade the service"). So rolling back to deploy-27 needs `rollback.py --dockerfile .tools/rollback/deploy-27.Dockerfile --schema 13`. Then 0.17.1 ignores the extra table: archived episodes look normal, and writes on them are allowed again. Nothing is lost. Deploying 0.18 again re-runs v14 (`CREATE TABLE IF NOT EXISTS`), which keeps the rows, so the archive comes back as it was. Work started on an archived episode during a rollback just finishes; the worker is never gated.
- **Backup:** the usual pre-deploy SQLite snapshot (`.tools/claude-pass/snapshot.sh`). Rollback images are deploy-27 (0.17.1) and then deploy-26.

## 2. Server rules

**Archive is organizational.** Nothing is deleted, moved, pruned or skipped by backups.
- The render cache (`renders.enforceBudget` / `sweepStale`, LRU by `accessed`) and the sync-audio upload GC stay as they are. They never read the archive.
- App-side `retention.ts` stays as it is too.
- Tests assert that these paths don't reference `episode_archives`.

**Reads stay allowed** on an archived episode:
- `get_episode`, `GET /v1/episodes/{id}`, takes, `GET /v1/audio/{take}`, sync versions and history, branches and downloads;
- agent activity and contexts, renders (`render_episode_mix`, `get_render`; read scope, no credits) and audio audits;
- `quote_episode` (read-only pricing; the reply says `archived: true` and names unarchive before generating);
- the listening hand-off and owner review-note delivery (`/feedback`, `/feedback/resolve`), so a device's outbox always drains.

**Writes are refused** with `409 episode_archived`. The message is: "“Title” is archived. Unarchive it first (the episode's Archived section in the app, the web console, or `unarchive_episode`), then try again. Nothing was changed." Refused writes:
- **Spending:** `generate`, `resume`, retake request, provider tasks and transcriptions whose source is the episode.
- **Content:** `updateDraft` / `prepare_episode` with `episodeId`, `adopt`, `set_episode_markup_overrides`.
- **Sync head moves:** device `publish`, `choose`, `apply`, `revert`, `dismiss`.
- **Agent edits:** `create_edit_proposal`, `propose_sync_edits`, `match_music_levels`, and agent `add_review_note`.

Two sync details:
- An idempotent replay of a request recorded before the archive still returns its original result. The archive check comes after the replay lookup, as DEV-42 did for retakes.
- `resolve` (fencing a lost request) and `retain` (store a branch without moving the head) stay allowed, so device edits can always be kept on the server.

**Never gated:** server-internal work. The worker finishing jobs, the internal generation publications, line checks and loudness measurement.

**Archiving with work in flight is refused** with `409 episode_busy`, as delete is. The refusal names the jobs and tasks, and nothing changes. It applies when the episode has:
- any job `queued`, `held`, `submitting`, `waiting`, `downloading` or `needs_review` (via `episode_takes`);
- or a provider task that isn't terminal.

Because of this:
- Archive never cancels or releases anything, and never strands held credits.
- An archived episode holds 0 credits, because new work can't start.
- The check and the insert run in one immediate transaction, and generate, resume and retake check the archive inside their own enqueue transactions. So there is no race.
- Pending agent proposals don't block archiving. They stay listed, and applying them is refused until unarchive.

**Idempotent:** archiving an archived episode returns `{archived: true, archivedAt: <original>, changed: false}`, and the same holds for unarchive.

## 3. Sync and compatibility

The archive state is server-owned, like delete. Apps read it from `/v1/library`. Each episode gains `archivedAt: number|null` and `archivedBy: string|null`, and the library gains `archiving: true` (the capability flag).

**Offline (new apps):**
- Archive/Unarchive is written to an outbox in `production.json` (`archiveIntents: [{episodeId, archived, basis}]`, where `basis` is the `archivedAt` the device last saw). The lists show it at once, marked "Waiting to sync".
- The outbox is flushed first on every library refresh. `POST /v1/episodes/{id}/archive|unarchive {ifArchivedAt: basis}`.
- **Conflict rule (compare-and-set, as `expectedRevision` does):**
  - If the server state already equals the wanted one, it's a success.
  - If the server's `archivedAt` differs from `basis` (another device changed it meanwhile), the server refuses with `409 archive_changed`. The device drops its intent and says "changed on another device; tap again to apply".
  - On a network error the intent stays.
  - On any other refusal (busy, deleted, old service) the intent is dropped and the reason is shown.

**New server, already installed apps (25f62ec / 0.17.0 / 0.17.1):**
- `/v1/library` still lists archived episodes, with the extra fields, which old apps ignore. Old apps show them in the main list, as today. Nothing breaks, nothing is hidden, and nothing is silently unarchived: only the explicit archive/unarchive routes and tools change the state, and old apps don't know them.
- If an old app tries a write on an archived episode, it gets the clear 409. Its edits stay on the device, and its autosync shows the refusal until the episode is unarchived. That noise is bounded to an episode opened on an old app.
- So an install is needed only to *see* the Archived sections and buttons in the apps. The web console works without one.

**New apps, old server:**
- No `archiving` flag in `/v1/library`, so the apps hide every archive control and show one list, as today.
- An outbox intent that meets a 404 is dropped with the message "Update the service to archive episodes".

**New app, archived episode open:**
- Autosync still pulls (read) but doesn't publish. Its status says "Archived: edits stay on this device until you unarchive".
- Produce and agent actions show the server's message.

## 4. Agent API (MCP 0.18.0)

**Reads:**
- `list_episodes`, `get_episode`, the `/v1/library` episodes and the stale-pronunciation and music-usage episode rows gain `archived: boolean`, `archivedAt: number|null` and `archivedBy`.
- `list_episodes` gains `archived: "include" | "exclude" | "only"`, **default `include`**. Pod Bot today expects every episode, and a silent exclusion would make archived episodes look deleted, which risks a re-creation. Each item carries the flag, so a caller can skip archived ones.

**Writes:**
- **New tools:** `archive_episode {episodeId, ifArchivedAt?}` and `unarchive_episode {episodeId, ifArchivedAt?}`.
- **Scope:** `propose`, plus the SEC-7 episode resource scope. They are idempotent, have `destructiveHint: false`, and return `{episodeId, archived, archivedAt, archivedBy, changed}`.
- **Direct, not a proposal:**
  - The change is reversible in one tap, deletes nothing, is labelled "Archived by <connection>" in the app's Archived section, and is logged in `get_agent_activity`.
  - Unlike `delete_episode`, it isn't limited to episodes the connection created, because organizing older episodes is the use case.
  - A connection with **Apply edits automatically off** gets `owner_confirmation_required`. Such a connection may not make hard-to-see changes without the owner, so the owner archives in the app instead.
- **Owner HTTP:** `POST /v1/episodes/{id}/archive` and `/unarchive`, body `{ifArchivedAt?: number|null}`.

## 5. UI

The Mac and the iPhone share one contract.
- **Mac and iPhone, Library › *show* page:**
  - The **Episodes** section leaves out archived episodes.
  - A new **Archived** section below **Drafts** lists them, with "Archived <date> · by <who>" or "Waiting to sync".
  - An episode row's long-press / right-click menu gains **Archive episode**, beside the existing Delete. An archived row's menu has **Unarchive episode** (and Delete).
  - The show's episode count leaves out archived episodes.
  - Library search still finds archived episodes, with the status "Archived".
- **Mac and iPhone, an open archived episode:**
  - The Produce section shows "This episode is archived" with an **Unarchive** button.
  - The autosync status explains why edits aren't shared.
- **Web console** (the service's own page): a new **Episodes** section lists the library's live episodes by show, each with **Archive**, and an **Archived** `<details>` section has **Unarchive**.

## 6. Tests (all mocked, no Fish, OpenAI or xAI)

**Service** (new `service/episode-archive.test.ts`):
- migration v14;
- archive and unarchive: idempotence, `ifArchivedAt` conflicts, deleted, busy (each job state and provider task), no reservation change;
- every refused write path and every allowed read path;
- the replay-before-archive path;
- `/v1/library` fields and the flag;
- MCP tools: scopes, SEC-7, autoApply off, the `list_episodes` filter and default;
- cleanup code untouched.

Snapshot and inventory updates in `mcp-registry` and `mcp-surface`.

**Studio:**
- unit tests for `navigationIndex` (sections, counts, overlay of pending intents);
- the outbox flush and conflict handling (fake HTTP);
- a contract test for the show page (Archived section, menu actions, hidden without `archiving`).

**Native:** Mac and iOS suites through `tools/native-test.sh all` (mocked fixtures), plus the full `tools/check.sh` with `EXACT` pointed at the main repo's `vendor/exact`.

## 7. Version

**0.18.0**: a new feature (two tools, a new list filter, new fields) and a schema bump. The change is additive and backwards compatible for agents, since the default listing is unchanged.

## 8. Risks

- **Old apps' autosync** retries against an archived episode they still have open. It's bounded and visible, and nothing is lost.
- **Gate coverage:** a write path missed by the gate. Mitigated by one `assertNotArchived` helper and a test per path, listed above.
- **Turn budget:** `navigationIndex` adds one Set lookup per item, so it stays O(n).
- **Rollback** needs `--schema 13`, as written above.
- **Pod Bot:** it may see archived episodes and try work on them. It gets a clear refusal naming `unarchive_episode`.

## 9. Rehearsal expectation (for the later deploy)

- `pragma user_version` = 14 in `/data/studio.sqlite`.
- `tools/list` includes `archive_episode` and `unarchive_episode`, with serverInfo version `0.18.0`.
- `/health` stays `{ok: true}`, unchanged.
