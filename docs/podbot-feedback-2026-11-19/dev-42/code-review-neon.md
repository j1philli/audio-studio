# DEV-42 code review — Neon

Target: `git diff main...fish-api-toggle-2026-12-04` (commit `386ca89`) against `DESIGN.md` ("As built"). Verified by reading the diff/context and running `bun test` on `fish-api`, `fish-settings`, `provider-settings`, `mcp-registry`, `fish-credits`, `credit-plan`, `recovery`, `fish-dictionary`, `fish-model`, and `fish` (all pass).

## Real bugs

### 1. Non-ASCII Fish API key leaks `Bearer <key>` into receipts and `jobs.error`, and strands the reservation (Secret handling + Money safety)
- **Where:** `service/fish-api.ts:129-134`, `service/worker.ts:242-252`
- **Problem:** `fishApiKey` rejects only `[\u0000- \u007f]`, allowing any character `>= \u0080` (e.g., copy-pasted zero-width space `\u200b`, NBSP `\u00a0`, smart quotes, or em-dash). In `Worker.runApi`, status changes to `submitting` *before* `this.fishApi.speak(args, key)`. When Bun builds `Headers` with a char `> \u00ff`, it throws synchronously before opening a socket:
  `TypeError: Header '14' has invalid value: 'Bearer <actual key>'`
  `runApi` catches it and writes `String(error)` unredacted into `<id>.receipt-*.json`, `settings` (`job.provider-receipt:<id>`), and `jobs.error` (surfaced to agents via `get_episode`/`list_line_takes`), while marking the job `needs_review` with its reservation held and sibling lines `held`. Even `log.redact()` would miss the suffix after a non-ASCII character.
- **Fix:** Restrict `fishApiKey` to printable ASCII (`/^[!-~]+$/`, i.e. `0x21`–`0x7e`). Also scrub `key` (and `Bearer \S+`) from any error/response text before writing receipts or `jobs.error`.

### 2. App "Remove saved key" can silently overwrite the global `fishProvider` (App UI)
- **Where:** `studio/members-settings.contract:133-135`, `studio/app.contract:2762-2764`
- **Problem:** `saveFishApi("remove")` sends `fishPathNow == "" ? "" : fishPath`, and the Remove button does not disable while `providerLoaded != `${providerName}-${providerSettings.revision}``.
- **Failure scenarios:** (a) Owner toggles the picker from `mcp` to `api` without clicking Save, then taps "Remove saved key" — silently switches global path to `api` while deleting the key. (b) Owner with saved `fishProvider: "api"` opens Providers and taps "Remove saved key" before `loadProviderForm` fires — `fishPath` is still its default `"mcp"`, silently reverting the global path to `mcp`.
- **Fix:** Pass `action == "save" and fishPathNow != "" ? fishPath : ""` for `fishProvider` in `saveFishApi`, and include `providerLoaded != `${providerName}-${providerSettings.revision}`` in the Remove button's `disabled` guard.

### 3. `saveShow` fails to reject moving a globally-API pinned show to `mcp` (Schema validation)
- **Where:** `service/production.ts:781`
- **Problem:** `movesToMcp` checks `stored?.fishProvider === 'api'` instead of the show's previous *effective* path.
- **Failure scenario:** Global `fishProvider` is `'api'`; a show inherits it (`fishProvider` unset) and pins `fishDictionary`. Calling `save_show` with `fishProvider: 'mcp'` (omitting `fishDictionary`) evaluates `stored?.fishProvider === 'api'` as `false`, skipping the schema check and saving a dictionary-pinned `mcp` show even when the known MCP schema lacks `pronunciation_dictionary`.
- **Fix:** Compute `const previousPath = stored?.fishProvider ?? globalFishPath(this.store);` and check `input.fishProvider !== undefined && path === 'mcp' && previousPath === 'api'`.

### 4. `speechArguments` accepts `fish_path` in voice/take `options` (HTTP mapping)
- **Where:** `studio/script.ts:987-997`
- **Problem:** Because `fish_path` is a property on `FISH_API_TTS_SCHEMA`, `Object.hasOwn(properties, 'fish_path')` is `true`. Passing `options: {fish_path: 'api'}` is accepted instead of refused, and `options: {fish_path: 'mcp'}` overwrites the default; `quoteEpisode`/`episodeCredits`/`reuseEstimate` do not run AJV and silently compute mismatched reuse keys, while `generate`/`retake` fail only with a raw AJV `const` error.
- **Fix:** Refuse `key === 'fish_path'` explicitly right next to `pronunciation_dictionary` in `speechArguments`.

