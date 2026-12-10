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

test('a reference file over 8 MB is scanned in steps and its take stays; one over what storage can read stops cleanup', async () => {
  const {files, removed, path, storage, store} = setup(),
    turns = {count: 0},
    previous = (globalThis as any).scheduler;
  files.set(
    'app:/data/session-big.json',
    new TextEncoder().encode(JSON.stringify({pad: 'x'.repeat(11 * 1048576), heard: {[path(3)]: true}})),
  );
  (globalThis as any).scheduler = {yield: async () => void turns.count++};
  try {
    const status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
    expect(status.error).toBe('');
    expect(status.ok).toBe(true);
    // path(3) is named only as a key at the end of the 11 MB file.
    expect(status.count).toBe(0);
    // 11 MB in 64 KB steps: the scan ended its turn about 176 times, never holding one for the whole file.
    expect(turns.count).toBeGreaterThan(170);
  } finally {
    (globalThis as any).scheduler = previous;
  }
  expect((await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage)).ok).toBe(true);
  expect(removed.filter(p => p.endsWith('.wav'))).toEqual([]);
  // One storage read returns at most 12,582,900 bytes (Exact's 16 MiB result as base64); a larger file is refused.
  files.set('app:/data/session-huge.json', new TextEncoder().encode(JSON.stringify({pad: 'x'.repeat(12_582_900)})));
  const status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
  expect(status.ok).toBe(false);
  expect(status.error).toContain('session-huge.json');
  expect(status.error).toContain('over the 12 MB');
  expect((await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage)).ok).toBe(false);
  expect(removed.filter(p => p.endsWith('.wav'))).toEqual([]);
});

test('a damaged reference file stops cleanup by name, before anything is removed', async () => {
  const {files, removed, path, storage, store} = setup();
  files.set('app:/data/session-cut.json', new TextEncoder().encode(JSON.stringify({heard: path(3)}).slice(0, -1)));
  const status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
  expect(status.ok).toBe(false);
  expect(status.error).toContain('session-cut.json is damaged');
  expect((await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage)).ok).toBe(false);
  expect(removed).toEqual([]);
});

test('the step scanner finds what JSON.parse finds, escapes included, and refuses what it refuses', async () => {
  const {scanReferences} = await import('../reference-scan'),
    {referencedAudio} = await import('../retention'),
    encoder = new TextEncoder(),
    same = async (text: string) => {
      let expected: string[] | 'throws', actual: string[] | 'throws';
      try {
        expected = [...referencedAudio(JSON.parse(text))].sort();
      } catch {
        expected = 'throws';
      }
      try {
        actual = [...(await scanReferences(encoder.encode(text), new Set(), 3))].sort();
      } catch (e) {
        expect(e).toBeInstanceOf(SyntaxError);
        actual = 'throws';
      }
      expect({text, found: actual}).toEqual({text, found: expected});
    };
  for (const text of [
    '{}',
    '[ ]',
    '{"a":[1,-2.5e3,true,false,null,{"b":"app:/data/x.wav"}]}',
    '{"app:/data/key.wav":0}',
    '"app:\\/data\\/escaped.wav"',
    '{"k":"\\u0061pp:/data/unicode.wav"}',
    '["app:/data/é.wav","app:/data/.wav","app:/data/wav","APP:/data/x.wav"]',
    ' \n\t{ "a" : [ "app:/data/spaced.wav" ] } ',
    '{',
    '{"a"}',
    '[1,]',
    '{"a":1,}',
    '01',
    '1.',
    '"\\x"',
    '"a\nb"',
    '[1 2]',
    '{} {}',
    '',
    '[[[]]',
    '"\\u12G4"',
  ])
    await same(text);
  const random = (depth: number): unknown => {
    const r = Math.random();
    if (depth > 4 || r < 0.3)
      return [
        `app:/data/${Math.random().toString(36).slice(2)}.wav`,
        Math.random() * 1e6 - 5e5,
        null,
        true,
        'q"\\/é\n',
      ][Math.floor(Math.random() * 5)];
    if (r < 0.65) return Array.from({length: Math.floor(Math.random() * 5)}, () => random(depth + 1));
    return Object.fromEntries(
      Array.from({length: Math.floor(Math.random() * 5)}, (_, i) => [
        Math.random() < 0.3 ? `app:/data/k${i}.wav` : `k${i}`,
        random(depth + 1),
      ]),
    );
  };
  for (let n = 0; n < 500; n++) {
    let text = JSON.stringify(random(0), null, n % 2 ? 2 : undefined);
    if (n % 3 === 0) text = text.replaceAll('/', '\\/');
    if (n % 4 === 1) {
      const at = Math.floor(Math.random() * text.length);
      text = text.slice(0, at) + text.slice(at + 1);
    }
    await same(text);
  }
});

