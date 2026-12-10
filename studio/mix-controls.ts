/**
 * Reversible fades, deterministic ducking (with phrase hold) and clip gain automation. Plans retain the
 * original clock when auditioned. This module is the single definition of the mix semantics: the native
 * kernel (`AudioEngine.swift` `Mix.fill`) and the service kernel (`service/render-mix.ts`) port it.
 */
import {z} from 'zod';
import type {Project, Segment} from './model';
/** Clip gain ceiling: +12 dB. The master soft-clip guard (`softClip`) keeps boosts from clipping. */
export const MAX_GAIN_DB = 12;
export const MAX_GAIN = 10 ** (MAX_GAIN_DB / 20);
/** Validation slack for a gain written as +12 dB and rounded. */
export const GAIN_LIMIT = MAX_GAIN + 1e-6;
/** Automation floor (−60 dB is 0.001) and the most points one clip carries. */
export const MIN_AUTOMATION_DB = -60;
export const MAX_AUTOMATION_POINTS = 256;
/** Longest silence a marker records: a [GAP] up to ten minutes (an ad-break gap is at most 30 s). */
export const MAX_MARKER_GAP = 600;
export const dbToGain = (db: number) => 10 ** (db / 20);
export const gainToDb = (gain: number) => 20 * Math.log10(gain);
export const duckConfig = z
  .object({
    floor: z.number().finite().min(0).max(1),
    attack: z.number().finite().min(0).max(5),
    release: z.number().finite().min(0).max(10),
    /** Speech gaps shorter than this stay at the floor (phrase-level ducking). Absent means 0. */
    hold: z.number().finite().min(0).max(30).optional(),
  })
  .strict();
export type DuckConfig = z.infer<typeof duckConfig>;
/**
 * One gain move on the clip's original clock: from `at` seconds, ramp linearly in dB over `ramp` seconds
 * from the envelope's level at `at` to `gainDb`, then hold it. The envelope starts at 0 dB. A later point
 * that starts during an earlier ramp interrupts it from wherever it had reached.
 */
export const automationPoint = z
  .object({
    at: z.number().finite().min(0).max(7200),
    gainDb: z.number().finite().min(MIN_AUTOMATION_DB).max(MAX_GAIN_DB),
    ramp: z.number().finite().min(0).max(60),
  })
  .strict();
export type AutomationPoint = z.infer<typeof automationPoint>;
/** The fade shape that keeps summed power constant through a crossfade: gain = sin(x·π/2) for linear progress x. */
export const EQUAL_POWER = 'equal-power';
export const equalPower = (x: number) => Math.sin((Math.max(0, Math.min(1, x)) * Math.PI) / 2);
/**
 * The duck's attack and release shape, 0→1: a raised cosine, so the bed eases out of and into its floor
 * instead of moving at a constant rate with corners at each end (round 5: no audible "pump").
 */
export const duckCurve = (x: number) => (1 - Math.cos(Math.max(0, Math.min(1, x)) * Math.PI)) / 2;
/** Longest loop-seam or bed crossfade, seconds. */
export const MAX_SPLICE = 10;
/**
 * A loop seam on the clip's original clock: an equal-power fade in over `in` seconds from clock `from`, and an
 * equal-power fade out over `out` seconds ending at clock `to`. It multiplies the clip's fades, duck and
 * automation, so two overlapping loop pieces sum at constant power.
 */
export const spliceConfig = z
  .object({
    from: z.number().finite().min(0).max(7200),
    to: z.number().finite().min(0).max(7200),
    in: z.number().finite().min(0).max(MAX_SPLICE),
    out: z.number().finite().min(0).max(MAX_SPLICE),
  })
  .strict()
  .refine(v => v.from < v.to && v.in + v.out <= v.to - v.from + 1e-6, 'A loop seam must fit inside its piece.');
export type SpliceConfig = z.infer<typeof spliceConfig>;
export const automationList = z
  .array(automationPoint)
  .max(MAX_AUTOMATION_POINTS)
  .refine(list => list.every((p, i) => !i || p.at >= list[i - 1].at), 'Automation points must be in time order.');
