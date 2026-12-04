# DEV-42 code review (Fable)

**Target:** `git diff main...fish-api-toggle-2026-12-04` at 386ca89.
**Verdict:** no double-charge, blind re-POST or MCP fallback found. One real secret bug and one real money-accounting bug in the committed diff, then smaller items.

**Checked:** read the whole diff; ran `bun test ./service/fish-api.test.ts` (14 pass) and `./service/fish-settings.test.ts` (10 pass); reproduced bug 1 locally with `fetch` to `127.0.0.1` (no outside call).

**Note:** the working tree changed while I reviewed (uncommitted edits to `worker.ts`, `fish-api.ts`, `production.ts`). Findings are against the commit; I say where the uncommitted edits already cover one.

## Real bugs

### 1. A key with a non-Latin-1 character leaks into receipts and job errors (secret + money)
- **Where:** `service/fish-api.ts:134` (key syntax), `service/worker.ts:250-256` (the `speak` catch).
- **Problem:** the key check refuses only ASCII control characters, space and DEL. A pasted key carrying a zero-width space (U+200B) or any character above U+00FF is saved. Bun then rejects the request before sending, with `TypeError: Header '…' has invalid value: 'Bearer <the whole key>'`. The commit writes `String(error)` into the receipt file, the `job.provider-receipt:` settings row and `jobs.error`.
- **Failure:** the owner pastes a key with a leading U+200B. Every API line lands in `needs_review` with the key in its error. `redact()` only masks `Bearer` followed by 16+ ASCII characters, so a leading bad character leaves the key readable to agents through `get_episode`, `list_line_takes` and `get_take_response`. It is unsealed on disk in every case.
- **Second effect:** nothing was sent, yet the line is `needs_review` with its reservation kept and its siblings `held`.
- **Fix:**
  - Limit the key to printable ASCII (`^[\x21-\x7e]+$`) for both the saved and the environment key.
  - Build the `Headers` before marking `submitting`; a failure there is `failReleased` with a fixed message.
  - Never store raw transport error text.
- **Working tree:** the uncommitted `scrubKey` removes the key from the text. The charset and the "not sent, yet under review" part are still open.

### 2. A response body that outlives the 180 s timeout loses paid audio
- **Where:** `service/fish-api.ts:220`, `service/worker.ts` (download block in `runApi`).
- **Problem:** `AbortSignal.timeout(180 s)` covers the body stream as well as the headers. API shows also skip `perCallTextLimit`, so nothing bounds the length of one call.
- **Failure:** a long drama-3 line streams for more than 180 s. The stream aborts, the staged file is deleted, and the line is `needs_review` with "Fish has likely charged". The only way forward is a retake, which pays again and times out again.
- **Fix:** time out the wait for headers separately from a stall timeout on the body (reset per chunk), and give API lines a per-call byte limit of their own. Add a test with a slow stream.

### 3. `save_show` misses a move to MCP when the show inherited the API path
- **Where:** `service/production.ts`, `movesToMcp` in `saveShow`.
- **Problem:** it compares `stored?.fishProvider === 'api'` only. With the global path `api` and no show override, saving `fishProvider: "mcp"` on a show with a pinned dictionary is accepted, against the as-built rule. It is caught later at quote and generate, so no money is at risk.
- **Working tree:** the uncommitted edit fixes this. Add a test.

## Smaller items

- **429 strands the episode** (`worker.ts:312`). It fails one line and releases it, which is safe. The sibling rule then holds every other line, and `resume_episode` refuses a failed line with no result, so one transient 429 needs a retake, an adopt and a resume. Consider `held` for 429 so resume re-queues it.
- **IPA picks refuse on API** (`studio/script.ts:1034`). The API schema has no `instructions` field, so a show with an IPA or provider-notation pick that the dictionary does not cover is refused at generate after switching to `api`. Freeform retake directions also become inline-tags only, and personality is no longer sent. All safe, but none is in DESIGN.md or the tool notes.
- **×2 for foreign PVC on API** (`worker.ts`, `charged = billed * …`). The API bills bytes; the ×2 is an MCP rule, so the ledger overstates API spend for those voices. Safe direction. If the voice is learned as PVC after reserving, the settle exceeds the reservation with no limit check.
- **`answerDetail`** buffers the whole error body before slicing to 4 KB. The uncommitted `readPrefix` fixes it.
- **Path changes are not in `provider_configuration_events`** (`config.ts:212`): only `cap` and `key_action` are recorded, though the draft said the change is logged.
- **`assertFishPathReady`** reports "no key configured" when the saved key cannot be opened. Say "can't be read", as `apiKeyError` does.
- **Pre-send transport failures** (DNS, refused connection) go to `needs_review`. Conservative and matches the table; noted only because the spec said definite pre-send failures release.

## MCP path
Unchanged as far as I can trace. `fishSpeech`'s MCP branch reads the same live and last-known schema, MCP arguments cannot carry `fish_path` (not a schema property, so `speechArguments` refuses it), and the dry-run flow is untouched.

One deliberate behaviour change: `saveShow` now checks the merged dictionary and latency, so saving only `fishLatency` on an MCP show whose stored dictionary the schema no longer takes is refused where 0.16.1 kept it.

The `fish-settings.test.ts` change is right. The old cases asserted that `replace` and `remove` are refused, which is the behaviour DEV-42 removes; a malformed key and an unknown path are the correct replacements.

## App
- Limit Save sends `keep`, an empty key and no path: correct.
- The card is hidden for an old service: correct.
- The key field is cleared after a successful save, on a revision change and on leaving Settings: correct.
- **Nit:** the two cards share `providerKey`, so a limit Save clears a key being typed in the API card.
- **Nit:** "Remove saved key" also saves an unsaved path choice, and is not disabled on a stale revision.

## Rollback
The gate query covers the right states, and 0.16.1 cannot re-POST an API job. One gap: an API line in `needs_review` with a retained `<id>.download` cannot be repaired on 0.16.1 (the old repair wants a URL or task id). Add "repair these first" to the gate.

## Test gaps
1. A key with U+200B or a non-Latin-1 character (bug 1).
2. A slow body past the timeout (bug 2).
3. An agent token getting 403 on `POST /v1/providers/settings` with a Fish key.
4. The key absent from `jobs.error`, receipts and logs after a transport error.
5. A crash after `<id>.download` is renamed but before `downloading` is recorded: review, then repair recovers with no second POST.
6. Ownership lost during the request.
7. The key removed between enqueue and the worker.
8. A 200 with no content type and a JSON body.
9. `generate_trial` refusing `fish_path`.
10. No contract-level test that the card is hidden (only the row mapping is tested).
