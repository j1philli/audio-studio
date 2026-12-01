import {setComment, sendReview} from './testing/review';
import {test, expect} from 'bun:test';
import {capture, projection} from '../studio/review';
import {
  makeProject,
  replaceTake,
  splitClip,
  editTiming,
  openDocument,
  commit,
  restore,
  currentProject,
} from '../studio/model';
import {
  defaultLibrary,
  setDraft,
  createLocalShow,
  chooseLocalShow,
  newDraft,
  chooseDraft,
  normalizeLibrary,
} from '../studio/production';
import {panelFor, contextFor} from '../studio/takes';
import {answer} from '../studio/app';
import type {Storage, Store} from '../studio/app.contract.d.ts';
import {createService} from './server';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
function memory() {
  const files = new Map<string, Uint8Array>(),
    secrets = new Map<string, string>(),
    locks = new Map<string, Promise<void>>();
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => {
        files.set(p, b.slice());
      },
      flock: async (p: string) => {
        const prior = locks.get(p) || Promise.resolve();
        let unlock!: () => void;
        const next = new Promise<void>(r => (unlock = r));
        locks.set(
          p,
          prior.then(() => next),
        );
        await prior;
        return {unlock: async () => unlock()};
      },
    },
  } as unknown as Storage;
  const store = {
    get: (k: string) => secrets.get(k) || null,
    set: (k: string, v: string) => secrets.set(k, v),
  } as unknown as Store;
  return {files, storage, store};
}
test('Fix and Praise share the audible anchor after playback, ignoring an old range', () => {
  const p = makeProject();
  for (const playing of [true, false])
    for (const kind of ['fix', 'keep']) {
      const note = capture(p, 8, 0, 4, kind, playing, false);
      expect(note.at).toBe(8);
      expect(note.end).toBe(8);
      expect(note.anchor?.references[0].speaker).toBe('Eli');
    }
  expect(capture(p, 8, 1, 3, 'fix', false, true).at).toBe(1);
  expect(capture(p, 8, 1, 3, 'keep', true, true).at).toBe(8);
});
test('notes follow the same source through ripple and split, retain old takes, and recover on restore', () => {
  const p = makeProject(),
    note = {id: '1', ...capture(p, 8, 7, 9, 'fix', false, true)};
  const changed = replaceTake(
    p,
    '1',
    {id: 'replacement', src: 'other.wav', duration: 3, bins: []},
    0,
    3,
    'Alternate',
    true,
  );
  expect(projection(changed, note).at).toBeCloseTo(7 + 3 - (p.segments[0].end - p.segments[0].start), 5);
  const split = splitClip(p, '2', 8);
  expect(projection(split, note).previous).toBe(false);
  const trim = editTiming(p, '2', p.segments[1].start, 10, p.segments[1].sourceEnd);
  expect(projection(trim, note).previous).toBe(true);
  const oldTake = {id: 'old', ...capture(p, 1, 0, 4, 'keep', false, true)};
  expect(projection(changed, oldTake).previous).toBe(true);
  const doc = commit(openDocument(p), changed, 'Retake');
  expect(projection(currentProject(restore(doc, 0)), oldTake).previous).toBe(false);
  expect(oldTake.anchor?.references[0].src).toBe('assets/trial.wav');
  expect(projection(changed, {id: 'legacy', at: 4, end: 4, kind: 'fix', comment: ''}).anchorLabel).toContain(
    'Original absolute time',
  );
});
test('show-owned drafts retain scripts, titles and stable identities across switching and migration', () => {
  let l = setDraft(defaultLibrary(), 'script', 'Maya: Show one draft.');
  const first = l.draft.id;
  l = createLocalShow(l, 'Other show');
  expect(l.draft.script).toBe('');
  l = setDraft(l, 'script', 'Eli: Other show.');
  const other = l.draft.id;
  l = chooseLocalShow(l, '1');
  expect(l.draft.script).toBe('Maya: Show one draft.');
  expect(l.draft.id).toBe(first);
  l = newDraft(l);
  l = setDraft(l, 'title', 'Second episode');
  const second = l.draft.id;
  expect(second).not.toBe(first);
  l = chooseDraft(l, first);
  expect(l.draft.script).toBe('Maya: Show one draft.');
  l = chooseLocalShow(l, '2');
  expect(l.draft.id).toBe(other);
  expect(l.draft.script).toBe('Eli: Other show.');
  const legacy: any = defaultLibrary();
  delete legacy.draft.id;
  expect(normalizeLibrary(legacy).draft.id).toBe('1');
});
test('Last 3 pins an older current performance independently of recent candidates', () => {
  const p = makeProject();
  p.src = 'episode:episode-one';
  p.assets[0].id = '1';
  p.assets[0].src = 'app:/data/00000000-0000-0000-0000-000000000001.wav';
  p.segments[0].assetId = '1';
  const context = contextFor(p, '1'),
    cache = {
      nextRequest: 1,
      entries: {
        [context.key]: {
          audioRevision: 0,
          total: 6,
          takes: Array.from({length: 6}, (_, i) => ({
            ...context.original,
            id: i === 5 ? context.currentId : `candidate-${i}`,
            adopted: i === 0,
          })),
        },
      },
    };
  const panel = panelFor(p, '1', 3, cache, 'Warmer.');
  expect(panel.takes).toHaveLength(4);
  expect(panel.takes[0].current).toBe(true);
  expect(panel.takes[1].cloudChoice).toBe(true);
  expect(panel.direction).toBe('Warmer.');
});
test('notes delete and undo offline without reusing identity; anchors and comments remain source scoped', async () => {
  const m = memory(),
    p = await answer('project', [], m.store, m.storage);
  await answer('captureNote', [p.src, p.revision, 8, 0, 4, 'keep', false, false, '', ''], m.store, m.storage);
  await setComment(
    [(await answer('project', [], m.store, m.storage)).src, '1', 'Preserve this delivery.'],
    m.store,
    m.storage,
  );
  let view = await answer('workspace', [true], m.store, m.storage);
  expect(view.markers[0].context).toBe('Eli');
  expect(view.unsent).toBe(1);
  await answer('deleteNote', [(await answer('project', [], m.store, m.storage)).src, '1'], m.store, m.storage);
  view = await answer('workspace', [true], m.store, m.storage);
  expect(view.markers).toHaveLength(0);
  expect(view.deletedCount).toBe(1);
  expect(view.unsent).toBe(0);
  await answer('undoNoteDelete', [(await answer('project', [], m.store, m.storage)).src], m.store, m.storage);
  view = await answer('workspace', [true], m.store, m.storage);
  expect(view.markers[0].comment).toBe('Preserve this delivery.');
  const heard = await answer(
    'buildAudition',
    [p.src, p.revision, '', '1', 'note', true, false, '', '', '', 1],
    m.store,
    m.storage,
  );
  expect(heard.ok).toBe(true);
  expect(JSON.parse(heard.spec).clips.some((c: any) => c.src === 'assets/trial.wav')).toBe(true);
});
test('lost delivery replies retry the frozen package, preserving edits and durable original snapshots', async () => {
  const dir = mkdtempSync(`${tmpdir()}/review-delivery-`),
    app = createService({dir, token: 'review-test'});
  let lose = true;
  const server = Bun.serve({
      port: 0,
      fetch: async (req: Request) => {
        const response = await app.fetch(req);
        if (new URL(req.url).pathname.endsWith('/feedback') && lose) {
          lose = false;
          return Response.json({error: 'Lost reply'}, {status: 503});
        }
        return response;
      },
    }),
    m = memory();
  m.store.set('trial.service', 'review-test');
  try {
    const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
      ep = app.production.prepare({
        requestKey: 'delivery',
        showId: show.id,
        title: 'Review',
        script: 'Maya: Welcome.',
        pause: 0,
      });
    const project = {...makeProject(), src: `episode:${ep.id}`};
    m.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(project)));
    await answer('captureNote', [project.src, 0, 1, 0, 0, 'fix', false, false, '', ''], m.store, m.storage);
    await setComment(
      [(await answer('project', [], m.store, m.storage)).src, '1', 'First critique'],
      m.store,
      m.storage,
    );
    const args = [project.src, server.url.origin, '', 'review-device'] as [string, string, string, string];
    expect((await sendReview(args, m.store, m.storage)).ok).toBe(false);
    await setComment(
      [(await answer('project', [], m.store, m.storage)).src, '1', 'Updated critique'],
      m.store,
      m.storage,
    );
    expect((await sendReview(args, m.store, m.storage)).ok).toBe(true);
    let view = await answer('workspace', [true], m.store, m.storage);
    expect(view.markers[0].delivery).toBe('Changed since sent');
    expect(view.receipts[0].notes[0].comment).toBe('First critique');
    expect(app.production.episode(ep.id).deliveries).toHaveLength(1);
    expect((await sendReview(args, m.store, m.storage)).ok).toBe(true);
    view = await answer('workspace', [true], m.store, m.storage);
    expect(view.markers[0].delivery).toBe('Sent');
    expect(app.production.episode(ep.id).deliveries).toHaveLength(2);
    await answer('deleteNote', [(await answer('project', [], m.store, m.storage)).src, '1'], m.store, m.storage);
    expect((await answer('workspace', [true], m.store, m.storage)).unsent).toBe(1);
    await sendReview(args, m.store, m.storage);
    expect(app.production.episode(ep.id).feedback[0].status).toBe('withdrawn');
    server.stop(true);
    // The service keeps all three deliveries; this device keeps only the note's latest receipt (compactReceipts).
    expect((await answer('workspace', [true], m.store, m.storage)).deliveryCount).toBe(1);
  } finally {
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('parallel local edits and review captures preserve every change and unique note identity', async () => {
  const m = memory();
  await Promise.all([
    answer('setGain', [(await answer('project', [], m.store, m.storage)).src, '1', 0.75], m.store, m.storage),
    answer('setGain', [(await answer('project', [], m.store, m.storage)).src, '2', 0.5], m.store, m.storage),
  ]);
  const p = await answer('workspace', [false], m.store, m.storage);
  expect(p.clips[0].gain).toBe(0.75);
  expect(p.clips[1].gain).toBe(0.5);
  await Promise.all([
    answer('captureNote', [p.source, p.revision, 1, 0, 0, 'fix', false, false, '', ''], m.store, m.storage),
    answer('captureNote', [p.source, p.revision, 8, 0, 0, 'keep', false, false, '', ''], m.store, m.storage),
  ]);
  const w = await answer('workspace', [true], m.store, m.storage);
  expect(w.markers.map(m => m.id)).toEqual(['1', '2']);
  expect(w.history).toHaveLength(3);
});
test('each document retains its listening position and editing view independently', async () => {
  const {saveListening, listeningState} = await import('../studio/listening'),
    m = memory();
  await saveListening(m.storage, {source: 'episode:first', at: 120, selected: '9', mode: 'listen'});
  await saveListening(m.storage, {source: 'episode:second', at: 45, selected: '2', mode: 'arrange'});
  expect((await listeningState(m.storage, 'episode:first')).at).toBe(120);
  expect((await listeningState(m.storage, 'episode:second')).mode).toBe('arrange');
  expect((await listeningState(m.storage, 'episode:third')).at).toBe(0);
});
test('delivery snapshots are idempotent and older reviews cannot overwrite newer note content', () => {
  const dir = mkdtempSync(`${tmpdir()}/delivery-version-`),
    app = createService({dir, token: 'version-test'});
  try {
    const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
      ep = app.production.prepare({
        requestKey: 'versioned',
        showId: show.id,
        title: 'Episode',
        script: 'Maya: Hello.',
        pause: 0,
      });
    const body = {
      clientId: 'mac',
      revision: 0,
      notes: [{id: '1', at: 0, end: 1, kind: 'fix', comment: 'Newer note', version: 2}],
    };
    app.production.feedback(ep.id, {...body, deliveryId: 'newer'});
    const older = {...body, deliveryId: 'older', notes: [{...body.notes[0], comment: 'Old note', version: 1}]};
    const receipt = app.production.feedback(ep.id, older);
    expect(app.production.feedback(ep.id, older).created).toBe(receipt.created);
    expect(app.production.episode(ep.id).feedback[0].comment).toBe('Newer note');
    expect(app.production.episode(ep.id).deliveries).toHaveLength(2);
    expect(() =>
      app.production.feedback(ep.id, {...older, notes: [{...older.notes[0], comment: 'Different payload'}]}),
    ).toThrow('different review package');
    expect(() =>
      app.production.feedback(ep.id, {
        ...body,
        deliveryId: 'conflict',
        notes: [{...body.notes[0], comment: 'Conflicting same version'}],
      }),
    ).toThrow('version conflict');
  } finally {
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('an unsent deleted note is excluded from the delivered package', async () => {
  const dir = mkdtempSync(`${tmpdir()}/review-deleted-`),
    app = createService({dir, token: 'deleted-note'}),
    server = Bun.serve({port: 0, fetch: app.fetch}),
    m = memory();
  m.store.set('trial.service', 'deleted-note');
  try {
    const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
      ep = app.production.prepare({
        requestKey: 'discarded',
        showId: show.id,
        title: 'Review',
        script: 'Maya: Hello.',
        pause: 0,
      });
    const p = {...makeProject(), src: `episode:${ep.id}`};
    m.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(p)));
    await answer('captureNote', [p.src, 0, 1, 0, 0, 'fix', false, false, '', ''], m.store, m.storage);
    await setComment(
      [(await answer('project', [], m.store, m.storage)).src, '1', 'Discarded before sending'],
      m.store,
      m.storage,
    );
    await answer('deleteNote', [(await answer('project', [], m.store, m.storage)).src, '1'], m.store, m.storage);
    await answer('captureNote', [p.src, 0, 8, 0, 0, 'keep', false, false, '', ''], m.store, m.storage);
    expect(
      (
        await sendReview(
          [(await answer('project', [], m.store, m.storage)).src, server.url.origin, '', 'deleted-client'],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    const delivered = app.production.episode(ep.id).deliveries[0];
    expect(delivered.notes).toHaveLength(1);
    expect(delivered.notes[0].id).toBe('2');
    expect(app.production.episode(ep.id).feedback).toHaveLength(1);
  } finally {
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('heard references record the effective mute gain and solo mix; paused ranges retain timeline context', () => {
  const p = makeProject();
  p.muted = ['Maya'];
  const silence = capture(p, 1, 0, 0, 'fix', true, false);
  expect(silence.anchor!.references).toEqual([]);
  expect(silence.anchor!.listening!.gains[0].gain).toBe(0);
  expect(projection(p, {id: '1', ...silence}).context).toBe('Silence');
  expect(capture(p, 1, 0, 3, 'fix', false, true).anchor!.references.map(r => r.speaker)).toEqual(['Maya']);
  p.muted = [];
  p.segments[0].gain = 0;
  expect(capture(p, 1, 0, 0, 'keep', true, false).anchor!.references).toEqual([]);
  p.segments[0].gain = 1;
  p.segments[1] = {...p.segments[1], start: 0, end: 4, sourceStart: 0, sourceEnd: 4};
  const solo = capture(p, 1, 0, 0, 'keep', true, false, 'Eli');
  expect(solo.anchor!.references.map(r => r.speaker)).toEqual(['Eli']);
  expect(solo.anchor!.listening!.solo).toBe('Eli');
  expect(solo.anchor!.listening!.gains).toEqual([
    {clipId: '1', gain: 0},
    {clipId: '2', gain: 1},
  ]);
});
test('preview handoff is safe when this host has no episode playback module', async () => {
  const m = memory(),
    r = await answer('parkPlayback', ['assets/trial.wav', 7], m.store, m.storage);
  expect(r.ok).toBe(true);
  expect(r.playing).toBe(false);
  expect(r.ready).toBe(false);
  expect(r.ticket).toBe(7);
});
