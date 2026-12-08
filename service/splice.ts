/**
 * Sample-exact PCM16 WAV splicing for span (sentence) retakes (W11). The new span starts at the
 * replaced span's onset; when it is shorter, the rest of the replaced time is digital silence, never
 * copied audio. When it is longer, the tail moves later. Nothing is time-stretched. A span generated at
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
/**
 * `base` with frames [sourceStart, sourceEnd) replaced by `span`, which starts at the same frame.
 * Returns the result and the frame layout (for receipts and tests).
 */
export function spliceSpan(base: Pcm16, span: Pcm16, sourceStart: number, sourceEnd: number) {
  if (base.rate !== span.rate || base.channels !== span.channels)
    throw new Error('The span and the take it patches use different audio formats.');
  const ch = base.channels,
    frames = base.samples.length / ch,
    spanFrames = span.samples.length / ch,
    start = Math.min(frames, Math.max(0, Math.round(sourceStart * base.rate))),
    end = Math.min(frames, Math.max(start, Math.round(sourceEnd * base.rate))),
    silence = Math.max(0, end - start - spanFrames),
    total = start + spanFrames + silence + (frames - end),
    out = new Int16Array(total * ch);
  out.set(base.samples.subarray(0, start * ch), 0);
  out.set(span.samples, start * ch);
  // [start + spanFrames, start + spanFrames + silence) stays zero: true silence.
  out.set(base.samples.subarray(end * ch), (start + spanFrames + silence) * ch);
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
export async function spliceFiles(basePath: string, spanPath: string, sourceStart: number, sourceEnd: number) {
  const base = parsePcm16(new Uint8Array(await readFile(basePath))),
    span = await matchFormat(parsePcm16(new Uint8Array(await readFile(spanPath))), spanPath, base),
    {audio, layout} = spliceSpan(base, span, sourceStart, sourceEnd),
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
