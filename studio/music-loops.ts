/**
 * Round 4 (lane B): what the layout learns from a track's measured loudness envelope. Pure.
 *
 * The service measures each retained track once (ffmpeg ebur128, `service/loudness.ts` `measureEnvelope`): the
 * momentary loudness (a 0.4 s K-weighted block) and the true peak of every 0.1 s frame. From that the layout
 * derives, identically in the app, the cloud seed and the service render (they all lay out with
 * `episodeProject`):
 *
 * - the **audible end**: where a track's trailing near-silence starts, the default loop end of a bed with no `out`;
 * - **loop seams snapped** to the quietest 0.4 s block within ±0.5 s of the out point or audible end;
 * - the loudness of **only the part that is heard** (a bed's loop region, a one-shot's played span, a gap);
 * - the **true peak** of any placed span, for the peak check.
 */
import {z} from 'zod';

/** Envelope frame hop and momentary block length, seconds (EBU R128 momentary loudness). */
export const ENVELOPE_STEP = 0.1;
export const ENVELOPE_WINDOW = 0.4;
/** The longest track an envelope covers: one hour of frames. */
export const MAX_ENVELOPE_FRAMES = 36000;
/** Trailing audio this far (LU) under the track's integrated loudness is near-silence (a bed does not loop it). */
export const TAIL_BELOW_LU = 30;
/** Trailing near-silence shorter than this is left alone (the bed loops at the file's end as before). */
export const MIN_TAIL = 1;
/** How far a loop seam may move to reach a quieter point, seconds either way. */
export const SNAP_WINDOW = 0.5;
/** Blocks within this many dB of the quietest one count as equally quiet (the nearest to the asked point wins). */
const SNAP_TIE_DB = 1;
/** Momentary blocks below −70 LUFS are gated out (BS.1770 absolute gate); −10 LU relative gate. */
const ABSOLUTE_GATE = -70;
const RELATIVE_GATE = 10;

const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const SILENT = 4095;
/**
 * One measured track's envelope: per 0.1 s frame, two base64url characters each (0.1 dB steps from +20 dB down;
 * "__" is silence). `loudness[k]` is the momentary loudness (LUFS) of the 0.4 s block ending at (k+1)·0.1 s;
 * `peak[k]` the true peak (dBTP) of the frame from k·0.1 to (k+1)·0.1 s.
 */
export const trackEnvelope = z
  .object({
    step: z.literal(ENVELOPE_STEP),
    loudness: z
      .string()
      .max(MAX_ENVELOPE_FRAMES * 2)
      .regex(/^(?:[A-Za-z0-9_-]{2})*$/),
    peak: z
      .string()
      .max(MAX_ENVELOPE_FRAMES * 2)
      .regex(/^(?:[A-Za-z0-9_-]{2})*$/)
      .optional(),
  })
  .passthrough();
export type TrackEnvelope = z.infer<typeof trackEnvelope>;

/** Encodes dB values (−Infinity or NaN is silence) as an envelope string. */
export function encodeLevels(values: readonly number[]): string {
  let text = '';
  for (const value of values) {
    const code = Number.isFinite(value) ? Math.max(0, Math.min(SILENT, Math.round((20 - value) * 10))) : SILENT;
    text += CHARS[code >> 6] + CHARS[code & 63];
  }
  return text;
}
/** Decodes an envelope string to dB values (silence is −Infinity). */
export function decodeLevels(text: string): number[] {
  const values: number[] = [];
  for (let i = 0; i + 1 < text.length; i += 2) {
    const code = (CHARS.indexOf(text[i]) << 6) | CHARS.indexOf(text[i + 1]);
    values.push(code >= SILENT ? -Infinity : Math.round((20 - code / 10) * 10) / 10);
  }
  return values;
}

