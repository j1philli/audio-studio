/**
 * Service-side mix kernel (W5). A port of the native `StudioAudioEngine.Mix.fill` kernel
 * (studio/modules/apple/AudioEngine.swift) without live smoothing: the same 44.1 kHz stereo clock,
 * sample rounding, 132-sample edge guard, fade/duck (with phrase hold) envelopes, gain automation
 * and master soft-clip guard. Its input is the app's own `renderSpec` plan (studio/model.ts +
 * studio/mix-controls.ts), so placement, trims, gain, mute/solo, fades, ducking and automation
 * follow the exact data rules the editor previews.
 */
import {
  automationStarts,
  duckCurve,
  EQUAL_POWER,
  GAIN_LIMIT,
  MAX_SPLICE,
  MAX_AUTOMATION_POINTS,
  MAX_GAIN_DB,
  MIN_AUTOMATION_DB,
  softClip,
  validMasterGain,
  type RenderPlan,
} from '../studio/mix-controls';

export const RATE = 44100;
/** Click guard at every clip edge, in frames (AudioEngine.swift `edge`). */
export const EDGE = 132;
/**
 * Bumped when the kernel output for the same plan would change (cache identity). 2: hold, automation, soft clip.
 * 3: equal-power fade curves and loop-seam splices. 4: eased (raised-cosine) duck attack/release, and no
 * phrase hold across a scene break (an `open` voice region).
 */
export const KERNEL_VERSION = 4;

export type SampleDuck = {floor: number; attack: number; release: number; hold: number};
/** One automation point in frames, with the level (dB) its ramp starts from and its target as a linear gain. */
export type SamplePoint = {at: number; ramp: number; gainDb: number; startDb: number; target: number};
export type SampleControls = {
  fadeIn: number;
  fadeOut: number;
  span: number;
  offset: number;
  duck?: SampleDuck;
  automation?: SamplePoint[];
  /** Equal-power (sin) fade-in / fade-out shapes. */
  curveIn?: boolean;
  curveOut?: boolean;
  /** Loop seam on the original clock, in frames: equal-power fade in from `from`, fade out ending at `to`. */
  splice?: {from: number; to: number; in: number; out: number};
};
export type SampleClip = {
  id: string;
  src: string;
  start: number;
  sourceStart: number;
  length: number;
  gain: number;
  controls?: SampleControls;
};
export type SamplePlan = {
  frames: number;
  duration: number;
  origin: number;
  speech: {start: number; end: number; open?: boolean}[];
  clips: SampleClip[];
  /** R4a: linear master gain on the summed mix, before the soft-clip guard (1 when the plan has none). */
  master: number;
};

const frames = (seconds: number) => Math.round(seconds * RATE);
/** sin(x·π/2) for x clamped to 0–1: the equal-power fade (mix-controls `equalPower`). */
const equalPower = (x: number) => Math.sin((Math.max(0, Math.min(1, x)) * Math.PI) / 2);
const finite = (...values: number[]) => values.every(v => typeof v === 'number' && Number.isFinite(v));
const tolerance = 2 / RATE;

