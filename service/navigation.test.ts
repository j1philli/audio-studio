import {savedProject} from './test-project';
import {setComment} from './testing/review';
import {test, expect} from 'bun:test';
import {answer} from '../studio/app';
import {makeProject, openDocument} from '../studio/model';
import {defaultLibrary, createLocalShow} from '../studio/production';
import {episodePath, viewLocation, navigationIndex} from '../studio/navigation';
import {listeningState, saveListening} from '../studio/listening';
import type {Storage, Store} from '../studio/app.contract.d.ts';
import {wroteBehind} from './testing/external-write';
function memory() {
  const locks = new Map<string, Promise<void>>();
  const flock = async (key: string) => {
    const previous = locks.get(key) || Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>(resolve => {
      release = resolve;
    });
    locks.set(key, next);
    await previous;
    return {
      unlock: async () => {
        release();
      },
    };
  };
  const files = new Map<string, Uint8Array>(),
    put = (p: string, v: unknown) => (
      files.set(p, new TextEncoder().encode(JSON.stringify(v))), wroteBehind(storage, p)
    );
  const storage = {
    fs: {
      flock,
      readFile: async (p: string) => {
        const v = files.get(p);
        if (!v) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return v;
      },
      stat: async (p: string) => {
        if (!files.has(p)) throw Object.assign(new Error('Missing audio'), {code: 'ENOENT'});
        return {size: files.get(p)!.length};
      },
      atomicWriteFile: async (p: string, v: Uint8Array) => {
        files.set(p, v.slice());
      },
    },
  } as unknown as Storage;
  const store = {get: () => null, set: () => {}, forget: () => {}} as unknown as Store;
  return {files, put, storage, store};
}
test('a delayed drag cannot overwrite a newer edit and full episodes refuse import before native copying', async () => {
  const m = memory(),
    p = makeProject();
  expect((await answer('setGain', [p.src, '1', 0.5], m.store, m.storage)).ok).toBe(true);
  expect((await answer('setTimingAtRevision', [p.src, 0, '1', 1, 0, 2], m.store, m.storage)).ok).toBe(false);
  expect((await answer('workspace', [true], m.store, m.storage)).history).toHaveLength(2);
  expect((await savedProject(m.store, m.storage)).segments[0].start).toBe(0);
  m.put(
    'app:/data/project.json',
    openDocument({...p, segments: Array.from({length: 2000}, (_, i) => ({...p.segments[0], id: String(i + 1)}))}),
  );
  let copied = false;
  const native = {
    available: true,
    later: async () => {
      copied = true;
      throw new Error('Unexpected copy');
    },
  };
  const reply = await answer(
    'importRecording',
    [p.src, 'app:/tmp/picked/full.wav', 'Full.wav'],
    m.store,
    m.storage,
    native as any,
  );
  expect(reply.ok).toBe(false);
  expect(reply.error).toContain('2,000 clips');
  expect(copied).toBe(false);
  expect((await answer('workspace', [true], m.store, m.storage)).history).toHaveLength(1);
});
test('cached links validate show ownership and stale writes cannot rebind to the active episode', async () => {
  const m = memory(),
    original = makeProject(),
    other = {...makeProject(), src: 'local:second', showId: '2', title: 'Second show', episode: 'Second episode'};
  const library = createLocalShow(defaultLibrary(), 'Second show');
  library.sessions = [
    {src: other.src, title: other.episode, path: 'app:/data/second.json', showId: '2', showName: 'Second show'},
  ];
  m.put('app:/data/production.json', library);
  m.put('app:/data/second.json', openDocument(other));
  expect((await answer('activateRoute', ['1', other.src, '', '', '', 0, 1], m.store, m.storage)).ok).toBe(false);
  expect((await savedProject(m.store, m.storage)).src).toBe(original.src);
  expect((await answer('activateRoute', ['2', other.src, '', '', '', 0, 2], m.store, m.storage)).ok).toBe(true);
  expect((await answer('setGain', [original.src, '1', 0.25], m.store, m.storage)).ok).toBe(false);
  expect((await answer('setDirection', [original.src, '1', 'Stale'], m.store, m.storage)).ok).toBe(false);
  expect((await setComment([original.src, '1', 'Stale'], m.store, m.storage)).ok).toBe(false);
  expect(
    (await answer('captureNote', [original.src, 0, 1, 0, 0, 'fix', false, false, '', ''], m.store, m.storage)).ok,
  ).toBe(false);
  expect((await answer('workspace', [true], m.store, m.storage)).clips[0].gain).toBe(1);
  expect((await answer('historyStep', [original.src, 'undo'], m.store, m.storage)).ok).toBe(false);
  expect((await answer('activateRoute', ['1', original.src, '', '', '', 0, 3], m.store, m.storage)).ok).toBe(true);
  expect((await savedProject(m.store, m.storage)).src).toBe(original.src);
  expect((await answer('activateRoute', ['1', 'unknown', '', '', '', 0, 4], m.store, m.storage)).ok).toBe(false);
});
test('an unavailable cached recording fails without activating its document', async () => {
  const m = memory(),
    other = {
      ...makeProject(),
      src: 'local:missing',
      assets: [{...makeProject().assets[0], src: 'app:/data/missing.wav'}],
    };
  const library = defaultLibrary();
  library.sessions = [
    {src: other.src, title: other.episode, path: 'app:/data/missing.json', showId: '1', showName: other.title},
  ];
  m.put('app:/data/production.json', library);
  m.put('app:/data/missing.json', openDocument(other));
  expect((await answer('activateRoute', ['1', other.src, '', '', '', 0, 5], m.store, m.storage)).ok).toBe(false);
  expect((await savedProject(m.store, m.storage)).src).toBe('assets/trial.wav');
});
test('range, views and reading bookmarks persist by episode with legacy defaults', async () => {
  const m = memory(),
    one = 'assets/trial.wav',
    two = 'episode:second';
  await saveListening(m.storage, {
    source: one,
    at: 6.25,
    selected: '2',
    mode: 'arrange',
    rangeStart: 1,
    rangeEnd: 2,
    reviewRange: true,
    windowStart: 3,
    zoom: 4,
    follow: false,
    scoreKey: 'p2',
    scoreOffset: 32,
    arrangeScroll: 100,
    location: episodePath('1', one) + '/passage/2',
  });
  await saveListening(m.storage, {source: two, at: 1, selected: '1', mode: 'listen'});
  const restored = await listeningState(m.storage, one);
  expect(restored.rangeEnd).toBe(2);
  expect(restored.windowStart).toBe(3);
  expect(restored.scoreKey).toBe('p2');
  expect(restored.follow).toBe(false);
  expect((await listeningState(m.storage, two)).reviewRange).toBe(false);
  expect(viewLocation('1', one, '/shows/2/episodes/other')).toBe(episodePath('1', one));
  expect(navigationIndex(makeProject(), defaultLibrary()).episodes[0].showId).toBe('1');
});
test('current missing audio is detected before editing; unused historical assets do not block playback', async () => {
  const m = memory(),
    p = makeProject();
  p.assets[0].src = 'app:/data/absent.wav';
  m.put('app:/data/project.json', openDocument(p));
  expect((await answer('validateEpisode', [p.src, '1'], m.store, m.storage)).ok).toBe(false);
  expect((await answer('activateRoute', ['1', p.src, '', '', '', 0, 6], m.store, m.storage)).ok).toBe(false);
  expect((await answer('openSession', [p.src, '', 0, 7], m.store, m.storage)).ok).toBe(false);
  expect((await answer('setGain', [p.src, '1', 0.5], m.store, m.storage)).ok).toBe(false);
  p.assets[0].src = 'assets/trial.wav';
  p.assets.push({...p.assets[0], id: 'unused', src: 'app:/data/unneeded.wav'});
  m.put('app:/data/project.json', openDocument(p));
  expect((await answer('validateEpisode', [p.src, '1'], m.store, m.storage)).ok).toBe(true);
});
test('delayed draft, cast, import and cloud preparation requests cannot edit a newly selected draft', async () => {
  const m = memory();
  expect((await answer('draftField', ['1', '1', 'newEpisode', '', 'test'], m.store, m.storage)).ok).toBe(true);
  m.put('app:/tmp/picked/script.txt', 'Maya: Stale import.');
  for (const [name, args] of [
    ['draftField', ['1', '1', 'script', 'Maya: Stale edit.', 'test']],
    ['castField', ['1', '1', 'Maya', 'voiceId', 'wrong-voice', 'test']],
    ['detectSpeakers', ['1', '1', 'test']],
    ['importScript', ['1', '1', 'app:/tmp/picked/script.txt', 'script.txt', 'test']],
    ['prepareProduction', ['1', '1', 'https://invalid.test', '', 'test']],
    ['chooseShow', ['1', '1', '1', 'test']],
  ] as const)
    expect((await (answer as any)(name, args, m.store, m.storage)).ok).toBe(false);
  const view = await answer('production', [], m.store, m.storage);
  expect(view.draftId).toBe('2');
  expect(view.script).toBe('');
  expect(view.cast[0].voiceId).toBe('');
});
test('cloud ownership uses stable remote IDs even when names collide', () => {
  const l = createLocalShow(defaultLibrary(), 'Signal & Sound');
  l.shows[1].remoteId = 'remote-two';
  l.episodes = [
    {
      id: 'ep-two',
      remoteShowId: 'remote-two',
      showName: 'Signal & Sound',
      title: 'Episode',
      status: 'ready_for_review',
      lineCount: 1,
      completed: 1,
      reserved: 1,
      created: 0,
    },
  ];
  expect(navigationIndex(makeProject(), l).episodes.find(e => e.source === 'episode:ep-two')?.showId).toBe('2');
  l.shows[1].name = 'Renamed';
  expect(navigationIndex(makeProject(), l).episodes.find(e => e.source === 'episode:ep-two')?.showId).toBe('2');
  expect(viewLocation('1', 'assets/trial.wav', episodePath('1', 'assets/trial.wav') + '/export')).toBe(
    episodePath('1', 'assets/trial.wav'),
  );
});