test('no shape of file scans more than one step per turn: long strings, numbers, literals and white space', async () => {
  const {scanReferences} = await import('../reference-scan'),
    previous = (globalThis as any).scheduler,
    encoder = new TextEncoder();
  let scanned = 0,
    longest = 0,
    at = 0;
  for (const text of [
    `[${Array(200000).fill('true').join(',')}]`,
    `[${Array(100000).fill('-12345.5e+3').join(',')}]`,
    '1'.repeat(1000000),
    `[${' '.repeat(1000000)}]`,
    JSON.stringify('x'.repeat(1000000)),
  ]) {
    const bytes = encoder.encode(text);
    let last = 0;
    (globalThis as any).scheduler = {
      yield: async () => {
        longest = Math.max(longest, at - last);
        last = at;
      },
    };
    // The scanner's position is read through a counting view of its input.
    const view = new Proxy(bytes, {
      get(target, key) {
        if (typeof key === 'string' && /^\d+$/.test(key)) at = Math.max(at, Number(key));
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    at = 0;
    try {
      await scanReferences(view as unknown as Uint8Array, new Set(), 65536);
    } finally {
      (globalThis as any).scheduler = previous;
    }
    longest = Math.max(longest, at - last);
    scanned += bytes.length;
  }
  expect(scanned).toBeGreaterThan(4_000_000);
  // A step, plus at most one token's tail (a literal or an escape).
  expect(longest).toBeLessThanOrEqual(65536 + 8);
});

test('a branch copy saved after the final check stops cleanup before it removes a recording', async () => {
  const {removed, storage, store} = setup(),
    {touchSyncFile} = await import('../sync-prune'),
    stat = storage.fs.stat;
  expect((await answer('retentionStatus', [3, 172800000, 0], store, storage)).count).toBe(1);
  // A cloud branch fetched meanwhile (cacheCloudBranch) is written once cleanup's checks have all passed.
  let checks = 0;
  storage.fs.stat = (async (p: string) => {
    const s = await stat(p);
    if (p.endsWith('retained-heard.json') && ++checks === 2)
      touchSyncFile(storage, `sync-branch-${'c'.repeat(64)}.json`, true);
    return s;
  }) as typeof stat;
  const result = await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage);
  expect(result.ok).toBe(false);
  expect(result.error).toContain('New sync data arrived during cleanup');
  expect(removed.filter(p => p.endsWith('.wav'))).toEqual([]);
  storage.fs.stat = stat;
  // Scanned again, it goes ahead.
  expect((await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage)).removed).toBe(1);
});

test('the database is read a page of rows at a time, and a recording in its last row of many stays', async () => {
  const {removed, path, storage, store} = setup(),
    {database} = await import('../db'),
    db = await database(storage);
  // 300 rows that could name a recording (the last one does), and 100 that cannot and are never read.
  for (let n = 0; n < 400; n++)
    await db.query('INSERT INTO state_files (path, body) VALUES (?, ?)', [
      `app:/data/note-${n}.json`,
      JSON.stringify(
        n === 299 ? {heard: path(3)} : n < 300 ? {draft: `app:/data/draft-${n}.json`} : {text: 'Nothing heard ' + n},
      ),
    ]);
  const queries: string[] = [],
    query = db.query.bind(db);
  db.query = (async (sql: string, params?: unknown[]) => {
    queries.push(sql);
    return query(sql, params as never);
  }) as typeof db.query;
  try {
    const status = await answer('retentionStatus', [3, 172800000, 0], store, storage);
    expect(status.ok).toBe(true);
    expect(status.count).toBe(0);
  } finally {
    db.query = query;
  }
  const reads = queries.filter(q => q.startsWith('SELECT rowid FROM state_files'));
  expect(reads.every(q => q.includes('LIMIT 32'))).toBe(true);
  // Bodies are read one row at a time (a query's result is bounded; rows can be megabytes), and only the 300.
  expect(queries.filter(q => q === 'SELECT body FROM state_files WHERE rowid = ?').length).toBe(300);
  // Each page after the first seeks from the last rowid read.
  expect(reads.slice(1).every(q => q.includes('rowid > ?'))).toBe(true);
  // 300 rows in pages of 32: nine full pages and a last of twelve.
  expect(reads.length).toBe(10);
  expect((await answer('pruneTakeDownloads', [3, 172800000, ''], store, storage)).ok).toBe(true);
  expect(removed.filter(p => p.endsWith('.wav'))).toEqual([]);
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
