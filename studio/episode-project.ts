/** One canonical initial edit for generated episodes, shared by cloud agents and native downloads. */
import {z} from 'zod';
import {peakList} from './peak-list';
import {peakBins, type EpisodeMarker, type Project, type Segment} from './model';
import {musicCredit} from './creative-resources';
import {CUE_DUCK, MAX_GAP, MAX_HOLD_LINES, MUSIC_ACTIONS, MOVE_ACTIONS} from './script';
import {
  automationDb,
  automationList,
  duckConfig,
  EQUAL_POWER,
  GAIN_LIMIT,
  MAX_AUTOMATION_POINTS,
  MAX_GAIN_DB,
  MAX_MARKER_GAP,
  MAX_SPLICE,
  MIN_AUTOMATION_DB,
  SOFT_CLIP_THRESHOLD,
  type AutomationPoint,
  type ClipMix,
  type DuckConfig,
} from './mix-controls';
import {
  levelGain,
  musicLevelDefaults,
  musicLevelValue,
  musicUpLevel,
  musicUpValue,
  wantedLevel,
  type LevelResult,
  type MusicLevelDefaults,
} from './music-levels';
import {
  LOOP_END_MODES,
  loopRegion,
  peakFrames,
  ENVELOPE_STEP,
  spansLoudness,
  trackEnvelope,
  type LoopChoice,
} from './music-loops';
const uuid = z.string().uuid();
/** One project point marker (an ad-break seam, a chapter or a true-silence gap), as stored in the project model. */
export const episodeMarker = z
  .object({
    id: z.string().min(1).max(64),
    kind: z.enum(['ad_break', 'chapter', 'gap']),
    at: z.number().min(0).max(7200),
    label: z.string().max(160),
    gap: z.number().min(0).max(MAX_MARKER_GAP).optional(),
  })
  .strict();
