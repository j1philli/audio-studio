/** Explicit search cache, verified preview assets and durable import requests. */
import {z} from 'zod';
import {peakList} from './peak-list';
import {musicCredit, ownerLicense, publicLink} from './creative-resources';
import type {Storage} from './app.contract.d.ts';
import {peakBins, type Asset} from './model';
import {syncValueHash} from './sync-client';
import {trackEnvelope} from './music-loops';
import {gate} from './gates';
import {stateFs} from './state-files';
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  uuid = z.string().uuid();
export const musicSearch = z
  .object({
    query: z.string().max(160),
    page: z.number().int().min(1).max(20),
    hasMore: z.boolean(),
    items: z
      .array(
        z
          .object({
            id: uuid,
            credit: musicCredit,
            download: publicLink,
            duration: z
              .number()
              .finite()
              .nonnegative()
              .max(7200 * 1000),
          })
          .strict(),
      )
      .max(12),
  })
  .strict();
export const musicImport = z
  .object({
    service: z.string().max(2000).optional(),
    id: uuid,
    src: z.string(),
    duration: z.number().finite().positive().max(3600),
    peaks: peakList(1, 480),
    credit: musicCredit,
    audio: z
      .object({
        hash,
        bytes: z
          .number()
          .int()
          .min(45)
          .max(800 * 1024 * 1024),
        duration: z.number().finite().positive().max(3600),
        chunks: z.array(hash).min(1).max(200),
        url: z.string().optional(),
      })
      .strict(),
    /** Round 3: integrated loudness (LUFS) and true peak at unity, measured by the service; null when silent or unmeasured. */
    loudness: z
      .object({integrated: z.number().finite().nullable(), truePeak: z.number().finite().nullable()})
      .partial()
      .nullish(),
    /** Round 4: the track's 0.1 s loudness/peak envelope (loop ends, heard loudness, peak check). */
    envelope: trackEnvelope.nullish(),
  })
  // Fields a newer service adds are dropped, not refused: an unknown key must never stop an episode opening.
  .strip()
  .refine(
    v => v.src === 'app:/data/recordings/' + v.id + '.wav' && Math.abs(v.duration - v.audio.duration) <= 3 / 44100,
    'Music recording identity or duration does not match.',
  );
export type MusicImport = z.infer<typeof musicImport>;
/** The owner's own licensed tracks as the service lists them (GET /v1/music/library?source=owner). */
export const ownerMusicList = z
  .object({
    items: z
      .array(
        z
          .object({
            id: uuid,
            source: z.literal('owner'),
            title: z.string().max(300),
            creator: z.string().max(300),
            duration: z.number().finite().positive().max(3600),
            license: z.string().max(200),
            licenseURL: z.literal('').or(publicLink),
            attribution: z.string().max(4000),
            ownerLicense: ownerLicense,
          })
          .passthrough(),
      )
      .max(1000),
  })
  .passthrough();
const ownerPath = (service: string) => 'app:/data/music-owner-' + syncValueHash(service) + '.json';
export async function cacheOwnerMusic(storage: Storage, service: string, value: unknown) {
  const parsed = ownerMusicList.parse(value);
  await write(storage, ownerPath(service), {items: parsed.items});
  return parsed.items;
}
export async function readOwnerMusic(storage: Storage, service: string) {
  try {
    return ownerMusicList.parse(await json(storage, ownerPath(service))).items;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return [];
    throw e;
  }
}
const descriptor = z.object({
  id: uuid,
  catalog: uuid,
  service: z.string().max(2000),
  src: z.string(),
  duration: z.number().positive().max(3600),
  hash,
});
const indexSchema = z.object({assets: z.array(descriptor).max(500)}).strict(),
  indexPath = 'app:/data/music-assets.json';
export const musicRequest = z
  .object({
    source: z.string(),
    service: z.string(),
    catalog: uuid,
    requestKey: z.string().min(1).max(128),
    expected: z.string(),
    asset: uuid.optional(),
    appliedClip: z.string().default(''),
  })
  .strict();
export type MusicRequest = z.infer<typeof musicRequest>;
const searchPath = (endpoint: string) => 'app:/data/music-search-' + syncValueHash(endpoint) + '.json',
  recordPath = (id: string) => 'app:/data/music-record-' + uuid.parse(id) + '.json',
  requestPath = (source: string, service: string, catalog: string) =>
    'app:/data/music-request-' + syncValueHash([source, service, catalog]) + '.json';
async function json(storage: Storage, path: string) {
  return JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path)));
}
async function write(storage: Storage, path: string, value: unknown) {
  await stateFs(storage).atomicWriteFile(path, new TextEncoder().encode(JSON.stringify(value)));
}
export async function cacheMusicSearch(storage: Storage, endpoint: string, value: unknown) {
  const parsed = musicSearch.parse(value);
  await write(storage, searchPath(endpoint), parsed);
  return parsed;
}
export async function readMusicSearch(storage: Storage, endpoint: string) {
  try {
    return musicSearch.parse(await json(storage, searchPath(endpoint)));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return {query: '', page: 1, hasMore: false, items: []};
    throw e;
  }
}
export async function readMusicIndex(storage: Storage) {
  try {
    return indexSchema.parse(await json(storage, indexPath));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return {assets: []};
    throw e;
  }
}
export async function musicAssets(storage: Storage) {
  try {
    return new Map((await readMusicIndex(storage)).assets.map(a => [a.src, a.duration]));
  } catch {
    return new Map<string, number>();
  }
}
export async function cacheMusicImport(storage: Storage, value: unknown, catalog: string, service: string) {
  const parsed = {...musicImport.parse(value), service};
  if (parsed.credit.id !== catalog) throw new Error('The service returned a different music source.');
  const lock = await gate(storage, 'app:/data/music-assets.lock');
  try {
    const index = await readMusicIndex(storage),
      prior = index.assets.find(a => a.id === parsed.id);
    if (
      prior &&
      (prior.hash !== parsed.audio.hash ||
        prior.src !== parsed.src ||
        Math.abs(prior.duration - parsed.duration) > 3 / 44100)
    )
      throw new Error('This retained music recording changed.');
    if (!prior && index.assets.length >= 500)
      throw new Error('The local music library reached 500 retained recordings. Existing recordings are preserved.');
    await write(storage, recordPath(parsed.id), parsed);
    await write(storage, indexPath, {
      assets: [
        ...index.assets.filter(a => a.id !== parsed.id),
        {id: parsed.id, catalog, service, src: parsed.src, duration: parsed.duration, hash: parsed.audio.hash},
      ],
    });
    return parsed;
  } finally {
    await lock.unlock();
  }
}
export async function readMusicImport(storage: Storage, id: string) {
  const value = musicImport.parse(await json(storage, recordPath(id)));
  if (value.id !== id) throw new Error('This music reference belongs to another recording.');
  return value;
}
export function musicAsset(value: MusicImport): Asset {
  return {
    id: value.id,
    src: value.src,
    duration: value.duration,
    bins: peakBins(value.peaks, value.duration),
    credit: value.credit,
  };
}
export async function readMusicRequest(storage: Storage, source: string, service: string, catalog: string) {
  try {
    const value = musicRequest.parse(await json(storage, requestPath(source, service, catalog)));
    if (value.source !== source || value.service !== service || value.catalog !== catalog)
      throw new Error('This music request belongs to another episode.');
    return value;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    throw e;
  }
}
export async function writeMusicRequest(storage: Storage, value: MusicRequest) {
  await write(storage, requestPath(value.source, value.service, value.catalog), musicRequest.parse(value));
}
