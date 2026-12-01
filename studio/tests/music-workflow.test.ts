import {test, expect} from 'bun:test';
import {answer} from '../app';
import {cacheMusicImport, cacheMusicSearch, cacheOwnerMusic, readMusicImport, writeMusicRequest} from '../music';
import {unpackDocumentForEditing} from '../document-codec';
import {currentProject} from '../model';
import type {Storage, Store, NativeModule} from '../app.contract.d.ts';
import {storedPacked} from '../../service/testing/stored-reviews';
function memory() {
  const files = new Map<string, Uint8Array>();
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b.slice().buffer;
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => {
        files.set(p, b.slice());
      },
      flock: async () => ({unlock: async () => {}}),
    },
  } as unknown as Storage;
  const store = {get: async () => null, set: async () => {}} as unknown as Store;
  return {storage, store, files};
}
const catalog = '11111111-1111-4111-8111-111111111111',
  id = '22222222-2222-4222-8222-222222222222',
  hash = 'a'.repeat(64),
  service = 'https://music.example',
  source = 'assets/trial.wav',
  credit = {
    id: catalog,
    catalog: 'openverse' as const,
    title: 'Retained bed',
    creator: 'Musician',
    source: 'https://catalog.example/bed',
    license: 'by',
    licenseVersion: '4.0',
    licenseURL: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: 'Credit Musician',
    retrieved: 1,
  };
async function retained(m: ReturnType<typeof memory>) {
  await cacheMusicImport(
    m.storage,
    {
      id,
      src: 'app:/data/recordings/' + id + '.wav',
      duration: 10,
      peaks: [0.2, 0.4],
      credit,
      audio: {hash, bytes: 100, duration: 10, chunks: [hash]},
    },
    catalog,
    service,
  );
  await writeMusicRequest(m.storage, {
    source,
    service,
    catalog,
    requestKey: 'music:test',
    expected: '',
    asset: id,
    appliedClip: '',
  });
  m.files.set('app:/data/recordings/' + id + '.wav', new Uint8Array(100));
}
const native = {
  available: true,
  later: async (r: Record<string, unknown>) => (r.op === 'syncHash' ? {ok: true, bytes: 100} : {ok: false}),
} as unknown as NativeModule;
test('retained music previews offline through the common audition and placement retries do not duplicate history', async () => {
  const m = memory();
  await retained(m);
  const preview = await answer(
    'buildAudition',
    [source, 0, '', id, 'music', false, false, '', service, '', 1],
    m.store,
    m.storage,
    native,
  );
  expect(preview.ok).toBe(true);
  expect(JSON.parse(preview.spec).clips[0].src).toContain(id);
  expect(preview.duration).toBe(10);
  const args = [source, catalog, service, '', 3, 5, 0.1, 1, 2, true] as const;
  expect((await answer('placeMusic', [...args], m.store, m.storage, native)).ok).toBe(true);
  let doc = unpackDocumentForEditing(await storedPacked(m.storage)),
    p = currentProject(doc);
  expect(p.segments).toHaveLength(5);
  expect(p.segments.at(-1)?.start).toBe(3);
  expect(p.segments.at(-1)?.role).toBe('music');
  expect(p.segments.at(-1)?.mix?.duck?.floor).toBe(0.25);
  expect(p.assets.at(-1)?.credit).toEqual(credit);
  expect(doc.states.at(-1)?.musicImport?.requestKey).toBe('music:test');
  expect((await answer('placeMusic', [...args], m.store, m.storage, native)).ok).toBe(true);
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(p.revision);
  expect((await answer('newMusicPlacement', [source, catalog, service], m.store, m.storage)).ok).toBe(true);
  expect((await answer('placeMusic', [...args], m.store, m.storage, native)).ok).toBe(true);
  doc = unpackDocumentForEditing(await storedPacked(m.storage));
  p = currentProject(doc);
  expect(p.segments).toHaveLength(6);
  expect(p.assets.filter(a => a.id === id)).toHaveLength(1);
});
test('music search cache retains actual creator/license/source and stale mix edits are refused', async () => {
  const m = memory();
  await cacheMusicSearch(m.storage, service, {
    query: 'bed',
    page: 1,
    hasMore: false,
    items: [{id: catalog, credit, download: 'https://files.example/bed.wav', duration: 10}],
  });
  const list = await answer('musicLibrary', [source, service], m.store, m.storage);
  expect(list.items[0].creator).toBe('Musician');
  expect(list.items[0].license).toBe('by 4.0');
  expect(
    (await answer('setClipMix', [source, 12, '1', 'music', 1, 2, true, 0.25, 0.2, 0.6, 0], m.store, m.storage)).ok,
  ).toBe(false);
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(0);
});

