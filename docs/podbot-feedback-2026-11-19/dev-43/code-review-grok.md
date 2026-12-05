# DEV-43 code review (grok)

Reviewed `git diff 7c05fef..HEAD` (`9de5f38`) only. Uncommitted worktree edits were ignored.

**Verdict: three blocking findings.** Generate, resume, retake, and `TaskJournal.queue` refuse archived episodes before provider I/O and again inside an immediate enqueue transaction. Archive does not tombstone, prune, or change retention. The agent inventory matches the plan. These three paths still let an archive fail, or let an agent change an archived episode.

## Blocking

### 1. A held alternate retake cannot be archived, and Resume does not clear it

`service/episode-archive.ts:172`, `service/production.ts:1989`, `service/store.ts:234`

Archive loads every row in `episode_takes` and refuses if any job is `held`. A retake is a new take, not the line’s current job, until it is adopted. Fish’s dry-run quote can move that job to `held` (`applyFishQuote`). Resume requeues only `episode.lines` whose current job is `held`. Adopt accepts only a succeeded take. After the owner raises the cap and resumes, the alternate stays `held`, the line still looks succeeded, and archive still returns `episode_held`. The message’s other exit is Delete, which tombstones the episode. There is no cancel for an unsubmitted Fish retake.

**Failure:** a retake quotes over the cap. Archive stays refused after Resume, and the reservation stays counted. Delete is the only way out.

**Fix:** block only on the line’s current job. Report held alternates on `heldCredits`, and let the owner cancel an unsubmitted take and release it without a tombstone. Test a held retake that is not the selected job.

### 2. Agent sync writes land after an archive that happens during an await

`service/mcp/registry.ts:490`, `service/sync-api.ts:325`, `service/sync-api.ts:365`, `service/sync-api.ts:308`, `service/sync-api.ts:658`

`checkArchived` runs once, before the handler. `prepare_sync_episode` then awaits loudness and `registerFile`, and still publishes a generation, rebases onto the head, and backfills markers. `match_music_levels` awaits per-clip loudness and then `proposeEdits`, which moves the head when `autoApply` is on (the default, `service/sync-api.ts:519`). Spend paths re-check inside the enqueue transaction. These writes do not.

**Failure:** the owner archives a ready episode while an agent’s prepare or music-match call is in ffmpeg. The call still publishes a version and can move the head. The episode is archived and changed.

**Fix:** for a non-owner caller, re-check the archive in the same transaction as each version, marker, or head write after those awaits. Test by archiving during the await and asserting the head and version list are unchanged.

### 3. Replaying `prepare_episode` makes an agent the creator, then Delete tombstones the owner’s archive

`service/mcp/tools.ts:1188`, `service/mcp/tools.ts:1419`, `service/production.ts:563`, `service/production.ts:632`

The create form scopes to the show, so `checkArchived` does not see the episode. A matching `requestKey` returns the existing row (`production.prepare`). `get_episode` includes `requestKey` (`service/production.ts:1258`). The handler then `recordCreator` on every agent call. That is `INSERT OR IGNORE`, and an owner-created episode has no creator row, so the agent becomes the creator. `delete_episode` is `archived: 'allowed'` and lets that creator through.

**Failure:** an agent reads an owner-archived draft, calls `prepare_episode` again with the same key and script, then `delete_episode`. The episode is tombstoned. Archive did not stop it.

**Fix:** record the creator only in the transaction that inserts a new episode. A replay must not write. On replay, resolve the episode and apply the archive and scope checks to that id. Test that replaying an owner draft does not create a creator row and that `delete_episode` still returns `not_creator`.

## Should-fix

### 4. `heldCredits` adds Fish credits to provider micro-dollars

`service/episode-archive.ts:90`, `studio/navigation.ts:51`

`HELD_CREDITS_SQL` sums `jobs.reserved` (Fish credits) and `provider_tasks.reserved` (microUSD, `service/providers/capabilities.ts:47`). The app prints that sum as “credits held for review.”

**Failure:** an archived episode with a $0.05 unsettled provider task shows about 50,000 credits held.

**Fix:** keep `heldCredits` in Fish credits. Return provider holds in their own field and label. Test both ledgers on one episode.

### 5. `get_episode` does not return `heldCredits`

`service/production.ts:1275`, `service/mcp/tools.ts:1576`

The list, the library, and the archive reply include `heldCredits`. `episode()` adds only `archiveFields`. The agreed plan gives `get_episode` the same hold field.

**Failure:** an agent that reads one archived episode with a line in `needs_review` cannot see the hold the list shows.

**Fix:** add the same nullable Fish-credit field to the episode result and the tool schema. Assert it against `list_episodes` for the existing `needs_review` fixture.

### 6. Produce’s Unarchive joins every matching row

`studio/app.contract:1107`, `studio/navigation.ts:128`

The card uses every archived catalog row with the open project’s source. A linked draft under another show copy is a second row with the same `episode:` source (`navigation.ts:128`). The button joins both ids. `setEpisodeArchived` requires one UUID, so Unarchive fails.

**Failure:** copy the script into another local show, archive, open Produce. Unarchive does not run.

**Fix:** use the open project’s episode id once. Test a downloaded recording plus a linked draft on another show copy.

### 7. Saving a draft drops archive fields from the cache

`studio/sources-production.ts:319`

The prepare reply is stored as a new summary with no archive fields. A library refresh that started before Archive can also write the pre-archive list back (`studio/sources-production.ts:164`).

**Failure:** archive a draft, then replay prepare. The row returns to Episodes or Drafts until the next library read. Generate still 409s.

**Fix:** keep cached archive fields when the reply omits them, and do not let an older library response overwrite a newer archive. Test both.

## Nits

`service/episode-archive.ts:58` — the spend refusal leads with Library › Archived, which installed 0.17.x apps do not have. Lead with the web console or an updated app.

`service/mcp/registry.ts:499` — a missing resource index makes `checkArchived` return. The scope check above it fails closed. This one should too. The running server always passes an index.

## Covered

No tests for a held non-current take, an archive during `prepare_sync_episode` or `match_music_levels`, a prepare replay of an owner draft, or mixed Fish and provider holds. Device sync is not refused. `list_episodes` defaults to `include` and filters before `LIMIT`. v14 is additive and a newer `user_version` is still refused. The `archiving` flag hides controls on an old server. Console titles use `textContent`.
