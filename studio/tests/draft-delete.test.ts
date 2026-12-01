// Deleting a local draft from its show ("I can't seem to delete draft episodes").
import {expect, test} from 'bun:test';
import {answer} from '../app';
import {makeProject} from '../model';
import {navigationIndex} from '../navigation';
import {
  createLocalShow,
  defaultLibrary,
  deleteDraft,
  newDraft,
  normalizeLibrary,
  readLibrary,
  setDraft,
  type Library,
} from '../production';
import type {Storage, Store} from '../app.contract.d.ts';

const EPISODE = '40000000-0000-4000-8000-000000000001';
/** Show 1 with drafts 1, 2 and 3 (3 active, titled), as the + button leaves them. */
function threeDrafts(): Library {
  let l = normalizeLibrary(defaultLibrary());
  l = newDraft(l);
  l = setDraft(l, 'title', 'Second');
  l = newDraft(l);
  l = setDraft(l, 'title', 'Third');
  return normalizeLibrary(l);
}
const ids = (l: Library, show = '1') => (l.drafts?.[show] || []).map(d => d.id).sort();
const draftRows = (l: Library) =>
  navigationIndex(makeProject(), l)
    .items.filter(i => i.kind === 'draft')
    .map(i => `${i.showId}:${i.draftId}`)
    .sort();

test('deleting a draft that is not active removes only it', () => {
  const l = threeDrafts();
  expect(l.draft.id).toBe('3');
  const next = deleteDraft(l, '1', '2');
  expect(ids(next)).toEqual(['1', '3']);
  expect(next.draft.id).toBe('3');
  expect(normalizeLibrary(next).draft.title).toBe('Third');
  expect(draftRows(next)).toEqual(['1:1', '1:3']);
});

test('deleting the active draft continues with the show’s most recent other draft', () => {
  const l = threeDrafts(),
    next = normalizeLibrary(deleteDraft(l, '1', '3'));
  expect(ids(next)).toEqual(['1', '2']);
  expect(next.selectedShow).toBe('1');
  expect(next.draft).toMatchObject({id: '2', title: 'Second'});
  expect(next.selectedDrafts?.['1']).toBe('2');
  expect(next.nextDraft).toBe(l.nextDraft);
});

test('deleting a show’s last draft selects another show’s draft, and starts a fresh one only when none is left', () => {
  // Show 2 is created (with its own fresh draft) and becomes active.
  let l = normalizeLibrary(createLocalShow(defaultLibrary(), 'Field recordings'));
  expect(l.selectedShow).toBe('2');
  const created = l.draft.id;
  // Its only draft goes: show 1's draft becomes active, and no new draft appears.
  l = normalizeLibrary(deleteDraft(l, '2', created));
  expect(l.selectedShow).toBe('1');
  expect(l.draft.id).toBe('1');
  expect(ids(l, '2')).toEqual([]);
  expect(l.selectedDrafts?.['2']).toBeUndefined();
  expect(draftRows(l)).toEqual(['1:1']);
  // The very last draft anywhere: the library still needs an active draft, so a fresh untitled one starts.
  const before = l.nextDraft!;
  l = normalizeLibrary(deleteDraft(l, '1', '1'));
  expect(l.draft).toMatchObject({id: String(before), title: 'Untitled episode', script: '', episodeId: ''});
  expect(l.nextDraft).toBe(before + 1);
  expect(ids(l)).toEqual([String(before)]);
});

test('deleting a draft of another show keeps the active draft and moves that show’s selection', () => {
  let l = normalizeLibrary(createLocalShow(defaultLibrary(), 'Field recordings'));
  // A new show starts with an unlisted placeholder, which the first new draft replaces: two new drafts.
  l = normalizeLibrary(newDraft(normalizeLibrary(newDraft(l)))); // the newest is active and selected
  const [older, newer] = ids(l, '2');
  l = normalizeLibrary({...l, selectedShow: '1', draft: l.drafts!['1'][0]});
  expect(l.selectedDrafts?.['2']).toBe(newer);
  const next = normalizeLibrary(deleteDraft(l, '2', newer));
  expect(next.draft.id).toBe('1');
  expect(ids(next, '2')).toEqual([older]);
  expect(next.selectedDrafts?.['2']).toBe(older);
});

test('a prepared draft goes, and the cloud episode made from it stays', () => {
  const l = threeDrafts();
  l.drafts!['1'] = l.drafts!['1'].map(d => (d.id === '2' ? {...d, episodeId: EPISODE} : d));
  l.episodes = [
    {
      id: EPISODE,
      title: 'Second',
      showId: '1',
      showName: 'Signal & Sound',
      status: 'ready_for_review',
      lineCount: 2,
      completed: 2,
      reserved: 0,
      created: 1,
    },
  ];
  const before = navigationIndex(makeProject(), l).items.find(i => i.episodeId === EPISODE)!;
  expect(before.draftId).toBe('2');
  const next = deleteDraft(l, '1', '2');
  expect(next.episodes.map(e => e.id)).toEqual([EPISODE]);
  const after = navigationIndex(makeProject(), next).items.find(i => i.episodeId === EPISODE)!;
  expect(after).toMatchObject({kind: 'audio', draftId: '', title: 'Second'});
});

test('a draft that is already gone is refused', () => {
  expect(() => deleteDraft(threeDrafts(), '1', '9')).toThrow('no longer on this device');
  expect(() => deleteDraft(threeDrafts(), '2', '1')).toThrow('no longer on this device');
});

test('the deleteDraft data source persists the deletion', async () => {
  const files = new Map<string, Uint8Array>();
  const storage = {
    fs: {
      flock: async () => ({unlock: async () => {}}),
      readFile: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return value.slice();
      },
      atomicWriteFile: async (path: string, value: Uint8Array) => {
        files.set(path, value.slice());
      },
    },
  } as unknown as Storage;
  const store = {get: async () => null, set: async () => {}} as unknown as Store;
  files.set('app:/data/production.json', new TextEncoder().encode(JSON.stringify(threeDrafts())));
  expect(await answer('deleteDraft', ['1', '2', 'stamp'], store, storage)).toEqual({ok: true, error: ''});
  expect(ids(await readLibrary(storage))).toEqual(['1', '3']);
  const again = await answer('deleteDraft', ['1', '2', 'stamp'], store, storage);
  expect(again.ok).toBe(false);
  expect(again.error).toContain('no longer on this device');
});
