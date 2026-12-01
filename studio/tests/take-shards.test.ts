import {afterEach, expect, test} from 'bun:test';
import type {Storage} from '../app.contract.d.ts';
import {
  changeCache,
  parseLegacyIndex,
  readCache,
  takeSource,
  writeTakeCache,
  type TakeCache,
  type TakeEntry,
} from '../takes';
import {peakBins} from '../model';
import {DEMO_SOURCE} from '../demo';
import {withoutDownloadedAssets} from '../retention';

const LEGACY = 'app:/data/takes.json',
  DIR = 'app:/data/takes';
const episode = (n: number) => 'episode:' + String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const shardOf = (n: number) => DIR + '/episode-' + episode(n).slice(8) + '.json';
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

/** An app data directory in memory whose every operation ends the microtask queue's turn, so
 * concurrent callers interleave; `fail` makes one write throw, as a crash would stop it. */
function memory() {
  const files = new Map<string, Uint8Array>(),
    locks = new Map<string, Promise<void>>(),
    reads: string[] = [],
    writes: string[] = [];
  let fail: ((path: string) => boolean) | undefined;
  const tick = () => new Promise<void>(r => setTimeout(r, 0)),
    missing = () => Object.assign(new Error('Missing'), {code: 'ENOENT'});
  const storage = {
    fs: {
      readFile: async (path: string) => {
        await tick();
        reads.push(path);
        const bytes = files.get(path);
        if (!bytes) throw missing();
        return bytes.slice().buffer;
      },
      atomicWriteFile: async (path: string, bytes: Uint8Array) => {
        await tick();
        if (fail?.(path)) throw new Error('Interrupted');
        if (path.startsWith(DIR + '/') && !files.has(DIR)) throw missing();
        writes.push(path);
        files.set(path, bytes.slice());
      },
      mkdir: async (path: string) => {
        files.set(path, new Uint8Array());
      },
      readdir: async (dir: string) => {
        await tick();
        if (!files.has(dir)) throw missing();
        return [...files.keys()].filter(p => p.startsWith(dir + '/')).map(p => p.slice(dir.length + 1));
      },
      rm: async (path: string) => {
        await tick();
        if (!files.delete(path)) throw missing();
      },
      stat: async (path: string) => {
        await tick();
        if (!files.has(path)) throw missing();
        return {size: files.get(path)!.length, isFile: true};
      },
      flock: async (path: string) => {
        const prior = locks.get(path) || Promise.resolve();
        let release!: () => void;
        locks.set(path, new Promise<void>(r => (release = r)));
        await prior;
        return {unlock: async () => release()};
      },
    },
  } as unknown as Storage;
  return {
    files,
    reads,
    writes,
    storage,
    failWhen: (f?: (path: string) => boolean) => (fail = f),
    put: (path: string, value: unknown) => files.set(path, new TextEncoder().encode(JSON.stringify(value))),
  };
}
const take = (id: string, text = 'Line ' + id) => ({
  id,
  text,
  direction: '',
  status: 'succeeded',
  error: '',
  created: 1,
  reserved: 0,
  duration: 1,
  adopted: false,
  sourceStart: 0,
  sourceEnd: 1,
  asset: {id: '1@' + id, src: 'app:/data/' + id + '.wav', duration: 1, bins: []},
});
const entry = (...ids: string[]): TakeEntry => ({audioRevision: 0, total: ids.length, takes: ids.map(id => take(id))});
/** A device's earlier single index: `episodes` episodes of `lines` lines, one take each. */
function legacyIndex(episodes: number, lines: number): TakeCache {
  const entries: TakeCache['entries'] = {};
  for (let e = 1; e <= episodes; e++)
    for (let l = 1; l <= lines; l++) entries[`${episode(e)}:${l}`] = entry(`${e}-${l}`);
  return {nextRequest: 7, entries};
}

let yields = 0;
const real = (globalThis as any).scheduler;
/** Counts the turns the code ends, as the runtime's `scheduler.yield` would end them. */
function countTurns() {
  yields = 0;
  (globalThis as any).scheduler = {yield: async () => void yields++};
}
afterEach(() => {
  (globalThis as any).scheduler = real;
});

test('an entry key belongs to its project source, whatever its line id holds', () => {
  expect(takeSource(`${episode(1)}:12`)).toBe(episode(1));
  expect(takeSource(`${episode(1)}:intro:2`)).toBe(episode(1));
  // The bundled sample's keys predate the per-source files; they belong to the sample's project.
  expect(takeSource('local-demo:maya-1')).toBe(DEMO_SOURCE);
  expect(takeSource('one')).toBe('one');
});

