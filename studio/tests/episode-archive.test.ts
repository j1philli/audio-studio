// DEV-43: archived episodes leave the show's Episodes and Drafts for its Archived list, and the app archives
// and unarchives them on the service, then moves them in its cached library at once.
import {expect, spyOn, test} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {answer} from '../app';
import {makeProject} from '../model';
import {archivedNote, navigationIndex} from '../navigation';
import {defaultLibrary, readLibrary, type Library} from '../production';
import type {NativeModule, Storage, Store} from '../app.contract.d.ts';

type CloudEpisode = Library['episodes'][number];
const EPISODE = '43000000-0000-4000-8000-000000000001',
  OTHER = '43000000-0000-4000-8000-000000000002',
  SHOW = '43000000-0000-4000-8000-000000000003',
  ENDPOINT = 'https://service.test',
  AT = new Date(2026, 11, 5, 12).getTime();

function job(id: string, status: string, fields: Partial<CloudEpisode> = {}): CloudEpisode {
  return {
    id,
    title: `Episode ${id.slice(-1)}`,
    remoteShowId: SHOW,
    showName: 'Signal & Sound',
    status,
    completed: 4,
    lineCount: 4,
    reserved: 100,
    created: 0,
    ...fields,
  };
}

test('an archived note says when, by whom and what is still held', () => {
  expect(archivedNote({archivedAt: AT, archivedBy: 'Owner', heldCredits: 0})).toBe('Archived Dec 5, 2026 · by Owner');
  expect(archivedNote({archivedAt: AT, archivedBy: 'Pod Bot', heldCredits: 1200})).toBe(
    'Archived Dec 5, 2026 · by Pod Bot · 1,200 credits held for review',
  );
  expect(archivedNote({})).toBe('Archived');
});

test('archived episodes and their linked drafts count only in the show’s Archived list', () => {
  const library = defaultLibrary();
  library.shows[0].remoteId = SHOW;
  library.archiving = true;
  library.draft.episodeId = EPISODE;
  library.episodes = [
    job(EPISODE, 'ready_for_review', {archived: true, archivedAt: AT, archivedBy: 'Owner', heldCredits: 0}),
    job(OTHER, 'ready_for_review', {archived: false, archivedAt: null, archivedBy: null, heldCredits: null}),
  ];
  // A downloaded copy of the archived episode is matched by its episode id too.
  library.sessions = [
    {src: `episode:${EPISODE}`, title: 'Local title', path: 'copy.json', showId: '1', showName: 'Signal & Sound'},
  ];
  const index = navigationIndex(makeProject(), library);
  expect(index.archiving).toBe(true);
  const archived = index.items.filter(item => item.archived);
  expect(archived).toHaveLength(1);
  expect(archived[0]).toMatchObject({
    episodeId: EPISODE,
    draftId: library.draft.id,
    cached: true,
    archivedNote: 'Archived Dec 5, 2026 · by Owner',
  });
  expect(index.items.find(item => item.episodeId === OTHER)).toMatchObject({archived: false, archivedNote: ''});
  const show = index.shows.find(show => show.id === '1')!;
  // The sample recording and OTHER are live; the archived episode (with its linked draft) is not counted there.
  expect(show).toMatchObject({episodeCount: 2, draftCount: 0, archivedCount: 1});
});

test('an older service (no archiving flag) shows no archive controls', () => {
  const library = defaultLibrary();
  expect(navigationIndex(makeProject(), library).archiving).toBe(false);
});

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
  library.archiving = true;
  library.episodes = [job(EPISODE, 'needs_review'), job(OTHER, 'ready_for_review')];
  put('app:/data/production.json', library);
  const native = {available: true, later: async () => ({ok: true})} as unknown as NativeModule;
  const invoke = <S extends keyof import('../app.contract.d.ts').SourceMap>(
    name: S,
    args: import('../app.contract.d.ts').SourceMap[S]['args'],
  ) => answer(name, args, store, storage, native);
  const cached = () => readLibrary(storage);
  return {invoke, cached};
}

function service(reply: (url: string) => Response) {
  const calls: string[] = [];
  const mock = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        calls.push(`${init?.method ?? 'GET'} ${url.replace(ENDPOINT, '')}`);
        return reply(url);
      },
      {preconnect: globalThis.fetch.preconnect},
    ) as typeof fetch,
  );
  return {calls, mock};
}