/** Validates a render plan as the native `Mix.init` does and converts it to frames. */
export function samplePlan(plan: RenderPlan): SamplePlan {
  const duration = plan.duration;
  if (!finite(duration) || duration <= 0 || duration > 7200 || plan.clips.length > 2000)
    throw new Error('Invalid session length or clip count.');
  const originSeconds = plan.origin ?? 0;
  if (!finite(originSeconds) || originSeconds < 0 || originSeconds + duration > 7200 + tolerance)
    throw new Error('Invalid mix clock.');
  if (!validMasterGain(plan.master)) throw new Error('Invalid master gain.');
  const regions = plan.speech ?? [];
  if (regions.length > 2000) throw new Error('Too many voice regions.');
  const intervals = regions.map(r => {
    if (!finite(r.start, r.end) || r.start < 0 || r.end <= r.start || r.end > 7200 + tolerance)
      throw new Error('Invalid scheduled voice region.');
    if (r.open !== undefined && typeof r.open !== 'boolean') throw new Error('Invalid scheduled voice region.');
    return {start: frames(r.start), end: frames(r.end), open: r.open === true};
  });
  intervals.sort((a, b) => a.start - b.start);
  const speech: {start: number; end: number; open: boolean}[] = [];
  for (const interval of intervals) {
    const last = speech.at(-1);
    // A merged region takes the scene break of whichever part ends last.
    if (last && interval.start <= last.end + 1) {
      if (interval.end >= last.end) last.open = interval.open;
      last.end = Math.max(last.end, interval.end);
    } else speech.push({...interval});
  }
  const ids = new Set<string>();
  const clips = plan.clips.map((entry, index) => {
    const {start, sourceStart, sourceEnd, gain} = entry;
    if (
      !finite(start, sourceStart, sourceEnd, gain) ||
      start < 0 ||
      sourceStart < 0 ||
      sourceEnd <= sourceStart ||
      gain < 0 ||
      gain > GAIN_LIMIT
    )
      throw new Error('Invalid clip timing or volume.');
    const id = entry.id ?? String(index);
    if (ids.has(id)) throw new Error('Clip identities must be unique.');
    ids.add(id);
    let controls: SampleControls | undefined;
    if (entry.mix) {
      const m = entry.mix;
      if (
        !finite(m.fadeIn, m.fadeOut, m.span, m.offset) ||
        m.fadeIn < 0 ||
        m.fadeOut < 0 ||
        m.span <= 0 ||
        m.span > 7200 ||
        m.fadeIn > Math.min(30, m.span) ||
        m.fadeOut > Math.min(30, m.span) ||
        m.offset < 0 ||
        m.offset + (sourceEnd - sourceStart) > m.span + tolerance
      )
        throw new Error('Invalid clip fades.');
      let duck: SampleDuck | undefined;
      if (m.duck) {
        const d = m.duck,
          hold = d.hold ?? 0;
        if (
          !plan.speech ||
          !finite(d.floor, d.attack, d.release, hold) ||
          d.floor < 0 ||
          d.floor > 1 ||
          d.attack < 0 ||
          d.attack > 5 ||
          d.release < 0 ||
          d.release > 10 ||
          hold < 0 ||
          hold > 30
        )
          throw new Error('Invalid music ducking or missing voice regions.');
        duck = {floor: d.floor, attack: frames(d.attack), release: frames(d.release), hold: frames(hold)};
      }
      let automation: SamplePoint[] | undefined;
      if (m.automation?.length) {
        const points = m.automation;
        if (
          points.length > MAX_AUTOMATION_POINTS ||
          points.some(
            (p, i) =>
              !finite(p.at, p.gainDb, p.ramp) ||
              p.at < 0 ||
              p.at > 7200 ||
              p.gainDb < MIN_AUTOMATION_DB ||
              p.gainDb > MAX_GAIN_DB ||
              p.ramp < 0 ||
              p.ramp > 60 ||
              (i > 0 && p.at < points[i - 1].at),
          )
        )
          throw new Error('Invalid clip automation.');
        const starts = automationStarts(points);
        automation = points.map((p, i) => ({
          at: frames(p.at),
          ramp: frames(p.ramp),
          gainDb: p.gainDb,
          startDb: starts[i],
          target: 10 ** (p.gainDb / 20),
        }));
      }
      if (
        (m.curveIn !== undefined && m.curveIn !== EQUAL_POWER) ||
        (m.curveOut !== undefined && m.curveOut !== EQUAL_POWER)
      )
        throw new Error('Invalid clip fade curve.');
      let splice: SampleControls['splice'];
      if (m.splice) {
        const v = m.splice;
        if (
          !finite(v.from, v.to, v.in, v.out) ||
          v.from < 0 ||
          v.to > 7200 ||
          v.from >= v.to ||
          v.in < 0 ||
          v.out < 0 ||
          v.in > MAX_SPLICE ||
          v.out > MAX_SPLICE ||
          v.in + v.out > v.to - v.from + 1e-6
        )
          throw new Error('Invalid loop seam.');
        splice = {from: frames(v.from), to: frames(v.to), in: frames(v.in), out: frames(v.out)};
      }
      controls = {
        fadeIn: frames(m.fadeIn),
        fadeOut: frames(m.fadeOut),
        span: frames(m.span),
        offset: frames(m.offset),
        ...(duck ? {duck} : {}),
        ...(automation ? {automation} : {}),
        ...(m.curveIn ? {curveIn: true} : {}),
        ...(m.curveOut ? {curveOut: true} : {}),
        ...(splice ? {splice} : {}),
      };
    }
    return {
      id,
      src: entry.src,
      start: frames(start),
      sourceStart: frames(sourceStart),
      length: frames(sourceEnd - sourceStart),
      gain,
      ...(controls ? {controls} : {}),
    };
  });
  return {frames: frames(duration), duration, origin: frames(originSeconds), speech, clips, master: plan.master ?? 1};
}

