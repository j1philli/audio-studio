# W10: ducking hold, volume automation, gaps, in-points, boosts and ad-break points

This answers run-report round 2, "Weird or broken" 4–7, and the gap-list rows for ducking, swells/dips,
music-ups, in-points, level fixes and ad seams. Every feature has one definition,
`studio/mix-controls.ts` (`duckGain`, `automationDb`, `mixGain`, `softClip`). Three places implement it:

- the app's editor and playback, through the native kernel `StudioAudioEngine.Mix.fill` in
  `studio/modules/apple/AudioEngine.swift`, which live playback (`LiveAudio.swift`) and export share;
- the native renderer, which is the same kernel;
- the service render, `service/render-mix.ts`.

The script layer (`studio/script.ts`) and the episode layout (`studio/episode-project.ts`) produce
ordinary project data (`ClipMix`, markers). The editor, the app, the service and agents therefore all see
the same thing.

## Script syntax

### New whole-line cues

A cue still ends the speaker turn, and it is never spoken or charged.

| Cue | Meaning |
| --- | --- |
| `[GAP 12]`, `[GAP 0:12]`, `[gap: 12.5]` | Inserts this many seconds of **true silence** at the seam (0 < n ≤ 600). Nothing is placed in the gap, so it renders as digital zero. A gap adds to the seam's pause. A bed that is playing continues through the gap un-ducked, because nobody speaks. The project gets a `gap` point marker at the start of the gap, with its length in `gap`. |
| `[PAUSE 0.8]` on its own line | Sets **the pause at this seam**: the silence after the previous line, used instead of the episode `pause` (0–30 s). |
| `Maya: Line text. [PAUSE 0.8]` | A trailing `[PAUSE n]` on a spoken line does the same for the pause after that line. It is stripped from the text, so it is never sent to Fish or charged. |

- **Capitals.** `PAUSE` must be in capitals, so the Fish delivery tag `[pause]` stays spoken text, as
  before. `GAP` may be in any case.
- **Placement.** A `[PAUSE n]` inside a line, rather than at its end, is reported as an issue.
- **Time format.** Times can be written `12`, `12.5`, `12s`, `0:13`, `1:02.5` or `1:02:03`.

### New settings on `[MUSIC: <ref> | <action> | …]`

| Setting | Meaning |
| --- | --- |
| `in 0:13`, `in 13.2` | The source in-point. The track starts that far in. |
| `out 2:18` | The source out-point, for example to end on a tail. A bed loops its `in`–`out` region. A one-shot plays from in to out, and `length` can shorten it further. |
| `gain +6dB`, `gain 2` | Gain now goes up to **+12 dB** (linear 3.98). |
| `duck 0.12` | The duck floor, as before. |
| `attack 0.3`, `release 1.2`, `hold 2` | The duck timing. `duck attack 0.3` and the other `duck …` forms also work. Timing turns ducking on, so on a one-shot `hold 2` alone ducks it with the default floor. Combining timing with `no duck` is an issue. |

### Volume moves on a playing bed: the `swell` and `dip` actions

```
[MUSIC: Bed | swell +6dB over 2 | hold 4 | back over 2]
[MUSIC: Bed | dip -8dB over 1.5]
[MUSIC: Bed | swell 0dB over 2]            (return to the bed's level)
```

- **Swell.** At the seam where the cue sits, the bed ramps **linearly in dB** to the given level over
  `over` seconds (default 1). It holds that level for `hold` seconds, then ramps back to 0 dB over `back`
  seconds.
- **No back.** Without `back`, the level stays until the next move.
- **Dip.** `dip 8dB` and `dip -8dB` mean the same thing.
- **Levels.** Every level is relative to the bed's own gain, from −60 to +12 dB.
- **Issues.** These are reported as issues:
  - a move with no bed of that ref playing;
  - a missing level;
  - `hold` without `back`;
  - clip settings on a move, such as gain, fade or in.
- **Order.** Cues at one seam run in order, so a swell placed before a `[GAP 12]` swells the music-up.

### Default duck

- **Precedence.** A bed takes the episode's default duck, else the show's default duck, else the old
  25% floor (`CUE_DUCK`: floor 0.25, attack 0.2 s, release 0.6 s, no hold).
