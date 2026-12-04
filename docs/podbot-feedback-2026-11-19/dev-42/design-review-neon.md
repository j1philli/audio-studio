# DEV-42 Design Review — neon

**Verdict:** Sound architecture (static MCP-shaped API schema, `fish_path: 'api'` in `jobs.args`, no migration, fail-closed missing-key refusal). Address the blocking money-safety, validation-order, and rollback issues below before implementation.

## 1. Money Safety

1. **PVC ×2 multiplier dropped on API settlement (`service/worker.ts`, D5/D7).**
   *Problem:* `store.enqueue` reserves `fishCallEstimate` = `bytes × (pvc ? 2 : 1) + 16`, but D5 reconciles 200 responses to bare `fishBilledBytes(args)`, silently halving recorded cap spend for a known foreign PVC voice.
   *Fix:* Reconcile to `usageHeader ?? fishBilledBytes(args) * (this.store.fishPvcVoices().has(fishVoiceOf(args)) ? 2 : 1)`, releasing only the +16 margin unless Fish confirms API has no PVC surcharge.

2. **`saveShow` validates against the pre-update provider (`service/production.ts:saveShow`, lines 705–727).**
   *Problem:* `fishModels()` and `fishSendIssue()` currently run before reading `previous` and merging `input.fishProvider`. `save_show {fishProvider: 'api', fishDictionary}` (or creating a new API show) is wrongly refused against `mcp`; switching a dictionary-bearing show back to `mcp` (omitting `fishDictionary`) skips `if (input.fishDictionary || input.fishLatency)` and saves an invalid `mcp + dictionary` show.
   *Fix:* Compute merged `effectiveProvider`, `fishDictionary`, `fishLatency`, and `cast` inside the transaction first, then validate `cast[].model` and the merged `fishSend` against `fishSpeech(effectiveProvider)`.

3. **Redirects, malformed keys, and error handling (`service/worker.ts`, `service/env.ts`, D5).**
   *Problem:* (a) `fetch` follows 3xx by default, risking `Authorization` leak or double-POST. (b) `env.ts:unset` treats only `""` as unset; whitespace/newline in `AUDIO_STUDIO_FISH_API_KEY` throws in `fetch` *after* `submitting` → stuck `needs_review`. (c) `Worker.run`'s `catch` only retries `waiting|downloading`, so 429 must be handled in-branch (with `settleFish(id, 0)` after 5 tries), and non-JSON proxy 429s must not blindly retry. (d) Unbounded error reads or non-`{status,message,reason}` 400/422 bodies (e.g., `{detail}`) could throw into `catch` → false `needs_review`.
   *Fix:* Set `redirect: 'error'`. Reject whitespace/control chars in `AUDIO_STUDIO_FISH_API_KEY` (`service/providers/config.ts:14`) and re-check pre-send. Cap error reads at 64 KB (`service/providers/http-result.ts:boundedJSON`) with plain-text fallback. Classify anything outside `200`, explicit `400/401/402/403/404/413/422`, and verified `429` (3xx, 408, 409, 5xx) as `needs_review` with reservation kept. Keep API jobs in `submitting` (never `downloading`) through `downloadMedia` and `processAudio` so stream/ffmpeg errors land in `needs_review`, never the `downloading` retry loop.

4. **`repairDownload` crashes on API receipts (`service/worker.ts:147`).**
   *Problem:* `repairRetainedDownload` unconditionally calls `unpack(receipt)`, which throws `"Fish response format is not recognized"` on `{path: 'api', ...}` instead of D5.7's backup-restore error.
   *Fix:* Check `receipt?.path === 'api'` (or `args.fish_path === 'api'`) before `unpack`.

## 2. MCP Path Byte-for-Byte Unchanged

- **Existing test assertion (`service/fish-settings.test.ts:77-92`):** Uses exact `.toEqual({...})` on `GET /v1/providers`'s `fish` entry. Adding `fishProvider`/`apiKeyConfigured` in `ProviderConfig.fishStatus()` will fail it unless updated; keep `configured` strictly meaning OAuth tokens present.
- **Strict per-job routing:** In `Worker.run`, gate both `quote(job)` and submission strictly on `args.fish_path` (never `fishProviderOf`), fail unknown `fish_path` pre-send with `settleFish(id, 0)`, and change `project.provenance` (`service/worker.ts:276`) only when `args.fish_path === 'api'`.

## 3. Fish HTTP Mapping vs Docs Facts

