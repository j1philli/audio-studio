# DEV-42 code review brief

Review the built diff of DEV-42 in Audio Studio. The repo root is /Users/joshpa8c/Documents/Dev/audio-studio, and the branch is `fish-api-toggle-2026-12-04`; review the commits after `main`. DEV-42 adds:
- a Fish provider toggle (MCP connection vs Fish's HTTP API `POST /v1/tts`);
- the show's pronunciation dictionary sent on the API path;
- an owner-only, write-only Fish API key in Settings (sealed with the credential key; a saved key wins over env `AUDIO_STUDIO_FISH_API_KEY`);
- a global path picker in the app's Settings.

The diff to review: `git diff main...fish-api-toggle-2026-12-04`. The design as built, including the decisions that override the original draft, is the "As built" section of `docs/podbot-feedback-2026-11-19/dev-42/DESIGN.md`.

Key files:
- **Service:** `service/fish-api.ts` (new), `service/worker.ts` (`runApi`, `failReleased`, `review`, `repairRetainedDownload`), `service/production.ts` (`saveShow`, `fishProviderOf`, `fishSpeech`, `assertFishPathReady`, `generate`, `episode`), `service/takes.ts` (retake, list), `service/credit-plan.ts`, `service/providers/config.ts` (key sealing, `fishApiKey()`, status), `service/provider-tasks.ts` (capabilities), `service/server.ts`, `service/env.ts`, `service/mcp/tools.ts`.
- **App:** `studio/app.contract` (Settings › Providers › Fish › "HTTP API" card), `studio/members-settings.contract`, `studio/sources-provider.ts`, `studio/provider-settings.ts`, `studio/shapes.contract`.
- **Tests:** `service/fish-api.test.ts` (new), `service/fish-settings.test.ts`, `studio/tests/provider-settings.test.ts`, `service/r4a-mix.test.ts` (a timeout-only change).

Rules:
- Code review only. Do NOT edit any file except your own review file. No commits.
- No network calls to Fish, OpenAI, xAI, audio.j1philli.gg or Coolify. No secrets: never read or print a real key or `.env` file.
- You may run `bun test ./service/<file>.test.ts` (with the `./`) to check behaviour. Every Fish and HTTP call in tests is a fake.

Focus, in order:
1. **Money safety.** Any path that could charge twice, POST an uncertain request again, reserve without a refusal, settle wrongly (or not in the same transaction as the status), fall back from API to MCP, or leave a reservation stuck when it should be released.
2. **Secret handling.** Any way the key could be logged, returned, stored unsealed, put in a receipt or error, or set by a non-owner.
3. **The MCP path unchanged.** The MCP arguments, the dry runs, and the existing test expectations (`fish-settings.test.ts` changed deliberately; the review should say whether that change is right).
4. **Correctness of the HTTP mapping and the worker state machine** against the "As built" table.
5. **The app UI.** Contract correctness, and an old service (no `fishProvider` field) hiding the card. Does the limit card's Save leave the key and path alone? Is the key field cleared?
6. **Rollback to 0.16.1** and the rollback gate in DESIGN.md.
7. **Test gaps.**

Be concrete: give file:line, the problem, a failure scenario, and a fix. Say which items are real bugs and which are nits. Keep the review under about 1,000 words.

Write your review to `docs/podbot-feedback-2026-11-19/dev-42/code-review-<your name>.md`, then reply with its path and your top findings.
