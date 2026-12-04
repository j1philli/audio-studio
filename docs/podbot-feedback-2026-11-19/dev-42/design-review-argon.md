# DEV-42 Design Review (`argon`)

Overall, the design is clean, avoids a schema v14 migration, and preserves MCP compatibility well. Below are the concrete findings across the seven review areas, ordered by severity within each section.

---

## 1. Money Safety & Failure Handling

1. **API stream/processing failures must never enter the MCP `downloading` retry branch (`service/worker.ts:236-265, 320-330`).**
   - **Problem:** On MCP, `submitting` returns an `audio_url`, transitions to `downloading`, and retries download failures up to 5 times. On the API path, `POST /v1/tts` returns the raw audio stream directly in the submission response (no `audio_url` or `task_id`). If `Worker.run` transitions an API job to `downloading` before `downloadMedia` and `processAudio` complete, any mid-stream break or `ffmpeg` error will hit `recoverable = ['waiting', 'downloading'].includes(current.status)` in `catch`, retry the MCP `else` branch (`unpack(JSON.parse(job.result!))`), throw `'Unexpected Fish result'`, and end in `failed` instead of `needs_review`.
   - **Fix:** Keep API jobs in `status = 'submitting'` through `fetch` and `downloadMedia(response, staged)` + `renameSync(staged, raw)`. Only after `<id>.download` is durably on disk and the receipt is retained should audio processing run. Also guard `Worker.run`'s `waiting`/`downloading` branches so a job with `args.fish_path === 'api'` never enters MCP `get_speech` or URL download.

2. **429 retry exhaustion must explicitly call `settleFish(job.id, 0)` (`service/worker.ts:320-330`, `service/store.ts:12-14, 162-168`).**
   - **Problem:** `FISH_HELD` only includes `'queued','submitting','waiting','downloading','held','needs_review'`. When a job moves to `'failed'` with `charged IS NULL`, `store.used()` and `store.fishUsage().used` count `COALESCE(charged, reserved)` as permanently spent credits. Today's `catch` block does not call `settleFish(id, 0)` when `retries > 5`. If an API job gets five `429` responses and transitions to `failed` without `settleFish(job.id, 0)`, its reservation is permanently burned against the owner and show caps even though Fish never synthesized audio.
   - **Fix:** When the 429 retry limit (5) is exceeded and the job transitions to `failed`, call `this.store.settleFish(job.id, 0)` inside the ownership guard.

3. **Worker settlement on API success would keep the +16 margin unless `settle` is updated (`service/worker.ts:114-122`).**
   - **Problem:** `Worker.settle` computes `charged ?? job.quoted ?? job.charged ?? job.reserved`. Because API jobs skip dry runs, `job.quoted` is `null` and Fish sends no usage header (`charged` is `undefined`), so `this.settle` would fall back to `job.reserved` (which includes `FISH_CREDIT_MARGIN = 16`).
   - **Fix:** On API 200 success, settle to `reportedFishCharge(receipt) ?? fishBilledBytes(args, fishBilledFields(FISH_API_TTS_SCHEMA))` (or pass that fallback into `settle`).

4. **Check `fish_api_key_missing` only when the operation touches at least one Fish line (`service/production.ts:1737`, `service/takes.ts:574`, `service/credit-plan.ts:320`).**
   - **Problem:** An episode (or selected `lines` range / non-Fish retake) may contain only OpenAI/xAI lines. Refusing before checking whether any candidate line uses `fish` would block non-Fish work on a show with `fishProvider: 'api'`.
   - **Fix:** Run the `fish_api_key_missing` check in `generate` when `fishLines.length > 0`, in `quoteEpisode` when `open.some(l => l.provider === 'fish')`, and in `Takes.request` after the `(member.provider ?? 'fish') !== 'fish'` branch.

---

## 2. Keeping the MCP Path Byte-for-Byte Unchanged

