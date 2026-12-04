# DEV-42: Fish provider toggle (MCP or API), with the dictionary on the API path (design)

**Status:** built Dec 4 2026 after design reviews by Sol, Astra, Opus, Fable, Grok, Neon and Argon ([design-review-*.md](.)). **The "As built" section below overrides the draft that follows it wherever they differ.** Originally a draft for review, Dec 4 2026. Branch `fish-api-toggle-2026-12-04`, from `main` 269f0d2 (live MCP 0.16.1, schema 13).
**Inputs:** the relayed spec (below), Pod Bot's dictionary handoff [fish-dictionary.md](fish-dictionary.md), and the DEV-41 records in [../dev-41/](../dev-41/RESPONSE.md).
**Scope:** build only. No deploy, no key on any server, and no real Fish call (MCP or HTTP) in tests or anywhere else.


## As built (after the design reviews)

### Decisions
- **API model default:** `drama-3`. The MTG Lore rules are IPA, which only drama-3 reads. All seven reviewers agreed. The draft's `s2.1-pro` is gone. A cast member may still pin another model from the API enum. If a show pins a dictionary while using a non-drama-3 model, its IPA rules are ignored by Fish. This is not refused yet (see "Not done").
- **Path marker:** `fish_path` is a schema property `{const: 'api', default: 'api'}` in `FISH_API_TTS_SCHEMA`.
  - `speechArguments` copies schema defaults, so every API line, reuse estimate, quote and retake gets the marker from the same builder. No call site adds it by hand.
  - The marker validates against the API schema, and `fishApiRequest` strips it before sending.
  - It is the only field besides `model` with a default, so latency and the other controls are sent only when set.
- **Missing key:** refused with `fish_api_key_missing` on quote, generate and retake (only when the request has Fish lines, and after the retake replay check). Nothing is reserved, and nothing falls back to MCP.
- **HTTP outcomes:** `fetch` uses `redirect: 'manual'`, so a 3xx is never followed or replayed.

| Answer | Status | Reservation |
|---|---|---|
| 2xx with audio (or no or octet-stream type), stored whole as `<id>.download` | `downloading`, then processed locally; `succeeded` | Settled at billed bytes (×2 for a known foreign PVC, as reserved), in the same transaction as `succeeded` |
| 401, 402, 403 | `failed` (401 says replace the key; 402 says add API credit) | Released (0), in the same transaction |
| 429 | `failed` ("too many at once; retake shortly"). Fish documents 429 as a rejected request; there is no automatic retry, since an unverified 429 could come from a proxy. | Released (0) |
| Any other status (3xx, other 4xx, 5xx incl. 503), transport error or timeout, a non-audio or empty 200, a broken stream | `needs_review`, with a bounded receipt (status, allow-listed headers, a bounded error excerpt) | Kept |
| A restart while `submitting` | `needs_review` (`recoverInFlight`) | Kept |
| Processing (ffmpeg) fails on a stored download | Retried locally up to 5 times with backoff, then `needs_review`. Never POSTed again; the download is kept. | Kept until success |