- **Partial settings.** A cue's own partial settings start from that default. For example `duck 0.3`
  keeps the default's attack, release and hold.
- **Recommendation.** For Part 1-style phrase ducking, set the show default to
  `{floor: 0.12, attack: 0.3, release: 1, hold: 2}`. That ducks about 18 dB, and pauses under 2 s never
  pump.

### Structured equivalents (`prepare_episode`)

- **Kinds.** `cues[].kind` adds `gap` and `pause`, with `seconds`. For example
  `{afterLine: 3, kind: "gap", seconds: 12}` or `{afterLine: 1, kind: "pause", seconds: 0.8}`.
- **Music fields.** `music` adds:
  - `inPoint` and `outPoint` (seconds);
  - `automation: [{at, gainDb, ramp}]`, on the placed clip's own clock;
  - `duck` as `{floor, attack?, release?, hold?}`;
  - for the `swell` and `dip` actions, `gainDb`, `ramp` (default 1), `hold` and `back`.
- **Gain.** `gain` goes up to 3.981.
- **Default duck.** `prepare_episode` takes `duck: {floor?, attack?, release?, hold?}`. `save_show` takes
  `duck` too: omitting it keeps the saved value, and `null` clears it.
- **Equivalence.** Inline and structured cues build identical plans, and a test checks this.

## What changed in each layer

### Model (`studio/mix-controls.ts`, `studio/model.ts`)

- **Duck hold.** `duckConfig.hold?` (0–30 s). `duckGain` now looks only at the last and next voice
  regions. It returns the floor inside speech and **through any gap shorter than `hold`**. Otherwise it
  takes the lower of the linear attack and the linear release, which is identical to the old result
  when there is no hold.
- **Automation.** `ClipMix.automation?: {at, gainDb, ramp}[]`, at most 256 points, in time order, on the
  clip's original clock (`mix.clock`). Split clips and looping beds therefore stay continuous.
  - Each ramp starts from wherever the envelope is when it begins (`automationStarts`), so a move that
    interrupts a ramp does not jump.
  - `mixGain` is min(fade, duck) × 10^(dB/20).
  - `editAutomation` replaces or clears the moves. Fade and duck edits (`editClipMix`) keep them.
- **Gain.** `MAX_GAIN` is 10^(12/20). `GAIN_LIMIT` adds rounding slack on top. Gain was clamped to ≤ 1 in
  these places, and each now uses `GAIN_LIMIT`:
  - `editGain` and the codec (`document-codec.ts`);
  - `sync-merge.ts` and `sync-format.ts`;
  - `audition.ts` and `review-audio.ts`, whose heard-plan mix also carries automation now;
  - `proposals.ts`;
  - `sources-playback.ts` (live preview);
  - `service/agents.ts` and `service/production.ts`;
  - the MCP `editOperations` and the music-cue gain.
- **Markers.** `EpisodeMarker.kind` adds `gap`. A marker's `gap` can be up to 600 s.
- **New edit operation.** Agent proposals and cloud branches (`create_edit_proposal`,
  `propose_sync_edits`) accept `{kind: "automation", clip, automation: [...]}`. Auto-approval still
  covers only level reductions, so boosts and moves always go to the owner.

### Master soft-clip guard

`softClip`: samples at or below −1 dBFS pass through unchanged. That keeps unity mixes and every existing
golden test bit-exact. Above −1 dBFS, a tanh knee approaches full scale but never reaches it.

- **Where it applies.** It runs in all three renderers after summing: the Swift `fill` (live playback and
  export), and `toPcm16` in the service.
- **Statistics.** `peak` and `clipped` still describe the sum *before* the guard. `clipped` counts the
  samples that would have clipped. The new `limited` counts the samples the guard reshaped.
- **App wording.** The app's export warning now says the guard is softening the peaks.
- **Cache keys.** The native mix cache key now includes `kernel-2`, and the service `KERNEL_VERSION` is 2.
  Mixes cached before this change are therefore rendered again.

### Episode layout (`studio/episode-project.ts`)

- **Pauses and gaps.**
  - A seam's pause is its `[PAUSE]` value, else the episode pause.
  - A seam with an ad break still uses the break's gap instead of the pause.
  - Gaps add their seconds and mark `gap-N`.
  - Projects without these cues keep their bytes.
