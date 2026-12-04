# DEV-42 design review (grok)

Reviewed against `DESIGN.md`, its Fish facts, `fish-dictionary.md`, `../dev-41/RESPONSE.md`, and the live path (`Worker.run`, `quoteEpisode`, `generate`, `reusableFish`, `speechArguments`).

## Blocking

**1. Do not put the HTTP body on the MCP download path.** `Worker.run` (`service/worker.ts`) sends `submitting` to `needs_review` and retries `downloading` / `waiting` up to 5 times, then `failed` with no `settleFish`. `charged` null and status `failed` sits outside `FISH_HELD`, so the reservation counts as used. `resume` (`production.ts`) re-queues a failure only when `audio_url` or `task_id` remains. D5's "existing processing" is that URL path. The API body has none, so a broken stream would resubmit a billed POST or strand the credits. Fix: on `fish_path === 'api'`, skip `quote()`, `unpack`, `audio_url`, and `waiting`. Stay `submitting` until the mp3 is complete; transport errors, a broken stream, and a non-audio body are `needs_review` with the reservation kept. No second `fetch`. `repairDownload` stays the backup message.

**2. A `dry_run` here is a real charge, and a late branch is a silent MCP submit.** `Worker.quote` → `dryRun` and `quoteEpisode` (`credit-plan.ts`) call `fish.tools()` and `fish.call('text_to_speech', {…args, dry_run: true})` whenever the live MCP schema has `dry_run` (it does, with `additionalProperties: false`). The HTTP API has no dry run, so a body field `dry_run` is billed speech. If the branch wraps only the final submit, the dry run still hits MCP and `fish.call(job.args)` speaks there. Fix: `generate`, retake, `quoteEpisode`, and `Worker.run` resolve `fishProviderOf` once and, on `api`, never call `this.fish`. Allow-list the body (`fish_path` and `model` removed, `voice_id` → `reference_id`, `format: 'mp3'`). `redirect: 'manual'`; a 3xx is `needs_review` (a followed redirect replays the POST). The only pre-send release is the missing-key check, before `submitting`. Every `fetch` rejection (timeout, DNS, reset) is `needs_review`.

**3. `fish_path` must be in the object `speechArguments` returns.** `generate`, `reuseEstimate`, `lineArgs`, and retake hash that object (`reusableFish`, `cachedQuote`) and then `compiledValidator` (`additionalProperties: false`). Stamping after validation fails the schema; forgetting it sends the job to MCP. Stamping only in the worker leaves the quote cache on the MCP key, so `episodeCredits` can plan a free MCP reuse for a dictionary line. Fix: on `FISH_API_TTS_SCHEMA` only, `fish_path: {const: 'api', default: 'api'}`. The default loop already copies it into every API quote, reuse check, and job; the HTTP builder strips it. Do not edit the MCP branch of `speechArguments`. `TrialJobs.queue` stays on the live MCP schema.

**4. Do not settle away a known PVC ×2, and do not trust a usage header.** `enqueue` reserves `fishBilledBytes × (2 if fishPvcVoices) + 16`. D5/D7 settle to raw bytes and let a usage header win. Docs: no usage header; phoneme rules do not change length; a foreign PVC is ×2; this dictionary has no aliases. `reportedFishCharge` can read a balance. The owner cap is the only API limit (D8), so settling ×1 under-counts a real surcharge. Fix: `settleFish(id, fishBilledBytes(args) * (pvc ? 2 : 1))` via `fishVoiceOf` / `fishPvcVoices`. Drop the 16. Ignore usage headers. Schema descriptions must not match `fishBilledFields`'s billing regex. A PVC never seen on an MCP dry run stays ×1; the API cannot discover it.

**5. Unset model is `drama-3`, and the header is always sent.** Spec item 4 says both paths use `drama-3`. D4 defaults the API schema to `s2.1-pro`. A missing header falls back to `s3-pro`, and IPA works only on `drama-3`. MTG Lore v1 is all IPA, so `fishPicks` sends `Teferi` bare, Fish drops the rules, and the 200 still looks fine (`verified: false`). Fix: `model.default` is `drama-3`; reject any other header value before `fetch`. If a dictionary is set and the line's model is not `drama-3`, quote, generate, and retake warn. `saveShow` checks models through `fishSpeech`, not `fishModels()` (`knownTools`), or an API show cannot save `drama-3` while MCP is signed out or its enum differs.

## Open questions

1. **Default `drama-3`.** Not a refusal, and not `s2.1-pro`. Finding 5's warning covers an explicit other model.
2. **Refuse the quote** with `fish_api_key_missing` before any Fish call. A warning-plus-estimate is safe only if `quoteEpisode` cannot reach `fish.call`. It calls MCP as soon as `tools()` works.
3. **Requeue 429** only for status 429 plus the documented JSON error, same job, backoff, cap 5, reservation kept. Any other body is `needs_review`. `submitting` is set before `fetch`, so a crash is `recoverInFlight`, not a blind resend.
4. **Keep 503 on `needs_review`.** "Cannot process" does not prove the account was not billed.
5. **Reconcile to billed bytes × the known PVC multiplier**, not the reservation. Keeping the 16 inflates `charged` and `creditsPerByte`.

## Also required

- Release (settle 0) only for 400, 401, 402, 403, 404, 413, and 422 with a JSON error and no audio saved. 408, 409, and 3xx are `needs_review`. No `else settle 0`.
- Docs name no success content type. Accept a missing type, `audio/*`, or `application/octet-stream`. JSON or HTML is `needs_review`. Requiring `audio/*` holds a billed take; the next manual take charges again.
- `capabilities` (`provider-tasks.ts`) returns only an error when `fish.tools()` throws. Read `fish.provider` and `apiKeyConfigured` outside that try.
- Effective `api`: `saveShow` accepts the dictionary and latency on the static schema, with no MCP connection. Effective `mcp`: today's check, including "schema not known yet → keep and recheck". The early return (~line 748) compares `fishProvider`. `episodeShow` strips it. Generate, quote, and retake use `fishProviderOf` on the live show.
- Key stays in the environment: a boolean in status, never logged, stored, or put in `retainReceipt`.
- Rollback: 0.16.1 ignores `fish.provider` and extra show JSON; no migration. An MCP `isError` fails and `settleFish(0)` (`worker.ts` ~217). A thrown client error is already `submitting`, so the catch leaves `needs_review` and keeps the reservation. D11 should say that. Drain or cancel API jobs first. `resume` must not resubmit them.

## Sound

MCP jobs carry no `fish_path`, so an `if (api)` whose else is today's `Worker.run` stays byte-for-byte. In-flight work follows the job args, not a later toggle. The pre-send key check reserves nothing and never falls back to MCP. D12 matches `fishPicks` and Fish's leftmost-longest rule. `verified: false` stays, because a 200 does not prove the id was applied.
