# DEV-42 design review (fable)

Reviewed Dec 4 2026 against `DESIGN.md` and the code on `fish-api-toggle-2026-12-04` (c1f3ab6). Read only; no tests run, no calls made.

**Verdict:** the shape is right (static schema in MCP argument names, path marked in `jobs.args`, no migration). Five things should change before it is built. The first two can cost money.

## Must fix

### 1. Rollback can charge through MCP (D11)
D11 says a queued API job sent by 0.16.1 over MCP is refused because the MCP schema has `additionalProperties: false`. That is not proven.
- D3 deliberately writes API args in MCP names, so an API job is a valid MCP call (`text`, `voice_id`, `model`, `language`) plus extra keys.
- An advertised `additionalProperties: false` does not show the server rejects extras. Zod's default object mode emits that schema and silently strips unknown keys. If Fish strips, the old worker synthesizes and charges, without the dictionary and with covered names not respelled.
- Even if Fish rejects, a thrown protocol error (not an `isError` result) lands in `Worker.run`'s catch while `submitting`, so the job goes to `needs_review` with the reservation kept, not `failed`.
- `held` API jobs are also exposed: `Production.resume` requeues them after the rollback.

**Fix:** make the drain a gate, not a note. Before rollback: set the global value to `mcp`, then require zero jobs with `json_extract(args,'$.fish_path')='api'` in `queued, held, submitting, waiting, downloading` (ship the query in the rollback note; cancel or fail-and-release the rest). Drop the "nothing is charged" claim.

### 2. The API job must stay `submitting` until the audio file is on disk (D5)
`Worker.run`'s catch only maps to `needs_review` when the status is `submitting`; `downloading` is retried up to 5 times and then `failed`. The existing success path sets `downloading` before `downloadMedia`.
- If the API branch reuses that order, a broken 200 stream is retried through the `downloading` branch, which parses `job.result` for an `audio_url`, finds none, and ends `failed` ("Unexpected Fish result") for a call Fish billed. The design's table says `needs_review`.
- **Fix:** stream to a staged file while `submitting`; rename to `<id>.download`; only then move on. Give API jobs their own post-download step that processes the existing file and never fetches. A processing failure after the rename should be retryable from the file (it is paid audio), not sent to `needs_review`.
- `settle()` falls back to `job.quoted ?? job.charged ?? job.reserved`. The API branch must call `settleFish` directly.

### 3. Default to uncertain; pin down pre-send (D5 table)
- The table lists statuses. Anything unlisted (3xx, 408, 409, other 4xx) must be `needs_review`.
- Set `redirect: 'manual'` on the fetch so `Authorization` is never replayed to another host; treat a 3xx as `failed`, released.
- "Network error after sending" cannot be told from "before sending" in `fetch`. Treat every thrown fetch as `needs_review`, except an explicit allow-list (DNS failure, connection refused) that is `failed` and released. The spec's "definite pre-send failure" is then the missing key plus that list.
- Release on 4xx only when the body is Fish's `{status, message, reason}` JSON or the status is 401/402/403; the receipt keeps the body text (capped), never request headers.

### 4. `fish_path` should come from the schema, not from each call site (D4)
Four sites build args: `generate`, `Takes.request`, `credit-plan.lineArgs`, `Production.reuseEstimate`. D4 adds the key "after `speechArguments`" at each. Missing one is silent: on `generate` the job goes out over MCP (the silent fallback the spec forbids); on the others the reuse and quote keys stop matching.
- **Fix:** put `fish_path: {type: 'string', const: 'api', default: 'api'}` in `FISH_API_TTS_SCHEMA`. `speechArguments` already copies every schema default into the args, so all four sites get it with no new code, and `compiledValidator` (which runs after) accepts it. Add `fish_path` to the reserved-option refusal beside `pronunciation_dictionary`.
- The same default-copy loop means the static schema must carry **no other defaults** (`format`, `normalize`, `chunk_length`, `latency`), or they enter `jobs.args` and the reuse key. Only `model` and `fish_path` get defaults.
- Add a worker assertion: an API job whose effective send lacks the key, or an MCP send whose args contain `fish_path`, fails before the call.

### 5. A dictionary on a non-drama-3 model is paid, silent mispronunciation
Per the docs facts, IPA rules work only on drama-3, and unresolved rules are dropped silently. With the D4 default (`s2.1-pro`) and the MTG Lore v1 dictionary (all IPA), covered names skip the respelling and the rules do nothing. Add a per-line warning on quote, generate and retake output when a dictionary is pinned and the line's model is not `drama-3`.

## Should fix
- **Reconciliation (D5, Q5).** `fishBilledBytes(args)` ignores the ×2 the reservation applied for a known foreign PVC. Whether the API bills PVC double is undocumented. Settle at bytes × the same multiplier, without the 16 margin.
- **Calibration.** `creditsPerByte` (credit-plan.ts) averages all settled Fish jobs. API jobs settle at exactly their bytes by construction, so they pull the MCP ratio toward 1.0. Exclude rows with `fish_path`.
- **One cap, two currencies.** `fishLimit` and `showFishUsage` sum MCP package credits and API bytes (USD). State that in D8 and split `used` by path in the fish credit view.
- **429.** Returning `submitting` to `queued` breaks the worker's rule that a submitted job is never resent. Requeue only when the body is Fish's JSON error; otherwise `needs_review`.
- **"If Fish ever sends a usage header, that wins"** can't be built against an undocumented header. Record allow-listed headers in the receipt; settle by bytes.
- **`save_show` (D2, D6).** Compute the effective provider from the incoming override first. Test: clearing the override, or flipping the global to `mcp`, while a dictionary is pinned must leave generation refusing with `fish_dictionary_unsupported`, never sending.
- **`perCallTextLimit`** comes from the MCP account. Give the API path its own stated limit.
- **Tests to add:** rollback gate query; broken stream ends `needs_review` with one fetch; unlisted status; 3xx; every arg site carries `fish_path`; no API fetch and no `fish.tools()` call for the other path.

## MCP path unchanged
Holds if `fishSpeech('mcp')` returns the same objects each site reads today (`fish.tools()` live in `generate`, retake and quote; `knownTools()` in `saveShow`, `fishModels`, `fishSchema`, `episodeCredits`, `reuseEstimate`), and the worker branch is taken before `this.quote(job)`. Assert in a test that MCP `jobs.args` JSON is identical to main for a fixture episode.

## Open questions
1. **Model default:** keep `s2.1-pro` for parity with MCP, always send the header, and add the warning in item 5. The spec's "both paths use drama-3" is met by the show's cast setting it.
2. **Quote with no key:** refuse, as designed. It matches DEV-41's rule that a quote refuses when the lines can't be sent.
3. **429:** requeue with backoff only on Fish's JSON body, 5 tries, then `failed` and released; else `needs_review`.
4. **503:** `needs_review`, as the spec says. "Cannot process" is not a billing statement.
5. **Reconcile** to billed bytes × PVC multiplier; don't keep the margin.
