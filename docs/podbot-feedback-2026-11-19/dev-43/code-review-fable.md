# DEV-43 code review (Fable)

Reviewed `git diff 7c05fef..HEAD` on `episode-archive-2026-12-05` (HEAD 9de5f38), Dec 5 2026.

**Verdict: no blocking findings.** Four should-fix items and some nits. None of them is a money path.

Ran `bun test ./service/episode-archive.test.ts ./service/console-archive.test.ts` (12 pass) and
`./studio/tests/episode-archive.test.ts` (6 pass). No native build, no network.

## What I checked and found sound

- **Spend gate.** Every caller of `store.enqueue`, `ProviderJobs.enqueue` and `TaskJournal.queue` that is tied to an
  episode is gated: `generate` (early and in the now-immediate transaction), `resume`, both retake transactions, and
  `TaskJournal.queue`, which covers provider tasks, "again", transcription queue and retry, and dollar-provider lines.
  The early checks sit before `livePronunciations` and the Fish schema await. Exact replays answer before the check.
  `TrialJobs.queue` is not tied to an episode. Line checks use the local recognizer and spend nothing.
- **Archive against work in flight.** Archive checks and inserts in one immediate transaction. Running and held jobs
  and queued or submitting tasks refuse it, so no reservation is stranded behind the gate.
- **Agent gate.** All 29 propose/generate tools are classified and the classes match the plan. `checkArchived` runs
  after the SEC-7 check. `episodeOf` resolves context, version, task and job targets. An agent cannot unarchive an
  owner's archive.
- **Nothing lost.** Tombstones, the render LRU, sync GC and `retention.ts` are untouched. Delete still works on an
  archived episode.
- **Migration and rollback.** v14 is one `CREATE TABLE IF NOT EXISTS`. The 13 → 14 re-run keeps rows (tested).
- **Old apps and old servers.** Device sync is not gated. `/v1/library` only adds fields. A refresh without `archiving`
  clears the flag. An old server's `Not found` maps to the update message.
- **`list_episodes`.** The filter is in SQL before `LIMIT`; the SEC-7 path finds the cursor before filtering.

## Should-fix

1. **Test gap: most refused tools are never called on an archived episode.** `service/episode-archive.test.ts:350`
   - The test calls `generate_episode`, `prepare_episode`, `prepare_sync_episode`, `resume_episode` and
     `set_episode_markup_overrides`. The other eight refused tools rest on the snapshot of their class alone.
   - Nothing tests `archivedTarget` for a `{context}`, `{version}` or `{task}` target.
   - Failure: a later change to `episodeOf` or to one tool's `scope` lets `propose_sync_edits` (version),
     `create_edit_proposal` (context) or `request_provider_task_again` (task) through for agents, and no test fails.
   - Fix: one table-driven test that calls every tool the snapshot marks `refused` as an agent and expects
     `episode_archived`.

2. **The owner cannot make an agent's archive their own.** `service/episode-archive.ts:167`
   - Archiving an already archived episode returns early, so the row keeps the agent's `actor`.
   - Failure: Pod Bot archives an episode. Josh agrees it should stay archived. Any agent in scope can still call
     `unarchive_episode` and then generate, because the `owner_archived` rule at `:211` never applies.
   - Fix: when the owner archives a row an agent made, set `actor` and `label` to the owner and log it. Offer it in
     the console's Archived list ("Keep archived").

3. **`get_episode` has no `heldCredits`.** `service/mcp/tools.ts:1556`, `service/production.ts:1275`
   - Plan decision 6 says `get_episode` gains the same four fields as the list items. Only three are there.
   - Failure: an agent reading one archived episode with lines awaiting review cannot see the hold without listing.
   - Fix: add `heldCredits` (null unless archived) to `Production.episode` and the output schema.

4. **A cloud draft with a local copy cannot be archived in the apps.** `studio/app.contract:581`
   - `Archive episode` is only in `episode-row-menu`. A cloud episode still in `draft` that has a bound local draft
     becomes `kind: "draft"` (`studio/navigation.ts:124`) and gets `draft-row-menu`, which has no Archive.
   - Failure: Josh wants an abandoned script out of the way. Long press offers only Delete. The web console works.
   - Fix: add Archive to `draft-row-menu` when `item.episodeId != ""` and `navigation.archiving`.

## Nits

- `service/production.ts:1836`: the early check comes before the "nothing left to queue" return at `:1847`. A repeated
  `generate` on a finished, archived episode now gets 409 where it used to return the episode. Retake replays are
  handled the other way round. Move the check after the no-op return, or accept it.
- `service/mcp/registry.ts:498`: the gate runs before a tool's own `requestKey` replay. An agent that lost a retake
  reply and retries after an archive gets `episode_archived`, not its take. `list_line_takes` still shows it.
- `service/mcp/registry.ts:499`: with no `resources` the gate is silently off. Throw in the constructor when a tool is
  `refused` and there is no index.
- `service/mcp/registry.ts:491`: the check is not repeated inside handlers that await (`match_music_levels` measures
  loudness). An owner archive that lands mid-call does not stop that one agent edit. No money is involved.
- `service/episode-archive.ts:90`, `service/production.ts:1760`: the held-credits subquery runs `json_extract` over
  all of `provider_tasks` for each archived episode, on every `/v1/library`. Fine now; add an expression index if the
  archive grows.
- `studio/members-cleanup.contract:10`: one `episodeArchiveError` shows on the show page, the Archived list and
  Produce, and stays until the next archive call. A failure in one place appears later in another.
- `studio/library-ui.contract:22`: `status.startsWith("Archived")` keys behaviour on display text. Pass a flag.
- `studio/sources-production.ts:257`: the old-service test matches message text. It works for today's messages
  (`Not found` against `Episode not found.`); the error's HTTP status would be firmer.
- `studio/sources-production.ts:253`: a library refresh already in flight can land after the archive and show the
  episode as live until the next refresh.
- `studio/navigation.ts:208`: a draft copy kept under another show counts as a second archived item, so the app's
  count can differ from the console's.
- `service/episode-archive.ts:58`: the refusal names the app's Archived list first. On 0.17.x apps that list does not
  exist; the plan wanted "web console or an updated app".
- `service/console.html:27`: `status()` now awaits `/v1/library`, so a library failure fails "Refresh jobs".
- No test archives an episode and then deletes it, or deletes its show.
