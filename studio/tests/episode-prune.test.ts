// Archive prune (docs/archive-prune/PLAN.md): an episode archived or deleted on the service leaves this device.
import {expect, spyOn, test} from 'bun:test';
import {answer} from '../app';
import {makeProject, openDocument} from '../model';
import {defaultLibrary, readLibrary, type Library} from '../production';
import {changeReview, readReview} from '../app-review';
import {documentPrint, readSync, syncStatePath, writeSync} from '../sync-client';
import {database, rows, sql} from '../db';
import {pruneTargets} from '../episode-prune';
import {withUnsentNotes} from '../sources-sync';
import {emptyReview, pendingCount} from '../review';
import type {NativeModule, Storage, Store} from '../app.contract.d.ts';

const ENDPOINT = 'https://service.test',
  A = '61000000-0000-4000-8000-00000000000a',
  B = '61000000-0000-4000-8000-00000000000b',
  SHOW = '61000000-0000-4000-8000-000000000005',
  rec = (n: number) => `app:/data/62000000-0000-4000-8000-${String(n).padStart(12, '0')}.wav`,
  HASH = (c: string) => c.repeat(64);

function memory() {
  const files = new Map<string, Uint8Array>(),
    modified = new Map<string, number>();
  let clock = 1;
  const missing = (p: string) => Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
  const put = (path: string, value: unknown) => {
    files.set(path, new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)));
    modified.set(path, clock++);
  };
  const stat = async (p: string) => {
    if (!files.has(p)) throw missing(p);
    return {
      size: files.get(p)!.length,
      modifiedMs: modified.get(p)!,
      isFile: true,
      isDirectory: false,
      isSymbolicLink: false,
    };
  };
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw missing(p);
        return b.slice().buffer;
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => {
        files.set(p, b.slice());
        modified.set(p, clock++);
      },
      stat,
      lstat: stat,
      readdir: async (dir: string) => {
        const names = [
          ...new Set(
            [...files.keys()].filter(p => p.startsWith(dir + '/')).map(p => p.slice(dir.length + 1).split('/')[0]),
          ),
        ];
        if (!names.length && dir !== 'app:/data') throw missing(dir);
        return names;
      },
      rm: async (p: string) => {
        if (!files.delete(p)) throw missing(p);
      },
      rename: async (from: string, to: string) => {
        files.set(to, files.get(from)!);
        files.delete(from);
      },
    },
  } as unknown as Storage;
  const store = {get: async () => 'test-only', set: async () => {}} as unknown as Store;
  return {files, put, storage, store};
}

function episodeProject(id: string, recordings: number[]) {
  const p = {...makeProject(), showId: '1', src: 'episode:' + id, episode: `Episode ${id.slice(-1)}`};
  p.assets = recordings.map((n, i) => ({...p.assets[0], id: String(i + 1), src: rec(n)}));
  p.segments = p.segments.map((s, i) => ({...s, assetId: String((i % recordings.length) + 1)}));
  return p;
}

function library(fields: Partial<Library> = {}) {
  const l = defaultLibrary();
  l.shows[0].remoteId = SHOW;
  l.service = ENDPOINT;
  l.archiving = true;
  l.episodes = [A, B].map(id => ({
    id,
    title: `Episode ${id.slice(-1)}`,
    remoteShowId: SHOW,
    showName: 'Signal & Sound',
    status: 'ready_for_review',
    completed: 1,
    lineCount: 1,
    reserved: 0,
    created: 0,
    archived: false,
  }));
  return {...l, ...fields};
}

/** A saved copy of `id` (not the open episode) whose sync state says it is shared, or not. */
async function savedCopy(m: ReturnType<typeof memory>, id: string, recordings: number[], shared: boolean) {
  const doc = openDocument(episodeProject(id, recordings)),
    path = `app:/data/session-episode%3A${id}.json`;
  m.put(path, doc);
  for (const n of recordings) m.put(rec(n), 'RIFF' + n);
  const state = await readSync(m.storage, ENDPOINT, 'episode:' + id);
  await writeSync(m.storage, {
    ...state,
    base: HASH(id.slice(-1)),
    head: HASH(id.slice(-1)),
    sharedDocument: shared ? documentPrint(doc) : 'older',
  });
  m.put(`app:/data/sync-branch-${HASH(id.slice(-1))}.json`, {media: recordings.map(n => ({src: rec(n)}))});
  return {
    doc,
    path,
    session: {src: 'episode:' + id, title: `Episode ${id.slice(-1)}`, path, showId: '1', showName: 'Signal & Sound'},
  };
}

