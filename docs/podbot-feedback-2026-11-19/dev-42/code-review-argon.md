# DEV-42 Code Review (`argon`)

Reviewed `git diff main...fish-api-toggle-2026-12-04` (`386ca89`) plus the uncommitted working-tree refinements in `/Users/joshpa8c/Documents/Dev/audio-studio`. All 40 tests in `./service/fish-api.test.ts`, `./service/fish-settings.test.ts`, and `./studio/tests/provider-settings.test.ts` pass against mocked transports.

> **Note on working-tree changes:** The uncommitted edits on top of `386ca89` (bounded 4 KB `readPrefix` error stream reads, `scrubKey` on upstream responses, deriving the ×2 PVC settlement basis from `job.reserved` capped at `job.reserved`, checking `fishLines.some(inRange)` before refusing for a missing key, and updating `"UTF-8 byte"` copy in `studio/app.contract`) fix real issues in `386ca89` and should be included in the branch commit. The findings below apply to the code **with** those working-tree edits present.

---

## Findings (Bugs vs. Nits)

### 1. [Bug] `speechArguments` allows callers to pass or override `fish_path` in voice/retake `options` (`studio/script.ts:984-997`, `service/fish-api.ts:57`)
- **Problem:** `FISH_API_TTS_SCHEMA.properties` defines `fish_path: {type: 'string', const: 'api', default: 'api'}`. In `speechArguments`, schema defaults are copied into `args` first (`studio/script.ts:984-985`), and then `options` (`member.options` merged with retake `input.options`) are copied for any key where `Object.hasOwn(properties, key)` is true unless explicitly blocked (`'text'`, `voiceKey`, `'pronunciation_dictionary'`). Because `fish_path` is a property of `FISH_API_TTS_SCHEMA`, `Object.hasOwn(properties, 'fish_path')` is `true` on the API path and `speechArguments` does not refuse it.
- **Failure scenario:**
  1. `save_show` does not validate `cast[].options` against the speech schema. If a cast member on an API show is saved with `options: {fish_path: 'mcp'}`, `speechArguments` overwrites `args.fish_path = 'mcp'` without throwing. Call sites that do not run `compiledValidator`—`reuseEstimate` (`service/production.ts:1617`), `episodeCredits`/`lineArgs` (`service/credit-plan.ts:115`), and `quoteEpisode` (`service/credit-plan.ts:374`)—then compute take-reuse and quote keys with `fish_path: 'mcp'`, while `generate_episode` later fails schema validation.
  2. Passing `options: {fish_path: 'api'}` to `request_line_retake` on an API show passes `compiledValidator(FISH_API_TTS_SCHEMA)` and persists the internal `fish_path` marker into `episode_takes` controls (`service/takes.ts:668`), violating `DESIGN.md` D4 and `internalFields: ['fish_path']` (`service/provider-tasks.ts:206`).
- **Fix:** In `studio/script.ts:990`, refuse `key === 'fish_path'` alongside `key === 'pronunciation_dictionary'`:
  ```ts
  if (key === 'fish_path')
    throw new Error("fish_path is internal; set the Fish path with save_show fishProvider.");
  ```

### 2. [Bug] `errorDetail` and `receiptHeaders` slice strings before `scrubKey` runs, leaking a key prefix across the slice boundary (`service/worker.ts:213, 259-261`, `service/fish-api.ts:138-154`)
- **Problem:** `Worker.answerDetail` runs `scrubKey(errorDetail(await readPrefix(response, 4096)), key)`, where `errorDetail` slices to 300 characters *before* `scrubKey` executes. Likewise, `receiptHeaders` (`service/fish-api.ts:142`) slices each header value to 200 characters *before* `Worker.runApi` (`service/worker.ts:260`) calls `scrubKey(value, key)`.
- **Failure scenario:** If an upstream proxy or error body echoes the API key across character 300 of the error text (or character 200 of an allow-listed header like `x-request-id`), `.slice(0, 300)` cuts the key in two. `scrubKey` (`text.split(key).join('[key removed]')`) fails to match the partial key, writing up to `key.length - 1` characters of the live API key into the receipt, `jobs.error`, and take diagnostics.
- **Fix:** Call `scrubKey` on the raw string from `readPrefix` *before* passing it to `errorDetail`, and scrub header values *before* `.slice(0, 200)` in `receiptHeaders`.

### 3. [Bug] `ProviderConfig.fishApiKey()` leaks raw `ZodError` JSON into `apiKeyError` when `AUDIO_STUDIO_FISH_API_KEY` is malformed (`service/providers/config.ts:103-104, 158-162`)
- **Problem:** The `settings` envelope branch in `fishApiKey()` wraps `fishApiKey.parse(...)` in `try/catch` and throws a clean error string (`service/providers/config.ts:94-101`). The environment fallback (`return env ? fishApiKey.parse(env) : undefined` at line 104) has no `try/catch`.
- **Failure scenario:** If `AUDIO_STUDIO_FISH_API_KEY` is set with a space or newline (e.g., `"Bearer xxx"`), `fishApiKey.parse(env)` throws a `ZodError`. `fishStatus()` sets `apiKeyError = (error as Error).message`, exposing a multi-line JSON array of Zod issue objects on `GET /v1/providers`, to agents via `get_provider_capabilities`, and in the Settings UI alert (`studio/app.contract:2755`).
- **Fix:** Wrap `fishApiKey.parse(env)` in `try/catch` inside `fishApiKey()` and throw `'The server’s AUDIO_STUDIO_FISH_API_KEY cannot contain spaces or control characters.'`.

