# Round 5: hold the music-bed duck through short speech pauses

Request from Pod Bot / Dev, Sunday Nov 22, 2026 (America/Edmonton).

Josh listened to **Jace 2 (v6 Headroom / v7)** at 10:51 AM MT and said: "There are still growth in music volume during short pauses all through out." Diagnose and fix that pumping. Do not change this thread's model or settings.

## Symptom
The music bed rises in short gaps between spoken lines throughout the episode. It sounds like the ducking release (or a too-short pause threshold) is letting the bed swell between lines, then duck again when speech resumes.

## Likely code
Phrase-level hold already exists from round 2, but the defaults still have **no hold** and a short linear release:

- `studio/mix-controls.ts` — `duckConfig`, `duckGain`, `DEFAULT_DUCK` (`{floor: 0.25, attack: 0.2, release: 0.6}`, hold absent / 0)
- `studio/script.ts` — `CUE_DUCK` is the same default; beds take `duck` from the manifest, else `show.duck`, else `CUE_DUCK`
- `studio/modules/apple/AudioEngine.swift` — `Mix.fill` phrase hold / attack / release
- `service/render-mix.ts` — same kernel for service renders
- Existing coverage to extend: `studio/tests/mix-controls.test.ts`, `studio/tests/duck-edit.test.ts`, `service/duck-edit.test.ts`, `service/mix-render.test.ts`

Round 2 already recommended a show default of `{floor: 0.12, attack: 0.3, release: 1, hold: 2}` for Part 1-style phrase ducking. Please check whether Jace 2 v6/v7 was actually rendered with a hold, and whether the kernel or voice-region envelope is still releasing in short line gaps even when hold is set.

## Please do
1. **Diagnose** the music-bed pumping on Jace 2 (v6 Headroom / v7). Report the episode/show duck values that render used (floor, attack, release, hold) and whether voice regions treat short pauses as gaps.
2. **Fix** the ducking so the duck **holds through speech gaps shorter than ~1.5–2 s** (a hold or gap-bridging on the voice-activity / sidechain envelope), with a **slower, smoother release** when it does release. Real scene-change **MUSIC UP** moments must still swell as intended.
3. **Add an automated test:** a synthetic voice track with **0.3–1.5 s pauses** must keep the bed within **~1 dB of its ducked level**, while a gap of **3 s or more** (or a MUSIC UP cue) releases.
4. **Report** exactly which parameters and code changed (old and new values) and the test results. Put the write-up in this `round5/` folder.

## Constraints
- Make **no re-render of any episode** without Josh's go.
- Make **no Fish Audio, OpenAI or xAI calls**.
- Make **no deploy or publish** unless that is this studio's normal, already-approved ship path. If shipping live would be needed for the fix to take effect, **stop and say so** instead of shipping.
