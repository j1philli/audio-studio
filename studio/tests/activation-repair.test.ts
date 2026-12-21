import {test, expect} from 'bun:test';
import {answer, repairEpisodeMedia} from '../app';
import {makeProject, openDocument, commit, editGain, currentProject, removeClip} from '../model';
import {capture, emptyReview} from '../review';
import {defaultLibrary} from '../production';
import {packDocument, unpackDocument} from '../document-codec';
import {workbenchFixture} from '../workbench-fixture';
import {storedState} from '../../service/testing/stored-reviews';
function memory() {
  const files = new Map<string, Uint8Array>(),
    locks = new Map<string, Promise<void>>();
  const put = (path: string, value: unknown) => files.set(path, new TextEncoder().encode(JSON.stringify(value)));
  const storage = {
    fs: {
      readFile: async (path: string) => {
        const b = files.get(path);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b.slice();
      },
      stat: async (path: string) => {
        if (!files.has(path)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return {size: files.get(path)!.length};
      },
      atomicWriteFile: async (path: string, b: Uint8Array) => {
        files.set(path, b.slice());
      },
      flock: async (path: string) => {
        const previous = locks.get(path) || Promise.resolve();
        let release!: () => void;
        locks.set(
          path,
          new Promise<void>(r => {
            release = r;
          }),
        );
        await previous;
        return {
          unlock: async () => {
            release();
          },
        };
      },
    },
  } as any;
  return {files, put, storage, store: {get: async () => 'test-only', set: async () => {}} as any};
}

test.each(['active', 'archived'])(
  'late downloaded episode yields to newer %s edits and their durable archive',
  async location => {
    const m = memory(),
      original = globalThis.fetch,
      ep = '11111111-1111-4111-8111-111111111111',
      job = '22222222-2222-4222-8222-222222222222',
      show = '33333333-3333-4333-8333-333333333333';
    let ready!: () => void, release!: () => void;
    const started = new Promise<void>(r => {
        ready = r;
      }),
      gate = new Promise<void>(r => {
        release = r;
      });
    const library = defaultLibrary();
    library.shows[0].remoteId = show;
    m.put('app:/data/production.json', library);
    const p = {...makeProject(), showId: '1', src: 'episode:' + ep};
    p.assets = p.assets.map(a => ({...a, id: '1'}));
    p.segments = p.segments.map(s => ({...s, assetId: '1'}));
    try {
      globalThis.fetch = (async (url: any) => {
        if (String(url).includes('/v1/audio/')) {
          ready();
          await gate;
          return new Response(new Uint8Array([1, 2, 3]));
        }
        return Response.json({
          id: ep,
          title: p.episode,
          show: {id: show, name: p.title},
          status: 'ready_for_review',
          pause: 0,
          audioRevision: 0,
          lines: [
            {
              id: '1',
              speaker: 'Maya',
              text: 'Whole line',
              originalJobId: job,
              jobId: job,
              project: {duration: p.duration, peaks: [0.5]},
            },
          ],
        });
      }) as any;
      const opening = answer('openProduction', ['https://service.test', '', ep, '', 0, 1], m.store, m.storage);
      await started;
      library.sessions = [{src: p.src, title: p.episode, path: 'app:/data/a.json', showId: '1', showName: p.title}];
      m.put('app:/data/production.json', library);
      m.put('app:/data/a.json', openDocument(p));
      expect((await answer('activateRoute', ['1', p.src, '', '', '', 0, 2], m.store, m.storage)).ok).toBe(true);
      expect((await answer('setGain', [p.src, '1', 0.25], m.store, m.storage)).ok).toBe(true);
      if (location === 'archived')
        expect(
          (await answer('activateRoute', ['1', 'assets/trial.wav', '', '', '', 0, 3], m.store, m.storage)).ok,
        ).toBe(true);
      release();
      expect((await opening).ok).toBe(false);
      expect((await answer('project', [], m.store, m.storage)).src).toBe(
        location === 'active' ? p.src : 'assets/trial.wav',
      );
      if (location === 'active') {
        expect((await answer('workspace', [false], m.store, m.storage)).clips[0].gain).toBe(0.25);
        expect((await answer('workspace', [true], m.store, m.storage)).stateCount).toBe(2);
      }
      expect((await answer('activateRoute', ['1', 'assets/trial.wav', '', '', '', 0, 4], m.store, m.storage)).ok).toBe(
        true,
      );
      expect((await answer('openSession', [p.src, '', 0, 5], m.store, m.storage)).ok).toBe(true);
      expect((await answer('workspace', [false], m.store, m.storage)).clips[0].gain).toBe(0.25);
      expect((await answer('workspace', [true], m.store, m.storage)).stateCount).toBe(2);
    } finally {
      release();
      globalThis.fetch = original;
    }
  },
);
const ep = '11111111-1111-4111-8111-111111111111',
  job = '22222222-2222-4222-8222-222222222222';
function setup() {
  const m = memory(),
    p = {...makeProject(), src: 'episode:' + ep, showId: '1'};
  p.assets = p.assets.map(a => ({...a, id: '1', src: 'app:/data/' + job + '.wav'}));
  p.segments = p.segments.map(c => ({...c, assetId: '1'}));
  const doc = commit(openDocument(p), editGain(p, '1', 0.25), 'Quieter');
  m.put('app:/data/project.json', packDocument(doc));
  m.put('app:/data/review.json', {projects: {[p.src]: {markers: [], directions: {'1': 'Warm'}}}});
  const asset = p.assets[0];
  m.put('app:/data/takes.json', {
    nextRequest: 1,
    entries: {
      [p.src + ':1']: {
        audioRevision: 0,
        total: 1,
        takes: [
          {
            id: job,
            original: true,
            text: p.segments[0].text,
            direction: 'Warm',
            status: 'succeeded',
            error: '',
            created: 0,
            reserved: 0,
            duration: asset.duration,
            sourceStart: 1,
            sourceEnd: 3,
            adopted: true,
            asset,
          },
        ],
      },
    },
  });
  return {...m, p: currentProject(doc)};
}
test('missing candidate audio is not labelled cached and audition repairs its immutable recording', async () => {
  const m = setup(),
    original = globalThis.fetch,
    body = m.files.get('app:/data/project.json')!.slice(),
    review = m.files.get('app:/data/review.json')!.slice();
  let requests = 0;
  try {
    expect((await answer('takePanel', [m.p.src, m.p.revision, '1', 3], m.store, m.storage)).takes[0].cached).toBe(
      false,
    );
    globalThis.fetch = (async (url: any) => {
      expect(String(url)).toEndWith('/v1/audio/' + job);
      requests++;
      return new Response(new Uint8Array([1, 2, 3]));
    }) as any;
    const result = await answer(
      'buildAudition',
      [m.p.src, m.p.revision, '1', job, 'candidate', false, false, '', 'https://service.test', '', 1],
      m.store,
      m.storage,
    );
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.spec).clips[0].sourceStart).toBe(1);
    expect(JSON.parse(result.spec).clips[0].sourceEnd).toBe(3);
    expect(requests).toBe(1);
    expect((await answer('takePanel', [m.p.src, m.p.revision, '1', 3], m.store, m.storage)).takes[0].cached).toBe(true);
    expect(m.files.get('app:/data/project.json')).toEqual(body);
    expect(m.files.get('app:/data/review.json')).toEqual(review);
  } finally {
    globalThis.fetch = original;
  }
});
test('opening an edited episode repairs missing job audio without rebuilding its timeline or history', async () => {
  const m = setup(),
    original = globalThis.fetch,
    body = m.files.get('app:/data/project.json')!.slice(),
    review = m.files.get('app:/data/review.json')!.slice();
  let requests = 0;
  try {
    globalThis.fetch = (async (url: any) => {
      expect(String(url)).toEndWith('/v1/audio/' + job);
      requests++;
      return new Response(new Uint8Array([1, 2, 3]));
    }) as any;
    expect((await answer('openProduction', ['https://service.test', '', ep, '', 0, 6], m.store, m.storage)).ok).toBe(
      true,
    );
    expect(requests).toBe(1);
    expect((await answer('workspace', [false], m.store, m.storage)).clips[0].gain).toBe(0.25);
    expect((await answer('workspace', [true], m.store, m.storage)).stateCount).toBe(2);
    expect(m.files.get('app:/data/project.json')).toEqual(body);
    expect(m.files.get('app:/data/review.json')).toEqual(review);
  } finally {
    globalThis.fetch = original;
  }
});
test('repair refuses to fabricate a missing imported recording and leaves the edit intact', async () => {
  const m = memory(),
    p = makeProject(),
    original = globalThis.fetch;
  let requests = 0;
  p.assets[0].src = 'app:/data/import-original.wav';
  m.put('app:/data/project.json', packDocument(openDocument(p)));
  const body = m.files.get('app:/data/project.json')!.slice();
  try {
    globalThis.fetch = (async () => {
      requests++;
      throw new Error('No provider requests');
    }) as any;
    await expect(repairEpisodeMedia(m.storage, p.src, 'https://service.test', '', m.store)).rejects.toThrow(
      'imported recording',
    );
    expect(requests).toBe(0);
    expect(m.files.get('app:/data/project.json')).toEqual(body);
  } finally {
    globalThis.fetch = original;
  }
});
test('many independent cached recordings validate with bounded concurrency and external deletion remains visible', async () => {
  const m = memory(),
    base = makeProject(),
    count = 600;
  const p = {
    ...base,
    src: 'local:many-assets',
    duration: count,
    assets: Array.from({length: count}, (_, i) => ({
      ...base.assets[0],
      id: String(i),
      src: 'app:/data/asset-' + i + '.wav',
    })),
    segments: Array.from({length: count}, (_, i) => ({
      ...base.segments[0],
      id: String(i + 1),
      assetId: String(i),
      start: i,
      end: i + 1,
      sourceStart: 0,
      sourceEnd: 1,
    })),
  };
  m.put('app:/data/project.json', packDocument(openDocument(p)));
  for (const asset of p.assets) m.files.set(asset.src, new Uint8Array([1]));
  const stat = m.storage.fs.stat;
  let active = 0,
    maximum = 0,
    checked = 0;
  m.storage.fs.stat = async (path: string) => {
    active++;
    maximum = Math.max(maximum, active);
    checked++;
    try {
      await Promise.resolve();
      await Promise.resolve();
      return await stat(path);
    } finally {
      active--;
    }
  };
  expect((await answer('setGain', [p.src, '1', 0.5], m.store, m.storage)).ok).toBe(true);
  expect(checked).toBe(count);
  expect(maximum).toBe(16);
  expect(active).toBe(0);
  m.files.delete(p.assets[50].src);
  expect((await answer('setGain', [p.src, '1', 0.25], m.store, m.storage)).ok).toBe(false);
  expect(active).toBe(0);
  expect((await answer('workspace', [false], m.store, m.storage)).clips[0].gain).toBe(0.5);
});
test('synthetic generators refuse invalid counts or source ranges before a scale archive is used', () => {
  expect(() => workbenchFixture(10, 10)).toThrow('source range');
  expect(() => workbenchFixture(60, 0)).toThrow('2–2,000');
  expect(() => workbenchFixture(60, 2001)).toThrow('2–2,000');
  for (const minutes of [10, 60] as const) {
    const project = workbenchFixture(minutes);
    expect(unpackDocument(packDocument(openDocument(project))).states[0].project).toEqual(project);
  }
});

