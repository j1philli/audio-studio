import {auditionWaves} from './audition-wave';
import type {Storage} from './app.contract.d.ts';
import type {Asset, Project} from './model';
import {peakBins} from './model';
import fixture from './fixture.json';
import alternate from './take-fixture.json';
import {sha256Hex} from './hash';
import {DEMO_SOURCE, isDemoSource} from './demo';
import {lineLabel, scriptJobOf, scriptLineOf} from './line-label';
import {nextTurn} from './turns';
import {gate} from './gates';
export type Candidate = {
  original?: boolean;
  requestKey?: string;
  id: string;
  text: string;
  direction: string;
  status: string;
  error: string;
  created: number;
  reserved: number;
  duration: number;
  adopted: boolean;
  sourceStart: number;
  sourceEnd: number;
  asset?: Asset;
};
export type TakeEntry = {
  provider?: 'fish' | 'openai' | 'xai';
  personality?: string;
  /** Round 6: how the line's model takes a direction (`instructions` or `inline`); absent from older services. */
  directionMode?: 'instructions' | 'inline';
  audioRevision: number;
  total: number;
  /** Fish credits left for this line's retakes; null under No limit (no show limit either). */
  remaining?: number | null;
  takes: Candidate[];
  pending?: {key: string; text: string; direction: string; options?: Record<string, unknown>};
};
export type TakeCache = {nextRequest: number; entries: Record<string, TakeEntry>};
export type TakeContext = {
  key: string;
  episodeId: string;
  lineId: string;
  clipId: string;
  demo: boolean;
  currentId: string;
  original: Candidate;
};
// The take index is one file per source (`app:/data/takes/episode-<uuid>.json`, or `s-<sha256>.json`
// for any other source), holding `{source, entries}`, plus `index.json` for `nextRequest`. An answer
// that names its source reads and rewrites only that file, so the cost of opening an episode does
// not grow with every episode this device has opened. `takes.json` is the earlier single index:
// the first writer migrates it (see `migrateLegacy`), and until then readers read it.
const LEGACY = 'app:/data/takes.json',
  DIR = 'app:/data/takes',
  INDEX = DIR + '/index.json',
  LOCK = 'app:/data/takes.lock',
  SHARD = /^(?:episode-[a-f0-9-]{36}|s-[a-f0-9]{64})\.json$/;
/** The source an entry key belongs to. An episode's key is `episode:<uuid>:<line id>`, and a line
 * id may hold a colon; the bundled sample's is `local-demo:<line>`, kept as earlier builds saved it,
 * and its source is the sample's project source; any other key is its source up to its last colon. */
export function takeSource(key: string) {
  if (key.startsWith('local-demo:')) return DEMO_SOURCE;
  const episode = /^episode:[^:]*(?=:)/.exec(key);
  if (episode) return episode[0];
  const colon = key.lastIndexOf(':');
  return colon > 0 ? key.slice(0, colon) : key;
}
const shardFile = (source: string) =>
  DIR +
  '/' +
  (/^episode:[a-f0-9-]{36}$/.test(source) ? 'episode-' + source.slice(8) : 's-' + sha256Hex(source)) +
  '.json';