- **Placement.** Music is placed from its `inPoint`, and beds loop the in–out region. A swell or dip
  becomes automation points on the open bed: a ramp to the level, and a `back` ramp at
  `at + ramp + hold`. These merge with the cue's own `automation`.
- **Default duck.** Beds take `duck` from the manifest, else `show.duck`, else `CUE_DUCK`.

### Native engine (`AudioEngine.swift`)

`Mix` now does the following:

- parses `duck.hold` and `automation`, and refuses unordered or out-of-range points;
- accepts gain up to +12 dB in `init`, `gains` and `gain`;
- applies phrase hold and the dB envelope per sample, with a cursor so blocks stay O(n);
- runs `softClip` on the master;
- reports `limited`.

`LiveAudio` needed no change: it already rebuilds when a clip's mix changes and uses `fill`.

### Service

- **Render kernel.** `render-mix.ts` is a line-for-line port of the native changes: hold, automation
  frames with start levels, the gain limit and `softClip` in `toPcm16`.
- **Markers.** `readMarkers` (with `readChapters` kept as a wrapper) splits the markers in two:
  - **Chapters.** Only chapter markers become chapters. They run from one chapter to the next, across ad
    breaks, and gaps and review notes are skipped.
  - **Ad breaks.** These become **points**, `adBreaks: [{at, label}]`.
- **`render_episode_mix` and `get_render`.**
  - They return `adBreaks`, `adBreakChapters` and `limited`.
  - `adBreakChapters: true` (off by default) restores ad breaks as chapters. It is part of the render
    identity.
  - MP3 CHAP/CTOC frames therefore come only from `[CHAPTER]` cues by default.
- **`get_episode`.** Returns `adBreaks: [{at, label, afterLine}]`. `at` is null until every line has audio.
  After that it is the break's time in the generated layout: the middle of its gap, which is the mid-roll
  insertion point for Spreaker.
- **Shows and episodes.** `save_show` and `prepare_episode` take `duck`. The music library's
  `references()` carries `duration`, so out-of-range in and out points are script issues before
  generation.
- **Descriptions.** The MCP tool descriptions document all of the syntax above. The `tools/list`
  snapshots were updated deliberately.

### App UI (`studio/app.contract`, `members-clip-mix.contract`, `sources-mix.ts`, `mix-preview.ts`)

- **Clip Mix tab.**
  - The volume slider runs 0–3.98 (+12 dB), and the presets are 50%, 75%, 100% and **+6 dB**.
  - A note (`volume-boost`) appears when a clip is boosted.
  - Ducking gains a **Hold through pauses** field (`mix-hold`).
  - A clip with automation shows "N volume moves" (`mix-moves`), and applying fades keeps those moves.
  - The envelope preview draws hold and automation, scaled so a swell stays inside the frame.
- **Timeline and score.**
  - A gap draws a shaded span (`timeline-gap-<id>`) with a `GAP` flag (`timeline-cue-<id>`).
  - Ad breaks keep their `AD` point flag.
  - The score lists gap rows (`score-cue-gap-N`, titled "Silence · 12 s") beside ad-break and chapter
    rows.

## Tests

- **`studio/tests/mix-automation.test.ts`** (9 tests) covers:
  - parsing seconds;
  - `[GAP]`, `[PAUSE]` and a trailing `[PAUSE]`, with the delivery tag `[pause]` left as text and the
    error messages;
  - in, out, attack, release, hold and dB boosts, swell and dip, and their errors;
  - inline and structured equivalence, and structured errors;
  - project placement:
    - the pause override;
    - gap markers and timing;
    - looped in–out regions;
    - swell automation on the bed's clock;
    - the episode, show and default duck precedence;
    - the app envelope (hold through 0.5 s, release in the gap, +3 dB and +6 dB on the swell ramp);
    - the archive round trip, and workspace gap rows and titles;
  - the `duckGain` hold edges and `automationDb` interruption, plus `softClip`;
  - `editGain` to +12 dB and a refusal at 4.5;
  - proposal gain and automation operations;
  - fade edits keeping the moves;
  - the Mix tab preview with hold and automation.