1. **`GET /v1/providers` has an exact `.toEqual` assertion in `service/fish-settings.test.ts:77-92`.**
   - **Problem:** D1 states that `GET /v1/providers` adds `fishProvider` and `apiKeyConfigured` to the `fish` entry (`ProviderConfig.fishStatus` in `service/providers/config.ts:115-139`), while Spec #2 and the Tests section state that the whole existing test suite passes with **no expectation changes**. `service/fish-settings.test.ts:77` asserts `expect(fish).toEqual({ provider: 'fish', configured: false, ... })` with an exact object match.
   - **Fix:** Either omit `fishProvider` and `apiKeyConfigured` from `ProviderConfig.fishStatus()` when at their defaults (`fishProvider === 'mcp' && !apiKeyConfigured`) while always returning them from `get_provider_capabilities {provider: 'fish'}` (which is what Spec #1b requires and has no exact `.toEqual` test), or explicitly note that `fish-settings.test.ts:77` must be updated.

2. **`FISH_API_TTS_SCHEMA` must not set JSON Schema `.default` on optional body controls (`studio/script.ts:984-985`).**
   - **Problem:** `speechArguments` loops over `Object.entries(properties)` and copies every `property.default !== undefined` into `args[key]`. If `FISH_API_TTS_SCHEMA` sets `.default` on `latency` (`'balanced'`), `normalize` (`true`), `chunk_length` (`300`), or `format` (`'mp3'`), `speechArguments` will inject all of them into `jobs.args` even when unset (overriding `fishLatency: null`).
   - **Fix:** In `FISH_API_TTS_SCHEMA`, set `.default` **only** on `model: {..., default: 's2.1-pro'}` (so `args.model` is always populated for the HTTP header and `effectiveFishModel`). Document Fish's defaults for `latency`, `normalize`, `chunk_length`, etc. in their `description` strings only.

---

## 3. Fish HTTP Mapping vs. Doc Facts

1. **Header validation and body transformation (`service/fish-api.ts`, `service/worker.ts`).**
   - **Problem:** Fish silently falls back to `s3-pro` if the `model` header is missing or unknown.
   - **Fix:** In the API worker path, extract `{fish_path: _, model, voice_id, ...rest} = args`, validate `model` against `FISH_API_MODELS` (`['s1', 's2-pro', 's2.1-pro', 's2.1-pro-free', 'drama-3', 's3-pro', 's3-pro-free']`) before calling `fetch` (pre-send failure with `settleFish(id, 0)` if invalid), send `model` in the request header, and build the JSON body as `{...rest, reference_id: voice_id, format: 'mp3'}`.

2. **Audio `Content-Type` check and receipt error shape (`service/worker.ts`, `service/takes.ts:37-81`).**
   - **Problem:** Fish's 200 response is raw audio bytes; error responses are JSON `{status, message, reason}`. `providerErrorOf` (`service/takes.ts:65-75`) extracts `status`, `code` (from `reason`), and `message` from the retained receipt object.
   - **Fix:** Treat 200 as valid audio only when `content-type` matches `/^audio\/|^application\/octet-stream\b/i`. On 4xx/5xx, parse `{status, message, reason}` (tolerating non-JSON bodies) and store it in the receipt so `providerErrorOf` surfaces `status`, `code: reason`, and `message` in `list_line_takes`, `get_episode`, and `get_take_response`. Any unlisted 4xx (e.g., `408`, `409`) must fall into the `needs_review` bucket rather than `failed`.

---

## 4. Take Reuse & Quote Cache Identity Across Paths

1. **Set `fish_path: 'api'` insideone shared `speechArguments` path so all 4 call sites match (`studio/script.ts:965`, `service/credit-plan.ts:101, 356`, `service/production.ts:1541, 1756`, `service/takes.ts:610`).**
   - **Problem:** D4 says `fish_path: 'api'` is "set after `speechArguments`". `speechArguments` is called in four places: `lineArgs` (`credit-plan.ts:105`, used by `episodeCredits` and `quoteEpisode`), `reuseEstimate` (`production.ts:1541`), `generate` (`production.ts:1756`), and `Takes.request` (`takes.ts:610`). Moreover, `generate` and `Takes.request` run `compiledValidator(schema)(args)` (`production.ts:1764`, `takes.ts:630`). If `fish_path: 'api'` is attached ad-hoc after `speechArguments`, any missed site will compute a different `stableJSON(args)` (breaking `reusableFish` or `cachedQuote`), or fail `compiledValidator` if `additionalProperties: false`.
   - **Fix:** Either set `args.fish_path = 'api'` inside `speechArguments` when `fish?.provider === 'api'` (or via a single wrapper used by all four sites) and include `fish_path` in `FISH_API_TTS_SCHEMA` (while still refusing `fish_path` in user `options` at `studio/script.ts:990`), or run `compiledValidator` before attaching `fish_path: 'api'` in a single shared helper.

---

## 5. Rollback to 0.16.1 (Deploy-25)

- **Safe as designed:** Keeping DB schema at v13, `fish.provider` in `settings`, `fishProvider` in `shows.data`, and `fish_path: 'api'` in `jobs.args` means 0.16.1 opens the SQLite DB cleanly. Because Fish's MCP `text_to_speech` schema has `additionalProperties: false`, any un-drained API job picked up by 0.16.1 after rollback is rejected by schema validation or MCP without spending credits.
- **One detail to watch:** In `repairRetainedDownload` (`service/worker.ts:150-153`), `repairDownload` checks `if (!job.task_id && (!url || ...)) throw new Error('Restore this recording...')` **before** `renameSync(raw, raw + '.rejected-...')`, so calling `repairDownload` on an API job safely throws before touching disk. Keep that order.

---

## 6. Gaps vs. Spec

1. **`save_show` must check `fishModels` and `fishSendIssue` against the *prospective* provider (`service/production.ts:705, 714-727`).**
   - **Problem:** If a caller sends `save_show {showId, fishProvider: 'api', fishDictionary: DICT}` in one call (or creates a new show with both), `this.fishProviderOf(input.id)` read before writing the row would see the old `'mcp'` provider and falsely refuse `fishDictionary` with `fish_dictionary_unsupported`.
   - **Fix:** Compute the prospective effective provider from `input.fishProvider` (`input.fishProvider === undefined ? previous?.fishProvider : (input.fishProvider ?? undefined)` fallback to global `fish.provider`) before running `fishModels` and `fishSendIssue` in `saveShow`.

2. **All `fishSchema()` and `perCallTextLimit()` sites need `showId` (`service/production.ts:1091, 1148, 1534`, `service/takes.ts:360, 390, 635`, `service/credit-plan.ts:129`).**
   - **Problem:**
     - `Takes.fishSchema()` (`service/takes.ts:360`), called by `production.episode(id)` (`line 1091`) and `Takes.list` (`line 390`) for `effectiveFishModel` and `directionSupport`, currently takes no `showId` and only reads `fish.knownTools()`.
     - `production.perCallTextLimit()` (`service/production.ts:1148`, `service/takes.ts:635`) reads the MCP account's `perCallTextLimit`. If MCP is still connected (or cached) when a show uses `api`, MCP's plan text limit would falsely block API lines.
   - **Fix:** Pass `showId` to `takes.fishSchema(showId)` (using `production.fishSpeech(showId, {live: false}).schema`) and skip `perCallTextLimit` when `fishProviderOf(showId) === 'api'`.

3. **Do not persist `fishProviderEffective` inside `shows.data` (`service/production.ts:767-783`).**
   - **Problem:** `saveShow` serializes the returned `Show` object directly into `shows.data`. If `fishProviderEffective` is stored in `shows.data`, toggling the global `fish.provider` setting later would leave stale `fishProviderEffective` values in stored rows and episode snapshots.
   - **Fix:** Store only `fishProvider?: 'mcp' | 'api'` in `shows.data` (omitted when `null`/`undefined`, matching `fishDictionary`), attach `fishProvider: show.fishProvider ?? null` and `fishProviderEffective` in the view returned by `show()` / `shows()` / `saveShow()`, and strip both in `episodeShow()`. Also allow `fishProvider` in `saveShowSettings` (`service/production.ts:793`).

---

## 7. Answers to the 5 Open Questions

1. **Default model on the API path when a cast member names none:** **Default to `s2.1-pro` (as D4 designs).** Existing shows and tests frequently omit `cast[].model` and rely on the documented `s2.1-pro` default (`studio/script.ts:43`). Setting `model.default = 's2.1-pro'` in `FISH_API_TTS_SCHEMA` keeps `save_show` and `effectiveFishModel` consistent while ensuring the `model` HTTP header is always sent and never falls back to Fish's `s3-pro`.
2. **Should `quote_episode` with a missing API key refuse or warn?** **Refuse with `fish_api_key_missing` (as D6 designs).** Spec #3 states *"A missing key is refused with a typed error before any reservation, and the service never falls back to MCP"*, and DEV-41 established that `quote_episode` refuses upfront when the show's send configuration cannot run (`fish_dictionary_unsupported`). `get_episode` still provides the non-refusing offline credit preview.
3. **429 concurrency limit:** **Requeue with backoff up to 5 times, then fail and release the reservation (`settleFish(id, 0)`).** Concurrency limits are transient when multiple episode lines run back-to-back, and a 429 from Fish means synthesis did not start.
4. **503 "high load":** **Send to `needs_review` with reservation kept (as D5 designs).** Spec #7 explicitly requires 5xx to go to `needs_review`, and upstream proxies/gateways (e.g., Cloudflare/load balancers in front of Fish) can return 502/503/504 after forwarding a POST request.
5. **Reconciling a succeeded API call:** **Reconcile to billed bytes (`fishBilledBytes(args)`, times 2 if the voice is in `fishPvcVoices()`), releasing the 16-credit margin.** Spec #7 states *"1 credit = 1 UTF-8 byte on both paths. The service reserves before the HTTP call and reconciles after."* The 16-credit `FISH_CREDIT_MARGIN` exists only for pre-submission uncertainty; keeping it after success would overcharge every line by 16 credits and skew `creditsPerByte()` calibration (`service/credit-plan.ts:56-75`).