const encode = (text: string) => new TextEncoder().encode(text);
async function readText(storage: Storage, path: string): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await storage.fs.readFile(path));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return undefined;
    throw e;
  }
}
/** Writes a file under `DIR`, making the directory when a write finds it missing. */
async function writeShardFile(storage: Storage, path: string, text: string) {
  try {
    await storage.fs.atomicWriteFile(path, encode(text));
  } catch (e) {
    if ((e as {code?: string}).code !== 'ENOENT') throw e;
    await storage.fs.mkdir(DIR);
    await storage.fs.atomicWriteFile(path, encode(text));
  }
}
async function exists(storage: Storage, path: string) {
  try {
    await storage.fs.stat(path);
    return true;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return false;
    throw e;
  }
}
async function removeIfPresent(storage: Storage, path: string) {
  try {
    await storage.fs.rm(path);
  } catch (e) {
    if ((e as {code?: string}).code !== 'ENOENT') throw e;
  }
}
async function shardNames(storage: Storage) {
  try {
    return (await storage.fs.readdir(DIR)).filter(n => SHARD.test(n)).sort();
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return [];
    throw e;
  }
}
async function readNextRequest(storage: Storage) {
  const text = await readText(storage, INDEX);
  if (text === undefined) return 1;
  const next = JSON.parse(text).nextRequest;
  if (!Number.isSafeInteger(next) || next < 1) throw new Error('The take index is damaged.');
  return next;
}
function parseShard(text: string): Record<string, TakeEntry> {
  const entries = JSON.parse(text).entries;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('The take index is damaged.');
  return entries;
}
/** Entries by shard file, each with its source; the turn ends after each 1,024 entries. */
async function shardsOf(entries: TakeCache['entries']) {
  const shards = new Map<string, {source: string; entries: TakeCache['entries']}>(),
    files = new Map<string, string>();
  let count = 0;
  for (const key of Object.keys(entries)) {
    const source = takeSource(key);
    let file = files.get(source);
    if (file === undefined) files.set(source, (file = shardFile(source)));
    let shard = shards.get(file);
    if (!shard) shards.set(file, (shard = {source, entries: {}}));
    shard.entries[key] = entries[key];
    if (++count % 1024 === 0) await nextTurn();
  }
  return shards;
}