export const clipMix = z
  .object({
    fadeIn: z.number().finite().min(0).max(30),
    fadeOut: z.number().finite().min(0).max(30),
    duck: duckConfig.optional(),
    automation: automationList.optional(),
    /** Fade-in / fade-out shape: absent is linear; equal-power where beds crossfade. */
    curveIn: z.literal(EQUAL_POWER).optional(),
    curveOut: z.literal(EQUAL_POWER).optional(),
    splice: spliceConfig.optional(),
    clock: z
      .object({offset: z.number().finite().min(0).max(7200), span: z.number().finite().positive().max(7200)})
      .strict()
      .refine(v => v.offset <= v.span)
      .optional(),
  })
  .strict();
export type ClipMix = z.infer<typeof clipMix>;
export type MixSpec = {
  fadeIn: number;
  fadeOut: number;
  span: number;
  offset: number;
  duck?: DuckConfig;
  automation?: AutomationPoint[];
  curveIn?: typeof EQUAL_POWER;
  curveOut?: typeof EQUAL_POWER;
  splice?: SpliceConfig;
};
export type RenderClip = {
  id: string;
  src: string;
  start: number;
  sourceStart: number;
  sourceEnd: number;
  gain: number;
  mix?: MixSpec;
};
export type RenderPlan = {
  duration: number;
  clips: RenderClip[];
  origin?: number;
  speech?: VoiceRegion[];
  /** R4a: linear master (bus) gain on the summed mix, before the soft-clip guard. Absent is unity. */
  master?: number;
};
/**
 * The voice regions ducking follows: speaking clips merged where they touch. A region whose following gap
 * holds a [GAP] marker (a scripted scene break, where music comes up) is `open`: the duck releases there
 * whatever its hold.
 */
export function mergedSpeech(project: Project, solo = ''): VoiceRegion[] {
  const ranges = project.segments
      .filter(
        s =>
          (s.role === undefined || s.role === 'speech') &&
          !project.muted.includes(s.speaker) &&
          (!solo || s.speaker === solo) &&
          s.gain > 0,
      )
      .map(s => ({start: s.start, end: s.end}))
      .sort((a, b) => a.start - b.start),
    result: VoiceRegion[] = [];
  for (const range of ranges) {
    const last = result.at(-1);
    if (last && range.start <= last.end + 1 / 44100) last.end = Math.max(last.end, range.end);
    else result.push({...range});
  }
  const breaks = (project.markers ?? []).filter(m => m.kind === 'gap').map(m => m.at);
  for (let i = 0; i + 1 < result.length; i++)
    if (breaks.some(at => at >= result[i].end - 0.001 && at <= result[i + 1].start + 0.001)) result[i].open = true;
  return result;
}
/** A merged voice region; `open`: the gap after it is a scene break the duck always releases in. */
export type VoiceRegion = {start: number; end: number; open?: boolean};
export function segmentMix(segment: Segment): MixSpec | undefined {
  if (!segment.mix) return undefined;
  const config = clipMix.parse(segment.mix),
    span = config.clock?.span ?? segment.end - segment.start;
  return {
    fadeIn: Math.min(span, config.fadeIn),
    fadeOut: Math.min(span, config.fadeOut),
    span,
    offset: config.clock?.offset ?? 0,
    ...(segment.role === 'music' && config.duck ? {duck: config.duck} : {}),
    ...(config.automation?.length ? {automation: config.automation} : {}),
    ...(config.curveIn ? {curveIn: config.curveIn} : {}),
    ...(config.curveOut ? {curveOut: config.curveOut} : {}),
    ...(config.splice ? {splice: config.splice} : {}),
  };
}
export function sliceRenderPlan(plan: RenderPlan, start: number, end: number): RenderPlan {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > 7200)
    throw new Error('Choose a valid audio window.');
  return {
    duration: end - start,
    ...(plan.speech ? {origin: (plan.origin ?? 0) + start, speech: plan.speech} : {}),
    ...(plan.master !== undefined ? {master: plan.master} : {}),
    clips: plan.clips
      .filter(c => c.start + c.sourceEnd - c.sourceStart > start && c.start < end)
      .map(c => {
        const lo = Math.max(start, c.start),
          hi = Math.min(end, c.start + c.sourceEnd - c.sourceStart),
          offset = lo - c.start;
        return {
          ...c,
          start: lo - start,
          sourceStart: c.sourceStart + offset,
          sourceEnd: c.sourceStart + hi - c.start,
          ...(c.mix ? {mix: {...c.mix, offset: c.mix.offset + offset}} : {}),
        };
      }),
  };
}
/**
 * The duck level at `at` against sorted, merged voice regions: the floor inside speech and through any gap
 * shorter than `hold` between two regions (unless the region before it is `open`: a scene break), else an
 * eased attack into the next region and an eased release after the last one (`duckCurve`; the lower of the two).
 */
