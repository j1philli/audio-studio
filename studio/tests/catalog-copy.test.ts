import {expect, spyOn, test} from 'bun:test';
import {answer} from '../app';
import {
  changeLibrary,
  chooseLocalShow,
  createLocalShow,
  defaultLibrary,
  readLibrary,
  setDraft,
  type Library,
} from '../production';
import type {Storage, Store} from '../app.contract.d.ts';

function mockFetch(
  handler: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => Promise<Response>,
) {
  return spyOn(globalThis, 'fetch').mockImplementation(handler as typeof fetch);
}

const SHOW_A = '00000000-0000-4000-8000-000000000001';
const SHOW_B = '00000000-0000-4000-8000-000000000002';
const EPISODE = '00000000-0000-4000-8000-000000000003';
const FILE = 'app:/data/production.json';
const remoteDraft = (show = SHOW_A) => ({
  id: EPISODE,
  title: 'Retained cloud script',
  script: 'Maya: Cloud words to copy.',
  pause: 0.35,
  show: {
    id: show,
    revision: 4,
    name: 'Signal & Sound',
    // The cloud cast's Fish model is part of the copy (drama-3 must not fall back to the default).
    cast: [{name: 'Maya', voiceId: 'remote-voice', personality: 'Captured cloud delivery', model: 'drama-3'}],
  },
});

function memory(library: Library) {
  const files = new Map<string, Uint8Array>([[FILE, new TextEncoder().encode(JSON.stringify(library))]]);
  const locks = new Map<string, Promise<void>>();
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
        return {
          unlock: async () => {
            release();
          },
        };
      },
      readFile: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return value;
      },
      atomicWriteFile: async (path: string, value: Uint8Array) => {
        files.set(path, value.slice());
      },
    },
  } as unknown as Storage;
  const store = {get: async () => 'test-only-credential', set: async () => {}} as unknown as Store;
  const copy = (show = '1', episode = EPISODE) =>
    (answer as (...args: any[]) => Promise<any>)(
      'copyCatalogDraft',
      [show, episode, 'https://catalog.test', '', 'test-copy-client'],
      store,
      storage,
    );
  return {files, storage, copy};
}

function libraryWithDuplicateNames() {
  let library = createLocalShow(defaultLibrary(), 'Signal & Sound');
  library.clientId = 'existing-client';
  library.shows[0].remoteId = SHOW_A;
  library.shows[0].cast[0].personality = 'Unsynced local direction';
  library.shows[1].remoteId = SHOW_B;
  library = setDraft(library, 'script', 'Maya: Preserve the second show script.');
  return library;
}

test('copying a cloud-only catalog draft creates a separate show and preserves all local scripts and casts', async () => {
  const memoryStore = memory(libraryWithDuplicateNames());
  const before = await readLibrary(memoryStore.storage);
  const fetchMock = mockFetch(async input => {
    expect(String(input)).toBe(`https://catalog.test/v1/sync/drafts/${EPISODE}`);
    return Response.json(remoteDraft());
  });
  try {
    expect((await memoryStore.copy()).ok).toBe(true);
    const after = await readLibrary(memoryStore.storage);
    expect(after.shows.slice(0, 2)).toEqual(before.shows);
    expect(after.drafts!['1']).toEqual(before.drafts!['1']);
    expect(after.drafts!['2']).toEqual(before.drafts!['2']);
    expect(after.shows.at(-1)).toMatchObject({
      copyLabel: 'Cloud draft copy',
      remoteId: SHOW_A,
      cast: remoteDraft().show.cast,
    });
    expect(after.selectedShow).not.toBe(before.selectedShow);
    expect(after.draft).toMatchObject({
      title: 'Retained cloud script',
      script: 'Maya: Cloud words to copy.',
      episodeId: EPISODE,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    fetchMock.mockRestore();
  }
});

test('duplicate display names never authorize copying a draft from the wrong remote show', async () => {
  const memoryStore = memory(libraryWithDuplicateNames());
  const before = memoryStore.files.get(FILE)!.slice();
  const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(remoteDraft(SHOW_B)));
  try {
    const reply = await memoryStore.copy('1');
    expect(reply.ok).toBe(false);
    expect(reply.error).toContain('another show');
    expect(memoryStore.files.get(FILE)).toEqual(before);
  } finally {
    fetchMock.mockRestore();
  }
});

test('virtual remote catalog owners can copy their cloud draft without selecting or overwriting a local draft', async () => {
  const library = defaultLibrary();
  library.clientId = 'existing-client';
  const memoryStore = memory(library);
  const before = await readLibrary(memoryStore.storage);
  const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(remoteDraft()));
  try {
    expect((await memoryStore.copy(`remote:${SHOW_A}`)).ok).toBe(true);
    const after = await readLibrary(memoryStore.storage);
    expect(after.drafts!['1']).toEqual(before.drafts!['1']);
    expect(after.shows[0]).toEqual(before.shows[0]);
    expect(after.shows.at(-1)?.remoteId).toBe(SHOW_A);
  } finally {
    fetchMock.mockRestore();
  }
});