// The earlier single index can be larger than one turn may parse, so past one chunk it is read
// value by value: a value whose extent a scan finds within what is left of the turn's chunk is
// read whole by `JSON.parse`, a longer object or array is read member by member in the same way,
// and the turn ends after each chunk of text. Only one string longer than a chunk exceeds it.
const CHUNK = 1 << 16;
const damaged = () => new SyntaxError('The take index is damaged.');
const space = (c: number) => c === 32 || c === 10 || c === 13 || c === 9;
function skipSpace(t: string, i: number) {
  while (i < t.length && space(t.charCodeAt(i))) i++;
  return i;
}
function skipString(t: string, i: number) {
  if (t.charCodeAt(i) !== 34) throw damaged();
  for (i++; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c === 92) i++;
    else if (c === 34) return i + 1;
  }
  throw damaged();
}
/** Where the object or array at `i` ends, or -1 when it does not end before `stop`. */
function compositeEnd(t: string, i: number, stop: number) {
  let depth = 0;
  for (; i < t.length && i < stop; i++) {
    const c = t.charCodeAt(i);
    if (c === 34) i = skipString(t, i) - 1;
    else if (c === 123 || c === 91) depth++;
    else if ((c === 125 || c === 93) && --depth === 0) return i + 1;
  }
  if (i >= t.length) throw damaged();
  return -1;
}
function primitiveEnd(t: string, i: number) {
  while (i < t.length) {
    const c = t.charCodeAt(i);
    if (c === 44 || c === 125 || c === 93 || c === 58 || space(c)) break;
    i++;
  }
  return i;
}
class ChunkedReader {
  private mark = 0;
  constructor(private readonly t: string) {}
  async value(i: number): Promise<[unknown, number]> {
    const t = this.t,
      c = t.charCodeAt(i);
    let end: number;
    if (c === 123 || c === 91) {
      end = compositeEnd(t, i, this.mark + CHUNK);
      if (end < 0) return this.members(i, c === 91);
    } else end = c === 34 ? skipString(t, i) : primitiveEnd(t, i);
    if (end === i) throw damaged();
    const value = JSON.parse(t.slice(i, end));
    if (end - this.mark >= CHUNK) {
      this.mark = end;
      await nextTurn();
    }
    return [value, end];
  }
  private async members(i: number, array: boolean): Promise<[unknown, number]> {
    const t = this.t,
      close = array ? 93 : 125,
      list: unknown[] = [],
      object: Record<string, unknown> = {};
    i = skipSpace(t, i + 1);
    if (t.charCodeAt(i) === close) return [array ? list : object, i + 1];
    for (;;) {
      let key = '';
      if (!array) {
        const keyEnd = skipString(t, i);
        key = JSON.parse(t.slice(i, keyEnd));
        i = skipSpace(t, keyEnd);
        if (t.charCodeAt(i) !== 58) throw damaged();
        i = skipSpace(t, i + 1);
      }
      const [value, end] = await this.value(i);
      if (array) list.push(value);
      else object[key] = value;
      i = skipSpace(t, end);
      const c = t.charCodeAt(i);
      if (c === close) return [array ? list : object, i + 1];
      if (c !== 44) throw damaged();
      i = skipSpace(t, i + 1);
    }
  }
}
export async function parseLegacyIndex(text: string): Promise<TakeCache> {
  if (text.length <= CHUNK) return JSON.parse(text);
  const [value, end] = await new ChunkedReader(text).value(skipSpace(text, 0));
  if (skipSpace(text, end) !== text.length) throw damaged();
  return value as TakeCache;
}
export function contextFor(project: Project, id: string): TakeContext {
  const clip = project.segments.find(s => s.id === id),
    asset = project.assets.find(a => a.id === clip?.assetId);
  if (!clip || !asset) throw new Error('Select a clip to compare takes.');
  if (isDemoSource(project.src) && id === '1') {
    const original = {
      id: 'demo-original',
      text: fixture.segments[0].text,
      direction: '',
      status: 'succeeded',
      error: '',
      created: 0,
      reserved: 0,
      duration: fixture.segments[0].end - fixture.segments[0].start,
      adopted: false,
      sourceStart: fixture.segments[0].start,
      sourceEnd: fixture.segments[0].end,
      asset: {
        id: 'demo@original',
        src: DEMO_SOURCE,
        duration: fixture.duration,
        bins: project.assets.find(a => isDemoSource(a.src))!.bins,
      },
    };
    return {
      key: 'local-demo:maya-1',
      episodeId: '',
      lineId: 'demo-1',
      clipId: id,
      demo: true,
      currentId: asset.src === 'assets/maya-alternate.wav' ? 'demo-alternate' : 'demo-original',
      original,
    };
  }
  const lineId = scriptLineOf(project, asset);
  if (!lineId) throw new Error('Retakes need a generated episode.');
  const currentId =
    scriptJobOf(asset) ||
    asset.src
      .split('/')
      .at(-1)!
      .replace(/\.wav$/, '');
  return {
    key: `${project.src}:${lineId}`,
    episodeId: project.src.slice(8),
    lineId,
    clipId: id,
    demo: false,
    currentId,
    original: {
      id: currentId,
      text: clip.text,
      direction: '',
      status: 'succeeded',
      error: '',
      created: 0,
      reserved: 0,
      duration: asset.duration,
      adopted: false,
      sourceStart: 0,
      sourceEnd: asset.duration,
      asset,
    },
  };
}
export function entryFor(context: TakeContext, cache: TakeCache): TakeEntry {
  if (context.demo)
    return {
      audioRevision: -1,
      total: 2,
      takes: [
        {
          id: 'demo-alternate',
          text: alternate.text,
          direction: 'Faster local system-voice performance',
          status: 'succeeded',
          error: '',
          created: 1,
          reserved: 0,
          duration: alternate.duration,
          adopted: false,
          sourceStart: 0,
          sourceEnd: alternate.duration,
          asset: {
            id: 'demo@alternate',
            src: 'assets/maya-alternate.wav',
            duration: alternate.duration,
            bins: peakBins(alternate.peaks, alternate.duration),
          },
        },
        context.original,
      ],
    };
  const entry = cache.entries[context.key];
  return entry
    ? {
        ...entry,
        takes: entry.takes.some(t => t.id === context.currentId) ? entry.takes : [...entry.takes, context.original],
      }
    : {audioRevision: -1, total: 1, takes: [context.original]};
}
const assetFile = (asset: Asset) =>
  'app:/data/take-asset-' + sha256Hex(JSON.stringify([asset.id, asset.src, asset.duration])) + '.json';