/** R4a: scales a summed block by the master gain, before `toPcm16`'s soft-clip guard (AudioEngine.swift `fill`). */
export function applyMaster(mixed: Float32Array, master: number) {
  if (master === 1) return;
  for (let i = 0; i < mixed.length; i++) mixed[i] *= master;
}

/** The frames of block `[at, at+count)` a clip covers, or null. Muted clips (gain 0) never sound. */
export function clipWindow(clip: SampleClip, at: number, count: number) {
  const first = Math.max(at, clip.start),
    end = Math.min(at + count, clip.start + clip.length);
  return end > first && clip.gain > 0 ? {first, end} : null;
}

const INV_32768 = 1 / 32768;

/**
 * Adds one clip into `out` (interleaved stereo floats for frames `[at, at+count)`). `source` holds
 * interleaved PCM16 stereo frames starting at the clip's source frame for `first`; frames past
 * `available` (a short source) are silence, as an `AVAudioFile` read past its end is.
 * When `solo` is supplied, writes this clip's isolated contribution into `solo` in the same pass
 * while preserving exact float32 accumulation order in `out`.
 */
export function mixClip(
  out: Float32Array,
  at: number,
  clip: SampleClip,
  first: number,
  source: Int16Array,
  available: number,
  speech: SamplePlan['speech'],
  origin: number,
  solo?: Float32Array,
) {
  if (available <= 0) return;
  const control = clip.controls;
  const baseOffset = first - clip.start;
  const baseDst = (first - at) << 1;
  // Fast path: clip with no fades, ducking, splice, or automation. Split into edge guards and constant-gain interior.
  if (!control) {
    const clipGain = clip.gain;
    const midStart = Math.max(0, Math.min(available, EDGE - baseOffset));
    const midEnd = Math.max(midStart, Math.min(available, clip.length - 1 - EDGE - baseOffset + 1));
    const tailEdgeStart = clip.length - 1 - baseOffset;
    // Leading edge (at most EDGE frames).
    for (let i = 0; i < midStart; i++) {
      const offset = baseOffset + i;
      const edge = Math.max(0, Math.min(1, Math.min(offset / EDGE, (tailEdgeStart - i) / EDGE)));
      const scale = clipGain * edge * INV_32768;
      const src = i << 1,
        dst = baseDst + src;
      const v0 = source[src] * scale,
        v1 = source[src + 1] * scale;
      out[dst] += v0;
      out[dst + 1] += v1;
      if (solo) {
        solo[dst] = v0;
        solo[dst + 1] = v1;
      }
    }
    // Constant-gain interior (edge === 1). Since 32768 = 2^15, source[s] * (gain / 32768) is bit-exact.
    const scale = clipGain * INV_32768;
    if (solo) {
      for (let i = midStart; i < midEnd; i++) {
        const src = i << 1,
          dst = baseDst + src;
        const v0 = source[src] * scale,
          v1 = source[src + 1] * scale;
        out[dst] += v0;
        out[dst + 1] += v1;
        solo[dst] = v0;
        solo[dst + 1] = v1;
      }
    } else {
      for (let i = midStart; i < midEnd; i++) {
        const src = i << 1,
          dst = baseDst + src;
        out[dst] += source[src] * scale;
        out[dst + 1] += source[src + 1] * scale;
      }
    }
    // Trailing edge (at most EDGE frames).
    for (let i = midEnd; i < available; i++) {
      const offset = baseOffset + i;
      const edge = Math.max(0, Math.min(1, Math.min(offset / EDGE, (tailEdgeStart - i) / EDGE)));
      const scale = clipGain * edge * INV_32768;
      const src = i << 1,
        dst = baseDst + src;
      const v0 = source[src] * scale,
        v1 = source[src + 1] * scale;
      out[dst] += v0;
      out[dst + 1] += v1;
      if (solo) {
        solo[dst] = v0;
        solo[dst + 1] = v1;
      }
    }
    return;
  }

  let low = 0,
    high = speech.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (speech[middle].start <= origin + first) low = middle + 1;
    else high = middle;
  }
  let voice = low - 1;
  const duck = control.duck,
    points = control.automation ?? [],
    fadeIn = control.fadeIn,
    fadeOut = control.fadeOut,
    curveIn = control.curveIn === true,
    curveOut = control.curveOut === true,
    spanMinus1 = control.span - 1,
    splice = control.splice,
    ctrlOffset = control.offset,
    clipGain = clip.gain,
    clipLenMinus1 = clip.length - 1,
    worldBase = origin + first,
    hasPoints = points.length > 0;
  // Automation cursor: the number of points that have started at the clip's first original frame.
  let point = 0;
  while (point < points.length && points[point].at <= ctrlOffset + baseOffset) point++;
  for (let i = 0; i < available; i++) {
    const offset = baseOffset + i,
      world = worldBase + i;
    const edge =
      offset >= EDGE && clipLenMinus1 - offset >= EDGE
        ? 1
        : Math.max(0, Math.min(1, Math.min(offset / EDGE, (clipLenMinus1 - offset) / EDGE)));
    let effect = 1,
      envelope = 1;
    const original = ctrlOffset + offset;
    if (fadeIn > 0 && original < fadeIn) {
      const x = original > 0 ? original / fadeIn : 0;
      effect = Math.min(effect, curveIn ? equalPower(x) : x);
    }
    if (fadeOut > 0 && spanMinus1 - original < fadeOut) {
      const x = spanMinus1 > original ? (spanMinus1 - original) / fadeOut : 0;
      effect = Math.min(effect, curveOut ? equalPower(x) : x);
    }
    if (splice) {
      if (splice.in > 0 && original < splice.from + splice.in)
        envelope *= equalPower((original - splice.from) / splice.in);
      if (splice.out > 0 && original > splice.to - splice.out)
        envelope *= equalPower((splice.to - original) / splice.out);
    }
    if (duck) {
      while (voice + 1 < speech.length && speech[voice + 1].start <= world) voice++;
      if (voice >= 0) {
        const last = speech[voice];
        if (world <= last.end) effect = Math.min(effect, duck.floor);
        // Phrase hold: a gap shorter than `hold` before the next region stays at the floor, unless
        // it is a scene break (`open`).
        else if (
          duck.hold > 0 &&
          !last.open &&
          voice + 1 < speech.length &&
          speech[voice + 1].start - last.end < duck.hold
        )
          effect = Math.min(effect, duck.floor);
        else if (duck.release > 0 && world < last.end + duck.release)
          effect = Math.min(effect, duck.floor + (1 - duck.floor) * duckCurve((world - last.end) / duck.release));
      }
      if (voice + 1 < speech.length && duck.attack > 0) {
        const next = speech[voice + 1];
        if (world > next.start - duck.attack)
          effect = Math.min(
            effect,
            1 - (1 - duck.floor) * duckCurve((world - (next.start - duck.attack)) / duck.attack),
          );
      }
    }
    if (hasPoints) {
      while (point < points.length && points[point].at <= original) point++;
      if (point > 0) {
        const p = points[point - 1];
        envelope *=
          p.ramp > 0 && original < p.at + p.ramp
            ? 10 ** ((p.startDb + ((p.gainDb - p.startDb) * (original - p.at)) / p.ramp) / 20)
            : p.target;
      }
    }
    const gain = clipGain * edge * effect * envelope,
      src = i << 1,
      dst = baseDst + src;
    const v0 = source[src] * INV_32768 * gain,
      v1 = source[src + 1] * INV_32768 * gain;
    out[dst] += v0;
    out[dst + 1] += v1;
    if (solo) {
      solo[dst] = v0;
      solo[dst + 1] = v1;
    }
  }
}

