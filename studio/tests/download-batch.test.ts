// Cloud audio fetched in batches by the native module: progress per batch, completed files kept when
// another fails (a second call resumes), failures said as before, and the one-at-a-time path where
// the module has no batch downloads.
import {expect, spyOn, test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {downloadAudioFiles, type SyncHttp} from '../sync-client';
import {downloadRecordings, RECORDING_LIMIT} from '../recording-download';
import {downloadBatches} from '../download-batch';

const PART = 4 * 1024 * 1024,
  BASE = 'https://service.test',
  JOB = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const hash = (c: string) => c.repeat(64);

function memory() {
  const files = new Map<string, Uint8Array>();
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b;
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => void files.set(p, b),
      rename: async (a: string, b: string) => {
        files.set(b, files.get(a)!);
        files.delete(a);
      },
      rm: async (p: string) => void files.delete(p),
    },
  } as any;
  return {files, storage};
}

/** A module with batch downloads: `fail(path)` names a file's failure kind, else the file is written. */
function batchModule(
  files: Map<string, Uint8Array>,
  options: {fail?: (path: string) => string; batch?: boolean; verify?: (path: string) => boolean} = {},
) {
  const calls: any[] = [],
    assembled: string[] = [];
  const native = {
    available: true,
    later: async (request: any) => {
      calls.push(request);
      switch (request.op) {
        case 'syncHash':
          return assembled.includes(request.src) ? {ok: true, bytes: 9 * PART + 10} : {ok: false, error: 'absent'};
        case 'syncDownloadPlan': {
          const folder = 'app:/data/sync-transfers/download/' + request.hash,
            present = request.chunks
              .map((_: string, i: number) => i)
              .filter((i: number) => files.has(`${folder}/${i}.part`));
          return {ok: true, folder, present};
        }
        case 'syncAssemble':
          for (let i = 0; i < request.chunks.length; i++)
            if (!files.has(`app:/data/sync-transfers/download/${request.hash}/${i}.part`))
              return {ok: false, error: 'A downloaded recording part is incomplete.'};
          // As natively: the parts' folder is removed once the recording is in place.
          for (let i = 0; i < request.chunks.length; i++)
            files.delete(`app:/data/sync-transfers/download/${request.hash}/${i}.part`);
          assembled.push(request.src);
          files.set(request.src, new Uint8Array([1]));
          return {ok: true};
        case 'verifyDownload':
          return options.verify?.(request.path) === false ? {ok: false, error: 'Bad WAV'} : {ok: true};
        case 'downloadFiles':
          if (options.batch === false) throw new Error('Unknown audio command.');
          return {
            ok: true,
            files: request.files.map((f: any) => {
              const kind = options.fail?.(f.path) ?? '';
              if (kind)
                return {
                  to: f.to,
                  ok: false,
                  bytes: 0,
                  kind,
                  status: kind === 'status' ? 500 : 0,
                  error: 'The network connection was lost.',
                };
              const bytes = f.bytes ?? 1000;
              files.set(f.to, new Uint8Array(1));
              return {to: f.to, ok: true, bytes, kind: '', status: 200, error: ''};
            }),
          };
      }
      return {ok: false, error: 'Unknown'};
    },
  };
  return {native: native as any, calls, assembled};
}

/** The runtime's fetch, for metadata and the one-at-a-time path. */
function service(
  media: {hash: string; bytes: number}[],
  files: Map<string, Uint8Array>,
  options: {batchManifests?: boolean} = {},
) {
  const parts: string[] = [],
    metaCalls: string[] = [];
  const manifestOf = (m: {hash: string; bytes: number}) => ({
    hash: m.hash,
    bytes: m.bytes,
    duration: 10,
    parts: Math.ceil(m.bytes / PART),
    ready: true,
    chunks: Array.from({length: Math.ceil(m.bytes / PART)}, () => 'c'.repeat(64)),
  });
  const http = Object.assign(
    async (path: string, init: any = {}) => {
      if (path === '/v1/sync/audio/manifests' && init.method === 'POST') {
        metaCalls.push(path);
        if (options.batchManifests === false) return Response.json({error: 'Sync action not found.'}, {status: 404});
        const {hashes} = JSON.parse(String(init.body || '{}')) as {hashes: string[]};
        const items: Record<string, ReturnType<typeof manifestOf>> = {};
        for (const h of hashes) {
          const m = media.find(x => x.hash === h);
          if (m) items[h] = manifestOf(m);
        }
        return Response.json({items});
      }
      const meta = /^\/v1\/sync\/audio\/([a-f0-9]{64})$/.exec(path);
      if (meta) {
        metaCalls.push(path);
        const m = media.find(x => x.hash === meta[1])!;
        return Response.json(manifestOf(m));
      }
      parts.push(path);
      files.set(init.exactBodyTo, new Uint8Array(1));
      return Object.assign(new Response(null), {exactBodyTo: {path: init.exactBodyTo, bytes: PART}});
    },
    {direct: {base: BASE, authorization: 'Bearer test-only'}},
  ) as unknown as SyncHttp;
  return {http, parts, metaCalls};
}