const cue = z
  .object({
    kind: z.enum(['ad_break', 'chapter', 'music', 'gap', 'pause']),
    afterLine: z.number().int().min(0).max(2000),
    label: z.string().max(160).default(''),
    gap: z.number().min(0).max(30).optional(),
    seconds: z.number().min(0).max(MAX_GAP).optional(),
    music: z
      .object({
        ref: z.string().max(300),
        action: z.enum(MUSIC_ACTIONS),
        id: uuid.optional(),
        gain: z.number().min(0).max(GAIN_LIMIT).optional(),
        duck: duckConfig.nullable().optional(),
        fadeIn: z.number().min(0).max(30).optional(),
        fadeOut: z.number().min(0).max(30).optional(),
        length: z.number().positive().max(7200).optional(),
        overlap: z.number().min(0).max(60).optional(),
        inPoint: z.number().min(0).max(7200).optional(),
        outPoint: z.number().min(0).max(7200).optional(),
        automation: automationList.optional(),
        gainDb: z.number().min(MIN_AUTOMATION_DB).max(MAX_GAIN_DB).optional(),
        ramp: z.number().min(0).max(60).optional(),
        hold: z.union([z.number().min(0).max(MAX_GAP), z.literal('line'), z.literal('cue')]).optional(),
        holdLines: z.number().int().min(1).max(MAX_HOLD_LINES).optional(),
        back: z.number().min(0).max(60).optional(),
        level: musicLevelValue.optional(),
        crossfade: z.number().positive().max(MAX_SPLICE).optional(),
        loopCrossfade: z.number().min(0).max(MAX_SPLICE).optional(),
        loopEnd: z.enum(LOOP_END_MODES).optional(),
        musicUp: musicUpValue.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
const musicItem = z
  .object({
    id: uuid,
    src: z.string().regex(/^app:\/data\/recordings\/[a-f0-9-]{36}\.wav$/),
    duration: z.number().positive().max(3600),
    peaks: peakList(1, 480),
    credit: musicCredit,
    /** Integrated loudness at unity (LUFS), measured at import; null when silent or not measured yet. */
    loudness: z.object({integrated: z.number().nullable(), truePeak: z.number().nullish()}).passthrough().nullish(),
    /** Round 4: momentary loudness and true peak per 0.1 s (loop ends, heard loudness, the peak check). */
    envelope: trackEnvelope.nullish(),
  })
  .passthrough();
const manifest = z
  .object({
    id: uuid,
    status: z.literal('ready_for_review'),
    title: z.string().min(1).max(160),
    show: z
      .object({
        id: uuid,
        name: z.string().min(1).max(160),
        duck: duckConfig.nullish(),
        musicLevel: musicLevelDefaults.nullish(),
      })
      .passthrough(),
    /** The episode's default duck for beds (else the show's, else CUE_DUCK). */
    duck: duckConfig.nullish(),
    /** The episode's default music level (else the show's): `level auto` distance, and auto for plain beds. */
    musicLevel: musicLevelDefaults.nullish(),
    /** The speech average (LUFS) the service measured from every line; null or absent when unknown. */
    speechLoudness: z.number().nullish(),
    pause: z.number().min(0).max(30),
    lines: z
      .array(
        z
          .object({
            id: z.string().min(1).max(160),
            provider: z.enum(['fish', 'openai', 'xai']).optional(),
            jobId: uuid,
            originalJobId: uuid,
            speaker: z.string().max(160),
            text: z.string().max(100000),
            project: z.object({duration: z.number().positive().max(7200), peaks: peakList(0, 480)}).passthrough(),
          })
          .passthrough(),
      )
      .min(1)
      .max(2000),
    adBreakGap: z.number().min(0).max(30).nullish(),
    cues: z.array(cue).max(2000).optional(),
    music: z.array(musicItem).max(200).optional(),
  })
  .passthrough();
/**
 * Default levels for cued music: beds sit under speech; one-shots play near full scale. A looping bed splices
 * each loop seam with a `loopCrossfade`-second equal-power crossfade.
 */
export const CUE_MUSIC_DEFAULTS = {
  bedGain: 0.3,
  oneShotGain: 0.8,
  bedFadeIn: 1,
  bedFadeOut: 3,
  trimmedFadeOut: 1,
  loopCrossfade: 0.25,
};
type MusicCueFields = NonNullable<z.infer<typeof cue>['music']>;
/** What decides one music cue's gain: a fixed gain, or a level from measured loudness. */
export type CueLevel = Omit<LevelResult, 'target'> & {
  /** auto: the loudness (LUFS) the music sits at under speech; null otherwise. */
  target: number | null;
  /** auto: computed from loudness; unmeasured: a level was asked for but loudness is unknown (default gain); fixed. */
  status: 'auto' | 'unmeasured' | 'fixed';
  trackLoudness: number | null;
  /** The loudness (LUFS) of the part of the track that is heard (round 4), which auto matches; else the track's. */
  heardLoudness: number | null;
  speechLoudness: number | null;
};
/**
 * The gain one music cue plays at. A cue with `level` (or a bed under a show/episode `musicLevel`, without its own
 * gain) is matched to the speech average from measured loudness; unmeasured, it keeps the default gain.
 */
export function cueLevel(
  m: Pick<MusicCueFields, 'gain' | 'level' | 'duck'>,
  bed: boolean,
  context: {
    speech: number | null | undefined;
    track: number | null | undefined;
    /** Round 4: the loudness of only the part heard (from the measured envelope); auto matches it when known. */
    heard?: number | null;
    defaults: MusicLevelDefaults | null | undefined;
    duck: DuckConfig;
  },
): CueLevel {
  const fallback = m.gain ?? (bed ? CUE_MUSIC_DEFAULTS.bedGain : CUE_MUSIC_DEFAULTS.oneShotGain),
    relativeLU = wantedLevel(m, bed, context.defaults),
    speech = context.speech ?? null,
    whole = context.track ?? null,
    track = context.heard ?? whole,
    fixed = {
      gain: fallback,
      gainDb: fallback > 0 ? Math.round(20 * Math.log10(fallback) * 100) / 100 : null,
      relativeLU: relativeLU ?? 0,
      target: null,
      clamped: false,
      trackLoudness: whole,
      heardLoudness: track,
      speechLoudness: speech,
    };
  if (relativeLU === undefined) return {...fixed, status: 'fixed'};
  if (speech === null || track === null) return {...fixed, relativeLU, status: 'unmeasured'};
  const ducking = m.duck === undefined ? (bed ? context.duck : undefined) : (m.duck ?? undefined);
  return {
    ...levelGain({speech, track, relativeLU, duckFloor: ducking?.floor}),
    status: 'auto',
    trackLoudness: whole,
    heardLoudness: track,
    speechLoudness: speech,
  };
}
/** One un-ducked [GAP] a bed plays through and the music-up move it got (round 4). */
export type MusicUpReport = {
  /** Where the gap starts (episode seconds) and the line it follows. */
  at: number;
  afterLine: number;
  seconds: number;
  /** The loudness (LUFS) of the part of the track heard in the gap, at unity. */
  heardLoudness: number | null;
  /** Where the bed would sit in the gap without the move (LU against the speech average). */
  beforeLU: number | null;
  targetLU: number;
  /** The volume move applied through the gap (0 when none). */
  gainDb: number;
  /**
   * applied; within (already within 0.5 LU); unmeasured (no speech or track envelope yet); ducked (no longer
   * reported since round 5: the duck always releases in a [GAP]); automation (a swell, dip or cue automation
   * already moves the bed there).
   */
  status: 'applied' | 'within' | 'unmeasured' | 'ducked' | 'automation';
};
/** The placed music's loudest true peak (dBTP, its gain and volume moves included; ducking can only lower it). */
export type PeakReport = {
  truePeak: number;
  /** Episode seconds of the first loudest frame; null when estimated from the whole track's peak. */
  at: number | null;
  /** The master soft-clip guard's threshold (dBFS): peaks above it are shaped. */
  ceiling: number;
  over: boolean;
  /** No per-frame peaks measured yet: the whole track's true peak plus gain and the largest boost. */
  estimated: boolean;
};
/** What the layout decided for one music cue (round 4), by the cue's index in the manifest's cues. */
export type MusicCueReport = {
  level: CueLevel;
  loop: LoopChoice | null;
  musicUps: MusicUpReport[];
  peak: PeakReport | null;
};
/**
 * The loudest true peak of a cue's placed pieces: each 0.1 s frame's measured true peak plus the clip gain and the
 * volume move at that point (ducking and fades only lower it). Without per-frame peaks, the whole track's true
 * peak plus the gain and the largest boost, as an estimate. Null when nothing is known or the clip is muted.
 */
function placedPeak(
  placed: Segment[],
  track: {loudness?: {truePeak?: number | null} | null; envelope?: z.infer<typeof trackEnvelope> | null},
  automation: AutomationPoint[],
): PeakReport | null {
  if (!placed.length || !(placed[0].gain > 0)) return null;
  const gainDb = 20 * Math.log10(placed[0].gain),
    frames = peakFrames(track.envelope),
    result = (truePeak: number, at: number | null, estimated: boolean): PeakReport => ({
      truePeak: Math.round(truePeak * 10) / 10,
      at: at === null ? null : Math.round(at * 100) / 100,
      ceiling: MUSIC_PEAK_CEILING,
      over: truePeak > MUSIC_PEAK_CEILING + 0.05,
      estimated,
    });
  if (!frames) {
    const whole = track.loudness?.truePeak;
    if (typeof whole !== 'number') return null;
    return result(whole + gainDb + Math.max(0, ...automation.map(p => p.gainDb)), null, true);
  }
  let best: {peak: number; at: number} | null = null;
  for (const piece of placed) {
    const offset = piece.mix?.clock?.offset ?? 0,
      first = Math.max(0, Math.floor(piece.sourceStart / ENVELOPE_STEP + 1e-6)),
      last = Math.min(frames.length - 1, Math.ceil(piece.sourceEnd / ENVELOPE_STEP - 1e-6) - 1);
    for (let k = first; k <= last; k++) {
      if (!Number.isFinite(frames[k])) continue;
      const source = Math.max(piece.sourceStart, k * ENVELOPE_STEP),
        level = frames[k] + gainDb + automationDb(automation, offset + source - piece.sourceStart);
      if (!best || level > best.peak + 1e-9) best = {peak: level, at: piece.start + source - piece.sourceStart};
    }
  }
  return best ? result(best.peak, best.at, false) : null;
}
/** The ceiling the peak check uses: the master soft-clip guard's threshold, −1 dBFS. */
export const MUSIC_PEAK_CEILING = Math.round(20 * Math.log10(SOFT_CLIP_THRESHOLD) * 10) / 10;
/** Music-up moves ramp over at most this long at each end of the gap (and at most a third of it). */
const MUSIC_UP_RAMP = 1;
const ROUND = (n: number) => Math.round(n * 1e6) / 1e6;
/** A one-shot or bed's playable source region: its in point and the seconds up to its out point (or `end`). */
function sourceRegion(m: {inPoint?: number; outPoint?: number; ref: string}, duration: number, end?: number) {
  const inPoint = m.inPoint ?? 0,
    outPoint = end ?? Math.min(m.outPoint ?? duration, duration);
  if (outPoint - inPoint < 0.05)
    throw new Error(`The music cue "${m.ref}" has no audio between its in and out points.`);
  return {inPoint, available: outPoint - inPoint};
}
/**
 * Lays an episode out: each spoken line, the pause between lines, and the script's cues. A [PAUSE n] cue
 * replaces the episode pause at its seam; a [GAP n] inserts n seconds of true silence (nothing is placed
 * there; a playing bed continues un-ducked) and marks its start. A seam with an ad break uses the break's
 * gap (cue gap, else adBreakGap, else the pause) instead of the pause and marks its middle as a point; a
 * chapter marks the time of whatever follows it; a music intro/outro/sting occupies its length (minus
 * overlap) from its in point; a bed plays from its start cue to its stop cue (or the end), looping its
 * in–out region if needed, ducked with the episode default (`duck`, else the show's, else CUE_DUCK). A
 * swell or dip adds gain automation to the playing bed at that seam.
 */
type EpisodeManifest = z.infer<typeof manifest>;
const checkedManifests = new WeakSet<object>();
/** The service's episode manifest, checked, in a turn of its own; `episodeProject` takes it as it is. */
export function readEpisodeManifest(value: unknown): EpisodeManifest {
  const ep = manifest.parse(value);
  checkedManifests.add(ep);
  return ep;
}
export function episodeProject(value: unknown, owner?: string, report?: MusicCueReport[]): Project {
  const ep = checkedManifests.has(value as object) ? (value as EpisodeManifest) : manifest.parse(value),
    assets: Project['assets'] = [],
    segments: Project['segments'] = [],
    markers: EpisodeMarker[] = [],
    music: Segment[] = [],
    lineCount = ep.lines.length,
    library = new Map((ep.music ?? []).map(m => [m.id, m])),
    seams = new Map<number, z.infer<typeof cue>[]>(),
    bedDuck: DuckConfig = ep.duck ?? ep.show.duck ?? CUE_DUCK,
    levelDefaults = ep.musicLevel ?? ep.show.musicLevel ?? null,
    beds = new Map<string, {start: number; cue: MusicCueFields; moves: AutomationPoint[]; xin?: number}>(),
    placedBeds: {start: number; end: number; fadeIn: number; fadeOut: number; pieces: Segment[]}[] = [],
    // Round 4: each music cue's index (for the report), the [GAP]s each open bed plays through, and swells or
    // dips held until a later line ends or the next cue.
    cueIndex = new Map((ep.cues ?? []).map((c, i) => [c.music as object | undefined, i])),
    bedGaps = new Map<MusicCueFields, {at: number; seconds: number; afterLine: number}[]>(),
    holds: {
      open: {start: number; moves: AutomationPoint[]};
      from: number;
      back: number;
      line?: number;
      seam: number;
    }[] = [];
  /** Adds the back move of every held swell/dip that `done` picks, at episode time `time`. */
  const release = (done: (h: (typeof holds)[number]) => boolean, time: number) => {
    for (let i = holds.length - 1; i >= 0; i--) {
      const h = holds[i];
      if (!done(h)) continue;
      holds.splice(i, 1);
      if ([...beds.values()].some(b => b.moves === h.open.moves))
        h.open.moves.push({at: ROUND(Math.max(h.from, time - h.open.start)), gainDb: 0, ramp: h.back});
    }
  };
  /**
   * Round 4 music-ups: through each un-ducked [GAP] a bed plays, a volume move that puts the part of the track
   * heard there at the bed's music-up level (LU against the speech average). It ramps up from the gap's start and
   * is back at 0 dB by its end, over at most 1 s each (a third of the gap at most). The duck always releases in a
   * [GAP] (round 5: its phrase hold never bridges a scene break). A gap that a swell, dip or cue automation already
   * moves is left alone and reported.
   */
  const musicUps = (
    m: MusicCueFields,
    cued: AutomationPoint[],
    placement: {
      span: number;
      step: number;
      pieces: number;
      inPoint: number;
      available: number;
      gain: number;
      track: {envelope?: z.infer<typeof trackEnvelope> | null};
    },
  ): {points: AutomationPoint[]; report: MusicUpReport}[] => {
    const targetLU = musicUpLevel(m, true, levelDefaults),
      gaps = bedGaps.get(m) ?? [];
    if (targetLU === undefined || !gaps.length) return [];
    const {span, step, pieces, inPoint, available, gain, track} = placement,
      speech = ep.speechLoudness ?? null,
      gainDb = gain > 0 ? 20 * Math.log10(gain) : null,
      // The source spans a stretch of the bed's clock plays (each loop piece maps clock to source).
      sources = (from: number, to: number) => {
        const spans: [number, number][] = [];
        for (let i = Math.max(0, Math.floor(from / step)); i < pieces && i * step < to; i++) {
          const a = Math.max(from, i * step),
            b = Math.min(to, i * step + (i === pieces - 1 ? available : step));
          if (b > a) spans.push([inPoint + a - i * step, inPoint + b - i * step]);
        }
        return spans;
      };
    return gaps.flatMap(g => {
      const from = g.at,
        to = Math.min(g.at + g.seconds, span);
      if (to - from < 0.5) return [];
      const heard = spansLoudness(track.envelope, sources(from, to)),
        base = {at: from, afterLine: g.afterLine, seconds: ROUND(to - from), heardLoudness: heard, targetLU},
        beforeLU = heard === null || speech === null || gainDb === null ? null : heard + gainDb - speech,
        report = (status: MusicUpReport['status'], moveDb = 0) => ({
          ...base,
          beforeLU: beforeLU === null ? null : Math.round(beforeLU * 100) / 100,
          gainDb: moveDb,
          status,
        });
      if (beforeLU === null) return [{points: [], report: report('unmeasured')}];
      if (Math.abs(automationDb(cued, from)) > 0.01 || cued.some(p => p.at >= from - 1e-6 && p.at < to))
        return [{points: [], report: report('automation')}];
      const moveDb = Math.round(Math.max(MIN_AUTOMATION_DB, Math.min(MAX_GAIN_DB, targetLU - beforeLU)) * 100) / 100;
      if (Math.abs(moveDb) < 0.5) return [{points: [], report: report('within')}];
      const ramp = ROUND(Math.min(MUSIC_UP_RAMP, (to - from) / 3));
      return [
        {
          points: [
            {at: ROUND(from), gainDb: moveDb, ramp},
            {at: ROUND(to - ramp), gainDb: 0, ramp},
          ],
          report: report('applied', moveDb),
        },
      ];
    });
  };
  for (const c of ep.cues ?? []) {
    if (c.afterLine > lineCount) throw new Error('A script cue points past the last spoken line.');
    seams.set(c.afterLine, [...(seams.get(c.afterLine) ?? []), c]);
  }
  let nextClip = lineCount + 1;
  const item = (m: NonNullable<z.infer<typeof cue>['music']>) => {
    const found = m.id ? library.get(m.id) : undefined;
    if (!found)
      throw new Error(`The music cue "${m.ref}" names a track missing from this episode. Resolve its music reference.`);
    if (!assets.some(a => a.id === found.id))
      assets.push({
        id: found.id,
        src: found.src,
        duration: found.duration,
        bins: peakBins(found.peaks, found.duration),
        credit: found.credit,
      });
    return found;
  };
  /**
   * Places a one-shot or bed from `start` to `end`. A bed longer than its in–out region loops it: each loop
   * piece overlaps the previous by the loop crossfade, spliced with equal-power fades on the bed's clock.
   * `xfade` overrides the fades for an explicit crossfade (equal-power).
   */
  const place = (
    m: MusicCueFields,
    start: number,
    end: number,
    bed: boolean,
    moves: AutomationPoint[] = [],
    xfade: {in?: number; out?: number} = {},
  ) => {
    const track = item(m),
      // Round 4: a bed loops before a measured silent tail, at a seam snapped to a quiet point.
      loop = bed ? loopRegion(m, track) : null,
      {inPoint, available} = sourceRegion(m, track.duration, loop?.end),
      span = end - start;
    if (span < 0.05) return;
    const level = cueLevel(m, bed, {
        speech: ep.speechLoudness,
        track: track.loudness?.integrated,
        // Level auto matches the part that is heard: the region from the in point, as long as it plays.
        heard: spansLoudness(track.envelope, [[inPoint, inPoint + Math.min(span, available)]]),
        defaults: levelDefaults,
        duck: bedDuck,
      }),
      gain = level.gain,
      trimmed = !bed && span < available - 1e-6,
      fadeIn = xfade.in ?? m.fadeIn ?? (bed ? CUE_MUSIC_DEFAULTS.bedFadeIn : 0),
      fadeOut =
        xfade.out ??
        m.fadeOut ??
        (bed ? CUE_MUSIC_DEFAULTS.bedFadeOut : trimmed ? CUE_MUSIC_DEFAULTS.trimmedFadeOut : 0),
      ducking = m.duck === undefined ? (bed ? {...bedDuck} : undefined) : (m.duck ?? undefined),
      // Loop seams: each piece after the first starts `seam` seconds before the previous one ends.
      seam =
        bed && span > available + 1e-9
          ? Math.min(m.loopCrossfade ?? CUE_MUSIC_DEFAULTS.loopCrossfade, available / 2)
          : 0,
      step = available - seam,
      pieces = span > available + 1e-9 ? 1 + Math.ceil((span - available) / step - 1e-9) : 1,
      byTime = (list: AutomationPoint[]) =>
        list
          .map((p, i) => [p, i] as const)
          .sort((a, b) => a[0].at - b[0].at || a[1] - b[1])
          .map(([p]) => p),
      // The cue's own automation, then the swells and dips cued while it played (stable by time).
      cued = byTime([...(m.automation ?? []), ...moves]),
      ups = bed ? musicUps(m, cued, {span, step, pieces, inPoint, available, gain, track}) : [],
      automation = byTime([...cued, ...ups.flatMap(u => u.points)])
        .filter(p => p.at < span)
        .slice(0, MAX_AUTOMATION_POINTS),
      placed: Segment[] = [];
    for (let i = 0; i < pieces; i++) {
      const offset = i * step,
        length = Math.min(available, span - offset);
      if (length < 0.05) break;
      const mix: ClipMix = {
        fadeIn: Math.min(fadeIn, span),
        fadeOut: Math.min(fadeOut, span),
        ...(ducking ? {duck: ducking} : {}),
        ...(automation.length ? {automation} : {}),
        ...(xfade.in !== undefined ? {curveIn: EQUAL_POWER} : {}),
        ...(xfade.out !== undefined ? {curveOut: EQUAL_POWER} : {}),
        ...(seam > 0 && pieces > 1
          ? {
              splice: {
                from: ROUND(offset),
                to: ROUND(offset + length),
                in: i > 0 ? ROUND(seam) : 0,
                out: i < pieces - 1 ? ROUND(seam) : 0,
              },
            }
          : {}),
        ...(pieces > 1 ? {clock: {offset: ROUND(offset), span: ROUND(span)}} : {}),
      };
      const segment: Segment = {
        id: String(nextClip++),
        speaker: 'Music',
        text: track.credit.title,
        start: ROUND(start + offset),
        end: ROUND(start + offset + length),
        gain,
        assetId: track.id,
        sourceStart: ROUND(inPoint),
        sourceEnd: ROUND(inPoint + length),
        role: 'music',
        mix,
      };
      music.push(segment);
      placed.push(segment);
    }
    const index = cueIndex.get(m);
    if (report && index !== undefined)
      report[index] = {
        level,
        loop,
        musicUps: ups.map(u => ({...u.report, at: ROUND(start + u.report.at)})),
        peak: placedPeak(placed, track, automation),
      };
    if (bed && placed.length)
      placedBeds.push({start, end, fadeIn: Math.min(fadeIn, span), fadeOut: Math.min(fadeOut, span), pieces: placed});
  };
  let at = 0,
    oneShotEnd = 0,
    bedEnd = 0;
  for (let seam = 0; seam <= lineCount; seam++) {
    const list = seams.get(seam) ?? [],
      // An explicit crossfade pairs each crossfading bed start with a bed stopped at the same seam, in order:
      // the stopped bed plays on `crossfade` seconds past its stop, fading out as the new bed fades in.
      stops = list.filter(c => c.music?.action === 'bed_stop'),
      crossfadeOut = new Map(
        list
          .filter(c => c.music?.action === 'bed_start' && c.music.crossfade !== undefined)
          .flatMap((c, i) => (stops[i] ? [[stops[i], c.music!.crossfade!] as const] : [])),
      ),
      pause = list.filter(c => c.kind === 'pause').at(-1)?.seconds,
      base = pause ?? (seam === 0 || seam === lineCount ? 0 : ep.pause);
    // A seam without cues was already advanced with its line (the original float order, byte-for-byte).
    if (list.length && !list.some(c => c.kind === 'ad_break')) at += base;
    for (const c of list) {
      // A swell or dip held until the next cue goes back at the first cue after a later spoken line.
      if (c.kind !== 'pause') release(h => h.line === undefined && h.seam < seam, at);
      if (c.kind === 'ad_break') {
        const gap = c.gap ?? ep.adBreakGap ?? base;
        markers.push({id: `ad-${markers.length + 1}`, kind: 'ad_break', at: ROUND(at + gap / 2), label: c.label, gap});
        at += gap;
      } else if (c.kind === 'chapter')
        markers.push({id: `chapter-${markers.length + 1}`, kind: 'chapter', at: ROUND(at), label: c.label});
      else if (c.kind === 'gap') {
        const seconds = c.seconds ?? 0;
        if (seconds > 0) {
          markers.push({id: `gap-${markers.length + 1}`, kind: 'gap', at: ROUND(at), label: c.label, gap: seconds});
          for (const open of beds.values())
            bedGaps.set(open.cue, [...(bedGaps.get(open.cue) ?? []), {at: at - open.start, seconds, afterLine: seam}]);
          at += seconds;
        }
      } else if (c.music) {
        const m = c.music,
          key = item(m).id;
        if (m.action === 'bed_start') {
          beds.set(key, {start: at, cue: m, moves: [], ...(m.crossfade !== undefined ? {xin: m.crossfade} : {})});
        } else if (m.action === 'bed_stop') {
          const open = beds.get(key);
          if (!open) throw new Error(`The music cue "${m.ref}" stops a bed that is not playing.`);
          beds.delete(key);
          const out = crossfadeOut.get(c),
            end = (open.cue.length ? Math.min(at, open.start + open.cue.length) : at) + (out ?? 0);
          place(open.cue, open.start, end, true, open.moves, {
            ...(open.xin !== undefined ? {in: open.xin} : {}),
            ...(out !== undefined ? {out} : {}),
          });
          bedEnd = Math.max(bedEnd, end);
        } else if (MOVE_ACTIONS.includes(m.action)) {
          const open = beds.get(key);
          if (!open) throw new Error(`The music cue "${m.ref}" moves a bed that is not playing.`);
          const from = at - open.start,
            ramp = m.ramp ?? 1;
          open.moves.push({at: ROUND(from), gainDb: m.gainDb ?? 0, ramp});
          if (m.back !== undefined && typeof m.hold !== 'string')
            open.moves.push({at: ROUND(from + ramp + (m.hold ?? 0)), gainDb: 0, ramp: m.back});
          else if (m.back !== undefined)
            // hold line: back when the next holdLines spoken lines have ended; hold cue: at the next cue.
            holds.push({
              open,
              from: from + ramp,
              back: m.back,
              seam,
              ...(m.hold === 'line' ? {line: seam + (m.holdLines ?? 1) - 1} : {}),
            });
        } else {
          const track = item(m),
            length = Math.min(m.length ?? Infinity, sourceRegion(m, track.duration).available);
          place(m, at, at + length, false);
          oneShotEnd = Math.max(oneShotEnd, at + length);
          at += Math.max(0, length - (m.overlap ?? 0));
        }
      }
    }
    if (seam === lineCount) break;
    const line = ep.lines[seam],
      assetId = line.originalJobId !== line.jobId ? `${line.id}@${line.jobId}` : line.id;
    assets.push({
      id: assetId,
      src: `app:/data/${line.jobId}.wav`,
      duration: line.project.duration,
      bins: peakBins(line.project.peaks, line.project.duration),
    });
    segments.push({
      id: line.id,
      speaker: line.speaker,
      text: line.text,
      start: at,
      end: at + line.project.duration,
      gain: 1,
      assetId,
      sourceStart: 0,
      sourceEnd: line.project.duration,
    });
    if (holds.length) release(h => h.line === seam, at + line.project.duration);
    if (seams.has(seam + 1)) at += line.project.duration;
    else {
      at += line.project.duration + ep.pause;
      if (seam + 1 === lineCount) at -= ep.pause;
    }
  }
  const duration = Math.max(at, oneShotEnd, bedEnd);
  for (const open of beds.values())
    place(
      open.cue,
      open.start,
      open.cue.length ? Math.min(duration, open.start + open.cue.length) : duration,
      true,
      open.moves,
      open.xin !== undefined ? {in: open.xin} : {},
    );
  // Where one bed's fade-out overlaps another's fade-in (a stop/start crossfade), both fades are equal-power.
  for (const a of placedBeds)
    for (const b of placedBeds)
      if (
        a !== b &&
        a.fadeOut > 0 &&
        b.fadeIn > 0 &&
        Math.max(a.end - a.fadeOut, b.start) < Math.min(a.end, b.start + b.fadeIn) - 1e-6
      ) {
        for (const piece of a.pieces) piece.mix = {...piece.mix!, curveOut: EQUAL_POWER};
        for (const piece of b.pieces) piece.mix = {...piece.mix!, curveIn: EQUAL_POWER};
      }
  segments.push(...music.sort((a, b) => a.start - b.start || Number(a.id) - Number(b.id)));
  if (duration > 7200 || new Set(segments.map(s => s.id)).size !== segments.length)
    throw new Error('The generated episode has invalid passage identities or exceeds two hours.');
  const providers = [...new Set(ep.lines.map(l => l.provider ?? 'fish'))],
    names = providers.map(p => (p === 'fish' ? 'Fish Audio' : p === 'openai' ? 'OpenAI' : 'xAI'));
  return {
    showId: owner ?? ep.show.id,
    title: ep.show.name,
    episode: ep.title,
    provenance: `Voices by ${names.join(' and ')}${music.length ? ' · includes licensed music (see credits)' : ''}`,
    duration,
    src: 'episode:' + ep.id,
    revision: 0,
    segments,
    assets,
    bins: [],
    muted: [],
    ...(markers.length ? {markers: markers.sort((a, b) => a.at - b.at)} : {}),
  };
}
