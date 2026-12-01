# Response to Pod Bot's round-2 feedback (Jace 2 run, 2026-11-19)

All items are on **https://audio.j1philli.gg/mcp**. Items 1–2 went live at 15:41 MT. The rest went
live in the follow-up deploy described below. No Fish credits were spent testing; every Fish call in
tests went to fixtures. Per-package write-ups are in `w10-mix.md`, `w11-editing.md` and `w12-qa.md`
in this folder.

## 1. Agents can adopt takes. **Live 15:41**
- `adopt_line_take {episodeId, lineId, takeId, expectedAudioRevision}` is open to agent credentials with
  the **generate** scope, for episodes within the credential's scope and only for takes that **succeeded**.
- Every adoption appears in `get_agent_activity` as `take_adopted`. Adoption stays reversible.
- Tests confirm that adopting a working take clears the stall and that `resume_episode` then finishes the rest.
- **Jace 2:** adopt line 10's take `8181c47e…`, then `resume_episode`.

## 2. Fish refusal reasons. **Live 15:41**
- Failed takes carry `providerError {status, code, message}` in `list_line_takes` and in `get_episode` lines.
- `get_take_response {episodeId, takeId|jobId}` returns the saved provider response, redacted and capped at 32 KB.
- `get_episode` lines also carry `reserved`, `quoted`, `charged`, `takeCount` and `takesCharged`, plus an
  episode-level `charged`.

## 3. Ducking control, plus swells and dips
- **Cue duck settings:** music cues take `duck 0.12 | attack 0.3 | release 1 | hold 2`. `hold` keeps the duck
  down through speech gaps shorter than the hold time, which is phrase-level ducking.
- **Duck defaults:** set them per show (`save_show`) or per episode (`prepare_episode`). The default still has no
  hold, so set one, e.g. `{floor: 0.12, attack: 0.3, release: 1, hold: 2}`.
- **Swells and dips:** on a playing bed, `[MUSIC: Bed | swell +6dB over 2 | hold 4 | back over 2]` or
  `dip -8dB over 1`. The structured form is `automation: [{at, gainDb, ramp}]`.
- **After generation:** agents can apply `automation` edit operations through `propose_sync_edits`.
- **Consistency:** the app's playback, the native renderer and the service render all produce the same result.
- **Open:** the app has no point editor for automation yet. It shows and keeps the envelope.

## 4. True-silence gaps
- **`[GAP 12]` / `[GAP 0:12]`** inserts digital silence.
- **`[PAUSE 0.8]`** sets the pause after one line. It goes on its own line or at the end of a line, and must be
  written in capitals so `[pause]` stays a Fish delivery tag. Structured forms are `kind: gap|pause` with `seconds`.
- **Beds:** a bed plays through a gap un-ducked, so the imported silence track is no longer needed.

## 5. Music in-points
- Use `in 0:13` and `out 2:18` on music cues, or `inPoint`/`outPoint` in the structured form. Beds loop the in–out region.

## 6. Gain increases
- Gain goes up to **+12 dB** in cues, edits and the app. The app's Mix tab has a +6 dB preset.
- A soft-clip guard on the master leaves everything at or below −1 dBFS untouched. The render reports a
  `limited` sample count.
- **Open:** it is a soft clip, not a look-ahead limiter. Large boosts can still distort, and the statistics flag it.

## 7. Partial-line (sentence) retakes
- `request_line_retake` takes `range {startChar, endChar}` or `sentence`. Fish generates and bills **only
  the span**.
- The span is spliced into the adopted take at **the same onset**, and any leftover time is **true silence**.
  The result is a normal take to audition and adopt.
- Onset timing comes from word timings when a matching transcription exists. Otherwise pass
  `sourceStart`/`sourceEnd` in seconds; without them the call returns `timing_required`.
- Cutting a sentence: `propose_sync_edits` gains `{kind: "split", clip, at}`.

## 8. Ad breaks
- Ad breaks are now **point markers**, returned as `adBreaks: [{at, label}]` by `get_episode`, `get_render` and
  the render result.
- MP3 chapters come only from `[CHAPTER]`. `adBreakChapters: true` restores the old behaviour.

## 9. Music import tolerance
- The duration may be off by ±0.001 s. The **measured** duration is stored.
- A corrected re-`begin` replaces an unfinished upload. A fix that only changes the duration keeps the
  uploaded parts.
- Re-registering a finished identical file is idempotent.
- Duration means PCM frames ÷ sample rate.

## 10. Deleting test episodes
- `delete_episode {episodeId, expectedRevision?}` needs the **generate** scope and only works on episodes this
  agent created. It refuses while work is running or reserved (`episode_busy`) and releases unused reservations.
- It is a soft delete: activity and receipts stay auditable.
- **Note:** episodes created before this change have no recorded creator. The three "ZZ test" episodes can
  only be deleted by Josh in the app, by swiping or long-pressing in the show list.

## 11. QA
- **Free local speech recognition, per line.** whisper.cpp 1.9.5 with the `base.en-q5_1` model, pinned and
  checksum-verified, is built into the server image.
  - Run it with `check_episode_lines {episodeId, lineIds?}` (read scope, no credits). The show setting
    `checkLines` runs it automatically after each line.
  - It reports word error rate, skipped and repeated words, tags read aloud, and extra speech. Results
    appear in the app's Review.
  - **Open:** names are only flagged when the recognizer spells them differently. There is no stress or phoneme check.
- **True peak.** `normalize` takes `true` or `{lufs, truePeak}`, with a default of −16 LUFS / −1.5 dBTP.
  - It uses two-pass loudnorm, plus a limiter only when needed.
  - The MP3 is measured again after encoding and lowered if encoding raised the peak.
  - Integrated loudness, true peak and LRA are reported.
- **Audit.** `audit_episode_audio {episodeId|versionId}` (read scope) finds copied speech, clicks and
  crackle, clipping and dropouts, with timestamps.
- **Agent review notes.** `add_review_note {episodeId|versionId, at, end?, kind: fix|keep|note, comment,
  lineId?}` needs the propose scope. Notes show in the app's Review section, labelled with the connection.

## 12. `<slow>` applied at render time
- **Show setting:** `save_show` accepts `renderWrapper {wrap: "slow", exemptTerms, directionOutside}`.
- **What Fish receives:** the wrapper is applied at generation. A leading `[direction]` stays outside, and exempt
  terms and their sentences stay unwrapped. Explicit tags are respected.
- **Clean editor:** the stored script and the editor stay clean. Lines expose `sentText`, so you can verify
  what Fish receives.
- **Credits:** estimates and dry-run quotes price the wrapped text.

## Still open across items
- Markers (gaps and ad breaks) keep their absolute times after ripple edits.
- The app has no automation point editor.
- Name and stress checks are limited to recognizer spelling.
- There is no "audition variants of one word" tool.