test('archive and unarchive post to the service and move the episode in the cached library', async () => {
  const m = memory();
  let archived = false;
  const network = service(url => {
    archived = url.endsWith('/archive');
    return Response.json({
      episodeId: EPISODE,
      archived,
      archivedAt: archived ? AT : null,
      archivedBy: archived ? 'Owner' : null,
      changed: true,
      heldCredits: 200,
    });
  });
  try {
    const reply = await m.invoke('setEpisodeArchived', [ENDPOINT, '', EPISODE, true, 'stamp-1']);
    expect(reply.ok).toBe(true);
    expect(network.calls).toEqual([`POST /v1/episodes/${EPISODE}/archive`]);
    expect((await m.cached()).episodes.find(e => e.id === EPISODE)).toMatchObject({
      archived: true,
      archivedAt: AT,
      archivedBy: 'Owner',
      heldCredits: 200,
    });
    expect((await m.cached()).episodes.find(e => e.id === OTHER)?.archived).toBeUndefined();
    const index = navigationIndex(makeProject(), await m.cached());
    expect(index.items.find(item => item.episodeId === EPISODE)?.archivedNote).toBe(
      'Archived Dec 5, 2026 · by Owner · 200 credits held for review',
    );
    const back = await m.invoke('setEpisodeArchived', [ENDPOINT, '', EPISODE, false, 'stamp-2']);
    expect(back.ok).toBe(true);
    expect(network.calls[1]).toBe(`POST /v1/episodes/${EPISODE}/unarchive`);
    expect((await m.cached()).episodes.find(e => e.id === EPISODE)).toMatchObject({
      archived: false,
      archivedAt: null,
      archivedBy: null,
      heldCredits: null,
    });
  } finally {
    network.mock.mockRestore();
  }
});

test('a refusal is said in the service’s words and changes nothing here', async () => {
  const m = memory();
  const before = JSON.stringify(await m.cached());
  const network = service(() =>
    Response.json(
      {error: '“Episode 1” has 1 line or task still generating or queued. Nothing was changed.', code: 'episode_busy'},
      {status: 409},
    ),
  );
  try {
    const reply = await m.invoke('setEpisodeArchived', [ENDPOINT, '', EPISODE, true, 'stamp-1']);
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('still generating or queued');
    expect(JSON.stringify(await m.cached())).toBe(before);
  } finally {
    network.mock.mockRestore();
  }
});

test('an older service without the archive route asks for an update', async () => {
  const m = memory();
  const network = service(() => Response.json({error: 'Not found'}, {status: 404}));
  try {
    const reply = await m.invoke('setEpisodeArchived', [ENDPOINT, '', EPISODE, true, 'stamp-1']);
    expect(reply.ok).toBe(false);
    expect(reply.error).toBe('Update your service to archive episodes. Nothing was changed.');
    // A missing episode keeps the service's own words.
    network.mock.mockImplementation(
      Object.assign(async () => Response.json({error: 'Episode not found.'}, {status: 404}), {
        preconnect: globalThis.fetch.preconnect,
      }) as typeof fetch,
    );
    const gone = await m.invoke('setEpisodeArchived', [ENDPOINT, '', OTHER, true, 'stamp-2']);
    expect(gone.error).toBe('Episode not found.');
  } finally {
    network.mock.mockRestore();
  }
});

test('a provider hold reads as dollars, apart from Fish credits', () => {
  expect(archivedNote({archivedAt: AT, archivedBy: 'Owner', heldCredits: 100, heldProviderMicroUSD: 50_000})).toBe(
    'Archived Dec 5, 2026 · by Owner · 100 credits held for review · US$0.05 of provider work held',
  );
});

test('the open episode has one archive state, even with a linked draft copy in another show', () => {
  const library = defaultLibrary();
  library.shows[0].remoteId = SHOW;
  library.archiving = true;
  library.draft.episodeId = EPISODE;
  library.episodes = [job(EPISODE, 'ready_for_review', {archived: true, archivedAt: AT, archivedBy: 'Owner'})];
  const source = `episode:${EPISODE}`;
  library.sessions = [{src: source, title: 'Copy', path: 'copy.json', showId: '1', showName: 'Signal & Sound'}];
  const project = {...makeProject(), src: source},
    index = navigationIndex(project, library);
  expect(index.openArchived).toBe(EPISODE);
  expect(index.openArchivedNote).toBe('Archived Dec 5, 2026 · by Owner');
  expect(navigationIndex(makeProject(), library).openArchived).toBe('');
});