export async function hydrateTakeAsset(storage: Storage, asset: Asset): Promise<Asset> {
  if (asset.bins.length) return asset;
  try {
    const bytes = await storage.fs.readFile(assetFile(asset));
    if (bytes.byteLength > 1048576) throw new Error('Waveform cache exceeds its bound.');
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (
      value.id !== asset.id ||
      value.src !== asset.src ||
      value.duration !== asset.duration ||
      !Array.isArray(value.bins) ||
      value.bins.length > 64 ||
      value.bins.some(
        (b: any) =>
          !Number.isFinite(b.id) ||
          !Number.isFinite(b.start) ||
          !Number.isFinite(b.end) ||
          b.start < 0 ||
          b.end < b.start ||
          b.end > asset.duration + 0.001 ||
          typeof b.path !== 'string' ||
          b.path.length > 40000,
      )
    )
      throw new Error('The saved take waveform does not match its recording.');
    return value;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return asset;
    throw e;
  }
}
/** One shard's file text, with each take's waveform geometry moved to its own bounded file. */
async function shardText(storage: Storage, source: string, shard: TakeCache['entries']) {
  const entries: TakeCache['entries'] = {};
  for (const [key, entry] of Object.entries(shard)) {
    const takes: Candidate[] = [];
    for (const take of entry.takes) {
      let asset = take.asset;
      if (asset?.bins.length) {
        await storage.fs.atomicWriteFile(assetFile(asset), encode(JSON.stringify(asset)));
        asset = {...asset, bins: []};
      }
      takes.push({...take, ...(asset ? {asset} : {})});
    }
    entries[key] = {...entry, takes};
  }
  return JSON.stringify({source, entries});
}
/**
 * Replaces the take index with `cache`, under the take lock the caller holds. Given the `previous`
 * cache it was derived from, with every unchanged entry the same object, only the sources whose
 * entries changed are rewritten; otherwise every source's file is, and a source it lacks has none.
 */
export async function writeTakeCache(storage: Storage, cache: TakeCache, previous?: TakeCache) {
  if (previous && !(await exists(storage, LEGACY))) {
    const next = await shardsOf(cache.entries),
      before = await shardsOf(previous.entries);
    if (cache.nextRequest !== previous.nextRequest)
      await writeShardFile(storage, INDEX, JSON.stringify({nextRequest: cache.nextRequest}));
    for (const [file, shard] of next) {
      const old = before.get(file)?.entries,
        keys = Object.keys(shard.entries);
      if (!old || keys.length !== Object.keys(old).length || keys.some(k => old[k] !== shard.entries[k]))
        await writeShardFile(storage, file, await shardText(storage, shard.source, shard.entries));
      await nextTurn();
    }
    for (const file of before.keys()) if (!next.has(file)) await removeIfPresent(storage, file);
    return;
  }
  await writeShards(storage, cache);
  const kept = await shardsOf(cache.entries);
  for (const name of await shardNames(storage))
    if (!kept.has(DIR + '/' + name)) await removeIfPresent(storage, DIR + '/' + name);
  await removeIfPresent(storage, LEGACY);
}
/** Writes `nextRequest` and each source's file in `cache`, one source per turn. */
async function writeShards(storage: Storage, cache: TakeCache) {
  await writeShardFile(storage, INDEX, JSON.stringify({nextRequest: cache.nextRequest}));
  for (const [file, shard] of await shardsOf(cache.entries)) {
    await writeShardFile(storage, file, await shardText(storage, shard.source, shard.entries));
    await nextTurn();
  }
}
/** Moves the earlier single index into per-source files, under the take lock. Each file is
 * replaced whole, and `takes.json` goes only once all are written, so an interrupted migration
 * starts again from it; until it goes, every reader reads it, and no writer writes a source file
 * without first finishing this. */