### 4. [Bug] `saveShow` dictionary/latency check misses shows whose inherited global path was already flipped to `'mcp'` (`service/production.ts:783-785`)
- **Problem:** `saveShow` computes `before = stored ? (stored.fishProvider ?? globalFishPath(this.store)) : undefined` and `movesToMcp = input.fishProvider !== undefined && path === 'mcp' && before === 'api'`.
- **Failure scenario:** A show is saved with `fishDictionary: DICT` and no per-show override (`stored.fishProvider === undefined`) while global `fish.provider` is `'api'`. Later, the owner switches global `fish.provider` to `'mcp'` in Settings (Rollback Step 1). Now `globalFishPath(this.store)` is `'mcp'`, so `before` is `'mcp'`. A subsequent `save_show` with `fishProvider: 'mcp'` or `fishProvider: null` evaluates `movesToMcp` as `false` and fails to refuse the unsupported dictionary pin.
- **Fix:** Check `const checksMcp = path === 'mcp' && (input.fishDictionary || input.fishLatency || input.fishProvider !== undefined);` (dropping `&& before === 'api'`).

### 5. [Bug] Clicking "Remove saved key" on the HTTP API card also saves any unconfirmed change to the path picker (`studio/members-settings.contract:133-135`, `studio/app.contract:2762-2764`)
- **Problem:** `saveFishApi(action)` passes `fishPathNow == "" ? "" : fishPath` for both `"save"` and `"remove"`.
- **Failure scenario:** The owner is on `"mcp"` with a saved key, changes the `"Send voices through"` dropdown to `"api"`, and clicks **"Remove saved key"**. `saveFishApi("remove")` deletes the saved key *and* switches the global path to `"api"` with no key configured.
- **Fix:** In `studio/members-settings.contract:135`, pass `action == "save" and fishPathNow != "" ? fishPath : ""` as the final argument to `saveProviderSettings`.

### 6. [Nit] `repairRetainedDownload` permits `status === 'failed'` on API jobs (`service/worker.ts:152-163`)
- **Problem & scenario:** Line 152 allows `['failed', 'needs_review', 'succeeded', 'downloading']`. On the API path, `failed` jobs have already released their reservation (`charged = 0`), whereas download processing failures land in `needs_review`. If a `<id>.download` file existed for a `failed` API job, `repairDownload` would re-process and charge it without re-checking credit caps.
- **Fix:** In `if (this.isApiJob(job))`, refuse when `job.status === 'failed'` (or `job.charged === 0`).

### 7. [Nit] "New key" placeholder shows `"Unchanged"` when a saved key cannot be read (`studio/app.contract:2753`)
- **Problem & scenario:** `placeholder=(p.apiKeySource == "settings" ? "Unchanged" : "Paste a key")` ignores `p.apiKeyConfigured`. When `p.apiKeyError != ""` (`p.apiKeyConfigured == false`), the status row says `"Can’t be read"` while the input placeholder still says `"Unchanged"`.
- **Fix:** Use `placeholder=(p.apiKeyConfigured and p.apiKeySource == "settings" ? "Unchanged" : "Paste a key")` (matching OpenAI/xAI at `studio/app.contract:2822`).

---

## Summary Across the 7 Review Areas

1. **Money safety:** Sound with the working-tree fixes. Reservations are checked before enqueue; `401/402/403/429` release in one transaction (`failReleased`); uncertain outcomes (`3xx`, other `4xx`, `5xx`, timeouts, broken streams, restarts during `submitting`) transition to `needs_review` with the reservation held and never re-POST; `2xx` audio settles in one transaction with `succeeded` at the reserved PVC multiplier and never above `job.reserved`. No path falls back from API to MCP.
2. **Secret handling:** Sealed with `Credentials` (`provider.credential:fish-api`), owner-only on `POST /v1/providers/settings`, never returned by routes or tools, and cleared in the UI on save, provider switch, and route exit. Fix **#2** and **#3** above.
3. **MCP path unchanged:** MCP arguments carry no `fish_path`, dry-run quotes and `creditsPerByte` calibration exclude API rows, and `perCallTextLimit` applies only to MCP shows. The expectation updates in `service/fish-settings.test.ts` are intentional and appropriate for the new `/v1/providers` fields and Fish API key actions.
4. **HTTP mapping & worker state machine:** Matches the "As built" table (`redirect: 'manual'`, `model` header defaulting to `drama-3`, `voice_id` → `reference_id`, `format: 'mp3'`, `submitting` held until `<id>.download` is atomic on disk, local processing retried up to 5 times before `needs_review`).
5. **App UI:** Old services without `fishProvider` hide the HTTP API card (`p.fishProvider != ""`); the limit card's Save passes `keyAction: "keep"` and `fishProvider: ""` so key and path are untouched. Fix **#5** and **#7** above.
6. **Rollback to 0.16.1:** The 4-step rollback gate in `DESIGN.md` (pause writers, switch to `mcp` and clear pins, drain `fish_path` jobs) is accurate and safe on schema v13.
7. **Test gaps:** Add tests covering: (a) `options: {fish_path: ...}` rejected by `speechArguments`, (b) an echoed key straddling the 300-char `errorDetail` / 200-char `receiptHeaders` boundary still being scrubbed, and (c) a malformed `AUDIO_STUDIO_FISH_API_KEY` env var reporting a clean `apiKeyError`.
