# DEV-42 code review: opus

Target: `git diff main...fish-api-toggle-2026-12-04` (commit 386ca89). `bun test ./service/fish-api.test.ts ./service/fish-settings.test.ts`: 24 pass, 0 fail.

Note: while I was reviewing, uncommitted edits appeared in the working tree (`scrubKey`/`readPrefix` in `fish-api.ts`; the `movesToMcp` and text-limit changes in `production.ts`). I reviewed the commit. Where an uncommitted edit already covers a finding, the finding says so.

## Real bugs

### 1. The API key can leak into a job error and its receipt, and the line is wrongly held for review (secret, money)
`service/fish-api.ts:129-134` refuses only `\u0000- ` and `\u007f`. Any other non-ASCII character passes, including a zero-width space (U+200B), a non-breaking space (U+00A0) or a curly quote. Those are common in a pasted key. Both a key saved in Settings and the env key go through this check (`config.ts` `fishApiKey()`).

Bun refuses such a header value before sending anything, and the error text contains the value. I checked this locally against 127.0.0.1, with no Fish call:
```
TypeError: Header '14' has invalid value: 'Bearer TESTKEY​X'
```
`worker.ts` `runApi` catches that rejection from `speak()` and:
- writes `String(error)` into the retained receipt (the `<id>.receipt-*.json` file and the `job.provider-receipt:<id>` setting);
- writes it into the job's `error` through `review()`.

Agents can read both through `get_episode`, `list_line_takes` and `get_take_response`. So the full key reaches agent-visible output, a file on disk and the database.

It also does the wrong thing with money. Nothing was sent, yet the line goes to `needs_review` with its reservation held, its siblings are `held`, and the message says Fish "may have charged".

**Fix:**
- Restrict the key to printable ASCII: `/^[\x21-\x7e]+$/`.
- In `runApi`, build and check the request headers (`new Headers({...})`) **before** `update('submitting')`, and send a failure there through `failReleased`.
- Run every transport error through the uncommitted `scrubKey` before storing it. `scrubKey` is not wired into `worker.ts` yet.
- Add a test with a key containing U+200B: the line should end `failed`, released, with no `t.sent`, and no key text anywhere in `jobs.error` or the receipts.

### 2. `save_show` skipped the "moves to MCP" check for a show that inherited `api` from the global setting
In the committed `production.ts`, `movesToMcp` tested `stored?.fishProvider === 'api'`. A show with no override, on global `api`, with a pinned dictionary, could be saved with `fishProvider: "mcp"` against an MCP schema that lacks the field, and the save was kept. That breaks the "As built" `save_show` rule.

There was no money impact, because `fishSendIssue` refuses again at quote, generate and retake. **The uncommitted edit fixes this** (`before = stored.fishProvider ?? globalFishPath`). It still needs a test.

A related point that is documented rather than a bug: the owner switching the **global** setting from `api` to `mcp` moves every non-overriding pinned show without a check. That is acceptable as long as generate refuses, but the Settings card could warn about it.

### 3. The MCP per-call text limit still applied to API shows at `generate_episode`
In the commit, `production.ts` `episode()` built `sentIssues` with `this.perCallTextLimit()` whatever the path, and `generate` throws on `episode.issues` (line 1809). Retake was path-aware; generate was not. That contradicts "Text limits" in "As built". **Fixed in the uncommitted edit** (`textLimit` is now MCP-only). It needs a test: an API show with a long line, with `perCallTextLimit` stubbed to a small number.

## Money safety: verified as correct
- Refusals (401, 402, 403, 429) and success each update the status and settle in one transaction.
- Uncertain outcomes keep their reservation and are never re-POSTed (the test at line 408 ticks five more times).
- Redirects use `redirect: 'manual'`. The job stays `submitting` until the rename, so a crash there is reviewed.
- There is no MCP fallback: `isApiJob` branches before any `quote` or `fish.call`.
- Repair only reprocesses the retained file. `resume()` refuses a failed API job, because it has no `audio_url` and no `task_id`.

