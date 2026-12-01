import {savedProject} from './test-project';
import {setComment, sendReview} from './testing/review';
import {test, expect} from 'bun:test';
import {answer} from '../studio/app';
import {
  defaultLibrary,
  normalizeLibrary,
  newDraft,
  chooseDraft,
  productionView,
  setDraft,
  setMember,
  detectCast,
  createLocalShow,
  useCloudShow,
} from '../studio/production';
import type {Storage, Store} from '../studio/app.contract.d.ts';
import {createService} from './server';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
function memory() {
  const files = new Map<string, Uint8Array>(),
    secrets = new Map<string, string>();
  const storage = {
    fs: {
      readFile: async (path: string) => {
        const b = files.get(path);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      atomicWriteFile: async (path: string, b: Uint8Array) => {
        files.set(path, b.slice());
      },
      flock: async () => ({unlock: async () => {}}),
    },
  } as unknown as Storage;
  const store = {
    get: (key: string) => secrets.get(key) || null,
    set: (key: string, value: string) => secrets.set(key, value),
  } as unknown as Store;
  return {files, storage, store};
}
test('offline script and show edits preserve cast personalities and cloud conflict copies', () => {
  let l = defaultLibrary();
  l = setMember(l, 'Maya', 'voiceId', 'consistent-voice');
  l = setDraft(l, 'script', 'Guest: A new guest.');
  l = detectCast(l);
  expect(l.shows[0].cast[0].voiceId).toBe('consistent-voice');
  expect(l.shows[0].cast[2].name).toBe('Guest');
  expect(productionView(l).issues).toContain('Choose a Fish voice ID for Guest.');
  l = createLocalShow(l, 'Second show');
  expect(l.shows[0].cast[0].voiceId).toBe('consistent-voice');
  expect(l.shows[1].cast[0].voiceId).toBe('');
  l = {
    ...l,
    cloudShows: [
      {
        id: 'cloud',
        revision: 3,
        name: 'Remote cast',
        cast: [{name: 'Narrator', voiceId: 'remote', personality: 'Measured'}],
      },
    ],
  };
  l = useCloudShow(l, 'cloud');
  expect(l.shows).toHaveLength(3);
  expect(l.shows[0].cast[0].voiceId).toBe('consistent-voice');
  expect(l.shows[2].remoteRevision).toBe(3);
});
test('offline draft persists and service failures keep all local fields', async () => {
  const m = memory();
  await answer('draftField', ['1', '1', 'script', 'Maya: A supplied line.', 'client-one'], m.store, m.storage);
  await answer('castField', ['1', '1', 'Maya', 'voiceId', 'voice-maya', 'client-one'], m.store, m.storage);
  const r = await answer('prepareProduction', ['1', '1', 'https://invalid.test', '', 'client-one'], m.store, m.storage);
  expect(r.ok).toBe(false);
  expect(r.error).toContain('Pair this device');
  const view = await answer('production', [], m.store, m.storage);
  expect(view.script).toBe('Maya: A supplied line.');
  expect(view.cast[0].voiceId).toBe('voice-maya');
});
test('native data flow downloads every generated line, publishes review context explicitly, and restores previous edits offline', async () => {
  const dir = mkdtempSync(`${tmpdir()}/native-production-`),
    fixture = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  const fish = {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text', 'voice_id'],
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
          additionalProperties: false,
        },
      },
    ],
    call: async () => ({structuredContent: {audio_url: 'https://audio.test/line.wav'}}),
  } as any;
  const service = createService({dir, token: 'native-flow', fish});
  service.worker.download = async () => new Response(fixture);
  const server = Bun.serve({port: 0, fetch: service.fetch}),
    endpoint = server.url.origin,
    m = memory();
  m.store.set('trial.service', 'native-flow');
  try {
    await answer('setGain', [(await savedProject(m.store, m.storage)).src, '2', 0.5], m.store, m.storage);
    await answer(
      'draftField',
      ['1', '1', 'script', 'Maya: Welcome.\nEli: Glad to join.', 'client-flow'],
      m.store,
      m.storage,
    );
    await answer('castField', ['1', '1', 'Maya', 'voiceId', 'voice-maya', 'client-flow'], m.store, m.storage);
    await answer('castField', ['1', '1', 'Eli', 'voiceId', 'voice-eli', 'client-flow'], m.store, m.storage);
    expect((await answer('prepareProduction', ['1', '1', endpoint, '', 'client-flow'], m.store, m.storage)).ok).toBe(
      true,
    );
    const id = (await answer('production', [], m.store, m.storage)).episodeId;
    expect(id).not.toBe('');
    expect((await answer('generateProduction', [endpoint, '', id, 'client-flow'], m.store, m.storage)).ok).toBe(true);
    await service.worker.tick();
    await service.worker.tick();
    await service.worker.tick();
    expect((await answer('openProduction', [endpoint, '', id, '', 0, 1], m.store, m.storage)).ok).toBe(true);
    let project = await savedProject(m.store, m.storage);
    expect(project.assets).toHaveLength(2);
    expect(project.segments.map(s => s.speaker)).toEqual(['Maya', 'Eli']);
    expect(project.segments[1].start - project.segments[0].end).toBeCloseTo(0.35, 6);
    await answer(
      'captureNote',
      [project.src, project.revision, 1, 1, 2, 'fix', false, true, '', ''],
      m.store,
      m.storage,
    );
    await setComment([(await savedProject(m.store, m.storage)).src, '1', 'More breathing room.'], m.store, m.storage);
    expect(service.production.episode(id).feedback).toHaveLength(0);
    expect(
      (
        await sendReview(
          [(await savedProject(m.store, m.storage)).src, endpoint, '', 'native-test-client'],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    const ep = service.production.episode(id);
    expect(ep.feedback[0].comment).toBe('More breathing room.');
    expect(ep.reviews[0].timeline.clips).toHaveLength(2);
    await answer('setGain', [(await savedProject(m.store, m.storage)).src, '1', 0.75], m.store, m.storage);
    await answer('openSession', ['assets/trial.wav', '', 0, 2], m.store, m.storage);
    project = await savedProject(m.store, m.storage);
    expect(project.segments[1].gain).toBe(0.5);
    server.stop(true);
    expect((await answer('openProduction', [endpoint, '', id, '', 0, 3], m.store, m.storage)).ok).toBe(true);
    project = await savedProject(m.store, m.storage);
    expect(project.segments[0].gain).toBe(0.75);
  } finally {
    server.stop(true);
    service.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);

test('shared show changes invalidate every saved draft and advance preparation request identities', () => {
  let l = normalizeLibrary(defaultLibrary());
  l = {...l, draft: {...l.draft, episodeId: 'prepared-a'}};
  l = newDraft(l);
  const b = l.draft.id;
  l = {...l, draft: {...l.draft, episodeId: 'prepared-b'}};
  const assertBoth = (before: typeof l, after: typeof l) => {
    for (const id of ['1', b]) {
      const old = chooseDraft(before, id).draft,
        next = chooseDraft(after, id).draft;
      expect(next.episodeId).toBe('');
      expect(next.revision).toBe(old.revision + 1);
    }
  };
  for (const change of [
    (x: typeof l) => setMember(x, 'Maya', 'voiceId', 'new-voice'),
    (x: typeof l) => setMember(x, 'Maya', 'personality', 'A new recurring personality'),
    (x: typeof l) => setDraft(x, 'showName', 'Renamed show'),
    (x: typeof l) => detectCast(x),
  ]) {
    // Save both preparations before each distinct shared edit.
    l = chooseDraft(l, '1');
    l = {...l, draft: {...l.draft, episodeId: 'prepared-a'}};
    l = chooseDraft(l, b);
    l = {...l, draft: {...l.draft, episodeId: 'prepared-b'}};
    // Script edits only touch the open draft; compare after that independent edit for cast detection.
    if (l.shows[0].cast.length === 2 && l.shows[0].name === 'Renamed show') l = setDraft(l, 'script', 'Guest: Hello.');
    const before = l,
      next = change(l);
    assertBoth(before, next);
    l = next;
  }
  const a = chooseDraft(l, '1');
  expect(productionView(a).cast[0].voiceId).toBe('new-voice');
  expect(productionView(a).episodeId).toBe('');
  const revision = l.draft.revision;
  l = setMember(l, 'Maya', 'voiceId', 'new-voice');
  expect(l.draft.revision).toBe(revision);
});