async function migrateLegacy(storage: Storage) {
  const text = await readText(storage, LEGACY);
  if (text === undefined) return;
  const legacy = await parseLegacyIndex(text),
    next = Number.isSafeInteger(legacy.nextRequest) && legacy.nextRequest > 0 ? legacy.nextRequest : 1;
  await writeShards(storage, {...legacy, nextRequest: Math.max(next, await readNextRequest(storage))});
  await storage.fs.rm(LEGACY);
}
export async function hydratePanelCache(
  storage: Storage,
  project: Project,
  id: string,
  limit: number,
  cache: TakeCache,
) {
  const context = contextFor(project, id);
  if (context.demo) return cache;
  const entry = entryFor(context, cache),
    chosen = new Set(
      (limit ? entry.takes.filter(t => t.id !== context.currentId).slice(0, limit) : entry.takes).map(t => t.id),
    );
  chosen.add(context.currentId);
  const takes = await Promise.all(
    entry.takes.map(async take =>
      chosen.has(take.id) && take.asset ? {...take, asset: await hydrateTakeAsset(storage, take.asset)} : take,
    ),
  );
  return {...cache, entries: {...cache.entries, [context.key]: {...entry, takes}}};
}
/** The take index: only `source`'s entries when it is named, else every source's, one per turn. */
export async function readCache(storage: Storage, source?: string): Promise<TakeCache> {
  const legacy = await readText(storage, LEGACY);
  if (legacy !== undefined) {
    const cache = await parseLegacyIndex(legacy);
    if (source === undefined) return cache;
    return {
      nextRequest: cache.nextRequest,
      entries: (await shardsOf(cache.entries)).get(shardFile(source))?.entries ?? {},
    };
  }
  const cache: TakeCache = {nextRequest: await readNextRequest(storage), entries: {}};
  if (source !== undefined) {
    const text = await readText(storage, shardFile(source));
    if (text !== undefined) Object.assign(cache.entries, parseShard(text));
    return cache;
  }
  for (const name of await shardNames(storage)) {
    const text = await readText(storage, DIR + '/' + name);
    if (text !== undefined) Object.assign(cache.entries, parseShard(text));
    await nextTurn();
  }
  return cache;
}
/**
 * Changes the take index under its lock. Naming `source` (`episode:<uuid>`, as a project's `src`)
 * gives `change` only that source's entries and rewrites only its file; a change that then holds an
 * entry of another source is refused before anything is written. Without it `change` sees every
 * source, and only the files whose text changed are rewritten.
 */