### Nits on money
- **PVC multiplier (`worker.ts`, success branch):** `charged` recomputes the ×2 from the current `fishPvcVoices()`. It is not "as reserved". A voice learned as PVC (from an MCP dry run on another show) after enqueue settles above its reservation. Fish's API docs also give no PVC multiplier, so the ×2 likely overstates spend against the owner's cap. Either record the multiplier at enqueue, or settle at `billed` on the API path.
- **Settlement failure:** if the success transaction throws (for example, the DB is busy), the outer `catch` retries `downloading`, and after 5 tries marks the line `failed` with `charged` NULL and `.download` kept. The line is paid for but reported as failed. Prefer `review()` for API jobs in that catch.
- **Unbounded error body:** `answerDetail` reads the whole body with `response.text()`. The uncommitted `readPrefix` fixes this once it is wired in.

## Secret handling, otherwise
Apart from finding 1, key handling is sound:
- The key is sealed, and only `apiKeyConfigured`, `apiKeySource` and `apiKeyError` are reported.
- Events store only `key_action`, and receipts keep allow-listed response headers.
- Only the owner's route can change the key.
- Zod 3.25 messages carry no input values, so a malformed env key never appears in `apiKeyError`. Its message is a raw ZodError dump, though; a friendlier one would help (nit).

## The MCP path
- MCP arguments are unchanged: `speechArguments` copies schema defaults, and the MCP schema has no `fish_path`. A cast option `fish_path` is refused by `!Object.hasOwn(properties, key)`.
- `creditsPerByte` now excludes API rows. That is right.
- The `fish-settings.test.ts` change is correct. `replace` and `remove` are now legitimate. The refused list keeps a malformed key (`'two words'`) and adds an unknown `fishProvider`. The added status fields are additive.

## HTTP mapping and state machine
It matches the "As built" table. One minor point: `failReleased` does not check the current status. If the job was cancelled after the `queued` read (when its episode is deleted), a missing key or bad arguments overwrite the cancellation with `failed`. Add a `status='queued'` guard there.

## App UI
- **Old service:** the card is gated on `p.fishProvider != ""`, and `providerRow` blanks the field on an old service. Correct, and tested.
- **Limit card:** its Save sends `keep`, an empty key, and an empty path for Fish. Correct.
- **Key field:** it is cleared by `afterProviderSaved`, `loadProviderForm` (on a revision change), `clearSettingsSecrets` and `setProvider`. Correct.
- **Nit, Remove:** "Remove saved key" also sends the picker's current `fishPath`. A user who changed the picker without saving and then presses Remove also switches the path. That could leave the path on `api` with no key. For `remove`, send `fishPathNow`.
- **Nit, typed limit:** saving the API card bumps the revision, so `loadProviderForm` discards a limit typed but not yet saved on the limit card.
- **Gap:** `app.test.contract` has no tests for the card: visibility, the button's disabled state, clearing the key, or the warning.

## Rollback to 0.16.1
The corrected D11 and the gate are right. The gate's status list covers every state that 0.16.1 could resubmit: `held` reaches `queued` through `resume`, and `downloading` with a non-URL `result` fails in old code without a POST. `needs_review` is safe to leave, because old `resume` refuses it and old repair finds no URL. Two gaps:
- Step 1 says to "clear every show's `fishProvider`", but there is no bulk tool. Give the SQL (`json_remove(data,'$.fishProvider')`) or a per-show `save_show` loop.
- On 0.16.1, `creditsPerByte` would include finished API rows, which have exactly 1 credit per byte, in the MCP calibration. That is harmless but nudges the MCP estimates toward 1.0. It is worth a line in the note.

## Test gaps
1. A non-ASCII key (finding 1), and a key that is never in errors or receipts after a transport failure.
2. An API show with a pinned dictionary on the global `api` path, saved to `mcp` (finding 2).
3. The API path ignoring `perCallTextLimit` at generate (finding 3).
4. Settlement for a PVC voice on the API path.
5. `apiKeyError` for a sealed key that won't open: an API show is refused at generate, and a queued job ends `failed` and released.
6. The app's HTTP API card in `app.test.contract`.
