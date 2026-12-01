// Deleting a show from the Library (swipe or long press, then an alert).
import {expect, test} from 'bun:test';
import {makeProject} from '../model';
import {navigationIndex} from '../navigation';
import {
  adoptCloudShow,
  createLocalShow,
  defaultLibrary,
  deleteShow,
  normalizeLibrary,
  remoteShowOf,
} from '../production';

const CLOUD = '50000000-0000-4000-8000-000000000001';
const cast = [{name: 'Narrator', voiceId: 'voice-1', personality: 'Calm', provider: 'fish' as const}];
const showIds = (l: ReturnType<typeof defaultLibrary>) =>
  // The open episode's show is always listed (and can't be deleted): open one from elsewhere.
  navigationIndex({...makeProject(), src: 'local:elsewhere', showId: 'elsewhere'}, l)
    .shows.map(s => s.id)
    .filter(id => id !== 'elsewhere')
    .sort();

test('deleting a show that is not selected removes it, its drafts and its downloaded copies', () => {
  let l = normalizeLibrary(createLocalShow(defaultLibrary(), 'Throwaway'));
  l = normalizeLibrary({...l, selectedShow: '1', draft: l.drafts!['1'][0]});
  l.sessions = [
    {src: 'episode:a', title: 'A', path: 'app:/data/session-a.json', showId: '2'},
    {src: 'episode:b', title: 'B', path: 'app:/data/session-b.json', showId: '1'},
  ];
  expect(showIds(l)).toEqual(['1', '2']);
  const next = deleteShow(l, '2');
  expect(next.shows.map(s => s.id)).toEqual(['1']);
  expect(next.drafts?.['2']).toBeUndefined();
  expect(next.selectedDrafts?.['2']).toBeUndefined();
  expect(next.sessions.map(s => s.src)).toEqual(['episode:b']);
  expect([next.selectedShow, next.draft.id]).toEqual(['1', l.draft.id]);
  expect(showIds(next)).toEqual(['1']);
});

test('deleting a cloud-linked show drops its cloud row and cached episodes, and other copies forget the link', () => {
  const library = defaultLibrary();
  library.cloudShows = [{id: CLOUD, name: 'MTG Lore', revision: 3, cast}];
  library.episodes = [
    {
      id: 'e1',
      title: 'Jace',
      remoteShowId: CLOUD,
      showId: 'x',
      showName: 'MTG Lore',
      status: 'ready_for_review',
      lineCount: 1,
      completed: 1,
      reserved: 0,
      created: 1,
    },
  ];
  const adopted = adoptCloudShow(library, CLOUD);
  // A "Cloud cast copy" of the same cloud show, kept as its own row.
  adopted.library.shows.push({
    id: '9',
    copyLabel: 'Cloud cast copy',
    remoteId: CLOUD,
    remoteRevision: 3,
    name: 'MTG Lore',
    cast,
  });
  expect(remoteShowOf(adopted.library, adopted.id)).toBe(CLOUD);
  const next = deleteShow(adopted.library, adopted.id);
  expect(next.cloudShows).toEqual([]);
  expect(next.episodes).toEqual([]);
  expect(next.remoteOwners?.[CLOUD]).toBeUndefined();
  expect(next.shows.find(s => s.id === '9')).toMatchObject({remoteId: '', remoteRevision: 0});
  expect(showIds(next)).toEqual(['1', '9']);
});

test('a cloud-only show is deleted by its remote: row', () => {
  const library = defaultLibrary();
  library.cloudShows = [{id: CLOUD, name: 'MTG Lore', revision: 3, cast}];
  expect(remoteShowOf(library, `remote:${CLOUD}`)).toBe(CLOUD);
  expect(showIds(deleteShow(library, `remote:${CLOUD}`))).toEqual(['1']);
});

test('deleting the selected show selects another; with none left it adopts a cloud show, else starts "My show"', () => {
  let l = normalizeLibrary(createLocalShow(defaultLibrary(), 'Throwaway'));
  expect(l.selectedShow).toBe('2');
  let next = normalizeLibrary(deleteShow(l, '2'));
  expect(next.selectedShow).toBe('1');
  expect(next.draft.title).toBe('The first listen');

  const withCloud = defaultLibrary();
  withCloud.cloudShows = [{id: CLOUD, name: 'MTG Lore', revision: 3, cast}];
  next = normalizeLibrary(deleteShow(withCloud, '1'));
  expect(next.shows).toMatchObject([{remoteId: CLOUD, name: 'MTG Lore'}]);
  expect(next.selectedShow).toBe(next.shows[0].id);
  expect(next.drafts?.['1']).toBeUndefined();
  expect(showIds(next)).toEqual([next.shows[0].id]);

  l = normalizeLibrary(defaultLibrary());
  next = normalizeLibrary(deleteShow(l, '1'));
  expect(next.shows).toMatchObject([{id: '2', name: 'My show', remoteId: ''}]);
  expect(next.shows[0].cast.every(c => c.voiceId === '')).toBe(true);
  expect([next.selectedShow, next.draft.title]).toEqual(['2', 'Untitled episode']);
  expect(next.drafts?.['1']).toBeUndefined();
});

test('a sample deleted with its show is listed nowhere, even while it stays the document open underneath', () => {
  const sample = {...makeProject(), showId: '1'};
  const before = navigationIndex(sample, normalizeLibrary(defaultLibrary()));
  expect(before.shows.map(s => s.id)).toEqual(['1']);
  expect(before.items.some(i => i.source === 'assets/trial.wav')).toBe(true);

  const after = navigationIndex(sample, normalizeLibrary({...deleteShow(defaultLibrary(), '1'), sampleRemoved: true}));
  expect(after.shows.map(s => [s.id, s.name])).toEqual([['2', 'My show']]);
  expect(after.items.some(i => i.source === 'assets/trial.wav' || i.current)).toBe(false);
  // Archived later (another episode opened), it stays unlisted.
  const archived = normalizeLibrary({
    ...deleteShow(defaultLibrary(), '1'),
    sampleRemoved: true,
    sessions: [{src: 'assets/trial.wav', title: 'The first listen', path: 'app:/data/s.json', showId: '1'}],
  });
  expect(
    navigationIndex({...makeProject(), src: 'local:other', showId: '2'}, archived).items.map(i => i.source),
  ).not.toContain('assets/trial.wav');
});

test("deleting a show's last draft leaves it with none listed; the kept placeholder shows up only once edited", async () => {
  const {deleteDraft, setDraft} = await import('../production');
  const l = normalizeLibrary(defaultLibrary());
  const next = normalizeLibrary(deleteDraft(l, '1', '1'));
  expect(next.draft.placeholder).toBe(true);
  const sample = {...makeProject(), src: 'local:other', showId: '1'};
  expect(navigationIndex(sample, next).items.filter(i => i.kind === 'draft')).toEqual([]);
  expect(navigationIndex(sample, next).shows.find(s => s.id === '1')?.draftCount).toBe(0);
  // Typing into it makes it a real draft.
  const edited = normalizeLibrary(setDraft(next, 'title', 'Pilot'));
  expect(edited.draft.placeholder).toBeUndefined();
  expect(
    navigationIndex(sample, edited)
      .items.filter(i => i.kind === 'draft')
      .map(i => i.title),
  ).toEqual(['Pilot']);
  // "New episode" replaces the placeholder rather than keeping it beside the new draft.
  const created = normalizeLibrary(setDraft(next, 'newEpisode', ''));
  expect(created.drafts!['1'].map(d => [d.title, d.placeholder ?? false])).toEqual([['Untitled episode', false]]);
});