/**
 * Converts a mixed block to PCM16 through the master soft-clip guard (`softClip`: identity up to −1 dBFS,
 * so unity passes source samples through bit-exact; a tanh knee above it never reaches full scale).
 * `peak` and `clipped` describe the sum before the guard: `clipped` counts samples that would have clipped
 * without it, `limited` those the guard reshaped.
 */
export function toPcm16(
  mixed: Float32Array,
  target: Int16Array,
  stats: {peak: number; clipped: number; limited?: number},
) {
  for (let i = 0; i < mixed.length; i++) {
    const value = mixed[i],
      magnitude = Math.abs(value),
      guarded = softClip(value);
    if (magnitude > stats.peak) stats.peak = magnitude;
    if (magnitude > 1) stats.clipped++;
    if (guarded !== value) stats.limited = (stats.limited ?? 0) + 1;
    target[i] = Math.max(-32768, Math.min(32767, Math.round(guarded * 32768)));
  }
}

/** A canonical 16-bit PCM WAV header for `frames` stereo frames at `rate`. */
export function wavHeader(frames: number, rate = RATE, channels = 2) {
  const data = frames * channels * 2,
    header = new DataView(new ArrayBuffer(44)),
    text = (at: number, value: string) => {
      for (let i = 0; i < value.length; i++) header.setUint8(at + i, value.charCodeAt(i));
    };
  text(0, 'RIFF');
  header.setUint32(4, 36 + data, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, channels, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * channels * 2, true);
  header.setUint16(32, channels * 2, true);
  header.setUint16(34, 16, true);
  text(36, 'data');
  header.setUint32(40, data, true);
  return new Uint8Array(header.buffer);
}