- **Settlement basis:** the ×2 foreign-PVC factor is the one the line was reserved with (read back from its reservation), so a voice reclassified after enqueue changes nothing. A charge is never above the reservation.
- **Secrets in diagnostics:** every string that came back from upstream (error bodies, allow-listed header values, content type, transport and stream errors) has the request's key removed before it reaches a receipt, job error or log. Error bodies are read through a 4 KB bounded stream read, and the rest is cancelled.
- **Key syntax:** a key must be printable ASCII (no spaces, zero-width or other non-ASCII characters), checked when saved and when read from the environment. The request headers are built and checked before the job is marked `submitting`; a failure there fails the line and releases it (never "may have charged").
- **Timeouts:** 180 s for Fish's answer to start (status and headers), then up to 10 minutes for the audio body (`downloadMedia`'s own deadline), so a long line isn't cut off mid-stream.
- **Publishing failures:** if the final success transaction throws, the paid line goes to `needs_review` (download and reservation kept), and the generic worker retry also ends a downloaded API line in `needs_review`, never `failed`. A refusal never overwrites a job cancelled meanwhile.
- **Status ordering:** the job stays `submitting` until `<id>.download` is complete on disk. A crash or broken stream before then is reviewed, never resent.
- **Download repair:** for an API job, repair reprocesses the retained `<id>.download` locally. If the file is gone, it says to restore from backup. It never sends a request.
- **Calibration:** API rows are excluded from the MCP `creditsPerByte` calibration. API quotes use 1 credit per byte, labelled `source: 'api_bytes'`.
- **Text limits:** the MCP account's `perCallTextLimit` applies only to MCP shows (episode issues, generate and retake). The paired-tag span check applies on both paths.
- **Ranges:** `generate_episode` with `lines` needs the API key only when the range holds a Fish line.
- **`generate_trial`** (`FishTasks.queue`) stays MCP-only and refuses `fish_path`.
- **`save_show`:** it resolves the path this save leaves the show on (the incoming override, else the stored one, else the global value) and the merged dictionary and latency, then checks them against that path's schema. One save can switch to `api` and pin a dictionary. A save that moves a pinned show to `mcp` (from its own API override or from an inherited global API path) is refused unless the same save clears the pin, or MCP's schema has the field. When no MCP schema has been discovered yet, DEV-41's rule still holds: the save is kept and checked again at quote, generate and retake.

### The API key (scope added Dec 4: Settings UI)
- **Sources:** a key the owner saves in Settings wins. Otherwise the service reads `AUDIO_STUDIO_FISH_API_KEY`.
- **Storage:** the saved key is sealed with the service's credential key (`Credentials`, purpose `provider.credential:fish-api`), like the OpenAI and xAI keys. It is never returned by any route, tool, receipt or log.
- **Reporting:** `GET /v1/providers` (fish) and `get_provider_capabilities` report `apiKeyConfigured`, `apiKeySource` (`ui` for a key saved in Settings, `env` for the environment variable, or null) and `apiKeyError`. This lets the owner check the key without a Fish call.
- **Who can change it:** only the owner, through `POST /v1/providers/settings` with `provider: "fish"` and `key: keep | remove | replace`. This is the same owner-only route as the limit; agents get 403. A malformed key (whitespace or control characters) is refused.
- **App:** Settings › Providers › Fish Audio has a new **HTTP API** card. It appears only when the service reports `fishProvider`, so an older service hides it.
  - **Path picker:** "Send voices through": Fish connection or HTTP API.
  - **Key status:** Not set, Saved, Set on the server, or Can't be read.
  - **Key field:** a write-only "New key" password field ("Unchanged" when one is saved), cleared after a save and when leaving Settings.
  - **Buttons:** Save, and "Remove saved key".
  - **Warning:** choosing HTTP API with no key says Fish voices will be refused, not sent another way.
  - **Check key:** re-reads the key's status on the service (format and whether it can be opened) via `GET /v1/providers?account=cached`, which skips the Fish balance read, so it never contacts Fish.
  - **Footer:** the key is used only when voices go through the HTTP API.
  - **Limit card:** its Save always keeps the key and path. "Remove saved key" keeps the saved path (it sends none), and waits for the form to load.