const bed = (c: string, bytes: number, n = 1) => ({
  hash: hash(c),
  bytes,
  duration: 10,
  src: `app:/data/recordings/${JOB(n)}.wav`,
});

test('parts of every recording are fetched in batches, each counted, and each recording assembled', async () => {
  const m = memory(),
    media = [bed('a', 9 * PART + 10, 1), bed('b', 30 * PART, 2), bed('d', 100, 3)],
    {native, calls, assembled} = batchModule(m.files),
    {http, parts, metaCalls} = service(media, m.files);
  let counted = 0;
  await downloadAudioFiles(m.storage, media, http, native, {add: b => (counted += b)});
  const batches = calls.filter(c => c.op === 'downloadFiles');
  expect(parts).toEqual([]);
  expect(metaCalls).toEqual(['/v1/sync/audio/manifests']);
  expect(batches.map(b => b.files.length)).toEqual([32, 9]);
  expect(batches[0].authorization).toBe('Bearer test-only');
  expect(batches[0].base).toBe(BASE);
  expect(batches[0].files[0]).toEqual({
    path: `/v1/sync/audio/${hash('a')}/parts/0`,
    to: `app:/data/sync-transfers/download/${hash('a')}/0.part`,
    max: PART,
    bytes: PART,
    sha256: 'c'.repeat(64),
  });
  expect(batches[0].files[9].bytes).toBe(10);
  expect(assembled).toEqual(media.map(x => x.src));
  expect(counted).toBe(media.reduce((n, x) => n + x.bytes, 0));
});

test('older services without batch audio manifests fall back to per-recording metadata fetches', async () => {
  const m = memory(),
    media = [bed('a', PART, 1), bed('b', PART, 2), bed('d', 100, 3)],
    {native, assembled} = batchModule(m.files),
    {http, parts, metaCalls} = service(media, m.files, {batchManifests: false});
  await downloadAudioFiles(m.storage, media, http, native);
  expect(parts).toEqual([]);
  expect(metaCalls[0]).toBe('/v1/sync/audio/manifests');
  expect(metaCalls.slice(1).sort()).toEqual(media.map(x => `/v1/sync/audio/${x.hash}`).sort());
  expect(assembled).toEqual(media.map(x => x.src));
});

test('a part that fails keeps the batch’s others; the next call fetches only what is missing', async () => {
  const m = memory(),
    media = [bed('a', 9 * PART + 10)],
    {http} = service(media, m.files);
  let first = batchModule(m.files, {fail: p => (p.endsWith('/parts/3') ? 'network' : '')});
  await expect(downloadAudioFiles(m.storage, media, http, first.native)).rejects.toThrow(
    'Couldn’t reach service.test. Check the address and your connection, then try again. (Details: TypeError: The network connection was lost.)',
  );
  expect(first.assembled).toEqual([]);
  expect([...m.files.keys()].filter(k => k.endsWith('.part')).length).toBe(9);
  first = batchModule(m.files, {fail: p => (p.endsWith('/parts/3') ? 'status' : '')});
  await expect(downloadAudioFiles(m.storage, media, http, first.native)).rejects.toThrow(
    'The cloud recording could not be downloaded. Resume keeps completed parts.',
  );
  const second = batchModule(m.files);
  await downloadAudioFiles(m.storage, media, http, second.native);
  expect(second.calls.filter(c => c.op === 'downloadFiles').map(c => c.files.map((f: any) => f.path))).toEqual([
    [`/v1/sync/audio/${hash('a')}/parts/3`],
  ]);
  expect(second.assembled).toEqual([media[0].src]);
});