// ---- Chapters and tags ---------------------------------------------------------------------------

export type Chapter = {start: number; end: number; title: string; kind: string};
/** A mid-roll seam as a point in time (seconds), for hosts such as Spreaker. */
export type AdBreak = {at: number; label: string};
const REVIEW_KINDS = new Set(['fix', 'keep']);
/** Silence markers ([GAP]/[PAUSE]) are timeline facts, never chapters. */
const SILENCE_KINDS = new Set(['gap', 'pause']);
const BREAK_KINDS = /^(ad[-_ ]?break|adbreak|break|mid[-_ ]?roll|pre[-_ ]?roll|post[-_ ]?roll|sponsor)$/i;
const pick = (item: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) if (item[key] !== undefined && item[key] !== null) return item[key];
  return undefined;
};
/**
 * Chapter and ad-break markers, read tolerantly. Looks for arrays named `chapters`, `markers`, `breaks`
 * or `adBreaks` on any given holder (the project, then the generated episode). Review notes
 * (`fix`/`keep`) and silence gaps are not chapters. Ad breaks are point markers listed in `adBreaks`;
 * they become chapters only with `adBreakChapters` (off by default), so MP3 chapter frames come from
 * [CHAPTER] cues. A chapter without an end runs to the next chapter or the end of the episode.
 */
