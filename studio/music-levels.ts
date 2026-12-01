/**
 * Automatic music-to-voice level matching (round 3). Pure: the service measures loudness (ffmpeg ebur128),
 * and the episode layout, the service's level report and `match_music_levels` all compute gains here.
 *
 * A music clip's `level` is its loudness relative to the speech average, in LU, as heard **under speech**:
 * for a bed that ducks, the duck floor is part of that level, so the un-ducked bed (music-ups, gaps) plays
 * louder by the duck depth. `auto` takes the episode's `musicLevel.belowSpeechLU`, else the show's, else 18.
 */
import {z} from 'zod';
import {MAX_GAIN, MAX_GAIN_DB} from './mix-controls';
/** Default distance of a bed under speech, LU (`level auto`). */
export const DEFAULT_BELOW_SPEECH_LU = 18;
/** Below this the computed gain is a mute (−60 dB is the automation floor too). */
export const MIN_LEVEL_DB = -60;
/** The relative level a cue may ask for, LU against the speech average. */
export const MIN_RELATIVE_LU = -60;
export const MAX_RELATIVE_LU = 12;
/** A relative level: LU against the speech average. */
const relativeLU = z.number().finite().min(MIN_RELATIVE_LU).max(MAX_RELATIVE_LU);
/**
 * A show or episode default: `{belowSpeechLU: 18, musicUpLU: -2}`. Setting one also makes beds without gain or
 * level auto. `musicUpLU` (round 4) is where an automatic bed sits in an un-ducked [GAP] (a music-up), in LU
 * against the speech average, measured on the part of the track heard in that gap.
 */
export const musicLevelDefaults = z
  .object({
    belowSpeechLU: z.number().finite().min(0).max(-MIN_RELATIVE_LU).optional(),
    musicUpLU: relativeLU.optional(),
  })
  .strict()
  .refine(v => v.belowSpeechLU !== undefined || v.musicUpLU !== undefined, 'Set belowSpeechLU, musicUpLU or both.');
export type MusicLevelDefaults = z.infer<typeof musicLevelDefaults>;
/**
 * A cue's `level`: "auto", LU relative to the speech average (−18 is 18 LU below), or "off" (round 4): keep the
 * fixed gain even under a show/episode musicLevel, with no music-up either.
 */
export const musicLevelValue = z.union([z.literal('auto'), z.literal('off'), relativeLU]);
/** A bed cue's `musicUp` (round 4): LU against the speech average in un-ducked gaps, or "off". */
export const musicUpValue = z.union([z.literal('off'), relativeLU]);
export type MusicUp = z.infer<typeof musicUpValue>;
export type MusicLevel = z.infer<typeof musicLevelValue>;
/**
 * The speech average (LUFS): the duration-weighted power mean of each line's integrated loudness. Lines measured
 * as silent (`null` integrated) are left out; `undefined` means a line was not measured, so the average is unknown.
 */
export function speechAverage(lines: readonly {duration: number; integrated: number | null | undefined}[]) {
  let energy = 0,
    seconds = 0;
  for (const line of lines) {
    if (line.integrated === undefined) return null;
    if (line.integrated === null || !(line.duration > 0)) continue;
    energy += line.duration * 10 ** (line.integrated / 10);
    seconds += line.duration;
  }
  return seconds > 0 ? Math.round(10 * Math.log10(energy / seconds) * 100) / 100 : null;
}
export type LevelResult = {
  /** The linear clip gain applied (0 is a mute). */
  gain: number;
  gainDb: number | null;
  /** The level asked for (LU relative to speech) and the resulting target loudness under speech (LUFS). */
  relativeLU: number;
  target: number;
  /** True when the wanted gain was above +12 dB (held at +12) or below −60 dB (muted). */
  clamped: boolean;
};
/**
 * The clip gain that puts a track (`track` LUFS at unity) `relativeLU` from the speech average (`speech` LUFS)
 * under speech. A ducking bed's floor counts toward that level (a floor of 0 is ignored: it would be silent).
 * The gain is clamped to +12 dB; a level more than 60 dB down is a mute.
 */
export function levelGain(options: {
  speech: number;
  track: number;
  relativeLU: number;
  duckFloor?: number;
}): LevelResult {
  const {speech, track, relativeLU, duckFloor} = options,
    duckDb = duckFloor && duckFloor > 0 ? 20 * Math.log10(duckFloor) : 0,
    target = Math.round((speech + relativeLU) * 100) / 100,
    wanted = target - track - duckDb,
    db = Math.min(MAX_GAIN_DB, wanted),
    muted = db < MIN_LEVEL_DB,
    rounded = Math.round(db * 100) / 100;
  return {
    // Rounding +12 dB's gain to 4 places would land above MAX_GAIN, which a saved edit refuses.
    gain: muted ? 0 : Math.min(MAX_GAIN, Math.round(10 ** (rounded / 20) * 10000) / 10000),
    gainDb: muted ? null : rounded,
    relativeLU,
    target,
    clamped: wanted > MAX_GAIN_DB || muted,
  };
}
/** The relative level a cue asks for, or undefined when it keeps a fixed gain. */
export function wantedLevel(
  cue: {level?: MusicLevel; gain?: number},
  bed: boolean,
  defaults: MusicLevelDefaults | null | undefined,
): number | undefined {
  const below = defaults?.belowSpeechLU ?? DEFAULT_BELOW_SPEECH_LU;
  if (cue.level === 'off') return undefined;
  if (cue.level === 'auto') return -below;
  if (typeof cue.level === 'number') return cue.level;
  // A show or episode musicLevel makes beds without their own gain or level automatic.
  return bed && defaults && cue.gain === undefined ? -below : undefined;
}
/**
 * Where a bed sits in an un-ducked [GAP] (LU against the speech average), or undefined for no music-up move: the
 * cue's own `musicUp`, else the show/episode `musicUpLU` for a bed whose level is automatic.
 */
export function musicUpLevel(
  cue: {level?: MusicLevel; gain?: number; musicUp?: MusicUp},
  bed: boolean,
  defaults: MusicLevelDefaults | null | undefined,
): number | undefined {
  if (!bed || cue.musicUp === 'off') return undefined;
  if (typeof cue.musicUp === 'number') return cue.musicUp;
  return wantedLevel(cue, bed, defaults) === undefined ? undefined : defaults?.musicUpLU;
}