test('a library refresh that began before an archive keeps the archive, not its stale list', async () => {
  const m = memory();
  let release: () => void = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  let started: () => void = () => {};
  const libraryAsked = new Promise<void>(resolve => (started = resolve));
  const network = service(() => Response.json({}));
  network.mock.mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        const url = new URL(String(input)).pathname;
        if (url.endsWith('/v1/library')) {
          started();
          await held;
          // The service's answer from before the archive.
          return Response.json({
            archiving: true,
            shows: [],
            episodes: [job(EPISODE, 'needs_review'), job(OTHER, 'ready_for_review')],
          });
        }
        if (url.endsWith('/v1/status')) return Response.json({connected: true, budget: 1000, reserved: 0});
        if (url.endsWith('/v1/providers')) return Response.json({providers: []});
        if (url.endsWith('/archive'))
          return Response.json({
            episodeId: EPISODE,
            archived: true,
            archivedAt: AT,
            archivedBy: 'Owner',
            changed: true,
            heldCredits: 0,
          });
        return Response.json({error: 'unexpected ' + url}, {status: 500});
      },
      {preconnect: globalThis.fetch.preconnect},
    ) as typeof fetch,
  );
  try {
    const refresh = m.invoke('refreshProduction', [ENDPOINT, '', 'stamp-r']);
    await libraryAsked;
    expect((await m.invoke('setEpisodeArchived', [ENDPOINT, '', EPISODE, true, 'stamp-a'])).ok).toBe(true);
    release();
    expect((await refresh).ok).toBe(true);
    expect((await m.cached()).episodes.find(e => e.id === EPISODE)).toMatchObject({
      archived: true,
      archivedBy: 'Owner',
    });
    // A refresh that begins afterwards takes the service's word again.
    const again = m.invoke('refreshProduction', [ENDPOINT, '', 'stamp-r2']);
    release();
    await again;
    expect((await m.cached()).episodes.find(e => e.id === EPISODE)?.archived).toBeUndefined();
  } finally {
    network.mock.mockRestore();
  }
});

// Contract tests have no service to say it archives, so this reads the view: a show's cloud episodes and cloud
// drafts swipe to Archive (when the service archives), and Delete… stays in their long-press menus.
test('episode and cloud-draft rows swipe to Archive; Delete stays in the long-press menu', () => {
  const view = readFileSync(join(import.meta.dir, '..', 'app.contract'), 'utf8');
  const block = (from: string, to: string) => view.slice(view.indexOf(from), view.indexOf(to, view.indexOf(from)));
  const episodes = block('if navigation.archiving\n', 'if episodeDeleteError'),
    drafts = block('if navigation.archiving and item.episodeId != ""', 'if draftDeleteError');
  for (const [rows, prefix] of [
    [episodes, 'episode'],
    [drafts, 'draft'],
  ]) {
    const [archiving, fallback] = rows.split(/\n\s+else\n/);
    expect(archiving).toContain(`swipeTrailing="${prefix}-swipe-archive"`);
    expect(archiving).toContain(`button id="${prefix}-swipe-archive" press=archiveEpisode(item.episodeId)`);
    expect(archiving).not.toContain(' delete=');
    expect(archiving).toContain('contextmenu=');
    // A service that cannot archive (and a draft only on this device) keeps the swipe to Delete….
    expect(fallback).toContain(' delete=askDelete');
  }
  const menu = block('"episode-row-menu") popover="auto"', 'DraftDeletion(');
  expect(menu).toContain('press=archiveEpisode(deleteEpisodeAim)');
  expect(menu).toContain('press=askDeleteEpisode(deleteEpisodeAim, deleteEpisodeTitle) destructive=true');
  const draftMenu = readFileSync(join(import.meta.dir, '..', 'library-ui.contract'), 'utf8');
  expect(draftMenu).toContain('"draft-menu-delete"');
  expect(draftMenu).toContain('Archive episode');
});
