/**
 * Ad-break spacing (R3 item 6). A show's `adPolicy` bounds the program segments between ad breaks:
 * no segment longer than `maxSegmentMinutes`, none shorter than `minSegmentMinutes`, and a final segment
 * (after the last break) of at least `minTailMinutes`. Warnings never block anything; each one names
 * where a break would balance the segments, snapped to a line seam. Pure.
 */
import {z} from 'zod';

export const AD_POLICY_DEFAULTS = {maxSegmentMinutes: 12, minSegmentMinutes: 4, minTailMinutes: 3} as const;
export type AdPolicy = {maxSegmentMinutes: number; minSegmentMinutes: number; minTailMinutes: number};
/** save_show's `adPolicy`: any subset; omitted fields keep the saved (or default) values. */
export const adPolicyInput = z
  .object({
    maxSegmentMinutes: z.number().min(1).max(120).optional(),
    minSegmentMinutes: z.number().min(0).max(60).optional(),
    minTailMinutes: z.number().min(0).max(60).optional(),
  })
  .strict();
/** The effective policy: stored values over the defaults. */
export function adPolicy(stored?: Partial<AdPolicy> | null): AdPolicy {
  return {...AD_POLICY_DEFAULTS, ...(stored ?? {})};
}
/** Merges a save over the stored policy and checks the result is consistent. */
export function mergeAdPolicy(stored: Partial<AdPolicy> | undefined, input: z.infer<typeof adPolicyInput>): AdPolicy {
  const next = adPolicy({...stored, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined))});
  if (next.minSegmentMinutes > next.maxSegmentMinutes)
    throw new Error('adPolicy: minSegmentMinutes cannot exceed maxSegmentMinutes.');
  if (next.minTailMinutes > next.maxSegmentMinutes)
    throw new Error('adPolicy: minTailMinutes cannot exceed maxSegmentMinutes.');
  return next;
}

export type AdSegment = {start: number; end: number; minutes: number};
/**
 * R4: why a seam is a natural place for a break, strongest first: a [CHAPTER] starts, the music changes (a bed
 * starts or stops, a sting), a [GAP] music-up, or a long [PAUSE] (a scene break). `none`: just a line end.
 */
export const SEAM_KINDS = ['chapter', 'music change', 'music-up', 'scene break'] as const;
export type SeamKind = (typeof SEAM_KINDS)[number];
/** The script cues that make a natural seam (studio/script.ts `ScriptCue`). */
export type SeamCue = {
  kind: string;
  afterLine: number;
  label?: string;
  seconds?: number;
  music?: {action: string; ref: string; title?: string};
};
/** A [PAUSE] at least this long reads as a scene break. */
const SCENE_PAUSE = 1.5;
/**
 * R4: the natural seam at each line end (`afterLine`) from the script's cues, the strongest kind when several
 * meet there: a [CHAPTER], a music bed starting or stopping or a sting, a [GAP] (a music-up), a long [PAUSE].
 */
export function naturalSeams(cues: readonly SeamCue[]): Map<number, {kind: SeamKind; label?: string}> {
  const out = new Map<number, {kind: SeamKind; label?: string}>();
  for (const c of cues) {
    const action = c.music?.action ?? '';
    const found: {kind: SeamKind; label?: string} | null =
      c.kind === 'chapter'
        ? {kind: 'chapter', label: c.label}
        : c.kind === 'music' && ['bed_start', 'bed_stop', 'sting', 'intro', 'outro'].includes(action)
          ? {kind: 'music change', label: c.music?.title || c.music?.ref}
          : c.kind === 'gap'
            ? {kind: 'music-up'}
            : c.kind === 'pause' && (c.seconds ?? 0) >= SCENE_PAUSE
              ? {kind: 'scene break'}
              : null;
    const had = out.get(c.afterLine);
    if (found && (!had || SEAM_KINDS.indexOf(found.kind) < SEAM_KINDS.indexOf(had.kind)))
      out.set(c.afterLine, {kind: found.kind, ...(found.label ? {label: found.label.slice(0, 160)} : {})});
  }
  return out;
}
/** A place a break can go: the end of a spoken line (`afterLine` spoken lines before it). */
export type Seam = {at: number; afterLine?: number; kind?: SeamKind; label?: string};
export type AdWarning = {
  kind: 'ad_segment_too_long' | 'ad_segment_too_short' | 'ad_tail_too_short';
  /** 0-based index into adSegments. */
  segment: number;
  start: number;
  end: number;
  minutes: number;
  /** The policy bound it breaks, in minutes. */
  limitMinutes: number;
  /** True when line lengths were estimated (before every line has audio). */
  estimated: boolean;
  /** Where to put (or move) a break so the segments balance, snapped to a line seam; null when no seam fits. */
  suggestion: {
    action: 'add' | 'move';
    /** The break to move (index into adBreaks), for action move. */
    breakIndex?: number;
    at: number;
    afterLine?: number;
    /** The resulting segment lengths around the break, in minutes. */
    minutes: number[];
    /** R4: why this seam was chosen: a natural seam near the balanced point, else `none` (the balanced line end). */
    seam: SeamKind | 'none';
    /** The chapter title or music track of a natural seam. */
    seamLabel?: string;
  } | null;
  message: string;
};

