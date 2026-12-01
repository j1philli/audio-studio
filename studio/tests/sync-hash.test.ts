import {test, expect} from 'bun:test';
import {sha256} from '@noble/hashes/sha2.js';
import {stableJSON, stableJSONChunks} from '../stable-json';
import {syncHashAsync, cloudVersionHash} from '../sync-hash';
import {validateCloudSnapshot, validateCloudSnapshotAsync} from '../sync-format';
import {makeProject, openDocument} from '../model';
import {packDocument} from '../document-codec';
import {emptyReview} from '../review';
const hash = (text: string) =>
  Array.from(sha256(new TextEncoder().encode(text)), b => b.toString(16).padStart(2, '0')).join('');
test('bounded canonical hashing preserves escaped Unicode, numeric keys, optional fields and exact wire identities', async () => {
  const value = {
    '10': 'ten',
    '2': 'two',
    '01': 'zero one',
    b: undefined,
    date: new Date('2026-01-01'),
    strings: ['a\\b\n"c', '😀'.repeat(20000), '\ud800'],
    array: [null, undefined, NaN, Infinity],
    a: {z: 3, b: 2},
  };
  expect([...stableJSONChunks(value)].join('')).toBe(stableJSON(value));
  expect(await syncHashAsync(value)).toBe(hash(stableJSON(value)));
  const metadata = {
    episode: crypto.randomUUID(),
    device: crypto.randomUUID(),
    base: null,
    parents: [],
    snapshot: value,
    label: 'Unicode 😀\n comparison',
  };
  expect(await cloudVersionHash(metadata)).toBe(
    hash(
      JSON.stringify([
        metadata.episode,
        metadata.device,
        metadata.base,
        metadata.parents,
        stableJSON(value),
        metadata.label,
      ]),
    ),
  );
});
test('async cloud validation enforces the same media, owner and allocator rules', async () => {
  const episode = crypto.randomUUID(),
    project = {...makeProject(), src: 'episode:' + episode},
    snapshot = {
      format: 1,
      document: packDocument(openDocument(project)),
      review: emptyReview(),
      media: [{src: 'assets/trial.wav', hash: 'a'.repeat(64), duration: project.assets[0].duration, bytes: 100}],
    };
  expect((await validateCloudSnapshotAsync(snapshot, episode)).project).toEqual(
    validateCloudSnapshot(snapshot, episode).project,
  );
  await expect(validateCloudSnapshotAsync({...snapshot, media: []}, episode)).rejects.toThrow('missing audio');
  await expect(validateCloudSnapshotAsync(snapshot, crypto.randomUUID())).rejects.toThrow('another episode');
});
test('a cached immutable branch still rejects changed bytes on disk', async () => {
  const {cacheCloudBranch, readCloudBranch} = await import('../sync-client'),
    files = new Map<string, Uint8Array>(),
    storage = {
      fs: {
        readFile: async (path: string) => files.get(path)!.slice(),
        atomicWriteFile: async (path: string, bytes: Uint8Array) => {
          files.set(path, bytes.slice());
        },
      },
    } as any,
    episode = crypto.randomUUID(),
    p = {...makeProject(), src: 'episode:' + episode},
    metadata = {
      episode,
      device: crypto.randomUUID(),
      base: null,
      parents: [],
      label: 'Verified',
      created: 1,
      snapshot: {
        format: 1,
        document: packDocument(openDocument(p)),
        review: emptyReview(),
        media: [{src: 'assets/trial.wav', hash: 'a'.repeat(64), duration: p.assets[0].duration, bytes: 100}],
      },
    },
    version = await cloudVersionHash(metadata),
    saved = await cacheCloudBranch(storage, {...metadata, version}, version, p.src);
  expect(Object.isFrozen(saved)).toBe(true);
  expect((await readCloudBranch(storage, version, p.src)).version).toBe(version);
  const path = [...files.keys()][0],
    changed = JSON.parse(new TextDecoder().decode(files.get(path)));
  changed.snapshot.document.states[0].header.episode = 'Changed';
  files.set(path, new TextEncoder().encode(JSON.stringify(changed)));
  await expect(readCloudBranch(storage, version, p.src)).rejects.toThrow('immutable identity');
});
test('two immutable branch entries avoid base/comparison thrash and decoded collections cannot be mutated', async () => {
  const {cacheCloudBranch, readCloudBranch, decodeCloudBranch} = await import('../sync-client'),
    files = new Map<string, Uint8Array>(),
    storage = {
      fs: {
        readFile: async (path: string) => files.get(path)!.slice(),
        atomicWriteFile: async (path: string, b: Uint8Array) => {
          files.set(path, b.slice());
        },
      },
    } as any,
    episode = crypto.randomUUID(),
    p = {...makeProject(), src: 'episode:' + episode};
  const input = (label: string) => ({
    episode,
    device: crypto.randomUUID(),
    base: null,
    parents: [],
    label,
    created: 1,
    snapshot: {
      format: 1,
      document: packDocument(openDocument(p)),
      review: emptyReview(),
      media: [{src: 'assets/trial.wav', hash: 'a'.repeat(64), duration: p.assets[0].duration, bytes: 100}],
    },
  });
  const x = input('A'),
    y = input('B'),
    a = await cacheCloudBranch(storage, {...x, version: await cloudVersionHash(x)}, await cloudVersionHash(x), p.src),
    b = await cacheCloudBranch(storage, {...y, version: await cloudVersionHash(y)}, await cloudVersionHash(y), p.src);
  expect(await readCloudBranch(storage, a.version, p.src)).toBe(a);
  expect(await readCloudBranch(storage, b.version, p.src)).toBe(b);
  expect(await readCloudBranch(storage, a.version, p.src)).toBe(a);
  const decoded = await decodeCloudBranch(a);
  expect(() => {
    (decoded.snapshot.review.directions as any).injected = 'wrong';
  }).toThrow();
  expect(() => {
    (decoded.document as any).cursor = 999;
  }).toThrow();
  expect(() => {
    decoded.document.states.push(decoded.document.states[0]);
  }).toThrow();
  const again = await decodeCloudBranch(await readCloudBranch(storage, a.version, p.src));
  expect(again.document.cursor).toBe(0);
  expect(again.snapshot.review.directions).toEqual({});
});
test('review conflicts show heard moments and comments without raw source-reference JSON', async () => {
  const {reviewDescription} = await import('../sync-workbench'),
    note = {
      kind: 'fix',
      at: 5.5,
      end: 7,
      comment: 'Soften this ending.',
      anchor: {
        references: [
          {
            clipId: '1',
            assetId: 'source',
            src: 'app:/data/recording.wav',
            sourceStart: 0,
            sourceEnd: 1,
            speaker: 'Maya',
            text: 'Line',
          },
        ],
      },
    };
  const text = reviewDescription('Review comment', JSON.stringify(note));
  expect(text).toContain('Maya');
  expect(text).toContain('0:05.50');
  expect(text).toContain('Soften this ending.');
  expect(text).not.toContain('assetId');
  expect(text).not.toContain('sourceStart');
});
