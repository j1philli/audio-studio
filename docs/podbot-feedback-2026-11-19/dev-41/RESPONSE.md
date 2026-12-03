# DEV-41: Fish pronunciation dictionaries, the design built

This compares three design reviews: [proposal-opus.md](proposal-opus.md), [proposal-gpt.md](proposal-gpt.md) and [proposal-gemini.md](proposal-gemini.md). The brief is in [brief.md](brief.md).

## Where the reviews agreed (built as proposed)
- **Fail closed.** If Fish's live `text_to_speech` schema lacks `pronunciation_dictionary`, refuse before anything is quoted, reserved or queued, with code `fish_dictionary_unsupported`. Never fall back to respellings silently.
- **Reference in the request arguments.** The `{id, version}` ref goes into the Fish arguments (`jobs.args`). Take reuse, cached quotes and the job record then follow it with no extra code.
- **No sync tool.** The service reaches Fish only through MCP. Fish's dictionary API is REST-only and has no documented way to read a version's rules. So the covered keys are pushed with the pin.
- **Exact-term coverage.** A pick is dropped only when its term equals a covered key, ignoring case. Its IPA or provider `instructions` reference goes with it. OpenAI and xAI lines keep every pick.
- **One setting per show.** Inline dictionaries are refused, and `pronunciation_dictionary` is reserved as a voice or take option.
- **Lint.** `name_unpicked` skips a covered name on Fish lines only. `hand_respelling` still blocks.

## Where they differed, and what was chosen
- **Storage.**
  - Gemini proposed a new table and migration 14. Opus and GPT proposed the show's JSON in `shows.data`.
  - **Chosen: `shows.data`, no migration.** A migration to 14 would make rolling back to deploy-23 refuse the database. It also keeps `save_show`'s omit-keeps / null-removes pattern.
  - The pin is read live at send time, like picks. Episodes keep no copy: `episodeShow` strips the pin from the show snapshot, and `Episode.fishSend` is refreshed with the picks by `livePronunciations`.
- **Latency.**
  - Opus and GPT said defer; Gemini said build it.
  - **Built: `fishLatency`.** It's small, the spec lists it, and it's sent only when set. A voice's own `latency` option wins over it.
- **Verification.**
  - Opus suggested a canary alias probe using two dry-run quotes.
  - **Not built.** It depends on whether Fish dry runs count alias rules, which is unknown. Each take reports `verified: false` instead.
- **Every line or only covered lines.**
  - The spec says every Fish quote, line and retake. **Built that way.**
  - Consequence: a version bump ends take reuse for every line of the show.

## What shipped (MCP 0.16.0, DB schema unchanged at 13)
- **Setting it.** `save_show` takes `fishDictionary {id, version, covered[], label?}` and `fishLatency` (`low|normal|balanced`). Omit either to keep it; `null` removes it.
  - `version` must match `^[A-Za-z0-9_-]{1,128}$`. `latest` and `V1`-style display numbers are refused.
  - `covered` holds at most 5,000 keys of 1–256 characters, each unique ignoring case.
  - When the Fish schema is already known and lacks the field, `save_show` refuses.
- **Sending.** `speechArguments` (`studio/script.ts`) adds `pronunciation_dictionary: [{id, version}]` and `latency`, and sends covered names as written via `fishPicks` (`studio/pronunciation-binding.ts`).
  - `fishSendIssue` refuses `quote_episode`, `generate_episode` and `request_line_retake` up front.
- **Reporting.**
  - Per line: `get_episode lines[].fishDictionary`.
  - Per take: `list_line_takes takes[].fishDictionary`.
  - Both read `{id, version, verified: false}` from `jobs.args.pronunciation_dictionary`, or show `null`.
  - The episode as a whole: `fishDictionary {id, version, label, covered: <count>}` and `fishLatency`.
  - `appliedPronunciations` shows method `dictionary` for covered names.
- **Staleness.** `list_stale_pronunciations` flags respellings of a covered name in sent text, the current pick included. A new `where: "dictionary"` marks a take that says a covered name but was sent with another version or none.
- **Tests.** `service/fish-dictionary.test.ts`, with Fish mocked. The full check is green.

## Before the MTG Lore dictionary is attached
1. Check that Fish's MCP `text_to_speech` exposes `pronunciation_dictionary`, using `get_provider_capabilities` with provider `fish` (free; no generation). `fish_generation_schema` is an owner-only legacy tool that agents don't see. If it doesn't, the service refuses every Fish request while a dictionary is set. Clear it with `save_show {fishDictionary: null}`.
2. The docs don't say which Fish models honour dictionaries, so confirm by ear on the model the show uses (drama-3 or s2.1-pro). That costs credits, so it needs Josh's OK.

## Follow-up, Dec 3 after deploy-24 (deploy-25, MCP 0.16.1)

Pod Bot found that Fish's MCP `text_to_speech` takes only `text`, `voice_id`, `language`, `model` and `dry_run`, with `additionalProperties: false`. So `save_show` refuses a dictionary with `fish_dictionary_unsupported`. Fish's HTTP API (`POST https://api.fish.audio/v1/tts`) does take `pronunciation_dictionary`.

- **How the service calls Fish.** Only through Fish's MCP server (`https://api.fish.audio/mcp`), with OAuth tokens sealed in the database (`service/fish.ts`). Nothing in the service calls Fish's HTTP API: not speech, voices, balance or quotes.
- **Credentials.** There's no Fish API key anywhere. The environment (`service/env.ts`) holds only `AUDIO_STUDIO_OPENAI_KEY`, `AUDIO_STUDIO_XAI_KEY` and `AUDIO_STUDIO_CREDENTIAL_KEY`, and the provider key store (`service/providers/config.ts`) handles only OpenAI and xAI. Sending dictionaries over HTTP therefore needs a new credential, which Josh has to decide on (see below). It wasn't built.
- **Fixes shipped.**
  - The refusal messages and the `save_show` description now name `get_provider_capabilities` (provider `fish`) as the way to see the live schema.
  - `list_stale_pronunciations` takes `where` (for example `["dictionary"]`) and limits items, `retakeSet` and `unusedTakes` to those kinds.