test('import and activation serialize so a delayed native copy cannot land in another episode', async () => {
  const m = memory(),
    p = makeProject(),
    other = {...makeProject(), src: 'local:other'};
  const l = defaultLibrary();
  l.sessions = [
    {src: other.src, title: other.episode, path: 'app:/data/other.json', showId: '1', showName: other.title},
  ];
  m.put('app:/data/production.json', l);
  m.put('app:/data/other.json', openDocument(other));
  let release!: () => void, start!: () => void;
  const started = new Promise<void>(r => {
      start = r;
    }),
    blocked = new Promise<void>(r => {
      release = r;
    });
  const native = {
    available: true,
    later: async () => {
      start();
      await blocked;
      m.files.set('app:/data/import.wav', new Uint8Array([1]));
      return {id: 'import', src: 'app:/data/import.wav', duration: 1, peaks: [0.1]};
    },
  };
  const importing = answer(
    'importRecording',
    [p.src, 'app:/tmp/picked/audio.wav', 'Recording'],
    m.store,
    m.storage,
    native as any,
  );
  await started;
  const switching = answer('activateRoute', ['1', other.src, '', '', '', 0, 8], m.store, m.storage);
  release();
  expect((await importing).ok).toBe(true);
  expect((await switching).ok).toBe(true);
  expect((await savedProject(m.store, m.storage)).assets.some(a => a.id === 'import')).toBe(false);
  expect((await answer('activateRoute', ['1', p.src, '', '', '', 0, 9], m.store, m.storage)).ok).toBe(true);
  expect((await savedProject(m.store, m.storage)).assets.some(a => a.id === 'import')).toBe(true);
});
test('re-downloading an immutable job preserves edits, notes and history both active and archived', async () => {
  const m = memory(),
    id = '00000000-0000-0000-0000-000000000123',
    metadata = await Bun.file('studio/fixture.json').json();
  let audioRequests = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === '/v1/latest') return Response.json({id, project: metadata});
      audioRequests++;
      return new Response(new Uint8Array([1, 2, 3]));
    },
  });
  const store = {get: () => 'test', set: () => {}} as unknown as Store;
  try {
    expect((await answer('download', [server.url.origin, ''], store, m.storage)).ok).toBe(true);
    const src = (await savedProject(store, m.storage)).src;
    await answer('setGain', [src, '1', 0.5], store, m.storage);
    await answer('setTiming', [src, '1', 0.25, 0, 2], store, m.storage);
    const p = await savedProject(store, m.storage);
    await answer('captureNote', [src, p.revision, 0.5, 0, 0, 'fix', false, false, '', ''], store, m.storage);
    const before = await answer('workspace', [true], store, m.storage);
    expect((await answer('download', [server.url.origin, ''], store, m.storage)).ok).toBe(true);
    expect((await answer('workspace', [true], store, m.storage)).history).toEqual(before.history);
    expect((await answer('workspace', [true], store, m.storage)).markers).toEqual(before.markers);
    expect((await answer('workspace', [true], store, m.storage)).clips[0].gain).toBe(0.5);
    await answer('openSession', ['assets/trial.wav', '', 0, 10], store, m.storage);
    expect((await answer('download', [server.url.origin, ''], store, m.storage)).ok).toBe(true);
    expect((await answer('workspace', [true], store, m.storage)).history).toEqual(before.history);
    expect((await answer('workspace', [true], store, m.storage)).clips[0].start).toBe(0.25);
    expect(audioRequests).toBe(1);
  } finally {
    server.stop(true);
  }
});

test('review and history details restore, while task sheets are never listening bookmarks', () => {
  const root = episodePath('1', 'assets/trial.wav');
  for (const suffix of ['/review/note/1', '/review/receipt/delivery-1', '/history/2'])
    expect(viewLocation('1', 'assets/trial.wav', root + suffix)).toBe(root + suffix);
  for (const suffix of ['/review/send', '/range', '/outline', '/import', '/export'])
    expect(viewLocation('1', 'assets/trial.wav', root + suffix)).toBe(root);
});