export async function changeCache<T>(storage: Storage, change: (cache: TakeCache) => T, source?: string): Promise<T> {
  const lock = await gate(storage, LOCK);
  try {
    await migrateLegacy(storage);
    const nextRequest = await readNextRequest(storage),
      cache: TakeCache = {nextRequest, entries: {}},
      before = new Map<string, string>();
    const files = source === undefined ? (await shardNames(storage)).map(n => DIR + '/' + n) : [shardFile(source)];
    for (const file of files) {
      const text = await readText(storage, file);
      if (text === undefined) continue;
      before.set(file, text);
      Object.assign(cache.entries, parseShard(text));
      if (source === undefined) await nextTurn();
    }
    const result = change(cache),
      shards = await shardsOf(cache.entries);
    if (source !== undefined)
      for (const shard of shards.values())
        if (shard.source !== source) throw new Error('A take change reached outside its episode. Nothing was saved.');
    if (cache.nextRequest !== nextRequest)
      await writeShardFile(storage, INDEX, JSON.stringify({nextRequest: cache.nextRequest}));
    for (const [file, shard] of shards) {
      const text = await shardText(storage, shard.source, shard.entries);
      if (text !== before.get(file)) await writeShardFile(storage, file, text);
      if (source === undefined) await nextTurn();
    }
    for (const file of before.keys()) if (!shards.has(file)) await removeIfPresent(storage, file);
    return result;
  } finally {
    await lock.unlock();
  }
}
export function panelFor(project: Project, id: string, limit: number, cache: TakeCache, direction: string) {
  const context = contextFor(project, id),
    entry = entryFor(context, cache);
  const recent = limit ? entry.takes.filter(t => t.id !== context.currentId).slice(0, limit) : entry.takes;
  const current = entry.takes.find(t => t.id === context.currentId);
  const takes = current ? [current, ...recent.filter(t => t.id !== current.id)] : recent;
  const waveSpan = Math.max(0.001, ...takes.map(t => t.duration));
  return {
    ok: true,
    error: '',
    uncertain: entry.takes.some(t => t.status === 'needs_review'),
    waveSpan,
    provider: entry.provider ?? 'fish',
    personality: entry.personality || '',
    directionMode: entry.directionMode ?? '',
    episodeId: context.episodeId,
    lineId: context.lineId,
    lineLabel: context.demo ? '' : lineLabel(context.lineId, context.lineId),
    demo: context.demo,
    currentId: context.currentId,
    audioRevision: entry.audioRevision,
    total: entry.total,
    text: project.segments.find(s => s.id === id)!.text,
    direction,
    directionReference: direction,
    takes: takes.map(t => ({
      path: t.asset
        ? auditionWaves(
            {
              duration: waveSpan,
              clips: [
                {id: t.id, src: t.asset.src, start: 0, sourceStart: t.sourceStart, sourceEnd: t.sourceEnd, gain: 1},
              ],
            },
            new Map([[t.asset.src, t.asset]]),
          )[0].path
        : '',
      id: t.id,
      text: t.text,
      direction: t.direction,
      status: t.status,
      error: t.error,
      duration: t.duration,
      reserved: t.reserved,
      cloudChoice: t.adopted,
      current: t.id === context.currentId,
      cached: !!t.asset,
    })),
  };
}
export function mergeRemote(context: TakeContext, remote: any, cache: TakeCache) {
  if (remote.episodeId !== context.episodeId || remote.lineId !== context.lineId || !Array.isArray(remote.takes))
    throw new Error('The take list does not match this episode line.');
  const existing = entryFor(context, cache);
  if (remote.provider && !['fish', 'openai', 'xai'].includes(remote.provider))
    throw new Error('Unknown take provider.');
  const mode = remote.directions?.mode;
  cache.entries[context.key] = {
    provider: remote.provider ?? 'fish',
    personality: remote.personality || '',
    ...(mode === 'instructions' || mode === 'inline' ? {directionMode: mode} : {}),
    audioRevision: remote.audioRevision,
    total: remote.total,
    pending: remote.takes.some((t: any) => t.requestKey === existing.pending?.key) ? undefined : existing.pending,
    takes: remote.takes.map((take: any) => {
      if (!/^[a-f0-9-]{36}$/.test(take.id)) throw new Error('Invalid take identity.');
      const prior = existing.takes.find(t => t.id === take.id);
      return {...take, sourceStart: 0, sourceEnd: take.duration, asset: prior?.asset};
    }),
  };
}

export async function removeTakeWaveforms(storage: Storage, cache: TakeCache, removed: Set<string>) {
  const files = new Set(
    Object.values(cache.entries).flatMap(e =>
      e.takes.filter(t => t.asset && removed.has(t.asset.src)).map(t => assetFile(t.asset!)),
    ),
  );
  for (const path of files) await storage.fs.rm(path).catch(() => {});
}