const call = <S extends keyof import('../app.contract.d.ts').SourceMap>(
  m: ReturnType<typeof memory>,
  name: S,
  args: import('../app.contract.d.ts').SourceMap[S]['args'],
  native?: NativeModule,
) => answer(name, args, m.store, m.storage, native ?? null);

async function ledger(m: ReturnType<typeof memory>) {
  return (await rows(await database(m.storage), 'SELECT path, body FROM prune_ledger')).map(r => [
    String(r.path),
    JSON.parse(String(r.body)),
  ]);
}

test('targets are the paired service’s archived and deleted episodes, never a missing row or another service’s list', () => {
  const l = library({deleted: [B]});
  l.episodes[0].archived = true;
  expect([...pruneTargets(l, ENDPOINT)]).toEqual([
    [`episode:${A}`, 'archived'],
    [`episode:${B}`, 'deleted'],
  ]);
  expect(pruneTargets(l, 'https://other.test').size).toBe(0);
  expect(pruneTargets({...l, service: undefined}, ENDPOINT).size).toBe(0);
  // An episode missing from the list is not a delete.
  expect(pruneTargets({...l, episodes: [], deleted: undefined}, ENDPOINT).size).toBe(0);
});

test('a deleted episode’s saved copy goes everywhere, unshared edits and notes included; shared recordings stay', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [1, 2], false),
    b = await savedCopy(m, B, [2, 3], true);
  m.put('app:/data/production.json', library({deleted: [A], sessions: [a.session, b.session]}));
  await changeReview(m.storage, `episode:${A}`, r => ({
    ...r,
    markers: [{id: '1', entityId: 'n1', at: 0, end: 1, kind: 'fix', comment: 'unsent'}],
  }));
  const tidied = await call(m, 'tidyEpisodes', [ENDPOINT, '']);
  expect(tidied).toMatchObject({ok: true, pruned: 1, waiting: 0, closed: '', sweep: true});
  const l = await readLibrary(m.storage);
  expect(l.sessions.map(s => s.src)).toEqual([`episode:${B}`]);
  expect((await readReview(m.storage, `episode:${A}`)).markers).toEqual([]);
  expect((await readSync(m.storage, ENDPOINT, `episode:${A}`)).base).toBeNull();
  // The files wait for the sweep; the ledger names them.
  expect(m.files.has(a.path)).toBe(true);
  expect((await ledger(m)).map(([path]) => path)).toContain(a.path);
  const swept = await call(m, 'sweepPruned', [ENDPOINT, '']);
  expect(swept).toMatchObject({ok: true, left: 0});
  expect(m.files.has(a.path)).toBe(false);
  expect(m.files.has(`app:/data/sync-branch-${HASH('a')}.json`)).toBe(false);
  // Recording 1 was A's alone; recording 2 is B's too.
  expect(m.files.has(rec(1))).toBe(false);
  expect(m.files.has(rec(2))).toBe(true);
  expect(m.files.has(rec(3))).toBe(true);
  expect(swept.removed).toBe(1);
  expect(await ledger(m)).toEqual([]);
});

test('an archived copy with unshared edits or notes stays until they are shared', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [1], false);
  const l = library({sessions: [a.session]});
  l.episodes[0].archived = true;
  m.put('app:/data/production.json', l);
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, waiting: 1});
  expect((await readLibrary(m.storage)).sessions).toHaveLength(1);
  // Shared, but a note waits.
  await writeSync(m.storage, {
    ...(await readSync(m.storage, ENDPOINT, `episode:${A}`)),
    sharedDocument: documentPrint(a.doc),
  });
  await changeReview(m.storage, `episode:${A}`, r => ({
    ...r,
    markers: [{id: '1', entityId: 'n1', at: 0, end: 1, kind: 'fix', comment: 'unsent'}],
  }));
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, waiting: 1});
  // Never shared onto this cloud episode: kept for the person to compare.
  await changeReview(m.storage, `episode:${A}`, () => emptyReview());
  await writeSync(m.storage, {...(await readSync(m.storage, ENDPOINT, `episode:${A}`)), base: null});
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, choice: 1});
  expect(m.files.has(a.path)).toBe(true);
});