- **Web console** (the service's own page at the service address, owner session): a "Fish HTTP API" section with the same path picker, a write-only key field, Save, Check key and Remove saved key. It needs no app release.
- **Options:** `fish_path` is refused as a voice or take option, like `pronunciation_dictionary`.

### Rollback to 0.16.1 (corrects D11)
D11 was wrong. On 0.16.1, a queued API job would go to MCP `text_to_speech` with `fish_path` in its arguments. A schema refusal there may land in `needs_review` with its reservation held, and an MCP server that ignores extra keys would bill it over MCP.

Rollback therefore needs a gate first:
0. Pause writers for the whole downgrade: stop Pod Bot (and any other agent) from generating or saving shows, for example by asking it to stop or revoking its connection, and don't generate from the app. Otherwise a `save_show` could set an API override and queue a new marked job after the check.
1. Set the global path to `mcp` (Settings, or `POST /v1/providers/settings` with `fishProvider: "mcp"`) and clear every show's `fishProvider` (`save_show` with `fishProvider: null` per show; `SELECT id FROM shows WHERE json_extract(data,'$.fishProvider') IS NOT NULL` lists them). In the same save, also clear any dictionary or latency pin the MCP schema rejects; otherwise the save that removes the override is refused.
2. Repair (or decide) any API line in `needs_review` that has a retained `<id>.download` while 0.17.0 is still live: 0.16.1 can't reprocess API downloads. Then wait until no job carrying `fish_path` is in `queued`, `held`, `submitting`, `waiting` or `downloading`. Check with `SELECT COUNT(*) FROM jobs WHERE json_extract(args,'$.fish_path') IS NOT NULL AND status IN ('queued','held','submitting','waiting','downloading')`, which must be 0. Cancel, or let finish, any that remain.
3. Clear dictionary pins on shows returning to MCP if the MCP schema lacks the field.

Finished API jobs are rollback-safe: their takes stay, and their marked arguments never match an MCP reuse key. One small effect remains: 0.16.1's MCP estimate calibration (`creditsPerByte`) would sample settled API rows, which only shifts offline estimates.

### Not done (and why)
- **Dictionary on a non-drama-3 API model:** no warning or refusal yet. The default is drama-3 and the MTG Lore narrator pins drama-3. A rule would need to know each dictionary's notation (IPA or CMU), which the pin does not record.
- **Magic-byte audio check:** an `audio/*` 200 that isn't really audio fails ffmpeg processing, which retries locally and then goes to `needs_review`. That outcome is safe (nothing resent, reservation kept), so no separate check was added.
- **`format: wav`** (Neon) instead of mp3: kept mp3 (Fish's default), since processing transcodes either way. Changing it later only changes the body.
- **Bounded 429 backoff** (Neon, Sol): not built. 429 fails and releases, which is the safe choice when the rejection can't be verified as Fish's. A retake is one call.

## Original draft

## Spec, in short
1. **The toggle.** `fishProvider` is `mcp` or `api`.
   - It has a global value (default `mcp`, owner-settable through the existing provider settings) and an optional per-show override in `save_show` (`null` clears it). The effective value is the show's override, else the global value.
   - `get_provider_capabilities` (fish) reports the global value and a boolean for whether the API key is configured. Show data reports the effective value.
2. **The MCP path stays exactly as today.** Existing tests keep their expectations unchanged.
3. **The API path.**
   - `POST https://api.fish.audio/v1/tts` with `Authorization: Bearer <AUDIO_STUDIO_FISH_API_KEY>`, an optional new environment variable.
   - A missing key is refused with a typed error before any reservation, and the service never falls back to MCP.
4. **Model.** Both paths use `drama-3`. On the API path the model goes in a request header.
5. **Dictionary.** The API path sends `pronunciation_dictionary: [{id, version}]` from the show's `fishDictionary` on quote, generate and retake.
   - Covered names skip the respelling, as in 0.16.0.
   - The dictionary and the provider path are logged per take.
6. **Saving a dictionary.** `save_show` accepts `fishDictionary` when the effective provider is `api`, and still refuses it on `mcp` when the live schema lacks the field. `fishLatency` works on the API path.
7. **Billing.**
   - 1 credit = 1 UTF-8 byte on both paths. The service reserves before the HTTP call and reconciles after.
   - An uncertain submission goes to `needs_review` and is never retried blindly. A definite pre-send failure releases the reservation.
   - A quote is an honest byte estimate and never makes a billable call.
8. **Switching.** Toggling doesn't disturb in-flight jobs. The provider is recorded per job, and take reuse differs by provider.
9. **Tests** use mocked HTTP only.
10. **Schema.** No migration; the database stays at v13.

## What Fish's documentation says (read Dec 4, docs.fish.audio)
- **Model.** It's a **header**, `model`, with enum `s1, s2-pro, s2.1-pro, s2.1-pro-free, drama-3, s3-pro, s3-pro-free`. The default is `s3-pro`, and an unknown or missing value falls back to `s3-pro`. So the service always sends the header and validates it against the enum.
- **Body** (JSON):
  - `text` is required.
  - `reference_id` is a string.
  - `format` is `wav|pcm|mp3|opus`, default `mp3`.
  - `latency` is `low|normal|balanced`, default `balanced`.
  - `normalize` is a boolean, default true.
  - `chunk_length` is 100–300, default 300.
  - `temperature` and `top_p` are 0–1.
  - `prosody` is `{speed, volume, normalize_loudness}`.
  - `language` is a BCP-47 tag up to 35 characters, used only for normalization.
  - `pronunciation_dictionary` is a reference form `[{id, version}]` with at most 3 items, or an inline form; the two can't be mixed.
  - Inline `references` need MessagePack, so they're out of scope.
- **Response.** A 200 with `Transfer-Encoding: chunked`; per the examples the body is raw audio bytes (`--output speech.mp3`). No usage, billing or request-id header is documented.
- **Errors.** 401, 402, 403 and 503 are documented with JSON bodies `{status, message, reason}`. The pricing page adds 429 at the concurrency limit, sent without `Retry-After`. 400, 422 and 500 aren't documented.
- **Billing.** "Measured in millions of UTF-8 bytes". drama-3 lists at $50/M, with a launch price of $10/M through Dec 14, 2026. Phoneme rules never change the billed length; alias rules do (and this dictionary has none).
- **No quote.** There is **no dry run or free estimate** for TTS on the API.
- **Dictionaries.** An unresolved id or version is silently dropped. IPA values work only on drama-3; the MTG Lore v1 rules are IPA.

## Design

### D1. Global setting
- **Storage.** A settings row `fish.provider` (`'mcp' | 'api'`); no row means `mcp`. No table changes.
- **How the owner sets it.** The existing owner route `POST /v1/providers/settings` with `provider: "fish"` takes a new optional field `fishProvider: "mcp" | "api"`. The existing `expectedRevision`, `key: {action: "keep"}` and `cap` stay required, the revision is bumped, and the change is logged in `provider_configuration_events`. The `key_action` column records `keep` and the cap is unchanged.
- **Compatibility.** The app sends no `fishProvider`, so nothing changes for it.
- **Reporting.** `GET /v1/providers` adds `fishProvider` and `apiKeyConfigured` to the fish entry. The app skips the fish entry (`saveProviderAvailability`), so installed apps are unaffected.
- **Agents can't set the global value.** They can only set a show's override through `save_show`.

### D2. Per-show override
- **Input.** `save_show.fishProvider: 'mcp' | 'api' | null`, stored in `shows.data` with the same omit-keeps / null-removes rules as `fishDictionary`. It counts toward the "changed" comparison. `episodeShow()` strips it from episode snapshots, as it does the pin.
- **Effective value.** `production.fishProviderOf(showId)` returns the show's value, else the global value.
- **Reporting.** Show output (the `save_show` reply and the shows list) reports both `fishProvider` (the override, or null) and `fishProviderEffective`. `get_episode` reports `fishProvider` at the top level, as the effective value.

### D3. One speech schema per path
`production.fishSpeech(showId, {live})` returns `{path, schema}`:
- **`mcp`** returns the live (or last-known) MCP `text_to_speech` schema, exactly as today's call sites read it.
- **`api`** returns a static `FISH_API_TTS_SCHEMA` (new file `service/fish-api.ts`), written in the **MCP argument names** so every existing reader of `jobs.args` keeps working:
  - `text`, `voice_id`, `model` (the enum above), `language`, `latency`, `normalize`, `chunk_length`, `temperature`, `top_p`, `prosody` and `pronunciation_dictionary` (reference form, at most 3).
  - It has **no `dry_run`**, so the worker never tries a dry-run quote on this path.
  - It needs no MCP connection: the API path works while Fish's MCP connection is signed out.

Every current site switches to it:
- `credit-plan.ts`: the known schema and the live schema
- `production.ts`: the model list, the `save_show` check, the reuse plan and `generate`
- `takes.ts`: the known schema and the retake

The MCP branch is byte-for-byte today's code.

### D4. Marking the path in the job arguments
- On the API path, `speechArguments(...)` output gains the reserved key `fish_path: 'api'`, set after `speechArguments`. It's refused as a voice option, in the same way `pronunciation_dictionary` is.
- MCP arguments get no new key, so they are unchanged.
- **Consequences.**
  - `stableJSON(args)` differs by path, so `reusableFish` never reuses a take across paths, and cached quotes don't match across paths. Neither needs extra code.
  - The per-job provider is `args.fish_path ?? 'mcp'`. It's reported as `lines[].fishProvider` and `takes[].fishProvider`, read with `json_extract(j.args, '$.fish_path')`.
- **Model default.** When a cast member names no model:
  - The MCP schema's own default applies today.
  - The static API schema sets `model.default` to `s2.1-pro`, which is what `save_show` documents as the Fish default, so the header never falls back to Fish's `s3-pro`.
  - The MTG Lore narrator sets `drama-3` explicitly.
  - **(Question for review.)**

### D5. Worker: submitting on the API path
`Worker.run` branches when `args.fish_path === 'api'`:
1. It skips the dry run, so the reservation stays the offline estimate.
2. It checks the key. If the key is missing now (the env var was removed after the job was queued), that's a pre-send failure: the job becomes `failed` with code text "Fish API key not configured", and `settleFish(id, 0)`.
3. It sets status `submitting`, as today, so a crash mid-call goes through `recoverInFlight` to `needs_review`.
4. It sends the request:
   - `fetch(FISH_TTS_URL, {method: 'POST', headers: {Authorization, 'Content-Type': 'application/json', model}, body, signal: timeout(180 s)})`.
   - The body is the arguments without `fish_path` and `model`, with `voice_id` renamed to `reference_id` and an explicit `format: 'mp3'`.
   - `fetch` is injected (a `FishApi` object holding `{key(), fetch}`), so tests mock it.
5. It classifies the result:

| Outcome | Status | Reservation | Retry |
|---|---|---|---|
| 200 with an audio content type: the stream goes to `<id>.download` through `downloadMedia`, then the existing processing, `succeeded` and `onSucceeded` | `succeeded` | Reconciled to the **billed bytes** (`fishBilledBytes(args)`, the documented unit). If Fish ever sends a usage header, that wins. | — |
| 400, 401, 402, 403, 404, 413 or 422 (Fish rejected the request; no synthesis) | `failed`, with `HTTP n: message` from Fish's `{status, message, reason}`. 401 says the key is wrong; 402 says the account has no API credit. | Released (0) | No |
| 429 (concurrency limit; not synthesized) | Back to `queued` with backoff, up to 5 times, then `failed` | Kept while queued; released on `failed` | Backoff |
| 5xx, a timeout, a network error after sending, a 200 whose stream breaks, or a 200 that isn't audio | `needs_review`, with the receipt kept | Kept (uncertain) | Never automatic |

6. **Receipt.** `retainReceipt(id, {path: 'api', status, contentType, bytes, headers: <non-secret allow-list>, error?})`. It never holds the key or the request headers.
7. **Repair.** `repairDownload` has no URL or task id for an API job, so it returns the existing "restore from backup" message.

### D6. Refusals before anything is reserved
- **When.** `generate_episode`, `request_line_retake` and `quote_episode`, for a show whose effective provider is `api` while the key is unset.
- **What.** `Invalid('Fish API key is not configured (AUDIO_STUDIO_FISH_API_KEY). Set it on the server, or switch the show to fishProvider "mcp".', {code: 'fish_api_key_missing'})`. Nothing is reserved or queued, and the service doesn't fall back to MCP.
- **Why quotes too.** A quote refuses for consistency, so a user doesn't plan spend on a path that can't run. **(Question for review: or should the quote return the estimate with a warning?)**
- **Dictionary checks.** `fish_dictionary_unsupported` and `fish_latency_unsupported` still come from `fishSendIssue(schema)`, where the schema is the effective path's. On `api` the static schema has both fields, so they pass.

### D7. Quotes on the API path
- No dry run exists, so `quote_episode` and the worker use the offline estimate: billed bytes × (2 for a known foreign PVC, else 1) + the 16-credit margin, labelled `estimate: true`.
- The output gains `fishProvider` and `unit: "credits = UTF-8 bytes of text sent (tags included); on the API path Fish bills USD per million UTF-8 bytes"`.
- The worker reconciles a successful call down to the billed bytes.

### D8. Credit limits, reuse and idempotency
- The same paths run on both providers:
  - `store.enqueue`, request keys and replays (`replayOrRefuse` isn't on main, so main's own checks apply)
  - the owner and per-show credit caps
  - `reusableFish`
  - the job record
- The MCP account's balance and per-call text limit (`get_credit_balance`) apply only when MCP is connected; API spend is limited by the owner's cap and by Fish answering 402.

### D9. Capabilities
`get_provider_capabilities {provider: 'fish'}` adds:
- `fishProvider` (the global value)
- `apiKeyConfigured` (a boolean only)
- `api: {url, modelHeader: 'model', models: [...], schema: FISH_API_TTS_SCHEMA, billing}`

When the global value is `api` and MCP is signed out, it still answers for the API path. `GET /v1/providers` shows the same boolean, which gives the owner a way to check the key without a Fish call.

### D10. Environment
- `service/env.ts` adds `AUDIO_STUDIO_FISH_API_KEY` as optional; `Env.fishApiKey` holds it.
- The key is never logged, echoed, stored in the database, or included in an error or receipt.
- The README's environment list documents it.
- Nothing is set on any server. Adding it to the Coolify app is a later, approved step.

### D11. Versions (superseded: see "Rollback to 0.16.1" under As built)
MCP `0.17.0`, schema 13, no migration, so a rollback to deploy-25 (0.16.1) keeps working:
- Old code ignores `fish.provider`, `shows.data.fishProvider` and `args.fish_path`.
- Any API jobs still queued after a rollback would go out over MCP with `fish_path` in their arguments. The MCP schema has `additionalProperties: false`, so MCP refuses them and the jobs fail. Nothing is charged.
- The rollback note says to drain or cancel API jobs before rolling back.

### D12. Possessives
- A covered pick (for "Teferi") is dropped before respelling, so "Teferi's" is sent as written.
- Fish matches keys as literal, case-insensitive substrings, so `Teferi` in `Teferi's` hits the rule and `'s` is spoken normally.
- `Zhalfirin` and `Zhalfirins` have their own longer keys, and Fish picks the leftmost-longest match.
- Our coverage check is exact on the pick's term. A pick whose term is "Teferi's" (with no covered key "Teferi's") would still respell. The show has no such pick.

## Tests (mocked HTTP only)
- **Provider resolution.** The default, the global value, a show override, and `null` clearing it.
- **Missing key.** It's refused with `fish_api_key_missing` on generate, retake and quote; nothing is reserved or queued, and there's no MCP call.
- **The exact request.**
  - The URL, `Authorization: Bearer` present (checked as a fixed test key, never printed), the `model: drama-3` header, and JSON content.
  - The body has `reference_id`, `text` with canonical covered names (Teferi, not Tehfairee), `pronunciation_dictionary` with the MTG Lore ids, `latency`, and `format`, and contains no `fish_path`, `voice_id` or `model`.
- **Success.** The audio is written and processed, the job `succeeded`, and the charge reconciled to the billed bytes.
- **Failures.**
  - 401 and 402 become `failed` with the reservation released.
  - 429 requeues.
  - 500 and 503, a timeout, a connection drop, and a broken stream each go to `needs_review` with the reservation kept, and there is no second fetch on a later tick.
  - A crash during `submitting` goes to `needs_review`.
- **`save_show`.** A dictionary is accepted on `api` (with the 23 covered keys as a fixture) and refused on `mcp` with the live schema lacking the field. Show `a0310820…`-style data is used.
- **The MCP path is unchanged.** The whole existing suite passes with no expectation changes, plus a test that MCP arguments carry no `fish_path`.
- **Reuse.** The reuse key differs by path. A succeeded MCP take isn't reused for an API line with the same text.
- **Snapshots.** The tool descriptions and registry snapshots are updated.

## Open questions for reviewers
1. When a cast member names no model, should the API path default to `s2.1-pro` (as D4 says), or refuse until a model is set?
2. Should a quote with the key missing refuse, or return the estimate with a warning?
3. 429: should it requeue with backoff (as designed), or fail and release?
4. 503 "high load" is documented as "cannot process", which suggests nothing was synthesized. The spec says 5xx goes to `needs_review`. The design follows the spec.
5. Should success reconcile to the billed bytes, or keep the reservation (bytes + the 16-credit margin)?
