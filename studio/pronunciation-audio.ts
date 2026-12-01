import {z} from 'zod';
import {peakList} from './peak-list';
import type {Storage} from './app.contract.d.ts';
import {evidence} from './creative-resources';
import {peakBins} from './model';
import {gate} from './gates';
import {stateFs} from './state-files';
const sha = z.string().regex(/^[a-f0-9]{64}$/),
  item = z
    .object({
      id: z.string().uuid(),
      src: z.string(),
      duration: z.number().positive().max(120),
      peaks: peakList(1, 480),
      source: evidence,
      term: z.string().max(160),
      rendering: z.string().max(300),
      audio: z
        .object({
          hash: sha,
          bytes: z.number().int().positive(),
          duration: z.number().positive().max(120),
          chunks: z.array(sha).min(1).max(200),
        })
        .strict(),
    })
    .strict()
    .refine(
      v => v.src === 'app:/data/recordings/' + v.id + '.wav' && Math.abs(v.duration - v.audio.duration) <= 3 / 44100,
      'Reference audio identity does not match.',
    ),
  index = z.array(item).max(500),
  file = 'app:/data/pronunciation-reference-audio.json';
export async function readPronunciationAudio(storage: Storage) {
  try {
    return index.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(file))));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return [];
    throw e;
  }
}
export async function cachePronunciationAudio(storage: Storage, value: unknown) {
  const parsed = item.parse(value),
    lock = await gate(storage, file + '.lock');
  try {
    const previous = await readPronunciationAudio(storage),
      old = previous.find(v => v.id === parsed.id);
    if (old && old.audio.hash !== parsed.audio.hash) throw new Error('The retained reference identity changed.');
    if (!old && previous.length >= 500)
      throw new Error('The local reference library is full. Existing recordings are preserved.');
    await stateFs(storage).atomicWriteFile(
      file,
      new TextEncoder().encode(JSON.stringify([...previous.filter(v => v.id !== parsed.id), parsed])),
    );
    return parsed;
  } finally {
    await lock.unlock();
  }
}
export function pronunciationAudioAsset(value: z.infer<typeof item>) {
  return {id: value.id, src: value.src, duration: value.duration, bins: peakBins(value.peaks, value.duration)};
}