test('bad IDs, substituted episodes, malformed responses and fetch failures leave the library unchanged', async () => {
  const memoryStore = memory(libraryWithDuplicateNames());
  const before = memoryStore.files.get(FILE)!.slice();
  const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(remoteDraft()));
  try {
    expect((await memoryStore.copy('1', '../not-an-id')).ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(Response.json({...remoteDraft(), id: SHOW_B}));
    expect((await memoryStore.copy()).ok).toBe(false);
    expect(memoryStore.files.get(FILE)).toEqual(before);
    fetchMock.mockResolvedValueOnce(Response.json({...remoteDraft(), script: null}));
    expect((await memoryStore.copy()).ok).toBe(false);
    expect(memoryStore.files.get(FILE)).toEqual(before);
    fetchMock.mockResolvedValueOnce(Response.json({error: 'Unavailable'}, {status: 503}));
    expect((await memoryStore.copy()).ok).toBe(false);
    expect(memoryStore.files.get(FILE)).toEqual(before);
  } finally {
    fetchMock.mockRestore();
  }
});

test('a delayed catalog response rechecks show ownership under the library lock', async () => {
  const memoryStore = memory(libraryWithDuplicateNames());
  let release!: () => void;
  let started!: () => void;
  const fetching = new Promise<void>(resolve => {
    started = resolve;
  });
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  const fetchMock = mockFetch(async () => {
    started();
    await held;
    return Response.json(remoteDraft());
  });
  try {
    const copying = memoryStore.copy();
    await fetching;
    expect(
      (
        await changeLibrary(memoryStore.storage, '', library => ({
          ...library,
          shows: library.shows.map(show => (show.id === '1' ? {...show, remoteId: SHOW_B} : show)),
        }))
      ).ok,
    ).toBe(true);
    const beforeReply = memoryStore.files.get(FILE)!.slice();
    release();
    expect((await copying).ok).toBe(false);
    expect(memoryStore.files.get(FILE)).toEqual(beforeReply);
  } finally {
    release();
    fetchMock.mockRestore();
  }
});

test('edits made while the catalog copy loads remain in their original draft', async () => {
  const memoryStore = memory(libraryWithDuplicateNames());
  let release!: () => void;
  let started!: () => void;
  const fetching = new Promise<void>(resolve => {
    started = resolve;
  });
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  const fetchMock = mockFetch(async () => {
    started();
    await held;
    return Response.json(remoteDraft());
  });
  try {
    const copying = memoryStore.copy();
    await fetching;
    expect(
      (
        await changeLibrary(memoryStore.storage, '', library =>
          setDraft(chooseLocalShow(library, '1'), 'script', 'Maya: New local edits while the copy loads.'),
        )
      ).ok,
    ).toBe(true);
    const edited = await readLibrary(memoryStore.storage);
    release();
    expect((await copying).ok).toBe(true);
    const after = await readLibrary(memoryStore.storage);
    expect(after.drafts!['1']).toEqual(edited.drafts!['1']);
    expect(after.shows[0].cast).toEqual(edited.shows[0].cast);
    expect(after.draft.script).toBe(remoteDraft().script);
  } finally {
    release();
    fetchMock.mockRestore();
  }
});
