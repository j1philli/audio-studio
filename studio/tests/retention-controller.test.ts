import {test, expect} from 'bun:test';
import {answer} from '../app';
import type {Storage, Store} from '../app.contract.d.ts';
import {makeProject, openDocument} from '../model';
import {packDocument} from '../document-codec';
import {replaceReview} from '../review-store';
import {emptyReview} from '../review';
test('cleanup removes only the proposed unused copy and refuses malformed reference metadata before deleting anything', async () => {
  const files = new Map<string, Uint8Array>(),
    modified = new Map<string, number>(),
    removed: string[] = [],
    put = (p: string, v: unknown) => {
      files.set(p, new TextEncoder().encode(JSON.stringify(v)));
      modified.set(p, 0);
    },
    path = (n: number) => 'app:/data/00000000-0000-4000-8000-' + String(n).padStart(12, '0') + '.wav';
  put('app:/data/project.json', packDocument(openDocument(makeProject())));
  put('app:/data/retained-heard.json', {reference: path(2)});
  put('app:/data/takes.json', {
    nextRequest: 1,
    entries: {
      one: {
        audioRevision: 0,
        total: 6,
        takes: [1, 2, 3, 4, 5, 6].map(n => ({
          id: String(n),
          text: 'Take ' + n,
          direction: '',
          status: 'succeeded',
          error: '',
          created: n,
          reserved: 0,
          duration: 1,
          adopted: false,
          original: n === 1,
          sourceStart: 0,
          sourceEnd: 1,
          asset: {id: String(n), src: path(n), duration: 1, bins: []},
        })),
      },
    },
  });
  for (let n = 1; n <= 6; n++) {
    files.set(path(n), new Uint8Array(100));
    modified.set(path(n), 0);
  }
  const read = async (p: string) => {
      const b = files.get(p);
      if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
      return b.slice().buffer;
    },
    stat = async (p: string) => {
      if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
      return {
        size: files.get(p)!.length,
        modifiedMs: modified.get(p) || 0,
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
      };
    },
    storage = {
      fs: {
        readFile: read,
        stat,
        lstat: stat,
        readdir: async (dir: string) => [
          ...new Set(
            [...files.keys()].filter(p => p.startsWith(dir + '/')).map(p => p.slice(dir.length + 1).split('/')[0]),
          ),
        ],
        mkdir: async () => {},
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b.slice());
          modified.set(p, 1);
        },
        flock: async () => ({unlock: async () => {}}),
        rm: async (p: string) => {
          if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          files.delete(p);
          removed.push(p);
        },
      },
    } as unknown as Storage,
    store = {get: () => null, set: () => {}} as unknown as Store,
    before = files.get('app:/data/project.json')!.slice(),
    status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
  expect(status.ok).toBe(true);
  expect(status.count).toBe(1);
  expect((await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage)).removed).toBe(1);
  // Its rewrite of the take index also retires the earlier single index into per-source files.
  expect(removed).toEqual([path(3), 'app:/data/takes.json']);
  expect([...files.keys()].filter(p => p.startsWith('app:/data/takes/'))).toHaveLength(2);
  expect(files.get('app:/data/project.json')).toEqual(before);
  files.set('app:/data/broken-reference.json', new TextEncoder().encode('{broken'));
  const result = await answer('pruneTakeDownloads', [1, 172800000, ''], store, storage);
  expect(result.ok).toBe(false);
  expect(removed).toEqual([path(3), 'app:/data/takes.json']);
});

