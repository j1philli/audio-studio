# DEV-43 code review brief

Review the built diff of DEV-43 (archive episodes) in Audio Studio. The code is in the worktree
`/Users/joshpa8c/.t3/worktrees/audio-studio/episode-archive-2026-12-75f38c9c1310eade`, branch `episode-archive-2026-12-05`.
Review `git diff 7c05fef..HEAD` (run git inside that worktree). `7c05fef` is `main`, live as MCP 0.17.1, schema 13.

DEV-43 lets the owner (and scoped agents) archive an episode: it leaves the apps' main lists for an Archived list, and the
server keeps everything. Archive is organizational only: nothing is deleted, pruned or excluded from cleanup, and it is not
the tombstone. While archived, nothing new may spend or start provider work (owner included), and agents may not change the
episode; the owner's own edits and device sync stay allowed.

The agreed plan and the "As built" section (which wins where they differ) are in
`docs/podbot-feedback-2026-11-19/dev-43/PLAN.md`. Read that first.

Key files:
- **Service:** `service/episode-archive.ts` (new), `service/migrations.ts` (v14), `service/production.ts` (`generate`, `resume`,
  `assertMayStart`, `episode`, `list`), `service/takes.ts` (retake), `service/providers/journal.ts` (`queue`),
  `service/mcp/registry.ts` (`archived` rule, `checkArchived`), `service/resource-scope.ts` (`archivedTarget`),
  `service/mcp/tools.ts` (archive tools, `list_episodes` filter, archive fields), `service/mcp/creative-api.ts`,
  `service/mcp/sync-api.ts` (rules), `service/http/owner-routes.ts`, `service/stale-pronunciations.ts`,
  `service/console.html`.
- **App (Mac and iPhone share it):** `studio/app.contract` (show route, new `archived` route, episode row menu, Produce card),
  `studio/members-cleanup.contract`, `studio/library-ui.contract`, `studio/navigation.ts`, `studio/sources-production.ts`
  (`setEpisodeArchived`), `studio/app-service.ts`, `studio/shapes.contract`, `studio/policy.contract`.
- **Tests:** `service/episode-archive.test.ts`, `service/console-archive.test.ts`, `studio/tests/episode-archive.test.ts`,
  and the updated snapshots in `service/__snapshots__/`.

Rules:
- Code review only. Do NOT edit any file except your own review file. No commits, no pushes, no git config changes.
- No network calls to Fish, OpenAI, xAI, audio.j1philli.gg or Coolify. No live database. No secrets: never read or print a
  real key, `.env` file or server secret.
- Do not run native app builds or installs. You may run `.tools/bun/bun-darwin-aarch64/bun test ./service/<file>.test.ts`
  (the `./` is required) from the worktree root. Every provider call in tests is a fake.

Focus, in order:
1. **Money safety.** Any path that starts paid or provider work on an archived episode (owner or agent), a race between
   archive and an enqueue that slips through, held credits stranded by archiving, or a check placed after a write or a
   network call.
2. **Agent gate and SEC-7.** Any propose/generate tool that changes an archived episode for an agent and is not refused, a
   wrong `allowed`/`none` classification, a scope bypass, or an agent able to undo an owner's archive.
3. **Nothing lost.** Any path where archive deletes, prunes, hides from cleanup or changes retention, or where archive and
   delete (tombstones) interact badly.
4. **Sync and old apps.** Installed 0.17.x apps against this server (autosync loops, refusals), and new apps against an old
   server (no `archiving` flag).
5. **Migration and rollback** (v14 additive, 0.17.1 refusing schema 14, the rollback command in PLAN.md).
6. **The app UI.** Contract correctness; archived episodes hidden from Episodes and Drafts and shown in Archived; matching by
   episode id for downloaded copies, the current episode and linked drafts; the Produce card; counts; old services.
7. **API shape.** `list_episodes` filter (default `include`, paging and cursors with the filter), the tools' output, and
   errors that name the unarchive step.
8. **Test gaps.**

Tag each finding **blocking**, **should-fix** or **nit**, with file:line, the problem, a concrete failure scenario, and a fix.
Keep the review under about 1,000 words.

Write your review to `docs/podbot-feedback-2026-11-19/dev-43/code-review-<your name>.md` (lowercase name), then reply with its
path and your top findings.
