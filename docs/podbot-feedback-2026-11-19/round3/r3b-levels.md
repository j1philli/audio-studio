# R3b: music-to-voice levels, equal-power crossfades and loop seams, MP3 loudness compensation

Round 3 items 3, 4 and 5. This builds on the W10 mix model (`studio/mix-controls.ts` is still the one definition,
ported by the native kernel `StudioAudioEngine.Mix.fill` and the service kernel `service/render-mix.ts`) and the W12
mastering pipeline. Fish was never called. Every test uses ffmpeg or in-memory tones.

## Item 3: automatic music-to-voice level matching

### What a level means

A music cue's **level** is its loudness relative to the episode's **speech average**, in LU, **as heard under
speech**. For a bed that ducks, the duck floor counts toward that level. So `level -18LU` on a bed with a 0.25
floor (−12 dB) sets the clip gain 12 dB higher than without ducking:

- the music sits 18 LU under the voices while they speak;
- in gaps and music-ups, it rises by the duck depth.

This is the Part 1 shape: about 18 dB of ducking, with music-ups near speech level. Without this rule,
`belowSpeechLU: 18` stacked on an 18 dB duck would bury the bed 36 LU down.

`studio/music-levels.ts` is pure and holds the arithmetic:

- `speechAverage`: the duration-weighted power mean of each line's integrated LUFS.
- `levelGain`: gain dB = speech + relative LU − track LUFS − 20·log10(floor). It is clamped to +12 dB. Anything
  below −60 dB is a mute, and both cases are flagged `clamped`.

### Measuring loudness

`service/loudness.ts` holds `measureLoudness`, moved out of `renders.ts` and re-exported there. It uses ffmpeg
ebur128 with true peak. A new `LoudnessCache` keeps the results in the `audio_loudness` table (**migration v8**).

Mono files are measured as the mixers play them (`asMixed`): duplicated into both channels at unity, which adds
3 LU. A mono voice line and a stereo music track therefore compare the way they are heard. The cache keys are:

