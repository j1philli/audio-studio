# Round 4, lane C: credits and generation

Responds to tool gaps 1, 2 and 4 and to item 12 in `audio-studio-jace3-run-2026-11-20.md`.
Every test uses Fish fixtures. Nothing called Fish, OpenAI or xAI, and nothing was deployed.
Schema: **migration v10** (`fish_quotes`, `job_holds`, `fish_limit_changes`).

## Gap 1: free whole-episode credit quote (shipped)

- **New tool `quote_episode {episodeId, lines?: {from, to}, reuseTakes?, refresh?}`** (read scope).
  - It takes Fish's free `dry_run` quote for each Fish line that hasn't been generated yet. The arguments are exactly what `generate_episode` will send.
  - Quotes are cached for 24 h by the SHA-256 of those arguments. `refresh: true` asks Fish again.
  - Lines that will reuse an identical take cost 0 and are not quoted.
  - A failed quote falls back to the expected charge (`source: "estimate"`, with an `error`).
  - It returns `total`, `reserved`, and per line `{id, speaker, bytes, credits, source: dry_run|cached|estimate|reused|not_fish}`. It also returns `reuse {lines, savedCredits}`, `available`, `creditLimit`, `showCreditLimit`, `fits`, `shortBy` and `fitsThrough`.
  - Example for Jace 3 at 23,712 available: `{total: 24952, reserved: 24952, fits: false, shortBy: 1240, fitsThrough: "70", reuse: {lines: 0, savedCredits: 0}}`. `fitsThrough` is illustrative; it is the last line, in order, that the credits reach.
- `generate_episode` now **reserves a fresh cached quote** instead of the offline estimate (`quoted` is set too). The worker still re-quotes before it submits a line, so reservation safety is unchanged.
- **Honest estimate.** `prepare_episode` and `get_episode` now return:
  - `estimate`: the expected charge. It uses settled charges, else cached quotes, else bytes × `creditsPerByte`.
  - `estimateBasis {creditsPerByte, source: history|default, settledJobs, quotedLines}`. `creditsPerByte` comes from the newest 300 settled, non-reused, non-PVC Fish jobs. It needs at least 2,000 bytes, else 1.0, and is clamped to 0.5–2.
  - `reserved`: still the cap-safe amount (bytes, +16 per line). For lines not yet queued, a cached quote replaces the estimate.
  - Jace 3 before quoting: `estimate: 24952` and `reserved: 26136`.

## Gap 2: generation capped to credits, partial runs, explicit holds (shipped)

- **Up-front refusal.** If the lines to generate need more than remains, `generate_episode` queues nothing and fails with 409 `insufficient_credits {needed, available, shortBy, creditLimit, showCreditLimit}`. Example: `{needed: 26136, available: 23712, shortBy: 2424}`.
- **Partial runs** (MCP and the owner `POST /v1/episodes/{id}/generate`):
  - `lines: {from, to}`: 1-based and inclusive. The whole range must fit.
  - `maxCredits`: queues lines in order while their reservations fit `min(maxCredits, available)`, stopping at the first line that doesn't.
  - Once its queued lines finish, the episode's status is **`partial`**, both in `get_episode` and in `list_episodes`. `ungenerated {lines, reserved, estimate}` lists the rest.
  - Calling `generate_episode` again (optionally with a range) continues. A line is never queued twice, and repeating a call is a no-op. A range with no lines in the script fails with `no_lines`.
  - Each partial run records the `generation_partial` activity.
- **Explicit holds.** A held line now has `heldReason: "credits" | "line_review"` in `get_episode`. A line is held for credits when Fish's quote is above its reservation and the limit can't cover the difference.
  - The episode gets `heldForCredits {lines, needed, available, message}`. `needed` is the extra credits beyond what's already reserved.
  - `get_agent_activity` records `line_held_for_credits {line, job, quoted, reserved, needed, available}`, and `job_holds` stores the reason.
  - `resume_episode` continues the held lines as before.
- **Render decision: refuse, don't fill with silence.**
  - `render_episode_mix`, and generated-audio contexts such as `create_episode_context`, refuse a `partial` episode, or one with lines held for credits.
  - The refusal is 409 `episode_incomplete {missingLines, heldForCredits}`, and the message names the lines.

## Gap 4: prepare can update an existing draft (shipped)

- **`prepare_episode {episodeId, expectedRevision, …fields to change}`** updates the draft in place and bumps its revision.
  - Omitted fields keep their value. `null` clears `adBreakGap`, `cues`, `duck` or `musicLevel`.
  - The cast, wrapper and pronunciations are snapshotted again.
  - Example: `{episodeId, expectedRevision: 1, pause: 0.75}` → revision 2.
- **Refusals**:
  - Once any line has been queued: 409 `episode_not_draft`.
  - A stale revision: 409 `conflict`.
  - A different `requestKey` (`request_key_mismatch`) or a different `showId` (`show_mismatch`).
- **Idempotency:**
  - Repeating an update that already applied (same content, `expectedRevision` one behind) returns the episode.
  - The draft keeps its original `requestKey`. Replaying the original create with its old content now gets 409 `draft_updated {episodeId, revision}`, not a duplicate.
- **Owner HTTP:** `POST /v1/episodes/{id}/draft` takes the same body without `episodeId`.

## Item 12: when the limit last changed, and who changed it (shipped)

- `get_fish_credits`, its `show` block, `GET/POST /v1/providers` (Fish entry) and `/v1/shows/{id}/fish-limit` now return `limitChangedAt` (epoch ms) and `limitChangedBy`.
  - `limitChangedBy` is the owner's paired device name when known, else `"Owner"`. Both are null if the limit never changed.
  - Only an actual change of value is recorded, so re-saving the same limit doesn't count.
  - Limits changed before v10 fall back to the provider-settings log, with `by: "Owner"`.
  - Example: `{limit: 55000, limitChangedAt: 1763680000000, limitChangedBy: "Josh’s Mac"}`.
- **App:** the Fish page's Spending limit footer now starts with "Changed 5 minutes ago on Josh’s Mac." when there is a change (`ProviderStatus.limitChanged`).

## Deferred

- The worker still takes its own dry run before each submission and doesn't read the quote cache. This keeps the quote exact at submit time, at the cost of one more free call per line.
- `list_episodes.reserved` stays the plan's offline estimate. It is not adjusted for cached quotes.

## Tests

- `service/credit-plan.test.ts` (11 tests) covers:
  - estimate vs reserved, and history calibration
  - quotes, the cache, refresh, line ranges and reuse savings
  - no-fit, `fitsThrough` and the no-dry_run fallback
  - `insufficient_credits`, and a quote making the episode fit
  - `lines` and `maxCredits` partial runs and their continuation
  - credit holds with their activity event, and resume
  - draft updates and their refusals
  - the MCP tools end to end, including `episode_incomplete` on render
  - `limitChangedAt` and `limitChangedBy` via a paired device, the master token and a show limit, and the legacy fallback
- Updated:
  - `migrations.test.ts` (v10)
  - `fish-settings.test.ts` (new fields)
  - `resource-scope.test.ts` (`quote_episode` scope)
  - `studio/tests/provider-settings.test.ts`
  - the MCP registry snapshot
- macOS: `tools/fish-settings.test.contract.in` checks the footer before and after a save (run with `bun tools/native_fish_settings_fixture.ts macos`).
