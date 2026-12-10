/**
 * PCM16 WAV splicing for span (sentence) retakes (W11). The new span starts at the replaced span's onset;
 * when it is shorter, the rest of the replaced time is digital silence, never copied audio. When it is
 * longer, the tail moves later. Nothing is time-stretched. Each join is moved outward to the quietest point
 * of the take within `JOIN_SEARCH` seconds (then to the nearest zero crossing) and crossfaded equal-power over
 * `JOIN_FADE` seconds (DEV-48: hard joins clicked). Away from the joins every sample is copied exactly. A span generated at
 * another rate or channel count than the take it patches (a 44.1 kHz span over an older 24 kHz take,
 * DEV-48) is first converted to the take's format, so the patched take keeps one format throughout.
 */
import {readFile, rename, rm, writeFile} from 'node:fs/promises';
import {runMedia} from './media';

export type Pcm16 = {rate: number; channels: number; samples: Int16Array};

/** Reads a PCM16 WAV (any chunk order, e.g. ffmpeg's LIST chunk). */
export function parsePcm16(bytes: Uint8Array): Pcm16 {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('Not a WAV recording.');
  let at = 12,
    format: {rate: number; channels: number; bits: number; code: number} | undefined,
    data: Uint8Array | undefined;
  while (at + 8 <= bytes.byteLength) {
    const id = tag(at),
      size = view.getUint32(at + 4, true),
      body = at + 8,
      // ffmpeg may leave a streaming data size of 0xFFFFFFFF; clamp to the file.
      end = Math.min(bytes.byteLength, body + size);
    if (id === 'fmt ')
      format = {
        code: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    else if (id === 'data') data = bytes.subarray(body, end);
    at = body + size + (size % 2);
  }
  if (!format || !data) throw new Error('The WAV recording has no format or data chunk.');
  if ((format.code !== 1 && format.code !== 0xfffe) || format.bits !== 16 || format.channels < 1)
    throw new Error('Span retakes need PCM16 audio.');
  const frameBytes = 2 * format.channels,
    usable = data.byteLength - (data.byteLength % frameBytes),
    copy = new Uint8Array(usable);
  copy.set(data.subarray(0, usable));
  return {rate: format.rate, channels: format.channels, samples: new Int16Array(copy.buffer)};
}
export function encodePcm16({rate, channels, samples}: Pcm16): Uint8Array {
  const bytes = new Uint8Array(44 + samples.byteLength),
    view = new DataView(bytes.buffer),
    put = (at: number, text: string) => {
      for (let i = 0; i < 4; i++) bytes[at + i] = text.charCodeAt(i);
    };
  put(0, 'RIFF');
  view.setUint32(4, 36 + samples.byteLength, true);
  put(8, 'WAVE');
  put(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  put(36, 'data');
  view.setUint32(40, samples.byteLength, true);
  bytes.set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), 44);
  return bytes;
}
/** Each retake join is crossfaded over this many seconds (equal-power). */
export const JOIN_FADE = 0.008;
/** A join may move this far (seconds, either way) to the quietest nearby point of the take. */
export const JOIN_SEARCH = 0.02;
/** The window (seconds) whose energy says how quiet a candidate join point is. */
const QUIET_WINDOW = 0.004;
/** How far (seconds) a join may move from the quietest point to a zero crossing. */
const ZERO_SEARCH = 0.001;

/** Frame `f`'s energy: the sum of its channels' squares (opposite-phase channels do not cancel). */
const frameEnergy = (pcm: Pcm16, f: number) => {
  let sum = 0;
  for (let c = 0; c < pcm.channels; c++) sum += pcm.samples[f * pcm.channels + c] ** 2;
  return sum;
};
/**
 * The join point near `frame` in `pcm`, within [lo, hi]: the frame whose surrounding `QUIET_WINDOW` has the
 * least mean energy (nearest `frame` on ties; windows cut short by the file's edges are not favored), then,
 * for mono, the nearest zero crossing within `ZERO_SEARCH` of it.
 */