export function duckGain(speech: VoiceRegion[], at: number, config: DuckConfig) {
  let low = 0,
    high = speech.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (speech[middle].start <= at) low = middle + 1;
    else high = middle;
  }
  const last = speech[low - 1],
    next = speech[low],
    hold = config.hold ?? 0;
  if (last && at <= last.end) return config.floor;
  if (last && next && hold > 0 && !last.open && next.start - last.end < hold) return config.floor;
  let gain = 1;
  if (last && config.release > 0 && at < last.end + config.release)
    gain = Math.min(gain, config.floor + (1 - config.floor) * duckCurve((at - last.end) / config.release));
  if (next && config.attack > 0 && at > next.start - config.attack)
    gain = Math.min(gain, 1 - (1 - config.floor) * duckCurve((at - (next.start - config.attack)) / config.attack));
  return gain;
}
/** Each point's starting level (dB): the envelope's value where it begins, given the points before it. */
export function automationStarts(points: readonly AutomationPoint[]) {
  const starts: number[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i - 1];
    starts.push(
      !p
        ? 0
        : p.ramp > 0 && points[i].at < p.at + p.ramp
          ? starts[i - 1] + ((p.gainDb - starts[i - 1]) * (points[i].at - p.at)) / p.ramp
          : p.gainDb,
    );
  }
  return starts;
}
/** The automation envelope in dB at `time` seconds on the clip's original clock (0 dB before any point). */
export function automationDb(points: readonly AutomationPoint[] | undefined, time: number) {
  if (!points?.length) return 0;
  const starts = automationStarts(points);
  let index = -1;
  for (let i = 0; i < points.length && points[i].at <= time; i++) index = i;
  if (index < 0) return 0;
  const p = points[index];
  return p.ramp > 0 && time < p.at + p.ramp
    ? starts[index] + ((p.gainDb - starts[index]) * (time - p.at)) / p.ramp
    : p.gainDb;
}
/** A loop seam's equal-power gain at `offset` seconds on the clip's original clock (1 outside its fades). */
export function spliceGain(splice: SpliceConfig | undefined, offset: number) {
  if (!splice) return 1;
  let gain = 1;
  if (splice.in > 0 && offset < splice.from + splice.in) gain *= equalPower((offset - splice.from) / splice.in);
  if (splice.out > 0 && offset > splice.to - splice.out) gain *= equalPower((splice.to - offset) / splice.out);
  return gain;
}
/**
 * A clip's mix multiplier `at` seconds into it: the lowest of its fades (each linear, or equal-power when its
 * curve says so) and duck (0–1), times its loop-seam splice (equal-power) and its gain automation (linear in
 * dB, up to +12 dB). The clip's own gain multiplies this.
 */
