// Opening a large cloud episode: progress the show row reads, downloads kept when the person
// leaves, a quick second open, and dropped connections retried then said in a person's words.
import {afterEach, beforeEach, expect, spyOn, test} from 'bun:test';
import {answer} from '../app';
import {defaultLibrary} from '../production';
import {openLabel, speechBytes} from '../open-progress';
import {retryTiming, transientNetworkError} from '../net-retry';
import type {NativeModule, Storage, Store} from '../app.contract.d.ts';

const EPISODE = '30000000-0000-4000-8000-000000000001',
  SHOW = '30000000-0000-4000-8000-000000000002',
  JOBS = ['30000000-0000-4000-8000-000000000011', '30000000-0000-4000-8000-000000000012'],
  BED = '30000000-0000-4000-8000-000000000021',
  HASH = 'b'.repeat(64),
  MUSIC_BYTES = 300_000_000,
  ENDPOINT = 'https://service.test',
  LOST = 'Failed to fetch — The network connection was lost.';
const showURL = '/shows/1';

function memory() {
  const files = new Map<string, Uint8Array>();
  const put = (path: string, value: unknown) => files.set(path, new TextEncoder().encode(JSON.stringify(value)));
  const missing = () => Object.assign(new Error('Missing'), {code: 'ENOENT'});
  const storage = {
    fs: {
      flock: async () => ({unlock: async () => {}}),
      readFile: async (path: string) => {
        const value = files.get(path);
        if (!value) throw missing();
        return value.slice();
      },
      atomicWriteFile: async (path: string, value: Uint8Array) => {
        files.set(path, value.slice());
      },
      stat: async (path: string) => {
        const value = files.get(path);
        if (!value) throw missing();
        return {size: value.byteLength};
      },
      rename: async (from: string, to: string) => {
        files.set(to, files.get(from)!);
        files.delete(from);
      },
      rm: async (path: string) => {
        files.delete(path);
      },
    },
  } as unknown as Storage;
  const store = {get: async () => 'test-only', set: async () => {}} as unknown as Store;
  const library = defaultLibrary();
  library.shows[0].remoteId = SHOW;
  put('app:/data/production.json', library);
  // The native audio module: verifies line downloads, plans and assembles music parts.
  const assembled = new Set<string>(),
    native = {
      available: true,
      later: async (request: any) => {
        if (request.op === 'verifyDownload') return {ok: true};
        if (request.op === 'syncHash')
          return assembled.has(request.src) ? {ok: true, bytes: MUSIC_BYTES} : {ok: false, error: 'absent'};
        if (request.op === 'syncDownloadPlan') return {ok: true, folder: 'app:/data/parts/bed', present: []};
        if (request.op === 'syncAssemble') {
          assembled.add(request.src);
          files.set(request.src, new Uint8Array([1]));
          return {ok: true};
        }
        return {ok: true};
      },
    } as unknown as NativeModule;
  const invoke = <S extends keyof import('../app.contract.d.ts').SourceMap>(
    name: S,
    args: import('../app.contract.d.ts').SourceMap[S]['args'],
  ) => answer(name, args, store, storage, native);
  return {files, invoke};
}

const credit = {
  id: BED,
  catalog: 'owner' as const,
  title: 'Bed',
  creator: 'House band',
  source: '',
  license: 'Library blanket',
  licenseVersion: '',
  licenseURL: '',
  attribution: 'Music by the House band',
  retrieved: 1,
  ownerLicense: {licensor: 'Label', name: 'Library blanket', type: 'library' as const, excerpt: 'Podcast use.'},
};
const manifest = {
  id: EPISODE,
  title: 'Jace Beleren, Part 2',
  show: {id: SHOW, name: 'Signal & Sound'},
  status: 'ready_for_review',
  pause: 0,
  audioRevision: 0,
  lines: JOBS.map((job, i) => ({
    id: String(i + 1),
    speaker: 'Maya',
    text: `Line ${i + 1}`,
    jobId: job,
    originalJobId: job,
    project: {duration: 10, peaks: [0.5]},
  })),
  music: [
    {
      id: BED,
      src: `app:/data/recordings/${BED}.wav`,
      duration: 20,
      peaks: [0.1, 0.2],
      credit,
      audio: {hash: HASH, bytes: MUSIC_BYTES, duration: 20, chunks: [HASH, HASH]},
    },
  ],
};
const TOTAL = JOBS.length * speechBytes(10) + MUSIC_BYTES;