- **Schema `default` trap (`studio/script.ts:984-985`):** `speechArguments` emits every schema property with `.default`. Omit `default` from `latency`, `normalize`, `chunk_length`, etc. in `FISH_API_TTS_SCHEMA` so `fishLatency: null` does not send `latency: 'balanced'`.
- **Ajv vs `fish_path` (`production.ts:1764`, `takes.ts:630`):** With `additionalProperties: false` on `FISH_API_TTS_SCHEMA`, tagging `fish_path: 'api'` before `compiledValidator(schema)(args)` rejects every API job. Validate wire-shaped args first, then attach `fish_path: 'api'`.
- **Model header guard:** Validate `args.model` against the 7-model API enum pre-send in `Worker.run` so Fish never silently falls back to `s3-pro` (different price, drops IPA rules).
- **Receipt & `providerErrorOf` (`service/takes.ts:37-81`):** Store parsed Fish JSON error under `receipt.error` (or `receipt.data`) so `providerErrorOf` extracts `status`, `code` (`reason`), and `message`.
- **Format note:** `format: 'wav'` avoids lossy MP3 transcoding and priming-delay drift before `processMedia` converts to 24 kHz WAV at identical byte billing.

## 4. Take-Reuse & Quote-Cache Identity

- **Single args builder:** All 4 sites (`production.ts:reuseEstimate`, `production.ts:generate`, `credit-plan.ts:lineArgs`, `takes.ts:request`) must share one helper that tags `fish_path: 'api'` (in `generate`, before `cachedQuote`, `reusableFish`, and `enqueue`) so reuse previews and execution cannot diverge.
- **`quoteEpisode` (`service/credit-plan.ts`):** Ensure `saveQuote` is never called on API (`canQuote` is false), compute bytes from `fishBilledBytes(args)` so NFC normalization (`studio/script.ts:1012`) matches billed bytes, replace the MCP-worded `quoteError`, and reconcile D7's `estimate: true` with existing `quoted: boolean`.

## 5. Rollback to 0.16.1

- **D11's claim is wrong:** In 0.16.1, a still-queued API job skips past `Worker.dryRun` (error swallowed at `worker.ts:102`), sets `status='submitting'`, and calls `fish.call('text_to_speech', args)` (`worker.ts:214`). A JSON-RPC `-32602` schema error **throws** into `catch` → **`needs_review` with reservation stuck** (holding sibling lines via `worker.ts:191`), not `failed`/released; if MCP ever ignores extra keys, it silently bills MCP.
- *Fix:* Make draining/cancelling queued API jobs before rollback **mandatory**. Completed API jobs are rollback-safe (`reusableFish` won't match `fish_path: 'api'`).

## 6. Gaps vs Spec

1. **`lines[].fishProvider` / `takes[].fishProvider`:** Must be `null` for non-Fish and draft lines (not `'mcp'`), and projected in `Production.agentEpisode` (`service/production.ts:1603-1635`) for MCP `get_episode`.
2. **`takes.fishSchema(showId)` (`service/takes.ts:360,390`, `service/production.ts:1091`):** Pass `showId` so API shows read `FISH_API_TTS_SCHEMA` when MCP is signed out.
3. **`fishProviderEffective`:** Compute on read, never persist in `shows.data`; strip `fishProvider` in `episodeShow()` (`production.ts:266`).
4. **Missing-key gating (`D6`):** Check only when ≥1 open Fish line exists, and *after* replay/no-op checks (`takes.ts:543`, `production.ts:1731`).
5. **`get_provider_capabilities` (`service/provider-tasks.ts:182-207`):** When global `fishProvider === 'api'` and MCP is signed out, still populate `directions` from `FISH_API_TTS_SCHEMA` without a misleading top-level MCP `error`.
6. **MCP `perCallTextLimit` (`service/server.ts:184`):** Scope to `mcp` shows so a connected MCP subscription's byte cap does not constrain API shows. Also confirm `TrialJobs` (`POST /v1/jobs`) remains MCP-only.

## 7. Answers to Open Questions

1. **Unset cast `model` on API:** **Refuse until set.** `api` is opt-in (no existing shows break), and defaulting to `s2.1-pro` risks billing USD while silently dropping `drama-3`-only IPA dictionary rules.
2. **Quote with missing key:** **Refuse (`fish_api_key_missing`)**, matching DEV-41's fail-closed `quote_episode` (`credit-plan.ts:329`).
3. **429 handling:** **Requeue with bounded backoff (≤5 tries) only when a JSON error body confirms Fish's rate/concurrency rejection** (settling to `0` on final failure); non-JSON 429 → `needs_review`. Failing immediately halts the whole episode (`worker.ts:191`); blindly retrying unverified proxy 429s risks double-charging.
4. **503 handling:** **Keep `needs_review`** (per spec); proxy 503s cannot be proven pre-synthesis.
5. **Success settlement:** **Reconcile to billed bytes (×2 for known foreign PVC), dropping the +16 margin.** Keeping +16 inflates short-line spend and skews shared `creditsPerByte` (`credit-plan.ts:56`).