export function mixGain(spec: MixSpec, at: number, speech: VoiceRegion[], origin: number, clipStart: number) {
  const offset = spec.offset + at,
    fadeIn = spec.fadeIn > 0 ? Math.max(0, Math.min(1, offset / spec.fadeIn)) : 1,
    fadeOut = spec.fadeOut > 0 ? Math.max(0, Math.min(1, (spec.span - offset) / spec.fadeOut)) : 1;
  return (
    Math.max(
      0,
      Math.min(
        1,
        spec.curveIn ? equalPower(fadeIn) : fadeIn,
        spec.curveOut ? equalPower(fadeOut) : fadeOut,
        spec.duck ? duckGain(speech, origin + clipStart + at, spec.duck) : 1,
      ),
    ) *
    spliceGain(spec.splice, offset) *
    dbToGain(automationDb(spec.automation, offset))
  );
}
/** Master guard threshold: −1 dBFS. Samples at or below it pass unchanged. */
export const SOFT_CLIP_THRESHOLD = 10 ** (-1 / 20);
/**
 * The master soft-clip guard every renderer applies after summing: identity up to −1 dBFS, then a tanh knee
 * that approaches but never reaches full scale, so clip boosts and swells cannot hard-clip.
 */
export function softClip(value: number) {
  const magnitude = Math.abs(value);
  if (magnitude <= SOFT_CLIP_THRESHOLD) return value;
  const room = 1 - SOFT_CLIP_THRESHOLD,
    shaped = SOFT_CLIP_THRESHOLD + room * Math.tanh((magnitude - SOFT_CLIP_THRESHOLD) / room);
  return value < 0 ? -shaped : shaped;
}
/**
 * DEV-48: a loop seam moved `shift` seconds earlier on its clock, for a piece whose clock offset is dropped
 * (its time then starts at 0). A fade-in that began before the piece keeps only its remaining part, which then
 * rises from silence over that remainder (on the clock it was already part-way up): a piece split inside a
 * seam's fade-in gets a slightly softer start, never silence. Undefined when no seam is left inside the piece.
 */
export function shiftSplice(splice: SpliceConfig, shift: number): SpliceConfig | undefined {
  const round = (n: number) => Math.round(n * 1e6) / 1e6,
    to = round(splice.to - shift),
    early = Math.max(0, shift - splice.from),
    from = round(Math.max(0, splice.from - shift)),
    fadeIn = round(Math.max(0, splice.in - early)),
    fadeOut = round(Math.min(splice.out, Math.max(0, to - from - fadeIn)));
  if (to - from < 0.05 || (fadeIn <= 0 && fadeOut <= 0)) return undefined;
  const moved = spliceConfig.safeParse({from, to, in: fadeIn, out: fadeOut});
  return moved.success ? moved.data : undefined;
}
/**
 * DEV-48: gain automation moved `shift` seconds earlier on its clock, for a piece whose clock offset is
 * dropped. The envelope from the piece's start on is unchanged: points before `shift` become one point at 0
 * holding the level they reach there (or two, when a ramp is still running: that level, then the rest of the
 * ramp). This is the crossfade's own rule (`crossfadeClips`), shared. Undefined when that needs more points
 * than a clip carries; an empty list when nothing is left to automate.
 */