test('an archived copy whose work is all on the service is delisted, and its recordings go once the service confirms them', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [1, 2], true);
  const l = library({sessions: [a.session]});
  l.episodes[0].archived = true;
  m.put('app:/data/production.json', l);
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 1});
  // The base version's media, as the sweep reads it from the branch copy before that goes.
  const db = await database(m.storage),
    key = `source:episode:${A}`,
    source = JSON.parse(String((await rows(db, 'SELECT body FROM prune_ledger WHERE path = ?', key))[0].body));
  await db.transaction([
    sql(
      'UPDATE prune_ledger SET body = ? WHERE path = ?',
      JSON.stringify({
        ...source,
        media: [
          [rec(1), HASH('1'), 5],
          [rec(2), HASH('2'), 5],
        ],
      }),
      key,
    ),
  ]);
  const native = {
    available: true,
    later: async (request: {op: string; src?: string}) =>
      request.op === 'syncHash'
        ? {ok: true, hash: request.src === rec(1) ? HASH('1') : HASH('f'), bytes: 5, duration: 1, chunks: []}
        : {ok: true},
  } as unknown as NativeModule;
  const calls: string[] = [];
  const network = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${String(input).replace(ENDPOINT, '')}`);
        return Response.json({ready: true, bytes: 5});
      },
      {preconnect: globalThis.fetch.preconnect},
    ) as typeof fetch,
  );
  try {
    const swept = await call(m, 'sweepPruned', [ENDPOINT, ''], native);
    expect(swept).toMatchObject({ok: true, removed: 1});
    // Recording 1 matched and the service holds it; recording 2's bytes differ from the shared version's: kept.
    expect(m.files.has(rec(1))).toBe(false);
    expect(m.files.has(rec(2))).toBe(true);
    expect(calls).toEqual([`POST /v1/sync/audio/${HASH('1')}/repair`]);
    expect(m.files.has(a.path)).toBe(false);
  } finally {
    network.mockRestore();
  }
});

test('the open episode closes when archived or deleted, unless it was opened from Archived', async () => {
  const m = memory();
  const p = episodeProject(A, [1]);
  for (const kind of ['archived', 'kept', 'deleted'] as const) {
    const l = library(kind === 'deleted' ? {deleted: [A]} : {});
    if (kind !== 'deleted') l.episodes[0].archived = true;
    // The library is a database row once written: replace it the way the app does.
    await (await import('../production')).changeLibrary(m.storage, '', () => l);
    m.put(rec(1), 'RIFF');
    // Open A: activate it from a saved copy.
    const doc = openDocument(p);
    m.put('app:/data/a.json', doc);
    await (await import('../production')).changeLibrary(m.storage, '', x => ({
      ...x,
      sessions: [{src: p.src, title: p.episode, path: 'app:/data/a.json', showId: '1', showName: p.title}],
    }));
    expect((await call(m, 'activateRoute', ['1', p.src, '', '', '', 0, 1])).ok).toBe(true);
    const state = await readSync(m.storage, ENDPOINT, p.src);
    await writeSync(m.storage, {...state, base: HASH('a'), head: HASH('a'), sharedDocument: documentPrint(doc)});
    const reply = await call(m, 'tidyEpisodes', [ENDPOINT, kind === 'kept' ? p.src : '']);
    if (kind === 'kept') {
      expect(reply).toMatchObject({ok: true, closed: '', pruned: 0});
      expect((await call(m, 'project', [])).src).toBe(p.src);
      continue;
    }
    expect(reply).toMatchObject({ok: true, closed: p.episode, closedKind: kind, pruned: 1});
    expect((await call(m, 'project', [])).src).toBe('assets/trial.wav');
    expect((await readLibrary(m.storage)).sessions.some(s => s.src === p.src)).toBe(false);
  }
});

test('an archived open episode with an unshared edit stays open until autosync shares it', async () => {
  const m = memory();
  const p = episodeProject(A, [1]);
  const l = library();
  l.episodes[0].archived = true;
  m.put('app:/data/production.json', l);
  m.put(rec(1), 'RIFF');
  const doc = openDocument(p);
  m.put('app:/data/a.json', doc);
  l.sessions = [{src: p.src, title: p.episode, path: 'app:/data/a.json', showId: '1', showName: p.title}];
  m.put('app:/data/production.json', l);
  expect((await call(m, 'activateRoute', ['1', p.src, '', '', '', 0, 1])).ok).toBe(true);
  const state = await readSync(m.storage, ENDPOINT, p.src);
  await writeSync(m.storage, {...state, base: HASH('a'), head: HASH('a'), sharedDocument: documentPrint(doc)});
  expect((await call(m, 'setGain', [p.src, '1', 0.25])).ok).toBe(true);
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, closed: '', waiting: 1});
  expect((await call(m, 'project', [])).src).toBe(p.src);
});

test('a library from an older service (no service mark) prunes nothing', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [1], true);
  m.put('app:/data/production.json', library({service: undefined, deleted: [A], sessions: [a.session]}));
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, sweep: false});
  expect((await readLibrary(m.storage)).sessions).toHaveLength(1);
});

test('adopting the cloud keeps this device’s undelivered notes: unsent, edited and deleted here', () => {
  const note = (id: string, entityId: string, comment: string, extra = {}) => ({
    id,
    entityId,
    at: 0,
    end: 1,
    kind: 'fix' as const,
    comment,
    ...extra,
  });
  const sent = (id: string, entityId: string, comment: string) => ({
    id: 'r-' + id,
    created: 1,
    revision: 1,
    entities: {[id]: entityId},
    notes: [{id, version: 1}],
    snapshot: [note(id, entityId, comment)],
  });
  const cloud = {
    ...emptyReview(),
    markers: [
      note('1', 'kept', 'the cloud’s'),
      note('2', 'edited', 'as sent'),
      note('3', 'deleted', 'to delete'),
      note('4', 'same', 'as sent'),
    ],
    receipts: [sent('1', 'kept', 'the cloud’s')],
  };
  const local = {
    ...emptyReview(),
    markers: [
      note('1', 'mine', 'unsent here'),
      note('2', 'edited', 'edited here', {version: 2}),
      note('3', 'deleted', 'to delete', {deleted: true, version: 2}),
      note('4', 'same', 'as sent'),
      note('5', 'gone', 'never sent', {deleted: true}),
    ],
    receipts: [sent('2', 'edited', 'as sent'), sent('3', 'deleted', 'to delete'), sent('4', 'same', 'as sent')],
  };
  const merged = withUnsentNotes(cloud, local);
  expect(merged.markers.map(m => [m.id, m.entityId, m.comment, !!m.deleted])).toEqual([
    ['1', 'kept', 'the cloud’s', false],
    ['2', 'edited', 'edited here', false],
    ['3', 'deleted', 'to delete', true],
    ['4', 'same', 'as sent', false],
    ['5', 'mine', 'unsent here', false],
  ]);
  // The edit, the deletion and the new note are all still owed to the service.
  expect(pendingCount(merged)).toBe(3);
  expect(withUnsentNotes(cloud, emptyReview())).toBe(cloud);
});

/** Sets an archived episode's base media in its ledger record, as the sweep reads it from the branch copy. */
async function seedMedia(m: ReturnType<typeof memory>, id: string, media: [string, string, number][]) {
  const db = await database(m.storage),
    key = `source:episode:${id}`,
    record = JSON.parse(String((await rows(db, 'SELECT body FROM prune_ledger WHERE path = ?', key))[0].body));
  await db.transaction([
    sql('UPDATE prune_ledger SET body = ? WHERE path = ?', JSON.stringify({...record, media}), key),
  ]);
  return record;
}
const changeLibrary = async (m: ReturnType<typeof memory>, change: (l: Library) => Library) =>
  (await import('../production')).changeLibrary(m.storage, '', change);

test('a copy opened again after its delist is proved afresh: a new edit and note keep it, and the sweep leaves its file', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [1], true);
  const l = library({sessions: [a.session]});
  l.episodes[0].archived = true;
  m.put('app:/data/production.json', l);
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 1});
  await seedMedia(m, A, [[rec(1), HASH('1'), 5]]);
  // Opened from Archived, edited and left before the edit or the note went up: saved again at the same path.
  m.put(a.path, {...a.doc, states: [...a.doc.states]});
  await changeLibrary(m, x => ({...x, sessions: [a.session]}));
  await writeSync(m.storage, {
    ...(await readSync(m.storage, ENDPOINT, `episode:${A}`)),
    base: HASH('a'),
    head: HASH('a'),
    sharedDocument: 'older',
  });
  await changeReview(m.storage, `episode:${A}`, r => ({
    ...r,
    markers: [{id: '1', entityId: 'n1', at: 0, end: 1, kind: 'fix', comment: 'written after reopening'}],
  }));
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, waiting: 1});
  expect((await readLibrary(m.storage)).sessions).toHaveLength(1);
  expect((await readReview(m.storage, `episode:${A}`)).markers).toHaveLength(1);
  expect((await readSync(m.storage, ENDPOINT, `episode:${A}`)).sharedDocument).toBe('older');
  expect(await call(m, 'sweepPruned', [ENDPOINT, ''])).toMatchObject({ok: true, removed: 0});
  expect(m.files.has(a.path)).toBe(true);
  expect(m.files.has(rec(1))).toBe(true);
});

test('a delist that resumes keeps its record, so the media the sweep read still proves the recordings', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [1], true);
  const l = library({sessions: [a.session]});
  l.episodes[0].archived = true;
  m.put('app:/data/production.json', l);
  m.put(`app:/data/takes/episode-${A}.json`, '{}');
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 1});
  const record = await seedMedia(m, A, [[rec(1), HASH('1'), 5]]);
  // The takes shard the ledger names is not a copy: nothing to tidy.
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, waiting: 0});
  // A cycle in flight when it closed writes its sync state back: the delist resumes and removes it again.
  await writeSync(m.storage, {...(await readSync(m.storage, ENDPOINT, `episode:${A}`)), progress: 'late'});
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, waiting: 0, sweep: true});
  const db = await database(m.storage);
  expect(
    await rows(db, 'SELECT 1 AS n FROM sync_state WHERE path = ?', syncStatePath(ENDPOINT, `episode:${A}`)),
  ).toEqual([]);
  const after = JSON.parse(
    String((await rows(db, 'SELECT body FROM prune_ledger WHERE path = ?', `source:episode:${A}`))[0].body),
  );
  expect(after).toMatchObject({base: record.base, added: record.added, media: [[rec(1), HASH('1'), 5]]});
});

test('a recording an archived and a deleted episode share keeps the archived one’s check', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [9, 1], true),
    b = await savedCopy(m, B, [9, 8], false);
  const l = library({deleted: [B], sessions: [a.session, b.session]});
  l.episodes[0].archived = true;
  m.put('app:/data/production.json', l);
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 2});
  await seedMedia(m, A, [
    [rec(9), HASH('9'), 5],
    [rec(1), HASH('1'), 5],
  ]);
  // No native hash check here: the archived episode's recordings wait; the deleted one's own goes.
  expect(await call(m, 'sweepPruned', [ENDPOINT, ''])).toMatchObject({ok: true, removed: 1});
  expect(m.files.has(rec(8))).toBe(false);
  expect(m.files.has(rec(9))).toBe(true);
  expect(m.files.has(rec(1))).toBe(true);
});

test('a deleted episode’s recording stays while an archived copy that names it waits for its media', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [9], true),
    b = await savedCopy(m, B, [9], false);
  const l = library({deleted: [B], sessions: [a.session, b.session]});
  l.episodes[0].archived = true;
  m.put('app:/data/production.json', l);
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 2});
  // A's branch copy can't be read and there is no connection: its files wait, and so does what they name.
  m.files.delete(`app:/data/sync-branch-${HASH('a')}.json`);
  const network = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(async () => Response.error(), {preconnect: globalThis.fetch.preconnect}) as typeof fetch,
  );
  try {
    expect(await call(m, 'sweepPruned', [ENDPOINT, ''])).toMatchObject({ok: true, removed: 0});
  } finally {
    network.mockRestore();
  }
  expect(m.files.has(rec(9))).toBe(true);
  expect(m.files.has(a.path)).toBe(true);
});

test('an adoption owes its share; a copy the service refused to merge waits for Compare', async () => {
  const m = memory();
  const a = await savedCopy(m, A, [1], true);
  const l = library({sessions: [a.session]});
  l.episodes[0].archived = true;
  m.put('app:/data/production.json', l);
  const state = await readSync(m.storage, ENDPOINT, `episode:${A}`);
  await writeSync(m.storage, {...state, mergeParents: [HASH('c')], head: HASH('c')});
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, waiting: 1, choice: 0});
  await writeSync(m.storage, {...state, mergeParents: [HASH('d')], head: HASH('c')});
  expect(await call(m, 'tidyEpisodes', [ENDPOINT, ''])).toMatchObject({ok: true, pruned: 0, waiting: 0, choice: 1});
  expect((await readLibrary(m.storage)).sessions).toHaveLength(1);
});