/** A track as the layout sees it: duration, measured loudness and (when measured) its envelope. */
export type TrackInfo = {
  duration: number;
  loudness?: {integrated?: number | null; truePeak?: number | null} | null;
  envelope?: TrackEnvelope | null;
};
type Decoded = {loudness: number[]; peak: number[] | null};
const decoded = new Map<string, Decoded>();
/** The decoded envelope (small cache: a layout reads the same few tracks many times). */
function levels(envelope: TrackEnvelope | null | undefined): Decoded | null {
  if (!envelope?.loudness) return null;
  const key = envelope.loudness + '|' + (envelope.peak ?? '');
  let found = decoded.get(key);
  if (!found) {
    found = {loudness: decodeLevels(envelope.loudness), peak: envelope.peak ? decodeLevels(envelope.peak) : null};
    if (decoded.size > 32) decoded.clear();
    decoded.set(key, found);
  }
  return found;
}
const round = (n: number, places = 3) => Math.round(n * 10 ** places) / 10 ** places;

/**
 * Gated integrated loudness (BS.1770: absolute −70 LUFS, relative −10 LU) of the momentary blocks that lie inside
 * the given source spans. Null when no block fits (a span under 0.4 s) or everything is gated out.
 */
export function spansLoudness(envelope: TrackEnvelope | null | undefined, spans: readonly [number, number][]) {
  const env = levels(envelope);
  if (!env) return null;
  const blocks: number[] = [];
  for (const [from, to] of spans) {
    const first = Math.max(0, Math.ceil((from + ENVELOPE_WINDOW) / ENVELOPE_STEP - 1 - 1e-6)),
      last = Math.min(env.loudness.length - 1, Math.floor(to / ENVELOPE_STEP - 1 + 1e-6));
    for (let k = first; k <= last; k++) blocks.push(env.loudness[k]);
  }
  const power = (list: number[]) => list.reduce((sum, l) => sum + 10 ** (l / 10), 0) / list.length,
    absolute = blocks.filter(l => l > ABSOLUTE_GATE);
  if (!absolute.length) return null;
  const threshold = 10 * Math.log10(power(absolute)) - RELATIVE_GATE,
    gated = absolute.filter(l => l > threshold);
  return Math.round(10 * Math.log10(power(gated)) * 100) / 100;
}
/** The loudest true peak (dBTP) inside the source spans and where (source seconds); null without peak frames. */
export function spansPeak(envelope: TrackEnvelope | null | undefined, spans: readonly [number, number][]) {
  const env = levels(envelope);
  if (!env?.peak) return null;
  let best: {peak: number; at: number} | null = null;
  for (const [from, to] of spans) {
    const first = Math.max(0, Math.floor(from / ENVELOPE_STEP + 1e-6)),
      last = Math.min(env.peak.length - 1, Math.ceil(to / ENVELOPE_STEP - 1e-6) - 1);
    for (let k = first; k <= last; k++)
      if (Number.isFinite(env.peak[k]) && (!best || env.peak[k] > best.peak))
        best = {peak: env.peak[k], at: round(Math.max(from, k * ENVELOPE_STEP))};
  }
  return best;
}
/** Each frame's true peak with its source time, for checks that weigh every frame (null without peak frames). */
export function peakFrames(envelope: TrackEnvelope | null | undefined): number[] | null {
  return levels(envelope)?.peak ?? null;
}

/**
 * Where a track's trailing near-silence starts: the middle of the last momentary block within `belowLU` of the
 * track's integrated loudness (every later block is quieter). Null without an envelope or a loudness to compare with.
 */
export function audibleEnd(track: TrackInfo, belowLU = TAIL_BELOW_LU): number | null {
  const env = levels(track.envelope),
    integrated = track.loudness?.integrated;
  if (!env || typeof integrated !== 'number') return null;
  const threshold = integrated - belowLU;
  for (let k = env.loudness.length - 1; k >= 0; k--)
    if (env.loudness[k] >= threshold)
      return round(Math.min(track.duration, Math.max(0, (k + 1) * ENVELOPE_STEP - ENVELOPE_WINDOW / 2)));
  return null;
}
/**
 * The seam nearest `at` (within ±SNAP_WINDOW, inside [lo, hi]) at the middle of the quietest momentary block;
 * blocks within 1 dB of the quietest tie, and the nearest of them wins. `at` itself without an envelope.
 */