test('without batch downloads, parts are fetched one at a time through the runtime', async () => {
  const m = memory(),
    media = [bed('a', 3 * PART)],
    {native, assembled} = batchModule(m.files, {batch: false}),
    {http, parts} = service(media, m.files);
  await downloadAudioFiles(m.storage, media, http, native);
  expect(parts).toEqual([0, 1, 2].map(i => `/v1/sync/audio/${hash('a')}/parts/${i}`));
  expect(assembled).toEqual([media[0].src]);
});

test('one recording cued at two paths is fetched once per path, never into one folder at once', async () => {
  const m = memory(),
    media = [bed('a', PART, 1), bed('a', PART, 2)],
    {native, calls, assembled} = batchModule(m.files),
    {http} = service(media, m.files);
  await downloadAudioFiles(m.storage, media, http, native);
  expect(calls.filter(c => c.op === 'downloadFiles').length).toBe(2);
  expect(assembled).toEqual(media.map(x => x.src));
});

test('line recordings are fetched in batches, verified and renamed into place, each reported', async () => {
  const m = memory(),
    {native, calls} = batchModule(m.files, {fail: p => (p.endsWith(JOB(35)) ? 'status' : '')}),
    recordings = Array.from({length: 40}, (_, i) => ({id: JOB(i + 1), duration: 2}));
  const done: string[] = [];
  await expect(
    downloadRecordings(m.storage, BASE, 'test-only', recordings, native, id => done.push(id)),
  ).rejects.toThrow('The recording could not be downloaded. Your session is unchanged.');
  // The second batch (lines 33-40) failed at line 35: the rest of it are kept, nothing is staged.
  expect(calls.filter(c => c.op === 'downloadFiles').map(c => c.files.length)).toEqual([32, 8]);
  expect(done.length).toBe(39);
  expect([...m.files.keys()].filter(k => k.includes('download-'))).toEqual([]);
  expect(m.files.has(`app:/data/${JOB(35)}.wav`)).toBe(false);
  expect(m.files.has(`app:/data/${JOB(36)}.wav`)).toBe(true);
});

test('a line that fails verification is not installed', async () => {
  const m = memory(),
    {native} = batchModule(m.files, {verify: p => !p.includes('download-') || false}),
    done: string[] = [];
  await expect(
    downloadRecordings(m.storage, BASE, 'test-only', [{id: JOB(1), duration: 2}], native, id => done.push(id)),
  ).rejects.toThrow('Bad WAV');
  expect(done).toEqual([]);
  expect(m.files.size).toBe(0);
});

test('without batch downloads, line recordings are fetched one at a time', async () => {
  const m = memory(),
    {native} = batchModule(m.files, {batch: false}),
    fetched: string[] = [];
  const mock = spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: any) => {
    fetched.push(String(url));
    m.files.set(init.exactBodyTo, new Uint8Array([1]));
    return Object.assign(new Response(null), {exactBodyTo: {path: init.exactBodyTo, bytes: 1}});
  }) as any);
  try {
    const done: string[] = [];
    await downloadRecordings(
      m.storage,
      BASE,
      'test-only',
      [1, 2].map(n => ({id: JOB(n), duration: 2})),
      native,
      id => done.push(id),
    );
    expect(fetched).toEqual([`${BASE}/v1/audio/${JOB(1)}`, `${BASE}/v1/audio/${JOB(2)}`]);
    expect(done).toEqual([JOB(1), JOB(2)]);
  } finally {
    mock.mockRestore();
  }
});

test('batches hold at most 32 files and about 128 MiB', () => {
  const file = (bytes: number) => ({file: {path: '', to: '', max: PART, bytes}});
  expect(downloadBatches(Array.from({length: 50}, () => file(1))).map(b => b.length)).toEqual([32, 18]);
  expect(downloadBatches(Array.from({length: 40}, () => file(PART))).map(b => b.length)).toEqual([32, 8]);
  expect(downloadBatches([file(200 * 1024 * 1024), file(1)]).map(b => b.length)).toEqual([1, 1]);
});

test('a part that failed because another open assembled the recording meanwhile is no failure', async () => {
  const m = memory(),
    media = [bed('a', 9 * PART + 10)],
    {http} = service(media, m.files),
    other: {assembled?: string[]} = {};
  const module = batchModule(m.files, {
    // Another open assembles this recording (removing the parts' folder) while this batch runs.
    fail: p => {
      if (!p.endsWith('/parts/3')) return '';
      other.assembled?.push(media[0].src);
      return 'storage';
    },
  });
  other.assembled = module.assembled;
  let counted = 0;
  await downloadAudioFiles(m.storage, media, http, module.native, {add: b => (counted += b)});
  expect(counted).toBe(media[0].bytes);
  expect(module.calls.filter(c => c.op === 'syncAssemble')).toEqual([]);
});