const round = (n: number, places = 3) => Math.round(n * 10 ** places) / 10 ** places;
/** m:ss */
export function clock(seconds: number) {
  const s = Math.max(0, Math.round(seconds)),
    m = Math.floor(s / 60);
  return `${m}:${String(s - m * 60).padStart(2, '0')}`;
}
/** Program segments between ad-break points (seconds), from 0 to the end of the episode. */
export function adSegments(duration: number, breaks: readonly number[]): AdSegment[] {
  const points = [...breaks].filter(b => b > 0 && b < duration).sort((a, b) => a - b),
    edges = [0, ...points, duration],
    out: AdSegment[] = [];
  for (let i = 0; i + 1 < edges.length; i++)
    out.push({start: round(edges[i]), end: round(edges[i + 1]), minutes: round((edges[i + 1] - edges[i]) / 60, 2)});
  return out;
}
/** The seam closest to `target` strictly inside (lo, hi), or null. */
function nearestSeam(seams: readonly Seam[], target: number, lo: number, hi: number): Seam | null {
  let best: Seam | null = null;
  for (const s of seams)
    if (s.at > lo + 1 && s.at < hi - 1 && (!best || Math.abs(s.at - target) < Math.abs(best.at - target))) best = s;
  return best;
}
/**
 * R4: the natural seam (chapter, music change, music-up, scene break) to suggest instead of the balanced one:
 * within `window` seconds of `target`, leaving at least `floor` seconds on both sides (and at most `most` before
 * it). The strongest kind wins unless a weaker one is much closer (20 s per rank). Null when none fits.
 */
function naturalSeam(
  seams: readonly Seam[],
  target: number,
  lo: number,
  hi: number,
  window: number,
  floor: {before: number; after: number; most: number},
): Seam | null {
  let best: Seam | null = null,
    score = Number.POSITIVE_INFINITY;
  for (const s of seams) {
    if (!s.kind || s.at <= lo + 1 || s.at >= hi - 1 || Math.abs(s.at - target) > window) continue;
    if (s.at - lo < floor.before || hi - s.at < floor.after || s.at - lo > floor.most) continue;
    const value = Math.abs(s.at - target) + SEAM_KINDS.indexOf(s.kind) * 20;
    if (value < score) {
      best = s;
      score = value;
    }
  }
  return best;
}
/** How far from the balanced point a natural seam may be: a quarter of the part, 1–3 minutes. */
const seamWindow = (part: number) => Math.min(180, Math.max(60, part / 4));
const why = (s: Seam) => (s.kind ? {seam: s.kind, ...(s.label ? {seamLabel: s.label} : {})} : {seam: 'none' as const});
const where = (s: Seam) =>
  (s.afterLine !== undefined ? `after line ${s.afterLine} (≈${clock(s.at)})` : `at ${clock(s.at)}`) +
  (s.kind === 'chapter'
    ? `, where the chapter${s.label ? ` “${s.label}”` : ''} starts`
    : s.kind
      ? `, at a ${s.kind}${s.label ? ` (${s.label})` : ''}`
      : '');
/**
 * Spacing warnings for an episode with at least one ad break (an episode without breaks gets none).
 * `seams` are where a break may go; suggestions snap to them.
 */