## Nits

1. **Unbounded body read on error/non-audio responses (`service/worker.ts:205-212`):** `answerDetail` calls `await response.text()` before `.slice(0, 4096)`, buffering an arbitrarily large upstream body. Read at most 4 KB from `response.body.getReader()` and cancel the stream.
2. **Raw Zod JSON in `apiKeyError` and no KEK re-seal (`service/providers/config.ts:91-105, 158-162`):** A malformed `AUDIO_STUDIO_FISH_API_KEY` throws a raw `ZodError` whose JSON string is rendered verbatim in the UI alert (`studio/app.contract:2755`); wrap it in a plain message like `credential()` does. Also `fishApiKey()` omits the `credentials.needsReseal(envelope)` migration that `credential()` performs on `AUDIO_STUDIO_CREDENTIAL_KEY` rotation.
3. **Key field lingers when switching to Agent connections (`studio/members-settings.contract:96-99`):** `clearSettingsSecrets` skips clearing `providerKey` on `agentConnectionRoute`, so navigating from Providers to Connections keeps an unsaved key in state if the user returns before a revision bump.
4. **Undocumented top-level fields in MCP output schemas (`service/mcp/tools.ts:756, 1471, 1774`):** `quote_episode` (`fishProvider`, `unit`), `get_episode` (`fishProvider`), and `list_line_takes` (`fishProvider`) emit fields not listed in their `out(...)` schemas (runtime passes them through, but schema consumers don't see them).

## Checklist summary

- **Money safety:** Otherwise solid — `submitting` precedes POST, `redirect: 'manual'` blocks 3xx replay, 401/402/403/429 release atomically in `failReleased`, 2xx stays `submitting` until `<id>.download` is renamed, `succeeded` + `settleFish` share a transaction, processing retries locally (5×) then `needs_review`, `repairRetainedDownload` only reprocesses `<id>.download`, missing key refuses before reservation with no MCP fallback, and `deleteEpisode`/`resume` protect in-flight and uncertain jobs. Only Bug #1 breaks this.
- **Secret handling:** Properly sealed (`provider.credential:fish-api`), owner-only, excluded from `GET /v1/providers`, `get_provider_capabilities`, and receipt headers — except for Bug #1 (and Nit #3).
- **MCP path & `fish-settings.test.ts`:** MCP args carry no `fish_path`, dry runs and `perCallTextLimit` remain MCP-only, `TrialJobs.queue` refuses `fish_path`, and `creditsPerByte` excludes API rows. The `fish-settings.test.ts` updates (4 new Fish status fields; malformed key/bad path replacing the old "Fish takes no key" assertions) are right.
- **HTTP mapping & worker state machine:** Matches the "As built" table aside from Bugs #1, #3, #4.
- **App UI:** An old service (no `fishProvider`) hides the HTTP API card; the Limit card's Save sends `key: "keep"` and omits `fishProvider`, leaving key and path untouched; `providerKey` clears on save/load. Fix Bug #2 and Nit #3.
- **Rollback to 0.16.1:** Schema remains v13; the rollback gate in `DESIGN.md` is sound and necessary (draining `queued`/`held`/`submitting`/`waiting`/`downloading` `fish_path` jobs to 0 prevents MCP submission on 0.16.1). Minor note: 0.16.1's `creditsPerByte` lacks `fish_path IS NULL`, so settled API rows at 1.0 credit/byte enter its calibration window (benign).

## Test gaps

- Non-owner (agent token) getting 403 when attempting to set `fishProvider` or a Fish API key via `POST /v1/providers/settings`.
- Unreadable/corrupted sealed Fish API key (`apiKeyError` set, `apiKeyConfigured: false`, and worker `failReleased` if the key becomes missing/unreadable *after* queueing).
- `creditsPerByte` excluding settled API rows (`service/credit-plan.ts:61`) and PVC ×2 settlement on the API path (`service/worker.ts:352`).
- `TrialJobs.queue` refusing `fish_path`, and `saveShow` refusing `fishProvider: 'mcp'` on a globally-`api` pinned show (Bug #3).
- Non-Fish lines on an API show (or replayed retake key) not blocked by `fish_api_key_missing`.