type Counts = {audio: number; parts: number; manifest: number};
/** The service: a manifest, two line recordings, one music bed in two parts. `hold` pauses part downloads. */
function service(options: {hold?: Promise<void>; started?: () => void; fail?: (url: string, n: number) => boolean}) {
  const counts: Counts = {audio: 0, parts: 0, manifest: 0};
  let calls = 0;
  const mock = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        const url = String(input);
        calls++;
        if (options.fail?.(url, calls)) throw new TypeError(LOST);
        if (url.includes('/v1/sync/episodes/')) return Response.json({error: 'No shared edit'}, {status: 404});
        if (url.includes('/v1/audio/')) {
          counts.audio++;
          return new Response(new Uint8Array([1, 2, 3]));
        }
        if (url.includes(`/v1/sync/audio/${HASH}/parts/`)) {
          counts.parts++;
          options.started?.();
          await options.hold;
          return new Response(new Uint8Array([4, 5, 6]));
        }
        if (url.includes(`/v1/sync/audio/${HASH}`))
          return Response.json({hash: HASH, bytes: MUSIC_BYTES, duration: 20, chunks: [HASH, HASH]});
        if (url.includes(`/v1/episodes/${EPISODE}`)) {
          counts.manifest++;
          return Response.json(manifest);
        }
        return Response.json({error: 'Unexpected'}, {status: 500});
      },
      {preconnect: globalThis.fetch.preconnect},
    ) as typeof fetch,
  );
  return {mock, counts};
}
const progressOf = async (m: ReturnType<typeof memory>) =>
  (await m.invoke('openProgress', [])).items.find(item => item.id === EPISODE);

let saved: number[];
beforeEach(() => {
  saved = retryTiming.delays;
  retryTiming.delays = [1, 1];
});
afterEach(() => {
  retryTiming.delays = saved;
});

test('the row says the bytes downloaded of the episode total, then keeps them when the person leaves', async () => {
  const m = memory();
  let release!: () => void, started!: () => void;
  const hold = new Promise<void>(resolve => (release = resolve)),
    ready = new Promise<void>(resolve => (started = resolve));
  const network = service({hold, started});
  try {
    await m.invoke('activationScope', [5, showURL, 1]);
    const opening = m.invoke('openProduction', [ENDPOINT, '', EPISODE, showURL, 5, 1]);
    await ready;
    // Both lines are down; the music bed's first part is in flight.
    const during = (await progressOf(m))!;
    expect(during.phase).toBe('downloading');
    expect(during.busy).toBe(true);
    expect(during.label).toBe(`Downloading audio · 1.0 of ${Math.round(TOTAL / 1e6)} MB`);
    expect(during.fraction).toBeGreaterThan(0);
    expect(during.fraction).toBeLessThan(0.01);
    // Back to the Library: a newer navigation scope.
    await m.invoke('activationScope', [6, '/shows', 2]);
    release();
    const reply = await opening;
    expect(reply.ok).toBe(false);
    expect(reply.superseded).toBe(true);
    const after = (await progressOf(m))!;
    expect(after).toMatchObject({phase: 'downloaded', label: 'Downloaded · tap to open', busy: false, fraction: 1});
    for (const job of JOBS) expect(m.files.has(`app:/data/${job}.wav`)).toBe(true);
    expect(network.counts).toEqual({audio: 2, parts: 2, manifest: 1});

    // A second tap opens from what is on this device: no recording or part is fetched again.
    await m.invoke('activationScope', [7, showURL, 3]);
    const again = await m.invoke('openProduction', [ENDPOINT, '', EPISODE, showURL, 7, 3]);
    expect(again).toMatchObject({ok: true, superseded: false, source: `episode:${EPISODE}`});
    expect(network.counts).toEqual({audio: 2, parts: 2, manifest: 2});
    expect(await progressOf(m)).toBeUndefined();
  } finally {
    network.mock.mockRestore();
  }
});

