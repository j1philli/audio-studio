import {expect, spyOn, test} from 'bun:test';
import {answer} from '../app';
import {makeProject, openDocument} from '../model';
import {defaultLibrary} from '../production';
import type {Storage, Store} from '../app.contract.d.ts';

const EPISODE = '10000000-0000-4000-8000-000000000001';
const JOB = '10000000-0000-4000-8000-000000000002';
const SHOW = '10000000-0000-4000-8000-000000000003';
const origin = '/shows/1';
const cached = 'local:second';
const cachedURL = '/shows/1/episodes/local%3Asecond';
function memory() {
  const files = new Map<string, Uint8Array>(),
    locks = new Map<string, Promise<void>>();
  const put = (path: string, value: unknown) => files.set(path, new TextEncoder().encode(JSON.stringify(value)));
  const storage = {
    fs: {
      flock: async (path: string) => {
        const previous = locks.get(path) || Promise.resolve();
        let release!: () => void;
        locks.set(
          path,
          new Promise<void>(resolve => {
            release = resolve;
          }),
        );
        await previous;
        return {unlock: async () => release()};
      },
      readFile: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return value.slice();
      },
      atomicWriteFile: async (path: string, value: Uint8Array) => {
        files.set(path, value.slice());
      },
      stat: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return {size: value.byteLength};
      },
    },
  } as unknown as Storage;
  const store = {get: async () => 'test-only', set: async () => {}} as unknown as Store;
  const library = defaultLibrary();
  library.shows[0].remoteId = SHOW;
  library.sessions = [
    {src: cached, title: 'Second episode', path: 'app:/data/second.json', showId: '1', showName: 'Signal & Sound'},
  ];
  put('app:/data/production.json', library);
  put('app:/data/second.json', openDocument({...makeProject(), src: cached, episode: 'Second episode'}));
  const invoke = <S extends keyof import('../app.contract.d.ts').SourceMap>(
    name: S,
    args: import('../app.contract.d.ts').SourceMap[S]['args'],
  ) => answer(name, args, store, storage);
  return {files, put, storage, invoke};
}
const manifest = {
  id: EPISODE,
  title: 'Downloaded episode',
  show: {id: SHOW, name: 'Signal & Sound'},
  status: 'ready_for_review',
  pause: 0,
  audioRevision: 0,
  lines: [
    {
      id: '1',
      speaker: 'Maya',
      text: 'Downloaded words',
      jobId: JOB,
      originalJobId: JOB,
      project: {duration: 1, peaks: [0.5]},
    },
  ],
};
function delayedFetch() {
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(resolve => {
      release = resolve;
    }),
    ready = new Promise<void>(resolve => {
      started = resolve;
    });
  const implementation = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/audio/')) {
        started();
        await held;
        return new Response(new Uint8Array([1, 2, 3]));
      }
      if (url.includes('/v1/sync/episodes/')) return Response.json({error: 'No shared edit'}, {status: 404});
      if (url.includes('/v1/sync/sessions')) {
        started();
        await held;
        return Response.json({episode: EPISODE, show: SHOW, revision: 1});
      }
      return Response.json(manifest);
    },
    {preconnect: globalThis.fetch.preconnect},
  );
  const mock = spyOn(globalThis, 'fetch').mockImplementation(implementation);
  return {mock, ready, release: () => release()};
}

