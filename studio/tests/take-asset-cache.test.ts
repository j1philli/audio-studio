import {test, expect} from 'bun:test';
import {writeTakeCache, readCache, hydrateTakeAsset} from '../takes';
import type {Storage} from '../app.contract.d.ts';
import {peakBins} from '../model';
test('take metadata keeps waveform geometry in independent bounded files and hydrates only the requested asset', async () => {
  const files = new Map<string, Uint8Array>(),
    reads: string[] = [],
    storage = {
      fs: {
        readFile: async (path: string) => {
          reads.push(path);
          const bytes = files.get(path);
          if (!bytes) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return bytes.slice().buffer;
        },
        atomicWriteFile: async (path: string, bytes: Uint8Array) => {
          files.set(path, bytes.slice());
        },
        readdir: async (dir: string) =>
          [...files.keys()].filter(p => p.startsWith(dir + '/')).map(p => p.slice(dir.length + 1)),
        rm: async (path: string) => {
          if (!files.delete(path)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        },
      },
    } as unknown as Storage,
    asset = {
      id: '1@take',
      src: 'app:/data/11111111-1111-4111-8111-111111111111.wav',
      duration: 10,
      bins: peakBins(Array(480).fill(0.3), 10),
    },
    take = {
      id: 'take',
      text: 'A retained performance',
      direction: '',
      status: 'succeeded',
      error: '',
      created: 1,
      reserved: 0,
      duration: 10,
      adopted: false,
      sourceStart: 0,
      sourceEnd: 10,
      asset,
    };
  await writeTakeCache(storage, {nextRequest: 1, entries: {one: {audioRevision: 0, total: 1, takes: [take]}}});
  const cached = await readCache(storage);
  expect(cached.entries.one.takes[0].asset!.bins).toEqual([]);
  const index = [...files.keys()].filter(p => p.startsWith('app:/data/takes/'));
  expect(index).toEqual([
    'app:/data/takes/index.json',
    expect.stringMatching(/^app:\/data\/takes\/s-[a-f0-9]{64}\.json$/),
  ]);
  expect(new TextDecoder().decode(files.get(index[1]))).not.toContain('M0.00');
  expect(files.size).toBe(3);
  reads.length = 0;
  expect(await hydrateTakeAsset(storage, cached.entries.one.takes[0].asset!)).toEqual(asset);
  expect(reads).toHaveLength(1);
});
