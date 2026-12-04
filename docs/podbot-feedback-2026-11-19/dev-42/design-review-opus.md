# DEV-42 design review (opus)

The design is sound, and marking the path in `jobs.args` is the right way to keep reuse, quote and rollback identity apart. The findings are ordered by risk.

## Must fix

**1. A forgotten `fish_path` sends the job over MCP, and the validator rejects the marker when it's present** (D4)
- The marker is added after `speechArguments` at five or more sites: generate, retake, `lineArgs`, the reuse plan. Any site that misses it builds API arguments that the worker submits over MCP. That's a silent fallback.
- `generate` and `takes.request` also validate the arguments against the schema. If the schema sets `additionalProperties: false` and has no `fish_path`, every API call is refused.
- **Fix:**
  - Declare `fish_path: {const: 'api', default: 'api'}` in `FISH_API_TTS_SCHEMA` and make it required. `speechArguments` copies schema defaults first, so every site gets the marker and validation enforces it.
  - Refuse it as an option, and strip it from the D9 output.
  - In the worker, any `fish_path` that is neither `undefined` nor `'api'` fails before sending, with `settleFish(id, 0)`.

**2. The dictionary can be ignored while covered names still lose their respelling** (D4 model default, `fishPicks`)
- The v1 rules are IPA, and IPA works only on drama-3 (fish-dictionary.md).
- An API line on `s2.1-pro`, the D4 default, or on any other non-drama-3 model still drops the covered respellings. "Teferi" then goes out bare, and the dictionary is ignored. That's worse than 0.16.1, and `verified: false` hides it.
- **Fix:** on `api` with a dictionary set, refuse a line whose effective model isn't drama-3 (new code `fish_dictionary_model`), or keep that line's respellings.

**3. A paid, downloaded API take can get stuck** (D5 success path, `repairRetainedDownload`)
- If `processAudio` or `finishAudio` throws after the stream completes, a job still in `submitting` goes to `needs_review`. The paid audio sits in `<id>.download`, and D5.7 offers only "restore from backup".
- If the job is moved to `downloading` instead, the next tick's `unpack(job.result)` throws "Unexpected Fish result", and after 5 tries the job is `failed`.
- `repairRetainedDownload` also calls `unpack(receipt)`, which throws before the D5.7 message is reached.
- **Fix:**
  - After the rename, set `downloading` with `result: {path: 'api'}`.
  - In the `downloading` branch, process an existing `.download` for API jobs, and send a missing one to `needs_review`.
  - Give `repairRetainedDownload` an API branch that re-processes `.download` and never calls `unpack`.
  - Test it with processing that throws once.

**4. Response classification is too narrow** (D5 table)
- Fish doesn't document the content type of a 200. Chunked audio often comes as `application/octet-stream`. Under "a 200 that isn't audio → `needs_review`", every successful paid call could be parked.
  - **Fix:** accept `audio/*` and `octet-stream`, then check the magic bytes (ID3 or an MPEG frame sync). Send JSON or text bodies to `needs_review`.
- **Add a catch-all row:** any unlisted status (3xx, 408, 409, other 4xx) goes to `needs_review`.
- **Set `redirect: 'manual'`.** Bun may forward `Authorization` on a cross-origin redirect.

**5. Rollback depends on Fish rejecting the unknown field** (D11)
- "MCP refuses them" assumes Fish enforces `additionalProperties`, and nobody has checked that. The API arguments use MCP names. If Fish ignores the extra field, 0.16.1 submits queued API jobs over MCP, charges for them, and sends no dictionary.
- 0.16.1's `resume()` also requeues `held` API jobs.
- **Fix:** make this a scripted precondition of the rollback, not a note. Before swapping images, require zero `queued` or `held` jobs with `json_extract(args,'$.fish_path')='api'`, or fail them with `charged=0`.
- Also note that after a rollback, shows with a `fishDictionary` refuse every request until it's cleared. That fails closed, which is fine.

## Should fix

**6. A show can be orphaned** (`saveShow`, D2)
- The dictionary check runs only when `input.fishDictionary` is sent. Saving `fishProvider: 'mcp'` keeps the stored dictionary. The owner flipping the global value to `mcp` does the same. Either way the show refuses every quote, generate and retake.
- **Fix:**
  - Validate the merged effective path together with the stored dictionary.
  - Accept a dictionary only when the show's own override is `api` (or set that override implicitly).
  - Have the global toggle's reply name the affected shows.

**7. Reconciliation undercounts foreign PVC voices.** The API path never dry-runs, so `fish.pvc-voices` is never learned there, and Fish doesn't document API PVC pricing. **Fix:** reconcile to `fishCreditEstimate(bytes, pvcKnown) − FISH_CREDIT_MARGIN`.

**8. API jobs change MCP's numbers.**
- `creditsPerByte` would average API jobs, which always settle at exactly 1.0, into MCP's calibration. **Fix:** add `json_extract(args,'$.fish_path') IS NULL` to its query.
- Fix the API path's `billedFields` at `['text']` instead of regex-scanning the static schema's descriptions.

**9. Keeping MCP unchanged.**
- **Two schema reads:** D3 must keep today's split. Live `tools()` is used by generate, retake and quote; last-known `knownTools()` by `episodeCredits`, the reuse plan, `takes.list` and `fishModels`.
- **New output fields:** adding `fishProvider` to every `lines[]` and `takes[]` entry breaks any test that uses `toEqual` on them. Check this, or emit the field only on the API path.
- **Provenance:** "Generated through Fish Audio MCP" needs path-specific text for API takes.
- **Trial jobs:** `TrialJobs.queue` should refuse `fish_path` explicitly.

**10. Network errors.** Fetch can't tell "never connected" from "reset after sending". Name a short list of errors that prove nothing was sent (DNS, `ECONNREFUSED`, a TLS handshake failure); those go to `failed` with the reservation released. Everything else goes to `needs_review`.

## Smaller gaps
- **Log the per-show override.** An agent's `save_show {fishProvider}` decides which wallet pays: subscription credits or API dollars. Record it in `agent_activity`.
- **API-specific `needs_review` text.** The current messages say "Inspect Fish history", which points to MCP.
- **Per-call limit.** Don't apply MCP's `perCallTextLimit` to API lines.
- **Where the key lives.** `service/env.ts` changed during this review. It now says a key saved in the owner's settings wins over the environment variable, but D10 describes a key set only in the environment. If saved keys are intended, the design needs:
  - sealing through `Credentials`
  - `fishInput` key actions beyond `keep`
  - `apiKeyConfigured` and the D6 refusal covering both sources
- **Fetch guard.** Add a test-wide guard that fails any fetch to `api.fish.audio`.

## Open questions
1. **Model when none is set:** refuse with `fish_model_required`. Any default either breaks the dictionary (finding 2) or quietly changes the dollar price, since API prices differ by model.
2. **Quote with no key:** return the estimate with `sendable: false`, `issue: {code: 'fish_api_key_missing'}` and `fits: false`. Quotes reserve nothing, and the estimate is accurate. Generate and retake still refuse.
3. **429:** requeue with backoff, as designed. Handle it before the generic `catch`, which would otherwise mark the job `needs_review`. Give it its own counter, and call `settleFish(id, 0)` on the final failure.
4. **503:** keep `needs_review`, as the spec says. Keep Fish's `reason` and label the take "likely not charged" so the owner can release it knowingly. Never retry it automatically.
5. **Reconciliation:** billed bytes × the known PVC multiplier, without the margin (finding 7). There's no dry run for the margin to cover.
