/**
 * Ad-break spacing (R3 item 6). A show's `adPolicy` bounds the program segments between ad breaks:
 * no segment longer than `maxSegmentMinutes`, none shorter than `minSegmentMinutes`, and a final segment
 * (after the last break) of at least `minTailMinutes`. Warnings never block anything; each one names
 * where a break would balance the segments, snapped to a line seam. Pure.
 */
import {z} from 'zod';
import type {Project} from '../studio/model';
import {spokenLines} from '../studio/markers';

export const AD_POLICY_DEFAULTS = {maxSegmentMinutes: 12, minSegmentMinutes: 4, minTailMinutes: 3} as const;
/** Round 6: the segment length suggestions aim for (clamped into [min, max]) when no policy names one. */
export const DEFAULT_TARGET_SEGMENT_MINUTES = 10;
export type AdPolicy = {
  maxSegmentMinutes: number;
  minSegmentMinutes: number;
  minTailMinutes: number;
  /** Round 6: what a suggested move or plan aims each segment at; absent = 10 (clamped into [min, max]). */
  targetSegmentMinutes?: number;
};
/** save_show's `adPolicy`: any subset; omitted fields keep the saved (or default) values. */
export const adPolicyInput = z
  .object({
    maxSegmentMinutes: z.number().min(1).max(120).optional(),
    minSegmentMinutes: z.number().min(0).max(60).optional(),
    minTailMinutes: z.number().min(0).max(60).optional(),
    targetSegmentMinutes: z.number().min(1).max(120).optional(),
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
  if (
    next.targetSegmentMinutes !== undefined &&
    (next.targetSegmentMinutes < next.minSegmentMinutes || next.targetSegmentMinutes > next.maxSegmentMinutes)
  )
    throw new Error('adPolicy: targetSegmentMinutes must be between minSegmentMinutes and maxSegmentMinutes.');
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
    /** Round 6: every break of a planned set, for an episode over the maximum with none. */
    plan?: {at: number; afterLine?: number; seam: SeamKind | 'none'; seamLabel?: string}[];
    /** Round 6, on a cloud version: the ready-to-send propose_sync_edits operation for this suggestion. */
    operation?: Record<string, unknown>;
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
/** Round 6: the segment length a move or plan aims at, in minutes, inside the policy's bounds. */
export const targetMinutes = (policy: AdPolicy) =>
  Math.min(
    policy.maxSegmentMinutes,
    Math.max(policy.minSegmentMinutes, policy.targetSegmentMinutes ?? DEFAULT_TARGET_SEGMENT_MINUTES),
  );
/** Stronger natural seams first; a plain line end last. */
const seamRank = (s: Seam) => (s.kind ? SEAM_KINDS.indexOf(s.kind) : SEAM_KINDS.length);
type Move = {breakIndex: number; seam: Seam; lo: number; hi: number; score: number};
/**
 * Round 6: the best move of a break next to the over-long segment `i` to a seam, leaving both segments it bounds
 * within [min, max] (the one after the last break at least minTail). Ranked by squared distance of the two
 * lengths from the target, then by seam (a chapter before a plain line end), then earlier. Null when none fits.
 */
function bestMove(
  segments: readonly AdSegment[],
  points: readonly number[],
  i: number,
  policy: AdPolicy,
  seams: readonly Seam[],
): Move | null {
  const last = segments.length - 1,
    target = targetMinutes(policy),
    moves: Move[] = [];
  for (const b of [i - 1, i]) {
    if (b < 0 || b >= points.length) continue;
    const lo = segments[b].start,
      hi = segments[b + 1].end,
      floor = b + 1 === last ? policy.minTailMinutes : policy.minSegmentMinutes;
    for (const s of seams) {
      if (s.at <= lo + 1 || s.at >= hi - 1 || Math.abs(s.at - points[b]) <= 1) continue;
      const before = (s.at - lo) / 60,
        after = (hi - s.at) / 60;
      if (before < policy.minSegmentMinutes || before > policy.maxSegmentMinutes) continue;
      if (after < floor || after > policy.maxSegmentMinutes) continue;
      moves.push({breakIndex: b, seam: s, lo, hi, score: round((before - target) ** 2 + (after - target) ** 2, 2)});
    }
  }
  moves.sort((x, y) => x.score - y.score || seamRank(x.seam) - seamRank(y.seam) || x.seam.at - y.seam.at);
  return moves[0] ?? null;
}
/**
 * Round 6: breaks for an episode over the maximum that has none: as many segments as the target length gives
 * (at least enough for the maximum), each break at a seam that keeps every segment within [min, max] and the
 * last at least minTail, preferring a natural seam near the even split. Null when the seams cannot do it.
 */
export function planBreaks(duration: number, policy: AdPolicy, seams: readonly Seam[]): Seam[] | null {
  const max = policy.maxSegmentMinutes * 60,
    min = policy.minSegmentMinutes * 60,
    tail = policy.minTailMinutes * 60;
  let parts = Math.max(Math.ceil(duration / max), Math.round(duration / (targetMinutes(policy) * 60)));
  while (parts > 2 && duration / parts < min) parts--;
  if (parts < 2) return null;
  const plan: Seam[] = [];
  let previous = 0;
  for (let k = 1; k < parts; k++) {
    const left = parts - k,
      lo = Math.max(previous + min, duration - left * max),
      hi = Math.min(previous + max, duration - (left - 1) * min - tail),
      ideal = previous + (duration - previous) / (left + 1),
      fits = seams.filter(s => s.at >= lo && s.at <= hi);
    if (!fits.length) return null;
    const seam =
      naturalSeam(fits, ideal, lo - 2, hi + 2, seamWindow((duration - previous) / (left + 1)), {
        before: 0,
        after: 0,
        most: Number.POSITIVE_INFINITY,
      }) ?? fits.reduce((a, b) => (Math.abs(b.at - ideal) < Math.abs(a.at - ideal) ? b : a));
    plan.push(seam);
    previous = seam.at;
  }
  return plan;
}
/**
 * Spacing warnings. `seams` are where a break may go; suggestions snap to them. An over-long segment first gets
 * a move of a neighbouring break (round 6), else a break to add; a short segment a move. An episode over the
 * maximum with no break gets one warning with a planned set (`suggestion.plan`).
 */
export function adWarnings(
  duration: number,
  breaks: readonly number[],
  policy: AdPolicy,
  seams: readonly Seam[],
  estimated: boolean,
): AdWarning[] {
  const points = [...breaks].filter(b => b > 0 && b < duration).sort((a, b) => a - b),
    about = estimated ? 'about ' : '';
  if (!points.length) {
    if (duration <= policy.maxSegmentMinutes * 60) return [];
    const plan = planBreaks(duration, policy, seams),
      edges = [0, ...(plan ?? []).map(p => p.at), duration],
      lengths = edges.slice(1).map((e, i) => e - edges[i]);
    return [
      {
        kind: 'ad_segment_too_long',
        segment: 0,
        start: 0,
        end: round(duration),
        minutes: round(duration / 60, 2),
        limitMinutes: policy.maxSegmentMinutes,
        estimated,
        suggestion: plan
          ? {
              action: 'add',
              at: round(plan[0].at),
              ...(plan[0].afterLine !== undefined ? {afterLine: plan[0].afterLine} : {}),
              minutes: lengths.map(l => round(l / 60, 2)),
              ...why(plan[0]),
              plan: plan.map(p => ({
                at: round(p.at),
                ...(p.afterLine !== undefined ? {afterLine: p.afterLine} : {}),
                ...why(p),
              })),
            }
          : null,
        message:
          `The episode runs ${about}${clock(duration)} with no ad break, over the show’s ${policy.maxSegmentMinutes}-minute maximum.` +
          (plan
            ? ` ${plan.length} [AD BREAK]s (${plan.map(where).join('; ')}) would give segments of ${lengths.map(clock).join(', ')}.`
            : ' No set of line seams can keep every segment inside the policy.'),
      },
    ];
  }
  const segments = adSegments(duration, points),
    warnings: AdWarning[] = [],
    last = segments.length - 1;
  segments.forEach((seg, i) => {
    const len = seg.end - seg.start,
      base = {segment: i, start: seg.start, end: seg.end, minutes: seg.minutes, estimated},
      name = i === 0 ? 'The first segment' : i === last ? 'The last segment' : `Segment ${i + 1}`;
    if (len > policy.maxSegmentMinutes * 60) {
      const over = `${name} runs ${about}${clock(len)} (${clock(seg.start)}–${clock(seg.end)}), over the show’s ${policy.maxSegmentMinutes}-minute maximum.`;
      // Round 6: moving a neighbouring break to a seam, when that keeps both of its segments inside the policy.
      const move = bestMove(segments, points, i, policy, seams);
      if (move) {
        const s = move.seam;
        warnings.push({
          kind: 'ad_segment_too_long',
          ...base,
          limitMinutes: policy.maxSegmentMinutes,
          suggestion: {
            action: 'move',
            breakIndex: move.breakIndex,
            at: round(s.at),
            ...(s.afterLine !== undefined ? {afterLine: s.afterLine} : {}),
            minutes: [round((s.at - move.lo) / 60, 2), round((move.hi - s.at) / 60, 2)],
            ...why(s),
          },
          message: `${over} Moving ad break ${move.breakIndex + 1} ${where(s)} would give ${clock(s.at - move.lo)} and ${clock(move.hi - s.at)}.`,
        });
        return;
      }
      // Add a break: split into equal parts no longer than the maximum; suggest the first split point, never
      // closer to the end than the tail minimum allows.
      const parts = Math.ceil(len / (policy.maxSegmentMinutes * 60)),
        target = seg.start + len / parts,
        after = (i === last ? policy.minTailMinutes : policy.minSegmentMinutes) * 60,
        seam =
          naturalSeam(seams, target, seg.start, seg.end, seamWindow(len / parts), {
            before: policy.minSegmentMinutes * 60,
            after,
            most: policy.maxSegmentMinutes * 60,
          }) ?? nearestSeam(seams, target, seg.start, i === last ? seg.end - after + 1 : seg.end);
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
          over +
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

/**
 * Round 6: where a break can go on a cloud version, measured on its own clips: the end of each spoken line but
 * the last (`afterLine` in playing order), with the natural seam there: a chapter marker in the pause, a music
 * clip starting or stopping in it, a [GAP] marker (a music-up), or a pause of at least 1.5 s (a scene break).
 */
export function versionSeams(project: Project): Seam[] {
  const lines = spokenLines(project),
    music = project.segments.filter(s => s.role === 'music'),
    markers = project.markers ?? [],
    out: Seam[] = [];
  let end = 0;
  for (let i = 0; i + 1 < lines.length; i++) {
    end = Math.max(end, lines[i].end);
    const next = lines[i + 1].start,
      inside = (t: number) => t >= end - 0.5 && t <= Math.max(end, next) + 0.5,
      found: {kind: SeamKind; label?: string}[] = [];
    for (const m of markers)
      if (inside(m.at) && m.kind === 'chapter') found.push({kind: 'chapter', label: m.label});
      else if (inside(m.at) && m.kind === 'gap') found.push({kind: 'music-up'});
    for (const c of music)
      if (inside(c.start) || inside(c.end)) found.push({kind: 'music change', ...(c.text ? {label: c.text} : {})});
    if (next - end >= SCENE_PAUSE) found.push({kind: 'scene break'});
    found.sort((a, b) => SEAM_KINDS.indexOf(a.kind) - SEAM_KINDS.indexOf(b.kind));
    const best = found[0];
    out.push({
      at: round(end),
      afterLine: i + 1,
      ...(best ? {kind: best.kind, ...(best.label ? {label: best.label.slice(0, 160)} : {})} : {}),
    });
  }
  return out;
}
/**
 * Round 6: the markers of a cloud version and its ad-break spacing, measured on that version (the head that
 * ships) rather than the generated layout. Each suggestion carries the propose_sync_edits operation that makes
 * it, for the owner to choose: moving a break is an editorial call, never made automatically.
 */
export function versionAdSpacing(project: Project, policy: AdPolicy) {
  const markers = (project.markers ?? []).map(m => ({...m})),
    breaks = markers
      .filter(m => m.kind === 'ad_break' && m.at > 0 && m.at < project.duration)
      .sort((a, b) => a.at - b.at),
    warnings = adWarnings(
      project.duration,
      breaks.map(b => b.at),
      policy,
      versionSeams(project),
      false,
    ).map(w => {
      const s = w.suggestion;
      if (!s) return w;
      const place = s.afterLine !== undefined ? {afterLine: s.afterLine} : {at: s.at},
        operation =
          s.action === 'move' && s.breakIndex !== undefined
            ? {kind: 'marker', id: breaks[s.breakIndex].id, ...place}
            : {kind: 'add_marker', type: 'ad_break', label: 'Mid-roll', ...place};
      return {...w, suggestion: {...s, operation}};
    });
  return {
    markers,
    adSpacing: {
      adPolicy: policy,
      adSegments: breaks.length
        ? adSegments(
            project.duration,
            breaks.map(b => b.at),
          )
        : [],
      warnings,
    },
  };
}