| Key | What it covers | When it is measured |
| --- | --- | --- |
| `job:<id>` | A generated line | When the line succeeds (`worker.onSucceeded` in `server.ts`). Lazily, `Production.measureLoudness(episode)` fills any gaps before `get_episode`, the owner `GET /v1/episodes/:id` route (the app's layout source), `render_episode_mix` on generated audio and `prepare_sync_episode`. |
| `blob:<sha256>` | Verified sync audio: music, and voice clips on cloud versions | At Openverse import and owner-music import (`MusicLibrary.perform`/`performOwner`). The result is also stored with the record as `loudness: {integrated, truePeak}`. |

**Lazy backfill.** `MusicLibrary.ensureLoudness(id)` measures records imported before this change and writes the
result into the record with `json_set`. Two things call it:

- `list_music_library`, through `backfillLoudness`, which handles up to 25 records per call;
- `Production.measureLoudness`, for cued tracks.

If a measurement fails, the cue stays unmeasured and the measurement is retried after a minute.

### Syntax

| Inline | Structured (`cues[].music`) | Meaning |
| --- | --- | --- |
| `level auto` | `level: "auto"` | Sit `belowSpeechLU` under speech. That value comes from the episode's `musicLevel`, else the show's, else 18. |
| `level -18LU`, `level -18 lu`, `level -18` | `level: -18` | LU relative to the speech average. The range is −60 to +12. |

- **Show and episode defaults.** `save_show` and `prepare_episode` take `musicLevel: {belowSpeechLU}`. On
  `save_show`, omitting it keeps the saved value and `null` clears it. The episode pins its show snapshot as before.
- **Defaults make plain beds automatic.** When a `musicLevel` applies, any bed with no `gain` and no `level` of its
  own becomes `auto`. A one-shot is automatic only with an explicit `level`.
- **Issues.**
  - A cue with both `gain` and `level`.
  - A `level` on a swell or dip.
  - A value out of range.
- **No measurement yet.** Until loudness is measured, a cue keeps its default gain (beds 0.3, one-shots 0.8) and is
  reported as `unmeasured`.

### Exposing the computed gains

- **`get_episode`** returns `speechLoudness`, which stays null until every line is measured. It also returns
  `musicLevels`, one entry per music clip cue: `{afterLine, ref, action, trackId, status: fixed|auto|unmeasured,
  gain, gainDb, relativeLU, target, clamped, trackLoudness, speechLoudness}`.
- **`get_episode.music[]`** and **`list_music_library`** items now carry `loudness`.
- **The layout uses the same gains.** `episodeProject` uses `cueLevel`, the function behind `musicLevels`, so the
  app, cloud seeds and renders place exactly the reported gains. The manifest carries `speechLoudness`, `musicLevel`
  and `music[].loudness`.

### Music that is already placed: `match_music_levels`

The new MCP tool is `match_music_levels {versionId, requestKey, belowSpeechLU?, label?, device?}`. It has propose
access and is scoped to the version (added to `resource-scope.test.ts`). It works like this:

1. It measures each audible clip's source by content hash (`blob:`).
2. It takes the speech average over the voice clips, adding each clip's gain.
3. It computes each music clip's gain with that clip's own duck floor.
4. It proposes the changed gains as a retained branch through `proposeEdits`, the same `gain` operations as
   `propose_sync_edits`.

It returns `speechLoudness`, `belowSpeechLU`, a per-clip list (`from`, `gain`, `gainDb`, `target`, `clamped`,
`status`), the `operations`, and `proposal`, which is null when nothing changes. Owner MCP clients pass `device`.

### Bug fix found on the way

`render_episode_mix` on **generated audio with cued music** always failed with "A completed episode recording is
unavailable". The audio resolver only knew job WAVs. Cued music now resolves to its verified blob, in
`renders.ts` `resolve`.

## Item 4: equal-power crossfades and loop seams

### Model (`mix-controls.ts`)

`ClipMix` gains three optional fields:

- `curveIn` and `curveOut`, each `"equal-power"`. Absent means linear, so existing projects keep their bytes and
  goldens.
- `splice: {from, to, in, out}`, on the clip's original clock.

The kernel applies them like this:

- **Curves.** An equal-power fade maps its linear progress x to `sin(x·π/2)`. This applies to that fade only, and
  the result then takes the minimum with the other fade and the duck, as before.
- **Splice.** The splice gain is `sin` of the fade-in progress from `from`, times `sin` of the fade-out progress to
  `to`. It **multiplies** the fades, duck and automation. That is what makes two overlapping pieces sum at
  constant power.

The splice is in clock coordinates, so splits and trims keep it valid. `editClipMix` keeps the curves and the splice
through Mix-tab edits. The codec, `deliveryMix`/heard plans (`review-audio.ts`) and audition controls accept the new
fields.

### All three render paths

The same formula runs in three places:

- `mixGain`, which is the app definition and the envelope preview;
- `render-mix.ts` `mixClip`, the service kernel;
- `AudioEngine.swift` `Mix.fill`, used by live playback and native export.

The native `Mix.init` and the service `samplePlan` refuse an unknown curve or a seam that does not fit its piece.
Both cache identities are bumped: `KERNEL_VERSION` 3 and `kernelVersion` 3.

### Layout and syntax (`episode-project.ts`, `script.ts`)

**Loop seams.** A bed longer than its in–out region loops with an **equal-power splice at each seam**:

- Each loop piece starts `loop xfade` seconds before the previous one ends. The default is 0.25 s, and the value is
  capped at half the region.
- `loop xfade 0` keeps the old butt joins.
- The structured form is `loopCrossfade`.

**Explicit crossfades.** `[MUSIC: New | bed start | crossfade 3]`, or `crossfade`/`xfade` in structured cues, pairs
with a bed stopped at the same point. The stopped bed plays on 3 s past its stop, fading out, while the new bed
fades in from the cue. Both fades are equal-power. `planCues` reports a crossfade that has no stopped bed at its
point. The setting is bed start only, at most 10 s.

**Automatic equal-power.** Wherever one bed's fade-out window overlaps another bed's fade-in window, both fades
become equal-power. The default stop then start (3 s out ending at the cue, 1 s in from it) does not overlap, so it
stays linear and unchanged.

**Optional loop-point choice: not done.** The layout is pure and only has 480 peak bins per track, which is too
coarse to find a low-energy point. A zero crossing is irrelevant under a 0.25 s crossfade. A good version needs an
energy envelope computed at import; that is a follow-up.

**Correlated loops.** Equal power assumes the two sides are uncorrelated, which is true of most music. A perfectly
periodic loop sums up to +3 dB mid-seam. The DC golden in `mix-render.test.ts` shows this, with √2 at the midpoint.

## Item 5: MP3 loudness compensation

### Service (`renders.ts` `encode`)

1. After the first MP3 encode, the file is decoded and its integrated loudness and true peak are measured.
2. `mp3Step` decides the correction:
   - Over the ceiling: lower by the excess plus 0.1 dB, as before.
   - More than **0.1 LU** off target: move by the error, **up or down**. A raise stops at the ceiling less 0.1 dB.
     If the ceiling stops it short, `limitedBy: "truePeak"`.
3. The file is re-encoded with that pre-gain and measured again, for up to 3 passes. An MP3 is never delivered over
   the ceiling when an earlier pass held it.

`ENCODER_VERSION` is now 3.

**Reporting.** `get_render.loudness.compensation` is `{gainDb, before, after, passes, limitedBy}`:

- `before` is the first encode;
- `after` equals `loudness.output`.

`mp3Compensation` is kept and is now `-gainDb`, so it goes negative when the MP3 was raised.

**Measured on the test tones** (128 kbps):

| Case | Before | After | Gain |
| --- | --- | --- | --- |
| Plain tone, target −18 | −18.5 LUFS | −18.0 LUFS | +0.5 dB |
| Default −16 with bursts | −16.4 LUFS / −1.8 dBTP | −16.2 LUFS / −1.6 dBTP | +0.2 dB, `limitedBy: truePeak` |
| Bright bursts | +1.3 dBTP | −0.5 dBTP | −1.9 dB |

### Native app

`AudioEngine.mp3` and `export` encode the reviewed mix as-is (lamejs, 192 kbps). The app has no loudness target:
its Review panel says it measures RMS, "not LUFS or true peak". There is nothing to compensate, so the native app is
unchanged.

## Tests

| File | What it checks |
| --- | --- |
| `service/mix-crossfade.test.ts` (5) | The sin curve is identical in `mixGain` and the service kernel. Two uncorrelated tones keep RMS within 0.25 dB through an equal-power crossfade, against a −3 dB dip when linear. A looped tone's seams have no sample step above the tone's own (a click-free seam) and a steady RMS. Piece and splice layout, `loop xfade 0`, `crossfade` power sum = 1, the overlap rule, plain stop/start staying linear, and structured equivalence and issues. |
| `tools/audio-test/main.swift` (+7) | The same golden values on the native kernel: sin curve, constant-RMS crossfade, linear dip, a click-free loop seam, the streamed seam matching the render across 997-frame blocks, and refusal of an oversized seam and an unknown curve. |
| `studio/tests/music-levels.test.ts` (4) | Speech average, `levelGain` (duck floor, clamp, mute), `wantedLevel`, unmeasured fallback, `level` syntax and its issues, and layout gains under episode and show `musicLevel`. |
| `service/music-levels.test.ts` (1) | See the steps below. |
| `service/renders.test.ts` | `mp3Step` unit cases. A plain-tone MP3 lands within 0.1 LU. Every MP3 reports `compensation`. |

`service/music-levels.test.ts` covers the whole service path:

- Import measures the track. A record stripped of its loudness is backfilled by `list_music_library`.
- `musicLevels` reads `unmeasured` before lines exist and `auto` after, with the exact gains.
- The generated layout uses those gains.
- The **rendered** sting measures 6 LU under the rendered voice, within 0.3.
- `match_music_levels` proposes the gain branch. It is idempotent by `requestKey`, and re-matching the matched
  branch changes nothing.

**Updated goldens, changed deliberately.** These tests changed because looping beds now overlap by 0.25 s:

- `script-cues.test.ts`
- `mix-automation.test.ts`
- `mix-render.test.ts`

Other updated tests:

- `owner-music.test.ts`: `music[].loudness`.
- `migrations.test.ts`: v8.
- `resource-scope.test.ts`: the new tool.
- The MCP snapshot, updated deliberately with `--update-snapshots`. It changes `get_episode` (`speechLoudness`,
  `musicLevels`), `save_show` and `prepare_episode` (`musicLevel`, cue `level`/`crossfade`/`loopCrossfade`, syntax
  text), `list_music_library`, `render_episode_mix`/`get_render` text, and the new `match_music_levels`.

## Gates

| Gate | Result |
| --- | --- |
| `tools/check.sh` | **ok, 562 tests** (baseline 551, plus 11). |
| `sh tools/test_audio.sh` | All checks pass, run under the macOS lock. |
| Biome | Run only on the changed files. |
| Contract tests | Not run: no UI or `.contract` file changed. |
| Fish | Never called. |

## Notes for the lead

- **Migration v8** (`audio_loudness`) will conflict with any other round-3 v8. The table is self-contained, so
  renumber on merge.
- **Ship the app and service together.** The new `ClipMix` fields are strict-parsed. An older app build would refuse
  a project carrying `splice` or `curveIn`, and generated layouts with looping beds now do. This is the same
  constraint as W10's automation.
- **Layouts change.** Looping beds in existing generated episodes lay out differently: pieces overlap and splice.
  Published cloud versions are unchanged. A new `prepare_sync_episode` seed for an existing audio revision reuses
  its stored seed.
- **Cache identities changed.** The kernel and encoder versions moved, so the first render after deploy is
  uncached.