export function shiftAutomation(points: readonly AutomationPoint[], shift: number): AutomationPoint[] | undefined {
  const round = (n: number) => Math.round(n * 1e6) / 1e6,
    before = points.filter(p => p.at < shift),
    after = points.filter(p => p.at >= shift).map(p => ({...p, at: round(p.at - shift)})),
    last = before.at(-1),
    level = automationDb(before, shift),
    lead: AutomationPoint[] = [];
  if (last && last.ramp > 0 && shift < last.at + last.ramp)
    lead.push({at: 0, gainDb: level, ramp: 0}, {at: 0, gainDb: last.gainDb, ramp: round(last.at + last.ramp - shift)});
  else if (Math.abs(level) > 1e-9) lead.push({at: 0, gainDb: level, ramp: 0});
  const moved = [...lead, ...after];
  return moved.length <= MAX_AUTOMATION_POINTS ? moved : undefined;
}
export function editClipMix(project: Project, id: string, role: 'speech' | 'music' | 'sound', value: unknown): Project {
  if (!project.segments.some(c => c.id === id)) throw new Error('Select an audio passage.');
  const config = clipMix.parse(value);
  if (role !== 'music' && config.duck) throw new Error('Ducking belongs to a music bed.');
  return {
    ...project,
    segments: project.segments.map(c => {
      if (c.id !== id) return c;
      // Fade and duck edits keep the clip's gain automation, fade curves and loop seam unless the edit replaces them.
      const automation = config.automation === undefined ? c.mix?.automation : undefined,
        splice = config.splice === undefined ? c.mix?.splice : undefined,
        clock = !config.clock ? c.mix?.clock : undefined,
        // A clip clock (a split or loop piece's place on its bed) stays while the fades stay. Changed fades
        // apply to this piece alone, so the clock is dropped, and the seam and automation, which are on that
        // clock, move with it to the piece's own time (DEV-48: left behind, a later loop piece's seam lay
        // before its start and silenced the whole piece).
        keepsClock = !!clock && c.mix!.fadeIn === config.fadeIn && c.mix!.fadeOut === config.fadeOut,
        shift = clock && !keepsClock ? clock.offset : 0,
        // A piece an earlier build left silent (clock dropped, seam left on it: it starts after the piece's time
        // 0 and ends past its end) gets its seam moved onto its own time by the next edit, as if the clock had
        // been dropped now. Stored versions are not changed until such an edit.
        stale = !clock && !!splice && splice.from > 0 && splice.to > c.sourceEnd - c.sourceStart + 1e-6,
        movedSplice =
          splice && shift > 0 ? shiftSplice(splice, shift) : stale ? shiftSplice(splice!, splice!.from) : splice,
        movedAutomation = automation && shift > 0 ? shiftAutomation(automation, shift) : automation;
      if (!movedAutomation && automation)
        throw new Error('This clip has too many volume moves to change its fades. Clear some moves first.');
      return {
        ...c,
        role,
        mix: {
          ...config,
          ...(movedAutomation && (shift === 0 || movedAutomation.length) ? {automation: movedAutomation} : {}),
          ...(config.curveIn === undefined && c.mix?.curveIn ? {curveIn: c.mix.curveIn} : {}),
          ...(config.curveOut === undefined && c.mix?.curveOut ? {curveOut: c.mix.curveOut} : {}),
          ...(movedSplice ? {splice: movedSplice} : {}),
          ...(keepsClock ? {clock} : {}),
        },
      };
    }),
  };
}
/**
 * The duck a music clip starts from when an edit turns ducking on, and the cue default (`CUE_DUCK`): a 25%
 * floor held through pauses shorter than 2 s between lines (so the bed does not swell in every pause),
 * a 0.3 s eased attack and a slow 1.5 s eased release. Round 5; before: attack 0.2, release 0.6, no hold.
 */
export const DEFAULT_DUCK: DuckConfig = {floor: 0.25, attack: 0.3, release: 1.5, hold: 2};
/** A partial duck change (R3a `duck` edit operation): fields left out keep the clip's current values. */
export const duckPatch = z
  .object({
    floor: z.number().finite().min(0).max(1).optional(),
    attack: z.number().finite().min(0).max(5).optional(),
    release: z.number().finite().min(0).max(10).optional(),
    hold: z.number().finite().min(0).max(30).optional(),
  })
  .strict()
  .refine(
    v => v.floor !== undefined || v.attack !== undefined || v.release !== undefined || v.hold !== undefined,
    'Set at least one of floor, attack, release or hold.',
  );
export type DuckPatch = z.infer<typeof duckPatch>;
/**
 * Changes a placed music clip's ducking without regenerating anything. Fields left out keep the clip's
 * current duck (or DEFAULT_DUCK when it was not ducked, so the edit turns ducking on). A hold of 0 is
 * stored as no hold. Fades, gain automation and the clip clock are kept.
 */