test('the sample’s saved takes migrate to, and are read and changed through, the sample’s project source', async () => {
  const m = memory();
  m.put(LEGACY, {
    nextRequest: 2,
    entries: {'local-demo:maya-1': entry('demo-saved'), [`${episode(1)}:intro:2`]: entry('colon')},
  });
  await changeCache(m.storage, c => void (c.entries['local-demo:maya-2'] = entry('demo-new')), DEMO_SOURCE);
  expect(Object.keys((await readCache(m.storage, DEMO_SOURCE)).entries).sort()).toEqual([
    'local-demo:maya-1',
    'local-demo:maya-2',
  ]);
  await changeCache(m.storage, c => void (c.entries[`${episode(1)}:intro:2`].total = 4), episode(1));
  expect((await readCache(m.storage, episode(1))).entries[`${episode(1)}:intro:2`].total).toBe(4);
  expect([...m.files.keys()].filter(p => p.startsWith(DIR + '/')).sort()).toHaveLength(3);
});

test('a change named for one episode reads and rewrites only that episode’s file', async () => {
  const m = memory();
  for (const n of [1, 2, 3])
    await changeCache(m.storage, c => void (c.entries[`${episode(n)}:1`] = entry('a' + n)), episode(n));
  const other = m.files.get(shardOf(2))!;
  m.reads.length = 0;
  m.writes.length = 0;
  const seen = await changeCache(
    m.storage,
    c => {
      const keys = Object.keys(c.entries);
      c.entries[`${episode(1)}:2`] = entry('b1');
      return keys;
    },
    episode(1),
  );
  expect(seen).toEqual([`${episode(1)}:1`]);
  expect(m.reads.filter(p => p.startsWith(DIR + '/episode-'))).toEqual([shardOf(1)]);
  expect(m.writes).toEqual([shardOf(1)]);
  expect(m.files.get(shardOf(2))).toBe(other);
  expect(Object.keys((await readCache(m.storage, episode(1))).entries).sort()).toEqual([
    `${episode(1)}:1`,
    `${episode(1)}:2`,
  ]);
  expect(Object.keys((await readCache(m.storage, episode(2))).entries)).toEqual([`${episode(2)}:1`]);
  expect(Object.keys((await readCache(m.storage)).entries)).toHaveLength(4);
  // A change that leaves an episode's entries unchanged writes nothing.
  m.writes.length = 0;
  await changeCache(m.storage, c => c.entries[`${episode(3)}:1`], episode(3));
  expect(m.writes).toEqual([]);
});

test('a named change that reaches another episode is refused before anything is written', async () => {
  const m = memory();
  await changeCache(m.storage, c => void (c.entries[`${episode(1)}:1`] = entry('a')), episode(1));
  m.writes.length = 0;
  await expect(
    changeCache(
      m.storage,
      c => {
        c.entries[`${episode(1)}:1`] = entry('changed');
        c.entries[`${episode(2)}:1`] = entry('elsewhere');
      },
      episode(1),
    ),
  ).rejects.toThrow('outside its episode');
  expect(m.writes).toEqual([]);
  expect((await readCache(m.storage, episode(1))).entries[`${episode(1)}:1`].takes[0].id).toBe('a');
});

test('removing an episode’s last entry removes its file; an unnamed change rewrites only what changed', async () => {
  const m = memory();
  for (const n of [1, 2])
    await changeCache(m.storage, c => void (c.entries[`${episode(n)}:1`] = entry('a' + n)), episode(n));
  await changeCache(m.storage, c => void delete c.entries[`${episode(1)}:1`], episode(1));
  expect(m.files.has(shardOf(1))).toBe(false);
  m.writes.length = 0;
  await changeCache(m.storage, c => {
    c.entries[`${episode(2)}:1`].total = 9;
    c.entries[`${episode(4)}:1`] = entry('d');
  });
  expect(m.writes.sort()).toEqual([shardOf(2), shardOf(4)].sort());
  expect(Object.keys((await readCache(m.storage)).entries).sort()).toEqual(
    [`${episode(2)}:1`, `${episode(4)}:1`].sort(),
  );
});