export function quietPoint(pcm: Pcm16, frame: number, lo: number, hi: number) {
  const frames = pcm.samples.length / pcm.channels,
    search = Math.round(JOIN_SEARCH * pcm.rate),
    half = Math.max(1, Math.round((QUIET_WINDOW * pcm.rate) / 2)),
    from = Math.max(lo, frame - search),
    to = Math.min(hi, frame + search);
  if (search < 1 || from >= to || frames < 2) return frame;
  // Prefix sums of frame energies, so each window's energy is one subtraction.
  const first = Math.max(0, from - half),
    last = Math.min(frames, to + half + 1),
    energy = new Float64Array(last - first + 1);
  for (let f = first; f < last; f++) energy[f - first + 1] = energy[f - first] + frameEnergy(pcm, f);
  const windowEnergy = (f: number) => {
    const a = Math.max(first, f - half),
      b = Math.min(last, f + half + 1);
    return b > a ? (energy[b - first] - energy[a - first]) / (b - a) : 0;
  };
  let best = frame,
    least = Number.POSITIVE_INFINITY;
  for (let f = from; f <= to; f++) {
    const e = windowEnergy(f);
    if (e < least - 1e-6 || (Math.abs(e - least) <= 1e-6 && Math.abs(f - frame) < Math.abs(best - frame))) {
      least = e;
      best = f;
    }
  }
  if (pcm.channels !== 1) return best;
  const zero = Math.round(ZERO_SEARCH * pcm.rate),
    s = pcm.samples;
  for (let d = 0; d <= zero; d++)
    for (const f of [best - d, best + d])
      if (f > from && f <= to && f < frames && Math.sign(s[f - 1]) !== Math.sign(s[f])) return f;
  return best;
}
/**
 * `base` with frames [sourceStart, sourceEnd) replaced by `span`, which starts at the same frame. Each
 * join inside the take is moved outward to a quiet point of `base` (within `JOIN_SEARCH`: the onset only
 * earlier, the end only later; a join at the take's first or last frame stays there) and faded over at most `JOIN_FADE`; the span's fade-in and fade-out
 * never overlap (a short span splits its length between them). At the onset the replaced audio fades out
 * under the span's first frames (when less than a fade is replaced, the take's own last frames fade out
 * instead). At the end the span's last frames fade out while the replaced audio just before the kept tail
 * fades in under them; when the span is shorter (silence follows it) or too little was replaced, the tail
 * fades in on its own first frames instead, so no replaced audio is ever heard on its own. A join at the
 * take's start or end has nothing to fade against and is left as is. Rates too low for a one-frame fade
 * (tests' tiny signals), and `joins: 'hard'` (repairing a retake made before DEV-48, so it comes back exactly
 * as it was), join with hard cuts at the planned frames. Returns the result and the frame layout.
 */