- **`service/mix-render.test.ts`** (3 tests, ffmpeg tones, Fish never called):
  1. **Golden render.** A cued episode is built by `episodeProject`, published as a cloud version and
     rendered with `render_episode_mix`. Its samples are checked: the bed held at the floor through a
     0.5 s pause; released un-ducked through `[GAP 2]`; the swell at +3, +6 and +3 dB; the second loop of
     the 13–18 s region; the sting at its 3 s in-point; the +6 dB voice twice as loud. The `[GAP 1]` and
     the ad-break gap are **all-zero samples**, with `clipped` and `limited` both 0. `adBreaks` is
     `[{at: 8.75, label: "Mid-roll 1"}]`, and chapters is only "Outro".
  2. **Boost past full scale.** A +12 dB sting gives `clipped > 0` and `limited > 0`, and its samples stay
     at or below 32767 and above 0.95 FS. Samples below −1 dBFS are identical to the clean render.
  3. **Show and episode duck.** `save_show` and `prepare_episode` set `duck`. Saving without `duck` keeps
     it. A structured gap and a trailing pause are accepted. `get_episode` gives `adBreaks` with `at`
     null before audio and 1.5 after. The generated MP3 has `adBreaks` and no chapters, with the
     expected duration.
- **Updated tests.**
  - `renders.test.ts`: the MP3 chapters no longer include the ad break. The test now checks it as an
    `adBreaks` point and checks the `adBreakChapters: true` opt-in. `readMarkers` cases were added.
  - `script-cues.test.ts`: new help texts, and `gain 2` is now valid (`gain 5` is refused).
  - `workbench.test.ts`: the live preview refuses a gain of 5 rather than 2.
  - `owner-music.test.ts`: references carry `duration`.
  - `mix-preview.test.ts` and `music-workflow.test.ts`: the new hold argument.
  - The MCP snapshots.
- **Native `tools/audio-test/main.swift`** (`tools/test_audio.sh`), 8 new checks:
  - a +6 dB gain is twice as loud with no clipping and no limiting;
  - a +12 dB boost past full scale is softened below full scale;
  - a gain above +12 dB is refused;
  - the automation ramps, holds, steps and returns, linearly in dB;
  - streamed automation across odd 1000-frame blocks matches the render;
  - unordered automation is refused;
  - phrase hold holds a gap shorter than hold, releases a longer one, and recovers.

  The `--playback` refusal check now uses a gain of 5.
- **Contract tests.**
  - `studio/mix.test.contract` (2 tests): the clip Mix tab's +6 dB preset reads "Volume 200%" and shows
    the boost note; the slider reaches "Volume 398%"; undo reverts it; a ducked music clip saves
    `hold 2` from the Mix tab.
  - `tools/native-mix.test.contract.in` with `tools/native_mix_fixture.ts` (`bun tools/native_mix_fixture.ts
    macos|ios --sim <udid>`): a generated episode with `[GAP 3]`, `[AD BREAK]` and `[CHAPTER]` from a
    local mocked service (no Fish). The test checks the workspace point markers, the score cue rows, and
    the timeline `GAP`, `AD` and `CH` flags and gap span.

## Gates

- `tools/check.sh`: **ok, 525 tests** (baseline 513 + 12).
- `tools/test_audio.sh`: all checks pass under the macOS lock.
- `tools/native.sh test macos mix.test.contract`: 2 passed. `tools/native.sh test ios --sim
  2EBD2DEE-C97E-4C9C-9F92-7A1F19D0D832 mix.test.contract`: 2 passed.
- `bun tools/native_mix_fixture.ts macos`: 1 passed. `… ios --sim 2EBD2DEE-C97E-4C9C-9F92-7A1F19D0D832`:
  1 passed. The Fish used is mocked, and nothing that opens a URL was tapped.

## Not done / limits

- **Markers stay put.** Edits still do not move markers: a ripple edit leaves gaps and ad breaks at their
  absolute times (W4 limit).
- **No automation editor.** Automation has no point editor in the app. It comes from cues and from agent
  `automation` operations. The Mix tab shows the count, draws the envelope and keeps the moves.
- **Soft clip, not a limiter.** The guard is a soft clip, not a look-ahead limiter. It keeps output from
  clipping, but heavy boosts still distort softly. The `clipped` and `limited` statistics and the export
  warning flag that.
- **True peak.** `normalize` still uses the W5 loudnorm (−1.5 dBTP).
