# DEV-42 design review brief

You review the design in `docs/podbot-feedback-2026-11-19/dev-42/DESIGN.md` for Audio Studio (repo root: /Users/joshpa8c/Documents/Dev/audio-studio, branch `fish-api-toggle-2026-12-04`). It adds a Fish provider toggle (MCP vs HTTP API) and sends the show's pronunciation dictionary on the API path.

Read: DESIGN.md (spec summary + Fish doc facts + design), `fish-dictionary.md` beside it, `../dev-41/RESPONSE.md`, and the code it names: `service/worker.ts`, `service/fish-credits.ts`, `service/credit-plan.ts`, `service/production.ts` (saveShow, fishSendSnapshot/fishSendOf, generate, reuse plan), `service/takes.ts` (retake), `service/store.ts` (enqueue, reusableFish, settleFish, applyFishQuote), `service/providers/config.ts`, `service/provider-tasks.ts` (capabilities), `service/env.ts`, `studio/script.ts` (speechArguments, fishSendIssue), `studio/pronunciation-binding.ts` (fishPicks).

Rules: design review only. Do NOT edit any file except your own review file. No commits. No network calls to Fish, OpenAI, xAI, audio.j1philli.gg or Coolify; no secrets. You may run `bun test ./service/<file>.test.ts` to understand behaviour.

Focus: (1) money safety — any path that could charge twice, reserve without refusal, silently fall back to MCP, or retry an uncertain submission; (2) the MCP path staying byte-for-byte unchanged; (3) correctness of the Fish HTTP mapping (model header, body fields, response handling, error classes) vs the docs facts in DESIGN.md; (4) take-reuse/quote-cache identity across paths; (5) rollback to the live 0.16.1 build; (6) gaps vs the spec; (7) answers to the 5 open questions. Be concrete: file/function, problem, fix. Under ~1,000 words.

Write your review to `docs/podbot-feedback-2026-11-19/dev-42/design-review-<your name>.md` and reply with its path and your top findings.