test('the first change migrates the earlier single index into per-episode files without losing an entry', async () => {
  const m = memory(),
    legacy = legacyIndex(3, 4);
  m.put(LEGACY, legacy);
  // Until a writer migrates it, readers read the earlier index, a named one only its episode.
  expect(await readCache(m.storage)).toEqual(legacy);
  expect(Object.keys((await readCache(m.storage, episode(2))).entries)).toEqual(
    [1, 2, 3, 4].map(l => `${episode(2)}:${l}`),
  );
  const key = await changeCache(
    m.storage,
    c => {
      c.entries[`${episode(2)}:1`].pending = {key: 'stamp:' + c.nextRequest, text: 'Again', direction: ''};
      return 'stamp:' + c.nextRequest++;
    },
    episode(2),
  );
  expect(key).toBe('stamp:7');
  expect(m.files.has(LEGACY)).toBe(false);
  expect([...m.files.keys()].filter(p => p.startsWith(DIR + '/')).sort()).toEqual(
    [DIR + '/index.json', shardOf(1), shardOf(2), shardOf(3)].sort(),
  );
  for (const n of [1, 3])
    expect(JSON.parse(decode(m.files.get(shardOf(n))!))).toEqual({
      source: episode(n),
      entries: Object.fromEntries(Object.entries(legacy.entries).filter(([k]) => takeSource(k) === episode(n))),
    });
  const after = await readCache(m.storage);
  expect(after.nextRequest).toBe(8);
  expect(Object.keys(after.entries).sort()).toEqual(Object.keys(legacy.entries).sort());
  expect(after.entries[`${episode(2)}:1`].pending?.key).toBe('stamp:7');
  // Reading an episode's takes after migration reads its file alone.
  m.reads.length = 0;
  const two = await readCache(m.storage, episode(2));
  expect(Object.keys(two.entries)).toHaveLength(4);
  expect(two.entries[`${episode(2)}:3`]).toEqual(legacy.entries[`${episode(2)}:3`]);
  expect(m.reads).toEqual([LEGACY, DIR + '/index.json', shardOf(2)]);
});

test('a migration interrupted part way leaves the earlier index authoritative, and the next change completes it', async () => {
  const m = memory(),
    legacy = legacyIndex(5, 2);
  m.put(LEGACY, legacy);
  let shards = 0;
  m.failWhen(path => path.startsWith(DIR + '/episode-') && ++shards === 3);
  await expect(changeCache(m.storage, c => void (c.entries[`${episode(1)}:1`].total = 99), episode(1))).rejects.toThrow(
    'Interrupted',
  );
  m.failWhen();
  expect(m.files.has(LEGACY)).toBe(true);
  expect(await readCache(m.storage)).toEqual(legacy);
  expect((await readCache(m.storage, episode(4))).entries).toEqual({
    [`${episode(4)}:1`]: legacy.entries[`${episode(4)}:1`],
    [`${episode(4)}:2`]: legacy.entries[`${episode(4)}:2`],
  });
  await changeCache(m.storage, c => void (c.entries[`${episode(1)}:1`].total = 99), episode(1));
  expect(m.files.has(LEGACY)).toBe(false);
  const after = await readCache(m.storage);
  expect(after.entries[`${episode(1)}:1`].total).toBe(99);
  expect({...after.entries, [`${episode(1)}:1`]: legacy.entries[`${episode(1)}:1`]}).toEqual(legacy.entries);
  expect(after.nextRequest).toBe(7);
});

test('a large earlier index is read entry by entry across turns and migrated one episode per turn', async () => {
  const legacy = legacyIndex(300, 30),
    text = JSON.stringify(legacy);
  expect(text.length).toBeGreaterThan(2_000_000);
  countTurns();
  expect(await parseLegacyIndex(text)).toEqual(legacy);
  // At most about one chunk (64 Ki characters) of the index is read per turn.
  expect(yields).toBeGreaterThanOrEqual(Math.floor(text.length / (1 << 16)) - 1);
  // Whitespace, escapes and brackets inside strings do not confuse the scan.
  const awkward: TakeCache = {
    nextRequest: 3,
    entries: {...legacy.entries, [`${episode(301)}:1`]: entry('q"}]{[\\', 'x')},
  };
  awkward.entries[`${episode(301)}:1`].takes[0].text = 'He said "}{][" \\ and left';
  expect(await parseLegacyIndex(JSON.stringify(awkward, null, 2))).toEqual(awkward);
  await expect(parseLegacyIndex(text.slice(0, -3))).rejects.toThrow();

  const m = memory();
  m.put(LEGACY, legacy);
  countTurns();
  await changeCache(m.storage, c => void (c.entries[`${episode(42)}:1`].total = 5), episode(42));
  expect(yields).toBeGreaterThanOrEqual(300);
  expect(m.files.has(LEGACY)).toBe(false);
  expect([...m.files.keys()].filter(p => p.startsWith(DIR + '/episode-'))).toHaveLength(300);
  const after = await readCache(m.storage);
  expect(Object.keys(after.entries)).toHaveLength(9000);
  expect(after.entries[`${episode(300)}:30`]).toEqual(legacy.entries[`${episode(300)}:30`]);
  expect(after.entries[`${episode(42)}:1`].total).toBe(5);
  // Afterwards an episode's change reads and writes one file of the 300.
  m.reads.length = 0;
  m.writes.length = 0;
  await changeCache(m.storage, c => void (c.entries[`${episode(7)}:1`].total = 3), episode(7));
  expect(m.reads.filter(p => p.startsWith(DIR + '/episode-'))).toEqual([shardOf(7)]);
  expect(m.writes).toEqual([shardOf(7)]);
});