test('a connection lost once is retried and the episode opens', async () => {
  const m = memory(),
    dropped = new Set<string>();
  // Each kind of request (manifest, a recording, a part) loses its first connection.
  const kind = (url: string) =>
    url.includes('/parts/') ? 'part' : url.includes('/v1/audio/') ? 'audio' : url.includes('/v1/episodes/') ? 'ep' : '';
  const network = service({
    fail: url => {
      const k = kind(url);
      if (!k || dropped.has(k)) return false;
      dropped.add(k);
      return true;
    },
  });
  try {
    await m.invoke('activationScope', [5, showURL, 1]);
    const reply = await m.invoke('openProduction', [ENDPOINT, '', EPISODE, showURL, 5, 1]);
    expect(reply.error).toBe('');
    expect(reply.ok).toBe(true);
    expect([...dropped].sort()).toEqual(['audio', 'ep', 'part']);
    expect(await progressOf(m)).toBeUndefined();
  } finally {
    network.mock.mockRestore();
  }
});

test('a connection that stays lost is said in words, on the reply and the row, after three attempts', async () => {
  const m = memory();
  let attempts = 0;
  const network = service({
    fail: url => {
      if (!url.includes('/v1/audio/')) return false;
      attempts++;
      return true;
    },
  });
  try {
    await m.invoke('activationScope', [5, showURL, 1]);
    const reply = await m.invoke('openProduction', [ENDPOINT, '', EPISODE, showURL, 5, 1]);
    expect(reply.ok).toBe(false);
    expect(reply.superseded).toBe(false);
    expect(reply.error).toBe(
      `Couldn’t reach service.test. Check the address and your connection, then try again. (Details: TypeError: ${LOST})`,
    );
    expect(reply.error.startsWith('TypeError')).toBe(false);
    expect(attempts).toBe(3);
    expect(await progressOf(m)).toMatchObject({phase: 'failed', label: 'Couldn’t open · tap to try again'});
  } finally {
    network.mock.mockRestore();
  }
});

test('a POST without a replay key is sent once', async () => {
  const m = memory();
  let calls = 0;
  const mock = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async () => {
        calls++;
        throw new TypeError(LOST);
      },
      {preconnect: globalThis.fetch.preconnect},
    ) as typeof fetch,
  );
  try {
    const reply = await m.invoke('deleteCloudEpisode', [ENDPOINT, '', EPISODE, 'stamp']);
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('Couldn’t reach service.test');
    expect(calls).toBe(1);
  } finally {
    mock.mockRestore();
  }
});

test('transient network errors are told apart from refusals', () => {
  for (const message of [
    `TypeError: ${LOST}`,
    'TypeError: Failed to fetch — The request timed out.',
    'TypeError: Failed to fetch — The Internet connection appears to be offline.',
    'TypeError: Failed to fetch — A server with the specified hostname could not be found.',
    'TypeError: Failed to fetch',
  ])
    expect(transientNetworkError(new Error(message))).toBe(true);
  for (const message of [
    'TypeError: Failed to fetch — redirect not allowed',
    'TypeError: Failed to fetch — response exceeded the 4194304-byte limit',
    'AbortError: The operation was aborted',
    'The recording could not be downloaded. Your session is unchanged.',
  ])
    expect(transientNetworkError(new Error(message))).toBe(false);
});

test('open labels', () => {
  expect(openLabel('downloading', 312e6, 570e6)).toBe('Downloading audio · 312 of 570 MB');
  expect(openLabel('preparing', 570e6, 570e6)).toBe('Preparing editor…');
  expect(openLabel('partial', 312e6, 570e6)).toBe('Partly downloaded · 312 of 570 MB · tap to resume');
});
