import {expect, test} from 'bun:test';
import {makeProject} from '../model';
import {navigationIndex} from '../navigation';
import {adoptCloudShow, chooseLocalShow, defaultLibrary, setDraft} from '../production';

// An agent can create a show through MCP; the phone sees it only in the cloud ("remote:<id>").
// Tapping + there links a local copy and starts a draft, without a second Library row.
test('a cloud-only show gets one linked local copy, and + starts a draft in it', () => {
  const library = defaultLibrary();
  const cast = [{name: 'Narrator', voiceId: 'voice-1', personality: 'Calm', provider: 'fish' as const}];
  library.cloudShows = [{id: 'cloud-mtg', name: 'MTG Lore', revision: 3, cast}];
  expect(navigationIndex(makeProject(), library).shows.map(s => s.id)).toContain('remote:cloud-mtg');

  const adopted = adoptCloudShow(library, 'cloud-mtg');
  expect(adopted.library.shows.find(s => s.id === adopted.id)).toMatchObject({
    remoteId: 'cloud-mtg',
    remoteRevision: 3,
    name: 'MTG Lore',
    cast,
  });
  expect(adopted.library.remoteOwners?.['cloud-mtg']).toBe(adopted.id);

  const drafted = setDraft(chooseLocalShow(adopted.library, adopted.id), 'newEpisode', '');
  expect(drafted.selectedShow).toBe(adopted.id);
  const shows = navigationIndex(makeProject(), drafted).shows;
  expect(shows.filter(s => s.name === 'MTG Lore')).toHaveLength(1);
  expect(shows.map(s => s.id)).not.toContain('remote:cloud-mtg');

  // A second + reuses the linked copy instead of adding another show.
  const again = adoptCloudShow(drafted, 'cloud-mtg');
  expect(again.id).toBe(adopted.id);
  expect(again.library.shows).toHaveLength(drafted.shows.length);
});

test('an unknown cloud show asks for a refresh instead of creating anything', () => {
  expect(() => adoptCloudShow(defaultLibrary(), 'missing')).toThrow('Refresh the library');
});