export function spliceSpan(
  base: Pcm16,
  span: Pcm16,
  sourceStart: number,
  sourceEnd: number,
  joins: 'faded' | 'hard' = 'faded',
) {
  if (base.rate !== span.rate || base.channels !== span.channels)
    throw new Error('The span and the take it patches use different audio formats.');
  const ch = base.channels,
    frames = base.samples.length / ch,
    spanFrames = span.samples.length / ch,
    planned = Math.min(frames, Math.max(0, Math.round(sourceStart * base.rate))),
    plannedEnd = Math.min(frames, Math.max(planned, Math.round(sourceEnd * base.rate))),
    // Joins move outward only (the onset earlier, the end later), into the pause around the sentence, so no
    // part of the replaced sentence is kept beside its retake.
    hard = joins === 'hard',
    start = planned === 0 || hard ? planned : quietPoint(base, planned, 1, planned),
    end = plannedEnd === frames || hard ? plannedEnd : quietPoint(base, plannedEnd, plannedEnd, frames - 1),
    silence = Math.max(0, end - start - spanFrames),
    total = start + spanFrames + silence + (frames - end),
    out = new Int16Array(total * ch),
    fade = hard ? 0 : Math.round(JOIN_FADE * base.rate);
  out.set(base.samples.subarray(0, start * ch), 0);
  out.set(span.samples, start * ch);
  // [start + spanFrames, start + spanFrames + silence) stays zero: true silence.
  const tail = start + spanFrames + silence;
  out.set(base.samples.subarray(end * ch), tail * ch);
  if (fade >= 1) {
    const clamp = (v: number) => Math.max(-32768, Math.min(32767, Math.round(v))),
      rise = (i: number, n: number) => Math.sin((((i + 0.5) / n) * Math.PI) / 2),
      fall = (i: number, n: number) => Math.cos((((i + 0.5) / n) * Math.PI) / 2),
      replaced = end - start,
      hasHead = start > 0,
      hasTail = end < frames,
      // The span's own fades: a fade-in after the kept head, a fade-out before the tail or the silence.
      fadeIn = hasHead ? Math.min(fade, Math.floor(spanFrames / 2)) : 0,
      fadeOut = hasTail || silence > 0 ? Math.min(fade, spanFrames - fadeIn) : 0;
    for (let i = 0; i < fadeIn; i++)
      for (let c = 0; c < ch; c++) out[(start + i) * ch + c] = clamp(span.samples[i * ch + c] * rise(i, fadeIn));
    if (hasHead) {
      if (fadeIn > 0 && replaced >= fadeIn)
        // Crossfade: the replaced audio continues under the span's fade-in and fades out.
        for (let i = 0; i < fadeIn; i++)
          for (let c = 0; c < ch; c++) {
            const at = (start + i) * ch + c;
            out[at] = clamp(out[at] + base.samples[at] * fall(i, fadeIn));
          }
      else {
        // Too little replaced audio (or no span) to crossfade: the kept head fades out on its own last frames.
        const n = Math.min(fade, start);
        for (let i = 0; i < n; i++)
          for (let c = 0; c < ch; c++) {
            const at = (start - n + i) * ch + c;
            out[at] = clamp(base.samples[at] * fall(i, n));
          }
      }
    }
    const spanEnd = start + spanFrames;
    for (let i = 0; i < fadeOut; i++)
      for (let c = 0; c < ch; c++) {
        const at = (spanEnd - fadeOut + i) * ch + c;
        out[at] = clamp(span.samples[(spanFrames - fadeOut + i) * ch + c] * fall(i, fadeOut));
      }
    if (hasTail) {
      if (silence === 0 && fadeOut > 0 && replaced >= fadeIn + fadeOut)
        // Crossfade: the replaced audio just before the tail fades in under the span's fade-out, so the tail
        // arrives at full level, continuous with what preceded it in the take.
        for (let i = 0; i < fadeOut; i++)
          for (let c = 0; c < ch; c++) {
            const at = (tail - fadeOut + i) * ch + c;
            out[at] = clamp(out[at] + base.samples[(end - fadeOut + i) * ch + c] * rise(i, fadeOut));
          }
      else {
        // After silence (or too little replaced audio): the tail fades in on its own first frames.
        const n = Math.min(fade, frames - end);
        for (let i = 0; i < n; i++)
          for (let c = 0; c < ch; c++) {
            const at = (tail + i) * ch + c;
            out[at] = clamp(base.samples[(end + i) * ch + c] * rise(i, n));
          }
      }
    }
  }
  return {
    audio: {rate: base.rate, channels: ch, samples: out},
    layout: {rate: base.rate, start, end, spanFrames, silence, frames: total},
  };
}
/** Duration and the same 480-bucket peak envelope as tools/audio_metadata.py. */
export function pcmMetadata({rate, channels, samples}: Pcm16) {
  const frames = samples.length / channels;
  if (!frames) throw new Error('The spliced take is empty.');
  const peaks = new Array<number>(Math.min(480, frames)).fill(0);
  for (let f = 0; f < frames; f++) {
    const bucket = Math.min(peaks.length - 1, Math.floor((f * peaks.length) / frames));
    for (let c = 0; c < channels; c++) {
      const v = Math.abs(samples[f * channels + c]);
      if (v > peaks[bucket]) peaks[bucket] = v;
    }
  }
  return {duration: frames / rate, peaks: peaks.map(v => v / 32768)};
}
/** Splices the span WAV at `spanPath` into `basePath`, replacing `spanPath` atomically. */
export async function spliceFiles(
  basePath: string,
  spanPath: string,
  sourceStart: number,
  sourceEnd: number,
  joins: 'faded' | 'hard' = 'faded',
) {
  const base = parsePcm16(new Uint8Array(await readFile(basePath))),
    span = await matchFormat(parsePcm16(new Uint8Array(await readFile(spanPath))), spanPath, base),
    {audio, layout} = spliceSpan(base, span, sourceStart, sourceEnd, joins),
    metadata = pcmMetadata(audio);
  if (metadata.duration > 7200) throw new Error('The spliced take exceeds two hours.');
  const temp = `${spanPath}.splice-${crypto.randomUUID()}.wav`;
  try {
    await writeFile(temp, encodePcm16(audio), {flag: 'wx'});
    await rename(temp, spanPath);
  } finally {
    await rm(temp, {force: true});
  }
  return {metadata, layout};
}
/** `span` in `base`'s rate and channel count: as it is when they already match, else converted by ffmpeg. */
async function matchFormat(span: Pcm16, spanPath: string, base: Pcm16): Promise<Pcm16> {
  if (span.rate === base.rate && span.channels === base.channels) return span;
  const converted = `${spanPath}.format-${crypto.randomUUID()}.wav`;
  try {
    await runMedia([
      'ffmpeg',
      '-v',
      'error',
      '-nostdin',
      '-y',
      '-i',
      spanPath,
      '-ar',
      String(base.rate),
      '-ac',
      String(base.channels),
      '-c:a',
      'pcm_s16le',
      '-f',
      'wav',
      converted,
    ]);
    const result = parsePcm16(new Uint8Array(await readFile(converted)));
    if (result.rate !== base.rate || result.channels !== base.channels)
      throw new Error('The span could not be converted to the format of the take it patches.');
    return result;
  } finally {
    await rm(converted, {force: true});
  }
}
