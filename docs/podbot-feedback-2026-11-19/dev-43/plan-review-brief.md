# DEV-43 plan review brief

You are reviewing the plan in `docs/podbot-feedback-2026-11-19/dev-43/PLAN.md` for Audio Studio. The repo root is `/Users/joshpa8c/.t3/worktrees/audio-studio/episode-archive-2026-12-75f38c9c1310eade`, a git worktree on branch `episode-archive-2026-12-05`. The plan adds episode archiving:
- an `archivedAt` state;
- archived episodes hidden from the main lists and shown in an Archived section (web console, Mac, iPhone);
- writes refused while archived;
- MCP tools `archive_episode` and `unarchive_episode`.

The spec is in PLAN.md's header and in the points below. Josh's team proposes blocking writes until unarchive. They also asked for a considered decision on read-only quoting, on in-flight jobs and held credits, on the default of the agent list filter, and on whether agents archive directly or propose.

**Read** PLAN.md and the code it names:
- `service/production.ts`: `deleteEpisode`, `stored`, `list`, `episode`, `generate`, `resume`, `updateDraft`, and `livePronunciations`.
- `service/takes.ts`: request and adopt.
- `service/sync.ts`: publish, choose and resolve.
- `service/sync-api.ts`: the routes, around line 780.
- `service/sync-edits.ts`, `service/agents.ts`, `service/review-notes.ts`, `service/provider-tasks.ts`, `service/transcription-groups.ts`.
- `service/migrations.ts`: `migrate` refuses a newer `user_version`.
- `service/http/owner-routes.ts`: `/v1/library`, around line 282.
- `service/mcp/tools.ts`: `list_episodes`, `delete_episode`, and the access scopes `read`, `propose` and `generate`.
- `service/resource-scope.ts`.
- `service/renders.ts`: `enforceBudget` and `sweepStale`.
- On the app side, in `studio/`:
  - `navigation.ts`: `navigationIndex`;
  - `sources-production.ts`: `refreshProduction` and `deleteCloudEpisode`;
  - `members-cleanup.contract`;
  - `app.contract`, lines 500–580: the show page;
  - `sync-auto.ts`: `syncOnce` and `settlePending`.
- `service/console.html`, the web console.

**Rules:**
- Plan review only. Do NOT edit any file except your own review file. No commits.
- No network calls to Fish, OpenAI, xAI, audio.j1philli.gg or Coolify.
- No secrets: never read or print keys or `.env` files.
- You may run `bun test ./service/<file>.test.ts` (the `./` matters) to check behaviour.

**Focus:**
1. **Gaps in the write gate.** Find any write path on an episode that the plan misses. Also find any read the plan would wrongly block.
2. **Money safety.** Held credits, in-flight jobs, and the race between archive and enqueue.
3. **Sync and compatibility.** Check the plan against new server + installed 0.17.x apps, new apps + old server, offline archive intents and conflict handling, and the old-app autosync loop against a refused publish (`settlePending` → `resolveSync` retiring keys). Is blocking device publishes right, or should publishes be allowed?
4. **Migration and rollback.** Check v14 and the rollback with `--schema 13`. Would an unversioned table be better?
5. **Agent API.** The `list_episodes` default (include), the scope (`propose`), archiving directly vs proposing, and the refusal when autoApply is off.
6. **UI placement.**
7. **Missing tests, and anything over-built.**

Be concrete: give the file or function, the problem and the fix. Tag each finding **blocking**, **should-fix** or **nit**. Keep the review under about 900 words.

Write your review to `docs/podbot-feedback-2026-11-19/dev-43/plan-review-<your name>.md`, then reply with its path and your top findings.