test('a delayed A download cannot activate after B opens and receives an edit', async () => {
  const m = memory(),
    network = delayedFetch();
  try {
    await m.invoke('activationScope', [11, origin, 1]);
    const a = m.invoke('openProduction', ['https://intent.test', '', EPISODE, origin, 11, 1]);
    await network.ready;
    await m.invoke('activationScope', [12, cachedURL, 2]);
    const b = await m.invoke('openSession', [cached, cachedURL, 12, 2]);
    expect(b.ok).toBe(true);
    expect(b).toMatchObject({
      requested: cachedURL,
      entry: 12,
      intent: 2,
      source: cached,
      beforeSource: 'assets/trial.wav',
    });
    expect((await m.invoke('setGain', [cached, '1', 0.4])).ok).toBe(true);
    network.release();
    const stale = await a;
    expect(stale).toMatchObject({ok: false, requested: origin, entry: 11, intent: 1, source: 'episode:' + EPISODE});
    expect((await m.invoke('project', [])).src).toBe(cached);
    expect((await m.invoke('workspace', [true])).clips[0].gain).toBe(0.4);
    expect((await m.invoke('workspace', [true])).stateCount).toBe(2);
    expect(m.files.has('app:/data/' + JOB + '.wav')).toBe(true);
  } finally {
    network.release();
    network.mock.mockRestore();
  }
});

test('native Back scope invalidates an opening even when it is not replaced by another open', async () => {
  const m = memory(),
    network = delayedFetch();
  try {
    await m.invoke('activationScope', [11, origin, 1]);
    const opening = m.invoke('openProduction', ['https://intent.test', '', EPISODE, origin, 11, 1]);
    await network.ready;
    await m.invoke('activationScope', [1, '/shows', 1]);
    expect((await m.invoke('setGain', ['assets/trial.wav', '1', 0.6])).ok).toBe(true);
    network.release();
    expect((await opening).ok).toBe(false);
    expect((await m.invoke('project', [])).src).toBe('assets/trial.wav');
    expect((await m.invoke('workspace', [false])).clips[0].gain).toBe(0.6);
  } finally {
    network.release();
    network.mock.mockRestore();
  }
});

test('a queued route request cannot reclaim a newer scope or return a different request identity', async () => {
  const m = memory();
  await m.invoke('activationScope', [12, cachedURL, 2]);
  const stale = await m.invoke('activateRoute', [
    '1',
    'assets/trial.wav',
    '/shows/1/episodes/assets%2Ftrial.wav',
    '',
    '',
    11,
    1,
  ]);
  expect(stale).toMatchObject({ok: false, entry: 11, intent: 1, requested: '/shows/1/episodes/assets%2Ftrial.wav'});
  const latest = await m.invoke('activateRoute', ['1', cached, cachedURL, '', '', 12, 2]);
  expect(latest).toMatchObject({
    ok: true,
    entry: 12,
    intent: 2,
    requested: cachedURL,
    location: cachedURL,
    source: cached,
  });
  expect((await m.invoke('project', [])).src).toBe(cached);
});

test('the same-document latest edit survives opening that already active episode', async () => {
  const m = memory();
  expect((await m.invoke('setGain', ['assets/trial.wav', '1', 0.3])).ok).toBe(true);
  await m.invoke('activationScope', [7, '/shows/1', 1]);
  expect((await m.invoke('openSession', ['assets/trial.wav', '/shows/1', 7, 1])).ok).toBe(true);
  expect((await m.invoke('workspace', [true])).clips[0].gain).toBe(0.3);
  expect((await m.invoke('workspace', [true])).stateCount).toBe(2);
});

test('Back during cloud-copy preparation preserves the local episode and its newer edit', async () => {
  const m = memory(),
    network = delayedFetch(),
    url = '/shows/1/episodes/assets%2Ftrial.wav/sync';
  try {
    await m.invoke('activationScope', [9, url, 1]);
    const opening = m.invoke('enableEpisodeSync', ['assets/trial.wav', 'https://intent.test', '', url, 9, 1]);
    await network.ready;
    await m.invoke('activationScope', [3, '/shows/1/episodes/assets%2Ftrial.wav', 1]);
    expect((await m.invoke('setGain', ['assets/trial.wav', '1', 0.7])).ok).toBe(true);
    network.release();
    expect((await opening).ok).toBe(false);
    expect((await m.invoke('project', [])).src).toBe('assets/trial.wav');
    expect((await m.invoke('workspace', [true])).clips[0].gain).toBe(0.7);
  } finally {
    network.release();
    network.mock.mockRestore();
  }
});
