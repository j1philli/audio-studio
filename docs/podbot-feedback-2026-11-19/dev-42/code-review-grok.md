# DEV-42 code review (grok)

Reviewed `git diff main...fish-api-toggle-2026-12-04` (HEAD `386ca89`). Line numbers are that commit. No Fish, OpenAI, xAI, or deploy calls. The HTTP state machine matches the as-built table: one POST, `submitting` until `<id>.download` is complete, 401/402/403/429 released in the same transaction as `failed` (`worker.ts` `failReleased`), every other answer `needs_review` with the reservation kept, local ffmpeg retries, repair reprocesses the retained file. No path falls back from API to MCP. `fish-settings.test.ts` is right to stop refusing every Fish key: the key is now the optional HTTP key, malformed keys and an unknown `fishProvider` are still refused, and sealing, precedence, and “never returned” live in `fish-api.test.ts`.

## Bugs

**1. Settlement can exceed the reservation.** `service/worker.ts:352` charges `billed × 2` when the voice is a known foreign PVC *at settle time*. The job was reserved at queue time (`fishCallEstimate`: bytes × 1 or 2, plus 16). A voice classified as PVC only after that (an MCP dry run calling `rememberFishVoice`) settles at `2 × bytes`. For any line longer than 16 bytes that is more than was reserved, so the owner’s credit limit can be passed. As-built says “×2 … as reserved.”

Fix: treat the voice as PVC only when `job.reserved >= fishCallEstimate(args, {billedFields, pvc: true})`, and `Math.min` that charge with `job.reserved`.

**2. A show that inherits the API path can be saved onto MCP with its dictionary still pinned.** `service/production.ts:781` sets `movesToMcp` only when the stored override is already `'api'`. A show with no override, global path `api`, and a `fishDictionary` can be saved with `fishProvider: "mcp"` and the pin left in place. If the discovered MCP schema has no `pronunciation_dictionary`, as-built says that save is refused. It is not. Quote and generate still refuse later (`fish_dictionary_unsupported`), so nothing is sent, but the pin is stored on a show that can no longer use it.

Fix: the path before the save is `stored.fishProvider ?? globalFishPath(store)`.

**3. The MCP per-call text limit blocks API generation.** As-built: `perCallTextLimit` applies only to MCP shows. Retakes honor that (`service/takes.ts:648`). `episode()` does not (`service/production.ts:1218`): it always adds the account limit to `issues`, and `generate` throws on any issue (`production.ts:1809`). A Fish line longer than the subscription plan’s per-call cap cannot be generated on the API path, which has no such cap. Tag-span checks should stay.

Fix: pass `perCallTextLimit()` into `sentTextIssues` only when `fishProviderOf` is `mcp`.

**4. A ranged generate with no Fish lines still demands the API key.** `service/production.ts:1815` calls `assertFishPathReady` when any *unqueued* Fish line exists, not when this call would queue one. `quote_episode` already filters with `options.lines`. Generating an OpenAI/xAI range on an API show with no key throws `fish_api_key_missing` and queues nothing, including the lines that do not use Fish.

Fix: require the key only when a Fish line in range would be queued (`fishLines.some(inRange)`).

**5. Upstream text is copied into the receipt and the job error, and a non-audio body is buffered whole.** `answerDetail` (`service/worker.ts:205`) does `response.text()` and only then slices to 4 KB. That string, and `String(error)` from transport failures (`worker.ts:247`, `:270`), is stored in the receipt and in `jobs.error`, which `get_episode` and `list_line_takes` return to agents. A proxy that echoes the bearer token puts the key in both. A huge `text/html` 200 is held in memory on the worker before the slice. Design: the receipt never holds the key.

Fix: read at most 4 KB and cancel the rest; strip the request key from that text, from `String(error)`, and from retained header values before `retainReceipt` and `review` / `failReleased`.

## Nits

- `worker.ts:235` treats a key that will not open (bad credential key) as “not configured” and releases. Nothing was sent, so the credit outcome is safe, but the job text disagrees with Settings’ “Can’t be read.” Use the open error when `key()` throws.
- `studio/app.contract:2766` says the API is “priced per character.” Fish bills UTF-8 bytes.
- `speechArguments` will copy a cast `options.fish_path` over the schema default because `fish_path` is a schema property. Ajv `const: 'api'` then fails the generate, so it does not fall through to MCP. Reject `fish_path` the same way as `pronunciation_dictionary`.

## UI (checked, not bugs)

The HTTP API card is rendered only when `fishProvider != ""`. `providerRow` sets that to `''` unless the service sends `mcp` or `api`, so a 0.16.1 service hides the card (covered in `studio/tests/provider-settings.test.ts`). The limit card’s Save sends Fish `key: keep` and omits `fishProvider` (`members-settings.contract` `saveProvider`). The key field is cleared on a successful save (`afterProviderSaved`) and when leaving Settings (`clearSettingsSecrets`). The missing-key warning is the refusal copy, not a fallback.

## Rollback

The gate in DESIGN.md is the right one. Jobs this worker will still submit or download are exactly `queued`, `held`, `submitting`, `waiting`, and `downloading`. API lines can sit in `held` (a sibling in `failed` or `needs_review`) before any POST, so they belong in the count. `needs_review` and `failed` are not picked up again; repair on 0.16.1 has no audio URL and does not call `text_to_speech`. Finished API jobs keep `fish_path` in `args`, so they do not match an MCP reuse key. The service does not enforce the gate; the operator steps are the control.

## Test gaps

No test for (1) PVC classification changing between reserve and settle, (2) global `api` with no show override saved to `mcp` while a dictionary remains and the MCP schema lacks the field, (3) `get_episode` / `generate_episode` of an over-long API line, (4) `generate_episode` `{lines}` that includes no Fish line when the API key is unset, (5) a response or transport error that contains the bearer token. 3xx, 401/402/403/429, empty and broken bodies, restart-during-`submitting`, and repair-without-a-second-POST are covered.