test('no batch starts once the opening was superseded', async () => {
  const m = memory(),
    media = [bed('a', 40 * PART)],
    {native, calls} = batchModule(m.files),
    {http} = service(media, m.files);
  // Supersede the open after the first native batch, independent of earlier metadata checks.
  let observed = calls;
  const guard = {
    check() {
      if (observed.some(c => c.op === 'downloadFiles')) throw new Error('superseded');
    },
  };
  await expect(downloadAudioFiles(m.storage, media, http, native, undefined, guard)).rejects.toThrow('superseded');
  expect(calls.filter(c => c.op === 'downloadFiles').length).toBe(1);
  const lines = batchModule(m.files);
  observed = lines.calls;
  await expect(
    downloadRecordings(
      m.storage,
      BASE,
      'test-only',
      Array.from({length: 40}, (_, i) => ({id: JOB(i + 1), duration: 2})),
      lines.native,
      () => {},
      guard,
    ),
  ).rejects.toThrow('superseded');
  expect(lines.calls.filter(c => c.op === 'downloadFiles').length).toBe(1);
});

test('a full device and other write failures are said as such, not as an unreachable service', async () => {
  for (const [kind, words] of [
    ['space', 'This device is out of space for the episode’s audio.'],
    ['storage', 'The episode’s audio could not be saved on this device. Open it again to resume.'],
  ]) {
    const m = memory(),
      media = [bed('a', 2 * PART)],
      {native} = batchModule(m.files, {fail: p => (p.endsWith('/parts/1') ? kind : '')}),
      {http} = service(media, m.files);
    await expect(downloadAudioFiles(m.storage, media, http, native)).rejects.toThrow(words);
    const lines = batchModule(m.files, {fail: () => kind});
    await expect(
      downloadRecordings(m.storage, BASE, 'test-only', [{id: JOB(1), duration: 2}], lines.native, () => {}),
    ).rejects.toThrow(words);
  }
});

test('the module fetches only from https or this device; any other address goes through the runtime', async () => {
  const m = memory(),
    fetched: string[] = [];
  const mock = spyOn(globalThis, 'fetch').mockImplementation((async (url: string, init: any) => {
    fetched.push(String(url));
    m.files.set(init.exactBodyTo, new Uint8Array([1]));
    return Object.assign(new Response(null), {exactBodyTo: {path: init.exactBodyTo, bytes: 1}});
  }) as any);
  try {
    for (const [endpoint, direct] of [
      ['Https://Service.test', 'https://service.test'],
      ['http://127.0.0.1:4318', 'http://127.0.0.1:4318'],
      ['http://service.test', null],
    ] as const) {
      const {native, calls} = batchModule(m.files);
      fetched.length = 0;
      await downloadRecordings(m.storage, endpoint, 'test-only', [{id: JOB(1), duration: 2}], native, () => {});
      const batch = calls.find(c => c.op === 'downloadFiles');
      expect(batch?.base ?? null).toBe(direct);
      expect(fetched.length).toBe(direct ? 0 : 1);
      m.files.delete(`app:/data/${JOB(1)}.wav`);
    }
  } finally {
    mock.mockRestore();
  }
});

test('a file the module says it wrote beyond its bound is refused', async () => {
  const m = memory(),
    {native} = batchModule(m.files);
  const later = native.later;
  native.later = async (request: any) => {
    const value = await later(request);
    if (request.op === 'downloadFiles') for (const f of value.files) f.bytes = RECORDING_LIMIT + 1;
    return value;
  };
  await expect(
    downloadRecordings(m.storage, BASE, 'test-only', [{id: JOB(1), duration: 2}], native, () => {}),
  ).rejects.toThrow('The recording download is incomplete.');
});

test('the native batch download accepts files up to the app’s recording limit, and no more (DEV-48)', () => {
  const swift = readFileSync(join(import.meta.dir, '../modules/apple/Downloads.swift'), 'utf8'),
    bound = swift.match(/max > 0, max <= (\d+)\*1024\*1024/);
  expect(bound).not.toBeNull();
  expect(Number(bound![1]) * 1024 * 1024).toBe(RECORDING_LIMIT);
});
