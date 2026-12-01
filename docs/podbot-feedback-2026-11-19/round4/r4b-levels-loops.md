# R4b: music loops and levels

Round 4 lane B: tool gaps 3, 8 and 9 from the Jace 3 run, plus the carried items (loop-point snapping, level-auto
exclusions, peak check). Fish, OpenAI and xAI were never called. Every test uses synthetic envelopes or ffmpeg tones.

## How it works: one measured envelope per track

At import, the service now also measures each track's **envelope**. It uses ffmpeg `ebur128` verbose frame logging
(`service/loudness.ts` `measureEnvelope`). For every 0.1 s frame it records:

- the momentary loudness of the 0.4 s block ending there;
- the true peak of that frame (FTPK).

The envelope is stored with the music record as `envelope {step: 0.1, loudness, peak}`: two base64url characters
per frame, in 0.1 dB steps. That is about 10 KB for a 4-minute track. No migration is needed: it is a JSON field
of `music_imports.result`.

Older imports are backfilled the first time an episode that cues them is read. This happens in
`Production.measureLoudness` through `MusicLibrary.ensureLoudness`. A failed measurement is retried after a minute.

Everything below is pure code in `studio/music-loops.ts` and `studio/episode-project.ts`. The app, the cloud seed
(`prepare_sync_episode`) and the service render all lay out with `episodeProject`. They therefore place the same
segments and automation, and the existing kernel-parity goldens cover the rendering. No Swift or renderer code
changed.

## 1. Loop ends before silent tails, and snapped seams (gap 8 and carried snapping)

**Default, `loopEnd: "auto"`.**
- **No `out`.** The bed loops at the track's **audible end**: the middle of the last 0.4 s block within 30 LU of the
  track's integrated loudness. This applies only when the tail after it is at least 1 s long.
- **Seam snapping.** The seam moves to the quietest 0.4 s block:
  - for an audible end, within the 0.5 s before it;
  - for an `out`, within ±0.5 s of it.

  Blocks within 1 dB of the quietest count as ties, and the tie nearest the requested point wins.
- **Splice.** The existing 0.25 s equal-power loop splice (`loop xfade`) is unchanged.
- **Scope.** This applies to beds only. One-shots (stings, intros, outros) keep their natural endings.
- **Zero crossings.** The seam does not snap to a zero crossing: under a 0.25 s equal-power splice it makes no
  difference, and the layout has no sample data.

**Opt out.** `[MUSIC: Bed | bed start | in 1:35 | loop end file]` (alias `loop tail keep`), or structured
`loopEnd: "file"`. The bed then loops exactly at `out`, else at the file's end, as before.

**Reporting.** `get_episode.musicLevels[].loop` reports the choice for each bed:

```
{inPoint, end, endSource: "out"|"audible"|"file", requested, snapped, trailingQuiet, mode}
```

**Example.** For Jace 3's Last and First Light (`in 1:35`, no `out`), expect `endSource: "audible"` with `end` near
7:16, where Pod Bot cut it by hand. This was not checked against the live track: the live service was off limits.

**Tracks not measured yet.** A track without an envelope keeps the old region.

## 2. Music-up level (gap 9)

**Setting it.**
- **Show or episode:** `musicLevel: {belowSpeechLU?, musicUpLU?}`, via `save_show` / `prepare_episode`. Both fields
  are optional now, but at least one must be set.
- **Per cue (bed start only):** `music up -2LU` / `music up off`, or structured `musicUp: -2 | "off"`.
- **Which beds get it:** with only the show default, beds whose level is automatic. A cue's own `musicUp` applies to
  any bed.

**What it does.** Take each `[GAP n]` that a bed plays through un-ducked. The layout measures the loudness of the
source the bed plays in that gap, mapping through loop pieces, so a bed that starts at the gap is measured from its
in point over the gap's length. It then adds a volume move that puts that part at `speech + musicUpLU`:

- the move ramps up from the gap's start and is back at 0 dB by the gap's end;
- each ramp takes at most 1 s, and at most a third of the gap;
- the move is clamped to −60…+12 dB.

**Skipped gaps.** A gap is left alone, and reported, when:

| Status | Why |
| --- | --- |
| `ducked` | The duck hold is at least as long as the gap. |
| `automation` | A swell, dip or cue automation already moves the bed there. |
| `unmeasured` | There is no speech or envelope yet. |
| `within` | The bed is already within 0.5 LU of the target. |

**Level auto measures what is heard.** This is the second half of the gap's ask: level auto now matches the part
of the track that plays, using the gated loudness from the envelope:

- for a bed, the loop region from its in point, as long as the bed plays;
- for a one-shot, its played span.

**Reporting.** `musicLevels[].heardLoudness` (next to `trackLoudness`) and `musicLevels[].musicUps[]`:

```
{at, afterLine, seconds, heardLoudness, beforeLU, targetLU, gainDb, status: applied|within|unmeasured|ducked|automation}
```

**Unchanged by default.** Without a `musicUpLU` or a cue `musicUp`, no music-up moves are added.

## 3. Level-auto exclusion and a peak check (carried)

**What already existed.**
- An explicit `gain` already keeps a cue fixed under a show default.
- One-shots are automatic only with their own `level`.

**New: `level off`** (structured `level: "off"`). It keeps the cue's `gain`, else the default, even when the show or
episode `musicLevel` would make it automatic. It also turns off the default music-up. It may be combined with
`gain`.

**Peak check.**
- **What it measures.** For every placed music cue, the loudest frame's true peak plus the clip gain plus the volume
  move at that point. Ducking and fades can only lower it.
- **The ceiling** is the master soft-clip threshold, −1 dBFS.
- **Without per-frame peaks** the check uses the whole track's true peak plus the gain and the largest boost, and
  reports `estimated: true` with `at: null`.
- **Where it shows.**
  - `musicLevels[].peak {truePeak, at, ceiling, over, estimated}`.
  - `get_episode.musicWarnings[]`: `{kind: "music_peak_over_ceiling", afterLine, ref, at, truePeak, ceiling, message}`.
  - Warnings never block. They are not added to `issues`, which block generation.

## 4. Swell and dip holds until the next line or cue (gap 3)

**Syntax.**
- Inline: `hold line`, `hold 2 lines` (also `hold lines 2` or `hold until next line`), and `hold cue`.
- Structured: `hold: "line" | "cue" | seconds`, plus `holdLines: N` (1–50, with `"line"` only).
- `back over N` is still required.

**`hold line`: until the next spoken line ends.** A swell cued before a paragraph should span that paragraph. The
cue sits between lines, so "until the next line starts" would be at most one pause long. Instead, the move ramps up
at the cue, and the back ramp starts when the next spoken line ends. With `hold 2 lines`, it starts when the second
spoken line after the cue ends.

**`hold cue`: until the next cue after a spoken line.** The back ramp starts at the next cue of any kind (music,
gap, chapter or ad break; pauses don't count) at a later seam. Cues at the same seam don't count.

**Resolution.**
- Both are resolved at layout from the generated line durations.
- The back move never starts before the ramp up has finished.
- With nothing to wait for, or if the bed stops first, the move holds to the end of the bed.

**Example.**

```
[MUSIC: Bed | swell +4dB over 2 | hold line | back over 3]
Maya: <the paragraph the swell spans>
```

## Also fixed

`gain +12dB` rounded to 3.9811, which is above the +12 dB limit (3.98107). The generated layout then refused the
cue with a ZodError, so the episode could not be laid out or rendered. The rounded gain is now clamped to the limit
(`script.ts`).

## Deferred

- **Zero-crossing snapping.** It makes no difference under the 0.25 s equal-power splice, and the layout has no
  samples.
- **Snapping the in point.** Only the seam end is snapped. The in point stays exactly where the cue puts it.
- **`match_music_levels` on placed cloud branches** still uses whole-clip loudness. Music-ups exist only in the
  generated layout.
- **Approximate duck-hold test.** The `ducked` status compares the duck hold with the gap's length, not with the
  full speech gap (the gap plus the pauses around it).
- **No app UI** for the new report fields.

## Tests

| File | What it checks |
| --- | --- |
| `studio/tests/music-loops.test.ts` (new, 8 tests) | Envelope round trip and gated span loudness and peaks; audible end; snapping to a quiet breath; the `file` opt-out; unmeasured and short-tail fallbacks; layout pieces stop at the audible end with the splice kept; inline and structured syntax equivalence and issues; `level off`; music-up math, clamp and every skip status; the peak check (per frame and estimated); `hold line`, `hold 2 lines`, `hold cue`, a same-seam cue, a slow ramp, holding to the end. |
| `service/music-loops.test.ts` (new) | With ffmpeg: the envelope matches ebur128's integrated loudness and true peak; import stores it and backfill restores it; `get_episode` reports the loop before audio, and the music-ups, heard loudness and peak warning after it; the layout never reaches the tail; the **service render's** gap sits at speech − 3 LU within 0.5 LU. |
| `studio/tests/{music-levels,script-cues,mix-automation}.test.ts` | Help-text strings only (the new settings are listed). |
| `service/__snapshots__/mcp-registry.test.ts.snap` | Updated with `--update-snapshots`. Only `get_episode` (description, `musicLevels` fields, `musicWarnings`), `prepare_episode` (description, cue `hold`/`holdLines`/`level`/`loopEnd`/`musicUp`, `musicLevel.musicUpLU`) and `save_show` (`musicLevel`) changed. |

`sh tools/check.sh`: **ok, 618 pass, 0 fail** (baseline 609).