test('concurrent changes, including those racing a migration, all land', async () => {
  const m = memory();
  m.put(LEGACY, legacyIndex(2, 1));
  const changes = [];
  for (let i = 0; i < 24; i++) {
    const source = episode((i % 3) + 1);
    changes.push(
      changeCache(
        m.storage,
        c => {
          const key = `${source}:${100 + i}`;
          c.entries[key] = entry('c' + i);
          return c.nextRequest++;
        },
        source,
      ),
    );
    if (i % 4 === 0) changes.push(changeCache(m.storage, c => void (c.entries[`${episode(1)}:1`].total += 1)));
  }
  const requests = (await Promise.all(changes)).filter(r => typeof r === 'number');
  expect(new Set(requests).size).toBe(24);
  const after = await readCache(m.storage);
  expect(after.nextRequest).toBe(7 + 24);
  for (let i = 0; i < 24; i++) expect(after.entries[`${episode((i % 3) + 1)}:${100 + i}`].takes[0].id).toBe('c' + i);
  expect(after.entries[`${episode(1)}:1`].total).toBe(1 + 6);
  expect(after.entries[`${episode(2)}:1`]).toEqual(entry('2-1'));
  expect(m.files.has(LEGACY)).toBe(false);
});

test('waveform geometry still moves to its own file, written only with its episode', async () => {
  const m = memory(),
    asset = {id: '1@w', src: 'app:/data/w.wav', duration: 2, bins: peakBins(Array(480).fill(0.4), 2)};
  await changeCache(
    m.storage,
    c => void (c.entries[`${episode(1)}:1`] = {audioRevision: 0, total: 1, takes: [{...take('w'), asset}]}),
    episode(1),
  );
  const assets = [...m.files.keys()].filter(p => p.startsWith('app:/data/take-asset-'));
  expect(assets).toHaveLength(1);
  expect(decode(m.files.get(shardOf(1))!)).not.toContain('M0.00');
  expect((await readCache(m.storage, episode(1))).entries[`${episode(1)}:1`].takes[0].asset!.bins).toEqual([]);
});

test('one entry holding a long take history is read across turns, not in one', async () => {
  const takes = Array.from({length: 12000}, (_, i) => take('h' + i, 'A long performance history, take ' + i));
  const legacy: TakeCache = {nextRequest: 4, entries: {[`${episode(1)}:1`]: {audioRevision: 3, total: 12000, takes}}},
    text = JSON.stringify(legacy);
  expect(text.length).toBeGreaterThan(3_000_000);
  countTurns();
  expect(await parseLegacyIndex(text)).toEqual(legacy);
  expect(yields).toBeGreaterThanOrEqual(Math.floor(text.length / (1 << 16)) - 1);
});

test('cleanup rewrites only the episodes whose downloads it removed', async () => {
  const m = memory();
  for (const n of [1, 2, 3])
    await changeCache(m.storage, c => void (c.entries[`${episode(n)}:1`] = entry(`p${n}a`, `p${n}b`)), episode(n));
  const cache = await readCache(m.storage),
    untouched = [shardOf(1), shardOf(3)].map(f => m.files.get(f));
  m.writes.length = 0;
  await writeTakeCache(m.storage, withoutDownloadedAssets(cache, new Set(['app:/data/p2b.wav'])), cache);
  expect(m.writes).toEqual([shardOf(2)]);
  expect([shardOf(1), shardOf(3)].map(f => m.files.get(f))).toEqual(untouched);
  const two = (await readCache(m.storage, episode(2))).entries[`${episode(2)}:1`].takes;
  expect(two.map(t => !!t.asset)).toEqual([true, false]);
  // Nothing removed: nothing written.
  m.writes.length = 0;
  const now = await readCache(m.storage);
  await writeTakeCache(m.storage, withoutDownloadedAssets(now, new Set()), now);
  expect(m.writes).toEqual([]);
  // A cache still read from the earlier single index is written whole, which retires that index.
  const legacy = memory();
  legacy.put(LEGACY, legacyIndex(3, 1));
  const old = await readCache(legacy.storage);
  await writeTakeCache(legacy.storage, withoutDownloadedAssets(old, new Set(['app:/data/2-1.wav'])), old);
  expect(legacy.files.has(LEGACY)).toBe(false);
  expect(Object.keys((await readCache(legacy.storage)).entries)).toHaveLength(3);
  expect((await readCache(legacy.storage, episode(2))).entries[`${episode(2)}:1`].takes[0].asset).toBeUndefined();
});
