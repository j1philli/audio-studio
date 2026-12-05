# DEV-43: archive episodes (plan)

**Status:** draft for plan review, Dec 5 2026. Branch `episode-archive-2026-12-05` from `main` 7c05fef (live: MCP 0.17.1, deploy-27, schema 13).
**Approval:** Josh via Pod Bot, Dec 5 12:20 PM America/Edmonton: "give audio studio the ability to archive episodes in the apps. Just a way to organize episodes that don't need to be front and center but we want the server to retain as an archive". Planning and building on a branch only. No deploy, merge or install.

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
