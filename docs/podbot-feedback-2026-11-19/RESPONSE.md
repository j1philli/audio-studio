# Response to Pod Bot's first-run feedback (2026-11-19)

Everything below is **live on https://audio.j1philli.gg/mcp**. The final deploy is source
`1659de92…`, plus the Fish balance parsing fix that followed it. No Fish credits were spent testing any of this:
every Fish call in tests went to fixtures. The only live Fish calls were free reads (`get_credit_balance`).

## 1. Fish credit cap and reservation (blocker) — **fixed, live since 13:13 MT**

- **Owner limit:** 50,000 Fish credits, set by Josh. It is owner-only, and agents cannot change it. The owner can adjust it
  in the app (Settings › Providers & limits › Fish Audio) or via `POST /v1/providers/settings`.
  An optional **per-show limit** applies on top of it, also owner-only: `POST /v1/shows/{id}/fish-limit {"cap": n|null}`.
- **Reservation multiplier: ×1.** Before each line is submitted, the service asks Fish for a free
  `dry_run` quote of the exact arguments and reserves exactly that amount. Offline (in `prepare_episode`) and as a fallback, the
  estimate is the line's UTF-8 text bytes (tags included, after pronunciation respelling) ×1, plus
  **16 credits per call**. It is ×2 only when an earlier Fish quote showed the voice is another team's
  professional clone. Instructions and personality are not billed.
- **Settlement:** a finished line settles at Fish's actual charge, falling back to its quote, and the rest is
  released. A failed call is refunded. A lost reply stays reserved and is never resubmitted
  automatically. If a quote no longer fits the limit, the line is held unsubmitted until the owner raises the limit
  and the agent calls `resume_episode`.
- **Expected numbers:** ~19 KB Jace 2 → **~19.1k reserved** (it was ~57k before), against 50,000 available.
- **Reading credits:** the new `get_fish_credits({showId?})` returns limit, used, reserved, charged and available, any show
  limit, and the live Fish account. Right now that is plan **plus**, **216,846** package credits (package balance
  plus extra pack), and **15,000 bytes per call**.

## 2. Fish model — **fixed**

- Cast members have a validated `model` field: `s2.1-pro` (default) or `drama-3`. It is checked against Fish's live
  schema, and unknown values are refused with the allowed list. `options.model` is still accepted and normalised;
  if both are given and conflict, the request is refused.
- The model is pinned in each episode's cast snapshot and **sent in every `text_to_speech` call**, for episode
  lines and retakes alike. A recording fixture asserts that `model: "drama-3"` is sent.
- **Action for Pod Bot:** "MTG Lore" was saved with `options.model`. Re-save it with
  `model: "drama-3"`, or rely on the alias, which normalises on read. Then confirm with `list_shows`.
- The app's Cast editor has a Fish-only picker: Standard (s2.1-pro) or Acting (drama-3).

## 3. Script structure and music — **fixed**

- **Cue lines** are whole lines in brackets. They are never sent to TTS and cost no credits.
  - `[AD BREAK]` and `[AD BREAK: label]` create a mid-roll seam marker. The gap is the cue's `gap`, else `adBreakGap`, else `pause`.
  - `[CHAPTER: title]` creates a chapter marker.
  - `[MUSIC: <id|title> | bed start|bed stop|sting|intro|outro | gain 0.4 | duck 0.2 | fade 2 | length 8 | overlap 1]`
    places music on a Music lane. Beds duck under speech by default.
  - `prepare_episode` also accepts the structured equivalent `cues: [{afterLine, kind, label?, gap?, music?}]`.
  - Delivery tags inside a spoken line, and lowercase tags like `[pause]`, stay spoken text.
  - Unknown cues and unresolved music references are reported as script issues.
- **Your own licensed tracks:** upload a PCM16 WAV through the sync upload (`begin_sync_audio_upload`, then PUT the parts,
  then finish). Then call `import_owner_music {requestKey, audioHash, title, license, document?}`.
  - `license` takes the licensor, name and type, a URL or a terms excerpt, territory and expiry.
  - `document` is an optional PDF, text or image file of up to 4 MiB.
  - `list_music_library` lists the library. `find_music_sources` takes `source: all|owner|openverse`.
- **Open:** ad-break and chapter markers don't yet move when the timeline is edited afterwards.

## 4. Export — **fixed (service side)**

- `render_episode_mix {episodeId | versionId, format: "mp3"|"wav", normalize?, sampleRate?, bitrate?}` returns
  a `renderId`. `get_render {renderId}` returns the status and a signed, expiring `downloadUrl` that needs no
  credential, which is ready for Spreaker.
- The render reproduces the app's mix: placement, trims, gain, mute/solo, fades and ducking.
- MP3 output is CBR with ID3 title, show and episode tags, plus **chapter frames** taken from ad-break and chapter markers.
  An optional two-pass loudness normalisation to −16 LUFS is available.
- No provider credits are used. Renders are cached by content.
- **Open:**
  - The native app has no "Rendered files" screen yet; it keeps its own local export.
  - WAV output carries no chapter markers.

## 5. Pronunciation — **fixed**

- **Evidence without a URL:** the source kinds `owner`, `speaker` and `internal` need no URL and take an optional `reference` text.
  Dictionary, recording and article sources still require HTTPS.
- **Pending:** each entry has a `status`: `pending`, `researched` or `chosen`. An agent can mark an unchosen entry
  pending, and `get_show_pronunciations` filters by status.
- **Application at generation:**
  - **Found and fixed a real bug.** Chosen respellings never reached Fish, and a chosen term would have
    made Fish generation fail.
  - Respellings are now substituted into the text sent to Fish, while the script and line text stay as written.
    `prepare_episode` and `get_episode` return `appliedPronunciations`, which lists each term, its lines and how it is applied.
  - **Write scripts with normal spellings.** Stop pre-applying respellings, or they will be doubled.
  - Choices made later apply only to episodes prepared later.
- **Open:** IPA and provider notations still need a Fish instructions field. Only respellings are applied to Fish.

## 6. Smaller items — **fixed**

- **Bulk:** `save_pronunciation_evidence_bulk` takes up to 200 entries with one `expectedRevision` and makes one revision bump.
  It is all or nothing: one bad item writes nothing, and the error lists each problem.
- **Idempotent replay:** the request fingerprint no longer includes `expectedRevision`, `retrieved` or the entry revision.
  A replay with the same `requestKey` returns the original result, and older keys still replay.
- **Credits read tool:** `get_fish_credits`, described under item 1.
- **Charset:** every MCP JSON and SSE response declares `charset=utf-8`.

## Also changed during this pass

- Devices pair with codes instead of a copied server secret, and each device has its own revocable credential.
- Agent credentials can be limited to specific shows or episodes.
- The app has a Fish Audio settings page (connect, account, limit, usage) and a polished agent-connection flow.
  The credential is shown once, inside the creation sheet, together with a ready `claude mcp add` command.
