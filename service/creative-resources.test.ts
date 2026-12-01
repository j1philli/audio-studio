import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {ShowResources} from './show-resources';
import {searchMusic, musicCandidate} from './music-discovery';
import {attributionText} from '../studio/creative-resources';
const source = {
    url: 'https://dictionary.example/word',
    title: 'Dictionary entry',
    excerpt: 'A retained pronunciation description.',
    retrieved: 1,
    kind: 'dictionary' as const,
  },
  entry = () => ({
    id: crypto.randomUUID(),
    term: 'Astra',
    locale: 'en-US',
    meaning: 'Show character',
    alternatives: [
      {
        id: crypto.randomUUID(),
        rendering: 'AS-truh',
        notation: 'respelling' as const,
        note: 'Regional variation',
        sources: [source],
      },
    ],
    chosen: null,
    revision: 0,
  });
test('agents can retain sourced alternatives but cannot select, rewrite or discard owner memory', () => {
  const db = new Database(':memory:'),
    show = crypto.randomUUID(),
    store = new ShowResources(db, id => {
      if (id !== show) throw new Error('Wrong show');
    });
  try {
    const note = entry(),
      first = store.remember({show, expectedRevision: 0, requestKey: 'research', entry: note}, false);
    expect(first.revision).toBe(1);
    const chosen = {...first.pronunciations[0], chosen: note.alternatives[0].id},
      owner = store.remember({show, expectedRevision: 1, requestKey: 'select', entry: chosen}, true);
    expect(owner.pronunciations[0].chosen).toBe(chosen.chosen);
    expect(() =>
      store.remember({show, expectedRevision: 2, requestKey: 'agent-choose', entry: {...chosen, chosen: null}}, false),
    ).toThrow('owner');
    expect(() => store.remember({show, expectedRevision: 1, requestKey: 'stale', entry: chosen}, true)).toThrow(
      'changed',
    );
    expect(store.remember({show, expectedRevision: 0, requestKey: 'research', entry: note}, false)).toEqual(first);
    expect(store.read(show)).toEqual(owner);
  } finally {
    db.close();
  }
});
const audio = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Ambient source',
  creator: 'Original musician',
  url: 'https://audio.example/music.mp3',
  foreign_landing_url: 'https://catalog.example/track/1',
  license: 'by',
  license_version: '4.0',
  license_url: 'https://creativecommons.org/licenses/by/4.0/',
  attribution: 'Ambient source by Original musician, CC BY 4.0',
  duration: 120000,
};
test('music discovery keeps real source/creator/license metadata and bounded pages', async () => {
  let called = '';
  const page = await searchMusic({query: 'ambient'}, async url => {
    called = String(url);
    return Response.json({page: 1, page_count: 2, results: [audio, {...audio, id: 'invalid'}]});
  });
  expect(called).toContain('https://api.openverse.org/v1/audio/');
  expect(called).toContain('page_size=12');
  expect(page.hasMore).toBe(true);
  expect(page.items).toHaveLength(1);
  expect(page.items[0].duration).toBe(120);
  expect(attributionText([page.items[0].credit, page.items[0].credit]).match(/Original musician/g)).toHaveLength(2);
  expect(() => musicCandidate({...audio, foreign_landing_url: null})).toThrow();
  await expect(searchMusic({query: 'ambient', page: 21})).rejects.toThrow();
  await expect(searchMusic({query: 'ambient'}, async () => new Response('', {status: 429}))).rejects.toThrow(
    'rate limited',
  );
});
test('music provenance remains immutable through history packing and agent contexts', async () => {
  const {makeProject, openDocument} = await import('../studio/model'),
    {packDocument, unpackDocumentForEditing} = await import('../studio/document-codec'),
    {contextProject, projectIdentity} = await import('../studio/proposals');
  const credit = musicCandidate(audio).credit,
    p = makeProject(),
    project = {...p, assets: p.assets.map(a => ({...a, credit}))},
    decoded = unpackDocumentForEditing(packDocument(openDocument(project))),
    saved = decoded.states[0].project;
  expect(saved.assets[0].credit).toEqual(credit);
  expect(Object.isFrozen(saved.assets[0].credit)).toBe(true);
  expect(contextProject(saved).assets[0].credit).toEqual(credit);
  expect(projectIdentity(saved)).not.toBe(projectIdentity(p));
});
