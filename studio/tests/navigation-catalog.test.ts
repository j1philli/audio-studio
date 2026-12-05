import {expect, test} from 'bun:test';
import {makeProject} from '../model';
import {navigationIndex} from '../navigation';
import {createLocalShow, defaultLibrary, type Library} from '../production';

type CloudEpisode = Library['episodes'][number];

function job(id: string, status: string, fields: Partial<CloudEpisode> = {}): CloudEpisode {
  return {
    id,
    title: 'The first listen',
    remoteShowId: 'cloud-show',
    showName: 'Signal & Sound',
    status,
    completed: 0,
    lineCount: 4,
    reserved: 100,
    created: 0,
    ...fields,
  };
}

test('the bundled audio and the editable script are separate, actionable rows on first launch', () => {
  const project = makeProject();
  const library = defaultLibrary();
  const before = JSON.stringify(library);
  const {items, shows, episodes} = navigationIndex(project, library);
  expect(items).toHaveLength(2);
  expect(items.map(item => item.title)).toEqual([project.episode, library.draft.title]);
  expect(items[0]).toMatchObject({
    kind: 'audio',
    status: 'Sample episode',
    current: true,
    duration: project.duration,
    source: project.src,
    cached: true,
    draftId: '',
    episodeId: '',
  });
  expect(items[1]).toMatchObject({
    kind: 'draft',
    status: 'Local draft',
    source: '',
    current: false,
    draftId: library.draft.id,
  });
  expect(items[0].id).not.toBe(items[1].id);
  expect(shows).toEqual([{id: '1', name: 'Signal & Sound', episodeCount: 1, draftCount: 1, archivedCount: 0}]);
  expect(episodes).toHaveLength(1);
  expect(episodes[0].status).toBe('Current episode');
  expect(JSON.stringify(library)).toBe(before);
});

test('a prepared draft, its generation progress, downloadable result and cached recording share one row', () => {
  const project = makeProject();
  const library = defaultLibrary();
  library.shows[0].remoteId = 'cloud-show';
  library.draft.episodeId = 'remote-episode';
  const episode = job('remote-episode', 'draft');
  library.episodes = [episode];
  const result = (active = project) => {
    const {items} = navigationIndex(active, library);
    const matches = items.filter(item => item.episodeId === episode.id);
    expect(matches).toHaveLength(1);
    expect(matches[0].draftId).toBe(library.draft.id);
    return matches[0];
  };
  const prepared = result();
  expect(prepared).toMatchObject({kind: 'draft', status: 'Cloud draft', progress: 0, cached: false});
  episode.status = 'generating';
  episode.completed = 2;
  expect(result()).toMatchObject({id: prepared.id, kind: 'job', status: 'Generating', progress: 0.5});
  episode.status = 'failed';
  expect(result()).toMatchObject({id: prepared.id, kind: 'job', status: 'Failed'});
  episode.status = 'ready_for_review';
  expect(result()).toMatchObject({
    id: prepared.id,
    kind: 'audio',
    status: 'Ready for review',
    progress: 1,
    cached: false,
  });
  const source = 'episode:' + episode.id;
  library.sessions = [
    {src: source, title: 'Locally edited title', path: 'unread.json', showId: '1', showName: 'Signal & Sound'},
  ];
  expect(result()).toMatchObject({
    id: prepared.id,
    title: 'Locally edited title',
    cached: true,
    duration: 0,
    current: false,
  });
  expect(result({...project, episode: 'Active edit', src: source, duration: 42})).toMatchObject({
    id: prepared.id,
    title: 'Active edit',
    duration: 42,
    current: true,
    cached: true,
    source,
  });
});

test('show ownership and explicit bindings survive duplicate titles, local copies and sparse metadata', () => {
  const project = makeProject();
  const library = createLocalShow(defaultLibrary(), 'Signal & Sound');
  library.shows[0].remoteId = 'cloud-show';
  library.shows[1].remoteId = 'cloud-show';
  library.remoteOwners = {'cloud-show': '2'};
  library.draft = {...library.draft, episodeId: 'remote-episode', title: 'The first listen'};
  const original = library.drafts!['1'][0];
  library.drafts!['1'] = [{...original, episodeId: 'remote-episode'}];
  library.episodes = [
    job('remote-episode', 'needs_review', {completed: 8}),
    job('same-title', 'draft'),
    job('another', 'generating', {lineCount: 0}),
  ];
  library.cloudShows = [{id: 'empty', name: 'Empty show', revision: 1, cast: []}];
  const {items, shows} = navigationIndex(project, library);
  expect(items.filter(item => item.showId === '1')).toHaveLength(2);
  expect(items.find(item => item.showId === '1' && item.kind === 'draft')).toMatchObject({
    title: 'The first listen',
    draftId: original.id,
    episodeId: 'remote-episode',
  });
  expect(items.find(item => item.id === 'episode:remote-episode')).toMatchObject({
    showId: '2',
    kind: 'job',
    draftId: library.draft.id,
    status: 'Needs review',
    progress: 1,
  });
  expect(items.find(item => item.id === 'episode:same-title')).toMatchObject({
    showId: '2',
    kind: 'job',
    draftId: '',
    status: 'Cloud draft',
  });
  expect(items.find(item => item.id === 'episode:another')?.progress).toBe(0);
  expect(new Set(items.map(item => item.id)).size).toBe(items.length);
  expect(shows).toEqual([
    {id: '1', name: 'Signal & Sound', episodeCount: 1, draftCount: 1, archivedCount: 0},
    {id: '2', name: 'Signal & Sound', episodeCount: 2, draftCount: 1, archivedCount: 0},
    {id: 'remote:empty', name: 'Empty show', episodeCount: 0, draftCount: 0, archivedCount: 0},
  ]);
});