export function adWarnings(
  duration: number,
  breaks: readonly number[],
  policy: AdPolicy,
  seams: readonly Seam[],
  estimated: boolean,
): AdWarning[] {
  const points = [...breaks].filter(b => b > 0 && b < duration).sort((a, b) => a - b);
  if (!points.length) return [];
  const segments = adSegments(duration, points),
    warnings: AdWarning[] = [],
    about = estimated ? 'about ' : '',
    last = segments.length - 1;
  segments.forEach((seg, i) => {
    const len = seg.end - seg.start,
      base = {segment: i, start: seg.start, end: seg.end, minutes: seg.minutes, estimated},
      name = i === 0 ? 'The first segment' : i === last ? 'The last segment' : `Segment ${i + 1}`;
    if (len > policy.maxSegmentMinutes * 60) {
      // Add a break: split into equal parts no longer than the maximum; suggest the first split point.
      const parts = Math.ceil(len / (policy.maxSegmentMinutes * 60)),
        target = seg.start + len / parts,
        seam =
          naturalSeam(seams, target, seg.start, seg.end, seamWindow(len / parts), {
            before: policy.minSegmentMinutes * 60,
            after: (i === last ? policy.minTailMinutes : policy.minSegmentMinutes) * 60,
            most: policy.maxSegmentMinutes * 60,
          }) ?? nearestSeam(seams, target, seg.start, seg.end);
      warnings.push({
        kind: 'ad_segment_too_long',
        ...base,
        limitMinutes: policy.maxSegmentMinutes,
        suggestion: seam
          ? {
              action: 'add',
              at: round(seam.at),
              ...(seam.afterLine !== undefined ? {afterLine: seam.afterLine} : {}),
              minutes: [round((seam.at - seg.start) / 60, 2), round((seg.end - seam.at) / 60, 2)],
              ...why(seam),
            }
          : null,
        message:
          `${name} runs ${about}${clock(len)} (${clock(seg.start)}–${clock(seg.end)}), over the show’s ${policy.maxSegmentMinutes}-minute maximum.` +
          (seam
            ? ` An [AD BREAK] ${where(seam)} would split it into ${clock(seam.at - seg.start)} and ${clock(seg.end - seam.at)}${parts > 2 ? `; it needs ${parts - 1} breaks in all` : ''}.`
            : ' No line seam inside it can take a break.'),
      });
      return;
    }
    const tail = i === last,
      floor = tail ? policy.minTailMinutes : policy.minSegmentMinutes;
    if (len >= floor * 60) return;
    // Move the neighbouring break so this segment and its neighbour share their combined time evenly
    // (for the tail, no later than minTail before the end).
    const moved = tail ? i - 1 : i,
      lo = segments[moved].start,
      hi = segments[moved + 1].end,
      target = tail ? Math.min((lo + hi) / 2, hi - policy.minTailMinutes * 60) : (lo + hi) / 2,
      near =
        naturalSeam(seams, target, lo, hi, seamWindow((hi - lo) / 2), {
          before: policy.minSegmentMinutes * 60,
          after: (tail ? policy.minTailMinutes : policy.minSegmentMinutes) * 60,
          most: policy.maxSegmentMinutes * 60,
        }) ?? nearestSeam(seams, target, lo, hi),
      useful = near && Math.abs(near.at - points[moved]) > 1 ? near : null;
    warnings.push({
      kind: tail ? 'ad_tail_too_short' : 'ad_segment_too_short',
      ...base,
      limitMinutes: floor,
      suggestion: useful
        ? {
            action: 'move',
            breakIndex: moved,
            at: round(useful.at),
            ...(useful.afterLine !== undefined ? {afterLine: useful.afterLine} : {}),
            minutes: [round((useful.at - lo) / 60, 2), round((hi - useful.at) / 60, 2)],
            ...why(useful),
          }
        : null,
      message:
        `${name} runs ${about}${clock(len)} (${clock(seg.start)}–${clock(seg.end)}), under the show’s ${floor}-minute ${tail ? 'minimum after the last break' : 'minimum'}.` +
        (useful
          ? ` Moving ad break ${moved + 1} ${where(useful)} would give ${clock(useful.at - lo)} and ${clock(hi - useful.at)}.`
          : ' Consider removing that break or moving it.'),
    });
  });
  return warnings;
}