function historySetup(allMissing = false) {
  const m = memory(),
    base = makeProject(),
    a = '22222222-2222-4222-8222-222222222222',
    b = '33333333-3333-4333-8333-333333333333';
  const p = {
    ...base,
    src: 'episode:' + ep,
    assets: [
      {...base.assets[0], id: '1', src: 'app:/data/' + a + '.wav'},
      {...base.assets[0], id: '2', src: 'app:/data/' + b + '.wav'},
    ],
    segments: base.segments.slice(0, 2).map((c, i) => ({...c, assetId: String(i + 1)})),
  };
  const doc = commit(openDocument(p), removeClip(p, '1'), 'Remove first passage');
  m.put('app:/data/project.json', packDocument(doc));
  const note = {...capture(p, 1, 1, 2, 'fix', false, true, ''), id: '1', comment: 'Keep the original reference.'};
  m.put('app:/data/review.json', {projects: {[p.src]: {...emptyReview(), markers: [note]}}});
  if (!allMissing) m.files.set(p.assets[1].src, new Uint8Array([1]));
  return {...m, p: currentProject(doc), a, b};
}
test('healthy current playback can repair removed-passage history and heard notes without rewriting either file', async () => {
  const m = historySetup(),
    original = globalThis.fetch,
    body = m.files.get('app:/data/project.json')!.slice(),
    notes = m.files.get('app:/data/review.json')!.slice();
  let requests = 0;
  const args = [m.p.src, m.p.revision, '2', '0', 'history', true, false, '', 'https://service.test', '', 1] as [
    string,
    number,
    string,
    string,
    string,
    boolean,
    boolean,
    string,
    string,
    string,
    number,
  ];
  try {
    globalThis.fetch = (async (url: any) => {
      requests++;
      expect(String(url)).toEndWith('/v1/audio/' + m.a);
      return new Response(new Uint8Array([1]));
    }) as any;
    expect((await answer('validateEpisode', [m.p.src, '1'], m.store, m.storage)).ok).toBe(true);
    expect((await answer('buildAudition', args, m.store, m.storage)).ok).toBe(false);
    expect(
      (
        await answer(
          'buildAudition',
          [...args.slice(0, 3), '1', 'note', ...args.slice(5)] as typeof args,
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(false);
    expect(requests).toBe(0);
    expect((await answer('repairMedia', [m.p.src, 'https://service.test', ''], m.store, m.storage)).ok).toBe(true);
    expect(requests).toBe(1);
    expect(m.files.get('app:/data/project.json')).toEqual(body);
    expect(m.files.get('app:/data/review.json')).toEqual(notes);
    expect((await answer('buildAudition', args, m.store, m.storage)).ok).toBe(true);
    expect(
      (
        await answer(
          'buildAudition',
          [...args.slice(0, 3), '1', 'note', ...args.slice(5)] as typeof args,
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    expect((await answer('historyStep', [m.p.src, 'undo'], m.store, m.storage)).ok).toBe(true);
    expect((await answer('workspace', [true], m.store, m.storage)).clips).toHaveLength(2);
  } finally {
    globalThis.fetch = original;
  }
});
test('repair batches missing recordings and retries only the failed file', async () => {
  const m = historySetup(true);
  const saved = unpackDocument(JSON.parse(new TextDecoder().decode(m.files.get('app:/data/project.json'))));
  const original = saved.states[0].project;
  m.put('app:/data/project.json', packDocument(openDocument(original)));
  const batches: string[][] = [];
  const native = {
    available: true,
    call: () => ({}),
    watch: () => {},
    later: async (request: Record<string, unknown>) => {
      if (request.op === 'verifyDownload') return {ok: true};
      if (request.op !== 'downloadFiles') throw new Error('Unexpected native request');
      const files = request.files as {path: string; to: string}[];
      batches.push(files.map(f => f.path));
      return {
        files: files.map(f => {
          if (batches.length === 1 && f.path.endsWith(m.a)) return {to: f.to, ok: false, kind: 'status', status: 404};
          m.files.set(f.to, new Uint8Array([1]));
          return {to: f.to, ok: true, bytes: 1};
        }),
      };
    },
  };
  const repair = () => repairEpisodeMedia(m.storage, original.src, 'https://service.test', '', m.store, native);
  await expect(repair()).rejects.toThrow('current episode recording ' + m.a.slice(0, 8));
  expect(m.files.has('app:/data/' + m.b + '.wav')).toBe(true);
  await repair();
  expect(batches).toEqual([['/v1/audio/' + m.a, '/v1/audio/' + m.b], ['/v1/audio/' + m.a]]);
});

test('required recordings repair first and a history-only failure names the recording while keeping completed work', async () => {
  const m = historySetup(true),
    original = globalThis.fetch,
    body = m.files.get('app:/data/project.json')!.slice(),
    seen: string[] = [];
  try {
    globalThis.fetch = (async (url: any) => {
      const id = String(url).split('/').at(-1)!;
      seen.push(id);
      return id === m.b ? new Response(new Uint8Array([1])) : new Response(null, {status: 404});
    }) as any;
    const result = await answer('repairMedia', [m.p.src, 'https://service.test', ''], m.store, m.storage);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('history recording ' + m.a.slice(0, 8));
    expect(seen).toEqual([m.b, m.a]);
    expect((await answer('validateEpisode', [m.p.src, '1'], m.store, m.storage)).ok).toBe(true);
    expect(m.files.get('app:/data/project.json')).toEqual(body);
  } finally {
    globalThis.fetch = original;
  }
});
test('a missing registered archive is unregistered with an actionable message and can be downloaded from its show', async () => {
  const original = globalThis.fetch,
    remoteShow = '44444444-4444-4444-8444-444444444444';
  function stale() {
    const m = memory(),
      library = defaultLibrary();
    library.shows[0].remoteId = remoteShow;
    library.sessions = [
      {
        src: 'episode:' + ep,
        title: 'Missing saved edit',
        path: 'app:/data/missing-edit.json',
        showId: '1',
        showName: library.shows[0].name,
      },
    ];
    library.episodes = [
      {
        id: ep,
        showId: '1',
        remoteShowId: remoteShow,
        showName: library.shows[0].name,
        title: 'Episode',
        status: 'ready_for_review',
        lineCount: 1,
        completed: 1,
        reserved: 1,
        created: 0,
      },
    ];
    m.put('app:/data/production.json', library);
    return m;
  }
  try {
    for (const [source, args] of [
      ['openSession', ['episode:' + ep]],
      ['activateRoute', ['1', 'episode:' + ep, '', '', '']],
      ['repairMedia', ['episode:' + ep, 'https://service.test', '']],
    ] as const) {
      const m = stale();
      const reply = await (answer as any)(source, args, m.store, m.storage);
      expect(reply.ok).toBe(false);
      expect(reply.error).toContain('saved edit file is missing');
      expect((await storedState(m.storage, 'app:/data/production.json')).sessions).toHaveLength(0);
      expect(
        (await answer('navigation', [], m.store, m.storage)).episodes.find(e => e.source === 'episode:' + ep)?.cached,
      ).toBe(false);
    }
    const m = stale(),
      metadata = makeProject();
    let audio = 0;
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('/v1/audio/')) {
        audio++;
        return new Response(new Uint8Array([1]));
      }
      return Response.json({
        id: ep,
        title: 'Cloud episode',
        show: {id: remoteShow, name: 'Show'},
        status: 'ready_for_review',
        pause: 0,
        audioRevision: 0,
        lines: [
          {
            id: '1',
            speaker: 'Maya',
            text: 'Cloud source',
            originalJobId: job,
            jobId: job,
            project: {duration: metadata.duration, peaks: [0.5]},
          },
        ],
      });
    }) as any;
    expect((await answer('openProduction', ['https://service.test', '', ep, '', 0, 7], m.store, m.storage)).ok).toBe(
      true,
    );
    expect(audio).toBe(1);
    expect((await answer('project', [], m.store, m.storage)).src).toBe('episode:' + ep);
  } finally {
    globalThis.fetch = original;
  }
});

test('repair reports missing imported history even when the current episode is playable', async () => {
  const m = memory(),
    p = makeProject();
  p.assets[0].src = 'app:/data/import-original.wav';
  const doc = commit(openDocument(p), {...p, segments: []}, 'Remove imported passages');
  m.put('app:/data/project.json', packDocument(doc));
  const before = m.files.get('app:/data/project.json')!.slice();
  await expect(repairEpisodeMedia(m.storage, p.src, 'https://service.test', '', m.store)).rejects.toThrow(
    'retained history',
  );
  expect(m.files.get('app:/data/project.json')).toEqual(before);
});