export function readMarkers(
  holders: readonly unknown[],
  duration: number,
  options: {adBreakChapters?: boolean} = {},
): {chapters: Chapter[]; adBreaks: AdBreak[]} {
  const found: {start: number; end?: number; title: string; label: string; kind: string; isBreak: boolean}[] = [];
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object') continue;
    for (const field of ['chapters', 'markers', 'breaks', 'adBreaks']) {
      const list = (holder as Record<string, unknown>)[field];
      if (!Array.isArray(list)) continue;
      for (const raw of list.slice(0, 1000)) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as Record<string, unknown>,
          kindValue = pick(item, ['kind', 'type', 'role']),
          kind = typeof kindValue === 'string' ? kindValue : field === 'chapters' ? 'chapter' : 'marker';
        if (REVIEW_KINDS.has(kind) || SILENCE_KINDS.has(kind) || item.deleted === true) continue;
        const start = Number(pick(item, ['at', 'start', 'time', 'position', 'offset'])),
          endValue = pick(item, ['end', 'until']),
          end = endValue === undefined ? undefined : Number(endValue);
        if (!Number.isFinite(start) || start < 0 || start >= duration) continue;
        const named = pick(item, ['title', 'label', 'name', 'text', 'comment']),
          label = (typeof named === 'string' ? named.trim() : '').replace(/[\u0000-\u001f]+/g, ' ').slice(0, 200),
          isBreak = BREAK_KINDS.test(kind) || field === 'breaks' || field === 'adBreaks';
        found.push({
          start,
          ...(end !== undefined && Number.isFinite(end) && end > start ? {end: Math.min(duration, end)} : {}),
          title: label || (isBreak ? 'Ad break' : 'Chapter'),
          label,
          kind: isBreak ? 'ad-break' : kind,
          isBreak,
        });
      }
    }
    if (found.length) break;
  }
  found.sort((a, b) => a.start - b.start);
  const unique = found.filter((c, i) => !i || c.start !== found[i - 1].start || c.title !== found[i - 1].title),
    listed = unique.filter(c => !c.isBreak || options.adBreakChapters).slice(0, 500);
  return {
    chapters: listed.map((c, i) => ({
      start: c.start,
      end: c.end ?? listed[i + 1]?.start ?? duration,
      title: c.title,
      kind: c.kind,
    })),
    adBreaks: unique
      .filter(c => c.isBreak)
      .slice(0, 500)
      .map(c => ({at: c.start, label: c.label})),
  };
}
/** The chapter list alone (see readMarkers). */
export function readChapters(holders: readonly unknown[], duration: number, options: {adBreakChapters?: boolean} = {}) {
  return readMarkers(holders, duration, options).chapters;
}

export type RenderTags = {
  title: string;
  show: string;
  episodeId: string;
  provenance: string;
  attribution: string;
};
const escapeMeta = (value: string) => value.replace(/[\\=;#\n]/g, c => '\\' + c).replace(/\r/g, '');
/** An FFMETADATA1 document: ID3 TIT2/TALB/TPE1/TCON/COMM/TXXX tags and CHAP/CTOC chapters. */
export function ffmetadata(tags: RenderTags, chapters: Chapter[]) {
  const lines = [
    ';FFMETADATA1',
    `title=${escapeMeta(tags.title)}`,
    `album=${escapeMeta(tags.show)}`,
    `artist=${escapeMeta(tags.show)}`,
    `album_artist=${escapeMeta(tags.show)}`,
    'genre=Podcast',
    `comment=${escapeMeta(tags.provenance)}`,
    `episode_id=${escapeMeta(tags.episodeId)}`,
    ...(tags.attribution ? [`credits=${escapeMeta(tags.attribution.slice(0, 8000))}`] : []),
  ];
  for (const c of chapters)
    lines.push(
      '',
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${Math.round(c.start * 1000)}`,
      `END=${Math.max(Math.round(c.start * 1000) + 1, Math.round(c.end * 1000))}`,
      `title=${escapeMeta(c.title)}`,
    );
  return lines.join('\n') + '\n';
}