test('the music screen lists the owner’s licensed tracks with their license record', async () => {
  const m = memory(),
    owned = '33333333-3333-4333-8333-333333333333';
  await cacheOwnerMusic(m.storage, service, {
    items: [
      {
        id: owned,
        source: 'owner',
        catalog: owned,
        title: 'Signal Theme',
        creator: 'The House Band',
        duration: 22.3,
        license: 'Podcast blanket license',
        licenseURL: '',
        attribution: 'Theme courtesy of Northern Lights.',
        ownerLicense: {
          licensor: 'Northern Lights Music Library',
          name: 'Podcast blanket license',
          type: 'library',
          excerpt: 'Podcast use, worldwide.',
          territory: 'Worldwide',
          expires: '2027-12-31',
          document: {hash: 'b'.repeat(64), bytes: 10, name: 'licence.pdf', contentType: 'application/pdf'},
        },
        audio: {hash: 'c'.repeat(64), bytes: 100},
      },
    ],
  });
  const list = await answer('musicLibrary', [source, service], m.store, m.storage);
  expect(list.items).toEqual([]);
  expect(list.owned).toEqual([
    {
      id: owned,
      origin: 'owner',
      title: 'Signal Theme',
      creator: 'The House Band',
      license: 'Podcast blanket license',
      source: '',
      licenseURL: '',
      retrieved: '',
      attribution: 'Theme courtesy of Northern Lights.',
      duration: 22.3,
      retained: false,
      licensor: 'Northern Lights Music Library',
      licenseType: 'library',
      licenseExcerpt: 'Podcast use, worldwide.',
      territory: 'Worldwide',
      expires: '2027-12-31',
      licenseDocument: 'licence.pdf · kept with the service',
    },
  ]);
});

test('a retained music record carries the service’s measured loudness (round 3), measured or not', async () => {
  const m = memory(),
    record = (loudness: unknown) => ({
      id,
      src: 'app:/data/recordings/' + id + '.wav',
      duration: 10,
      peaks: [0.2, 0.4],
      credit,
      audio: {hash, bytes: 100, duration: 10, chunks: [hash]},
      loudness,
    });
  // As /v1/episodes/{id} sends it for Jace 2's music: measured, and silent (nulls).
  expect(
    (await cacheMusicImport(m.storage, record({integrated: -15.5, truePeak: -1.1}), catalog, service)).loudness,
  ).toEqual({integrated: -15.5, truePeak: -1.1});
  expect(
    (await cacheMusicImport(m.storage, record({integrated: null, truePeak: null}), catalog, service)).loudness,
  ).toEqual({integrated: null, truePeak: null});
  expect((await cacheMusicImport(m.storage, record(null), catalog, service)).loudness).toBeNull();
});

test('a retained music record keeps the round-4 envelope and drops fields it does not know', async () => {
  const m = memory(),
    envelope = {step: 0.1 as const, loudness: 'AAAB', peak: 'AAAA'},
    value = {
      id,
      src: 'app:/data/recordings/' + id + '.wav',
      duration: 10,
      peaks: [0.2, 0.4],
      credit,
      audio: {hash, bytes: 100, duration: 10, chunks: [hash]},
      loudness: {integrated: -15.5, truePeak: -1.1},
      // As /v1/episodes/{id} sends Jace 2's music since round 4, plus a field a later service might add.
      envelope,
      laterField: {anything: true},
    };
  const cached = await cacheMusicImport(m.storage, value, catalog, service);
  expect(cached.envelope).toEqual(envelope);
  expect('laterField' in cached).toBe(false);
  expect((await readMusicImport(m.storage, id)).envelope).toEqual(envelope);
});

test('waveform peaks refuse holes, NaN and values outside 0…1, as the per-number schema did', async () => {
  const {peakList} = await import('../peak-list');
  const peaks = peakList(1, 4);
  expect(peaks.safeParse([0, 0.5, 1]).success).toBe(true);
  // biome-ignore lint/suspicious/noSparseArray: the hole is the point.
  for (const bad of [[0.5, , 0.2], [Number.NaN], [1.01], [-0.1], ['0.5'], [], [0, 0, 0, 0, 0], 'x'])
    expect(peaks.safeParse(bad).success).toBe(false);
});