function setup() {
  const files = new Map<string, Uint8Array>(),
    modified = new Map<string, number>(),
    removed: string[] = [],
    put = (p: string, v: unknown) => {
      files.set(p, new TextEncoder().encode(JSON.stringify(v)));
      modified.set(p, 0);
    },
    path = (n: number) => 'app:/data/00000000-0000-4000-8000-' + String(n).padStart(12, '0') + '.wav';
  put('app:/data/project.json', packDocument(openDocument(makeProject())));
  put('app:/data/retained-heard.json', {reference: path(2)});
  put('app:/data/takes.json', {
    nextRequest: 1,
    entries: {
      one: {
        audioRevision: 0,
        total: 6,
        takes: [1, 2, 3, 4, 5, 6].map(n => ({
          id: String(n),
          text: 'Take ' + n,
          direction: '',
          status: 'succeeded',
          error: '',
          created: n,
          reserved: 0,
          duration: 1,
          adopted: false,
          original: n === 1,
          sourceStart: 0,
          sourceEnd: 1,
          asset: {id: String(n), src: path(n), duration: 1, bins: []},
        })),
      },
    },
  });
  for (let n = 1; n <= 6; n++) {
    files.set(path(n), new Uint8Array(100));
    modified.set(path(n), 0);
  }
  const read = async (p: string) => {
      const b = files.get(p);
      if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
      return b.slice().buffer;
    },
    stat = async (p: string) => {
      if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
      return {
        size: files.get(p)!.length,
        modifiedMs: modified.get(p) || 0,
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
      };
    },
    storage = {
      fs: {
        readFile: read,
        stat,
        lstat: stat,
        readdir: async (dir: string) => [
          ...new Set(
            [...files.keys()].filter(p => p.startsWith(dir + '/')).map(p => p.slice(dir.length + 1).split('/')[0]),
          ),
        ],
        mkdir: async () => {},
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b.slice());
          modified.set(p, 1);
        },
        flock: async () => ({unlock: async () => {}}),
        rm: async (p: string) => {
          if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          files.delete(p);
          removed.push(p);
        },
      },
    } as unknown as Storage,
    store = {get: () => null, set: () => {}} as unknown as Store;
  return {files, removed, path, storage, store};
}
test('a recording named only in the app database (a note’s heard audio) is never cleaned up', async () => {
  const {removed, path, storage, store} = setup();
  await replaceReview(storage, makeProject().src, {
    ...emptyReview(),
    markers: [
      {
        id: '1',
        at: 0,
        end: 1,
        kind: 'fix',
        comment: 'Heard on take 3',
        anchor: {
          revision: 0,
          references: [
            {
              clipId: '1',
              assetId: '3',
              src: path(3),
              sourceStart: 0,
              sourceEnd: 1,
              speaker: 'Maya',
              text: '',
              jobId: '',
            },
          ],
        },
      },
    ],
  });
  const status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
  expect(status.ok).toBe(true);
  expect(status.count).toBe(0);
  await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage);
  expect(removed.filter(p => p.endsWith('.wav'))).toEqual([]);
});

// The phone on Dec 10: 84 reference files, none over 8 MB, 78.6 MB in all, refused by a 64 MB total limit.
test('reference files totalling over 64 MB are all read, and a take named only in the last one stays', async () => {
  const {files, removed, path, storage, store} = setup(),
    pad = 'x'.repeat(7.5 * 1024 * 1024);
  for (let n = 0; n < 9; n++)
    files.set(
      `app:/data/sync-branch-${String(n).repeat(64)}.json`,
      new TextEncoder().encode(JSON.stringify({pad, reference: n === 8 ? path(3) : ''})),
    );
  const status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
  expect(status.error).toBe('');
  expect(status.ok).toBe(true);
  expect(status.count).toBe(0);
  expect((await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage)).ok).toBe(true);
  expect(removed.filter(p => p.endsWith('.wav'))).toEqual([]);
});

test('one reference file over 8 MB still stops cleanup, naming the file and the limit', async () => {
  const {files, removed, storage, store} = setup();
  files.set('app:/data/session-big.json', new TextEncoder().encode(JSON.stringify({pad: 'x'.repeat(9 * 1048576)})));
  const status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
  expect(status.ok).toBe(false);
  expect(status.error).toContain('session-big.json');
  expect(status.error).toContain('over the 8 MB');
  const result = await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage);
  expect(result.ok).toBe(false);
  expect(removed).toEqual([]);
});

test('more than 2,048 reference files still stops cleanup, saying how many', async () => {
  const {files, removed, storage, store} = setup();
  for (let n = 0; n < 2048; n++) files.set(`app:/data/note-${n}.json`, new TextEncoder().encode('{}'));
  const status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
  expect(status.ok).toBe(false);
  expect(status.error).toContain('2050 saved reference files');
  expect(status.error).toContain('more than the 2048');
  expect((await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage)).ok).toBe(false);
  expect(removed).toEqual([]);
});