export function editDuck(project: Project, id: string, value: unknown): Project {
  const clip = project.segments.find(c => c.id === id);
  if (!clip) throw new Error(`Clip ${id} was not found. Read the version again for current clip ids.`);
  if (clip.role !== 'music')
    throw new Error(`Clip ${id} is ${clip.role ?? 'speech'}, not music. Ducking belongs to a music clip.`);
  const patch = duckPatch.parse(value),
    {hold, ...merged} = {...(clip.mix?.duck ?? DEFAULT_DUCK), ...patch},
    duck = duckConfig.parse({...merged, ...(hold ? {hold} : {})}),
    mix: ClipMix = {...(clip.mix ?? {fadeIn: 0, fadeOut: 0}), duck};
  return {...project, segments: project.segments.map(c => (c.id === id ? {...c, mix} : c))};
}
/** Music clips on a lane (the clip speaker, e.g. "Music"; case-insensitive) that duck under voices. */
export function duckedLaneClips(project: Project, lane: string): Segment[] {
  const name = lane.trim().toLocaleLowerCase();
  return project.segments.filter(
    c => c.role === 'music' && !!c.mix?.duck && c.speaker.trim().toLocaleLowerCase() === name,
  );
}
/**
 * Replaces a clip's gain automation (swells and dips on its original clock). An empty list clears it. The
 * clip's fades, duck and clock are kept.
 */
export function editAutomation(project: Project, id: string, value: unknown): Project {
  const clip = project.segments.find(c => c.id === id);
  if (!clip) throw new Error('Select an audio passage.');
  const automation = automationList.parse(value);
  if (!clip.mix && !automation.length) return project;
  const {automation: _old, clock, ...rest} = clip.mix ?? {fadeIn: 0, fadeOut: 0},
    mix: ClipMix = {...rest, ...(automation.length ? {automation} : {}), ...(clock ? {clock} : {})};
  return {...project, segments: project.segments.map(c => (c.id === id ? {...c, mix} : c))};
}
/**
 * R4a: the master (bus) gain, in dB, applied to the summed mix before the soft-clip guard (and so before a
 * render's loudness normalization). Stored on the project as `master: {gainDb}`; absent is 0 dB.
 */
export const MIN_MASTER_DB = -24;
export const MAX_MASTER_DB = 12;
export const masterConfig = z.object({gainDb: z.number().finite().min(MIN_MASTER_DB).max(MAX_MASTER_DB)}).strict();
export type MasterConfig = z.infer<typeof masterConfig>;
/** Linear bounds a render plan's `master` must stay within (with rounding slack); the kernels refuse others. */
export const MASTER_GAIN_MIN = dbToGain(MIN_MASTER_DB) - 1e-9;
export const MASTER_GAIN_MAX = dbToGain(MAX_MASTER_DB) + 1e-6;
/** A plan's master gain is valid: absent, or a finite linear gain within −24…+12 dB. */
export const validMasterGain = (value: unknown) =>
  value === undefined ||
  (typeof value === 'number' && Number.isFinite(value) && value >= MASTER_GAIN_MIN && value <= MASTER_GAIN_MAX);
/**
 * R4a: a loop seam after a timing edit moves a piece's clock range from `before` to `after` (clock seconds). A seam
 * edge that sat on the piece's old edge follows it, so a trimmed loop piece still fades out (or in) at its new
 * edge instead of cutting; seam fades shrink to fit. Undefined when no seam is left.
 */
export function rebaseSplice(
  splice: SpliceConfig,
  before: {from: number; to: number},
  after: {from: number; to: number},
): SpliceConfig | undefined {
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6,
    from = near(splice.from, before.from) ? after.from : splice.from,
    to = near(splice.to, before.to) ? after.to : splice.to;
  if (from === splice.from && to === splice.to) return splice;
  if (to - from < 0.05) return undefined;
  const round = (n: number) => Math.round(n * 1e6) / 1e6,
    fadeIn = round(Math.min(splice.in, to - from)),
    fadeOut = round(Math.max(0, Math.min(splice.out, to - from - fadeIn)));
  return fadeIn > 0 || fadeOut > 0 ? {from, to, in: fadeIn, out: fadeOut} : undefined;
}