export function snapSeam(envelope: TrackEnvelope | null | undefined, at: number, lo: number, hi: number) {
  const env = levels(envelope);
  if (!env) return at;
  const from = Math.max(lo, at - SNAP_WINDOW),
    to = Math.min(hi, at + SNAP_WINDOW),
    candidates: {at: number; level: number}[] = [];
  for (let k = 0; k < env.loudness.length; k++) {
    const middle = (k + 1) * ENVELOPE_STEP - ENVELOPE_WINDOW / 2;
    if (middle >= from - 1e-9 && middle <= to + 1e-9) candidates.push({at: middle, level: env.loudness[k]});
  }
  if (!candidates.length) return at;
  const quietest = Math.min(...candidates.map(c => c.level)),
    best = candidates
      .filter(c => c.level <= quietest + SNAP_TIE_DB)
      .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
  return round(best.at);
}

/** A bed's loop end: `auto` trims trailing near-silence and snaps the seam; `file` loops exactly at out or the end. */
export const LOOP_END_MODES = ['auto', 'file'] as const;
export type LoopEndMode = (typeof LOOP_END_MODES)[number];
/** What decided a bed's loop region (reported in `musicLevels[].loop`). */
export type LoopChoice = {
  inPoint: number;
  /** The source second the bed loops at (the in–out region's end). */
  end: number;
  /** What set the end before snapping: the cue's out point, the audible end, or the file's end. */
  endSource: 'out' | 'audible' | 'file';
  /** The end before snapping. */
  requested: number;
  /** Seconds the seam moved to the quiet point (end − requested). */
  snapped: number;
  /** Seconds of trailing near-silence measured at the file's end (null: no envelope yet). */
  trailingQuiet: number | null;
  mode: LoopEndMode;
};
/**
 * A bed's loop region. `auto` (the default): with an `out`, the seam snaps to the quietest point within ±0.5 s
 * of it; without one, a measured tail of near-silence (at least 1 s, more than 30 LU under the track) is left out
 * and the loop ends at the audible end, snapped to the quietest point in the 0.5 s before it. `file` keeps the old behaviour: exactly `out`, else
 * the file's end. Without an envelope (not measured yet) the region is the old one.
 */
export function loopRegion(
  m: {inPoint?: number; outPoint?: number; loopEnd?: LoopEndMode},
  track: TrackInfo,
): LoopChoice {
  const inPoint = m.inPoint ?? 0,
    mode = m.loopEnd ?? 'auto',
    duration = track.duration,
    out = m.outPoint === undefined ? undefined : Math.min(m.outPoint, duration),
    audible = audibleEnd(track),
    trailingQuiet = audible === null ? null : round(Math.max(0, duration - audible)),
    plain = {inPoint, mode, trailingQuiet, snapped: 0};
  if (mode === 'file' || !levels(track.envelope))
    return {...plain, end: out ?? duration, endSource: out === undefined ? 'file' : 'out', requested: out ?? duration};
  let requested = out ?? duration,
    endSource: LoopChoice['endSource'] = out === undefined ? 'file' : 'out';
  if (out === undefined && audible !== null && duration - audible >= MIN_TAIL && audible - inPoint >= 1) {
    requested = audible;
    endSource = 'audible';
  }
  if (endSource === 'file') return {...plain, end: requested, endSource, requested};
  const end = snapSeam(track.envelope, requested, inPoint + 0.5, endSource === 'audible' ? requested : duration);
  return {...plain, end, endSource, requested, snapped: round(end - requested)};
}
