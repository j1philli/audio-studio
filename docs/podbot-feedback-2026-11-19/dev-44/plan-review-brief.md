# DEV-44 plan review brief

You are reviewing `docs/podbot-feedback-2026-11-19/dev-44/PLAN.md` for Audio Studio.

- **Repo root:** `/Users/joshpa8c/.t3/worktrees/audio-studio/one-live-episode-2026-1-d939d870eee6f70f`, a git worktree on branch `one-live-episode-2026-12-06`.
- **Josh's ask:** "If you edit something in audio studio it should just be what the file is now. No version this version that. One like anyone can edit with history of the changes."
- **What the plan does:** it replaces "published head plus side branches" with one live version per episode. Every write (apps, agents over MCP, take adoption, restore and revert) moves live through one server `commit`. When the same item conflicts, the last arrival wins, and full history allows revert and restore.

**Read** PLAN.md and the code it names:
- `service/sync.ts`: `CloudVersions.publish`, `choose` and `moveHead`.
- `service/sync-api.ts`:
  - `publish`, `followMarkers`, `backfillMarkers`;
  - `prepare` (line 297; note line 305), `prepareGeneration`;
  - `proposeEdits`;
  - the routes around line 800;
  - the MCP tools at the end.
- `service/sync-edits.ts`: `propose`, `applyOne`, `assess`, `rebasedOnHead` and `revert`.
- `service/takes.ts`: `adopt`, around line 695.
- `service/renders.ts`: around line 395, the render source.
- `service/migrations.ts`, and `service/agent-tokens.ts` (autoApply).
- `studio/sync-merge.ts`, `studio/sync-rebase.ts`.
- The installed apps' client:
  - `studio/sync-auto.ts`: `syncOnce`, `settlePending`, `fastForward`;
  - `studio/sync-client.ts`: `publishOnce`, about line 554, and `refreshSync`;
  - `studio/sources-takes.ts`: `adoptLocalTake` and `publishTake`.
- The Versions screen in `studio/app.contract`, around line 1806.
- `docs/STATE-ARCHITECTURE.md`, and the previous design `docs/implementation-reviews/agent-edits/resolution.md`.

**Rules:**
- Plan review only. Do NOT edit any file except your own review file. No commits.
- No network calls to Fish, OpenAI, xAI, audio.j1philli.gg or Coolify.
- No secrets: never read or print keys or `.env` files.
- You may run `bun test ./service/<file>.test.ts` (the `./` matters) to check behaviour.

**Focus:**
1. **Completeness of "every write lands on live".** Find any path that still creates a non-live version, or that changes what the apps play without moving live. Also find any place the plan would move live when it shouldn't.
2. **Old-app compatibility** (installed 0.18.0 Mac and iPhone against the new server). Is the `published: true` with `head` = merged reply really safe through `publishOnce`, `cacheOwnPublication`, `syncOnce` and `fastForward`? Look for loops, a false "shared", lost local edits, and notes or review handling. Also: `/adopt` with the per-line guard, and new apps with the old server.
3. **Conflict policy.** Is last-arrival-wins per item sound with `mergeTimeline`'s choices (`remote`), including ripple and timing, markers and anchors, and an offline device? Is the first-join exception right?
4. **`audioRevision` decision and take adoption as a live edit.** Is `rebaseGeneration` the right tool for one line? Look for a double ripple when an app adopts and then publishes.
5. **Migration and rollback.** v15, aside versions, legacy waiting edits, `--schema 14` rollback. Is anything lost or rewritten?
6. **MCP surface** for Pod Bot: `restore_episode_version`, the deprecations, agents reverting and restoring, and the archive gate.
7. **Missing tests, risks, and anything over-built** (for example, is `episode_live_log` needed, or can history be derived?). Also check the slice 1 / slice 2 split.

Be concrete: give the file or function, the problem and the fix. Tag each finding **blocking**, **should-fix** or **nit**. Keep the review under about 900 words.

Write your review to `docs/podbot-feedback-2026-11-19/dev-44/plan-review-<your name>.md`, then reply with its path and your top findings.
