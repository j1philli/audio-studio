import {test, expect} from 'bun:test';
import {defaultLibrary, normalizeLibrary, useCloudShow, setDraft, setMember, productionView} from '../production';
import {castMerge, applyCastMerge} from '../cast-sync';
test('cast decisions preserve provider/voice controls as a group and keep the previous show and scripts', () => {
  let library = normalizeLibrary(defaultLibrary());
  library = {
    ...library,
    shows: library.shows.map(s => ({...s, remoteId: 'remote', remoteRevision: 1})),
    draft: {...library.draft, script: 'Maya: My script.', episodeId: 'old-prepared'},
  };
  const local = library.shows[0],
    cloud = {
      id: 'remote',
      revision: 2,
      name: local.name,
      cast: local.cast.map(c =>
        c.name === 'Maya'
          ? {...c, provider: 'openai' as const, voiceId: 'coral', personality: 'A changed personality'}
          : c,
      ),
    },
    plan = castMerge(local, cloud);
  expect(plan.ready).toBe(false);
  expect(plan.changes).toHaveLength(2);
  const choices = Object.fromEntries(
      plan.changes.map(c => [c.id, c.label.includes('personality') ? 'local' : 'cloud']),
    ) as Record<string, 'local' | 'cloud'>,
    merged = applyCastMerge(library, '1', cloud, choices, plan.fingerprint);
  expect(merged.shows[0].cast[0].provider).toBe('openai');
  expect(merged.shows[0].cast[0].voiceId).toBe('coral');
  expect(merged.shows[0].cast[0].personality).toBe(local.cast[0].personality);
  expect(merged.shows[0].remoteRevision).toBe(2);
  expect(merged.draft.script).toBe('Maya: My script.');
  expect(merged.draft.episodeId).toBe('');
  expect(merged.shows[1].cast).toEqual(local.cast);
  expect(merged.drafts?.['2'][0].episodeId).toBe('old-prepared');
  expect(() => applyCastMerge(merged, '1', cloud, choices, plan.fingerprint)).toThrow('changed');
  expect(() => castMerge(local, cloud, {old: 'local'})).toThrow('stale');
});
test('loading a cloud cast keeps a working copy of the supplied script and leaves the original show untouched', () => {
  let l = setDraft(defaultLibrary(), 'script', 'Maya: Supplied offline.');
  const old = l.shows[0];
  l = {
    ...l,
    cloudShows: [
      {id: 'cloud', revision: 1, name: 'Other cast', cast: [{name: 'Maya', voiceId: 'new', personality: 'Calm'}]},
    ],
  };
  l = useCloudShow(l, 'cloud');
  expect(l.draft.script).toBe('Maya: Supplied offline.');
  expect(l.draft.episodeId).toBe('');
  expect(l.shows[0]).toEqual(old);
  expect(l.shows[1].copyLabel).toBe('Cloud cast copy');
});
test('the Fish model is a cast field: picked, normalized from options.model, merged with the voice and cleared off Fish', () => {
  let library = normalizeLibrary(defaultLibrary());
  expect(productionView(library).cast[0].model).toBe('s2.1-pro');
  library = setMember(library, 'Maya', 'model', 'drama-3');
  expect(library.shows[0].cast[0].model).toBe('drama-3');
  expect(productionView(library).cast[0].model).toBe('drama-3');
  expect(() => setMember(library, 'Maya', 'model', 'drama-9')).toThrow('Choose a Fish model: s2.1-pro, drama-3.');
  // Advanced controls carrying the deprecated alias become the model field.
  const alias = setMember(library, 'Eli', 'options', JSON.stringify({model: 'drama-3', temperature: 0.5}));
  expect(alias.shows[0].cast[1]).toMatchObject({model: 'drama-3', options: {temperature: 0.5}});
  // A cloud cast that names the same model through the alias is not a difference.
  const local = library.shows[0],
    cloud = {
      id: 'remote',
      revision: 2,
      name: local.name,
      cast: local.cast.map(c => (c.name === 'Maya' ? {...c, model: undefined, options: {model: 'drama-3'}} : c)),
    };
  expect(castMerge(local, cloud).changes).toEqual([]);
  const differs = castMerge(local, {...cloud, cast: local.cast.map(c => ({...c, model: 's2.1-pro'}))});
  expect(differs.changes[0].local).toContain('Model drama-3');
  expect(differs.changes[0].cloud).toContain('Model s2.1-pro');
  const xai = setMember(library, 'Maya', 'provider', 'xai');
  expect(xai.shows[0].cast[0].model).toBeUndefined();
  expect(productionView(xai).cast[0].model).toBe('');
  expect(() => setMember(xai, 'Maya', 'model', 'drama-3')).toThrow('Only Fish voices');
});
