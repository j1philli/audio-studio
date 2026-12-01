// Music library search, import and placement.
// Part of the data module composed in app.ts.
import type {Sources, Storage, Store as SecretStore} from './app.contract.d.ts';
import {
  cacheMusicImport,
  cacheMusicSearch,
  cacheOwnerMusic,
  readOwnerMusic,
  musicAsset,
  musicImport,
  readMusicImport,
  readMusicIndex,
  readMusicRequest,
  readMusicSearch,
  writeMusicRequest,
} from './music';
import {read, readDocument, validateAssets, withProject, writeDocument} from './app-document';
import {assertSource} from './navigation';
import {projectIdentity} from './proposals';
import {api, syncHttp, holdServiceCredential} from './app-service';
import {downloadAudioFiles} from './sync-client';
import {appendAsset, commit, currentProject, editGain, editTiming} from './model';
import {DEFAULT_DUCK, editClipMix} from './mix-controls';
import {serviceBase} from './service-url';
import {errorMessage, refuse} from './reply';
import {inOrder} from './gates';
async function prepareMusic(
  storage: Storage,
  source: string,
  catalog: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  native: Parameters<Sources['buildAudition']>[3],
) {
  const service = serviceBase(endpoint);
  // Imports run one at a time (their request file is read, sent and updated across the network call); this holds
  // no gate, so nothing else waits behind the download.
  return inOrder(storage, 'music-import', async () => {
    let request = await readMusicRequest(storage, source, service, catalog);
    if (request?.asset) {
      const retained = await readMusicImport(storage, request.asset);
      if (native?.available) {
        try {
          const checked = await native.later({op: 'syncHash', src: retained.src, expectedHash: retained.audio.hash});
          if (checked.ok === true && Number(checked.bytes) === retained.audio.bytes) return {request, retained};
        } catch {}
      }
    }
    if (!native?.available) throw new Error('Music downloads require the native app.');
    const current = await read(storage);
    assertSource(current, source);
    if (!request) {
      request = {
        source,
        service,
        catalog,
        requestKey: 'music:' + String((await native.later({op: 'newId'})).id),
        expected: projectIdentity(current),
        appliedClip: '',
      };
      await writeMusicRequest(storage, request);
    }
    const connection = await syncHttp(endpoint, token, store),
      response = await connection.http('/v1/music/import', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({id: catalog, requestKey: request.requestKey}),
        exactTimeout: 180000,
      });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Music import is not ready. Retry keeps the same request.');
    const retained = musicImport.parse(body);
    if (retained.credit.id !== catalog) throw new Error('The service returned a different music source.');
    await downloadAudioFiles(
      storage,
      [{hash: retained.audio.hash, bytes: retained.audio.bytes, duration: retained.duration, src: retained.src}],
      connection.http,
      native,
    );
    const cached = await cacheMusicImport(storage, retained, catalog, service);
    request = {...request, asset: cached.id};
    await writeMusicRequest(storage, request);
    return {request, retained: cached};
  });
}
export const musicSources = {
  musicLibrary: async ([source, endpoint], _store, storage) => {
    const cached = await readMusicSearch(storage, serviceBase(endpoint)),
      index = await readMusicIndex(storage),
      owned = await readOwnerMusic(storage, serviceBase(endpoint)).catch(() => []);
    const blank = {licensor: '', licenseType: '', licenseExcerpt: '', territory: '', expires: '', licenseDocument: ''};
    return {
      ...cached,
      owned: owned.map(i => ({
        id: i.id,
        origin: 'owner',
        title: i.title,
        creator: i.creator,
        license: i.license,
        source: '',
        licenseURL: i.licenseURL,
        retrieved: '',
        attribution: i.attribution,
        duration: i.duration,
        retained: index.assets.some(a => a.catalog === i.id),
        licensor: i.ownerLicense.licensor,
        licenseType: i.ownerLicense.type,
        licenseExcerpt: i.ownerLicense.excerpt ?? '',
        territory: i.ownerLicense.territory ?? '',
        expires: i.ownerLicense.expires ?? '',
        licenseDocument: i.ownerLicense.document ? `${i.ownerLicense.document.name} · kept with the service` : '',
      })),
      items: cached.items.map(i => ({
        ...blank,
        origin: 'openverse',
        id: i.id,
        title: i.credit.title,
        creator: i.credit.creator,
        license: i.credit.license + (i.credit.licenseVersion ? ' ' + i.credit.licenseVersion : ''),
        source: i.credit.source,
        licenseURL: i.credit.licenseURL,
        retrieved: new Date(i.credit.retrieved).toISOString().slice(0, 10),
        attribution: i.credit.attribution,
        duration: i.duration,
        retained: index.assets.some(a => a.catalog === i.id),
      })),
    };
  },
  searchMusic: async ([source, query, page, endpoint, token], store, storage) => {
    try {
      assertSource(await read(storage), source);
      // The owner's own licensed tracks are few and always relevant: list them all with each search.
      try {
        await cacheOwnerMusic(
          storage,
          serviceBase(endpoint),
          await api(endpoint, '/v1/music/library?source=owner', token, store),
        );
      } catch {
        /* An older service has no owner library; Openverse search still works. */
      }
      await cacheMusicSearch(
        storage,
        serviceBase(endpoint),
        await api(endpoint, '/v1/music/search?q=' + encodeURIComponent(query) + '&page=' + page, token, store),
      );
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  prepareMusic: async ([source, catalog, endpoint, token], liveStore, storage, native) => {
    const store = holdServiceCredential(liveStore, token);
    try {
      const {retained} = await prepareMusic(storage, source, catalog, endpoint, token, store, native);
      return {ok: true, error: '', source, catalog, id: retained.id};
    } catch (e) {
      return {ok: false, error: errorMessage(e), source, catalog, id: ''};
    }
  },
  newMusicPlacement: async ([source, catalog, endpoint], _store, storage, native) => {
    try {
      const service = serviceBase(endpoint);
      return await inOrder(storage, 'music-import', async () => {
        const project = await read(storage);
        assertSource(project, source);
        const prior = await readMusicRequest(storage, source, service, catalog);
        if (!prior?.asset || !prior.appliedClip)
          throw new Error('Finish the current placement before starting another.');
        await writeMusicRequest(storage, {
          ...prior,
          requestKey:
            'music:' + (native?.available ? String((await native.later({op: 'newId'})).id) : crypto.randomUUID()),
          expected: projectIdentity(project),
          appliedClip: '',
        });
        return {ok: true, error: ''};
      });
    } catch (e) {
      return refuse(e);
    }
  },
  placeMusic: async (
    [source, catalog, endpoint, token, at, length, gain, fadeIn, fadeOut, duck],
    liveStore,
    storage,
    native,
  ) => {
    const store = holdServiceCredential(liveStore, token);
    try {
      const before = await read(storage);
      assertSource(before, source);
      const expected = projectIdentity(before),
        {request, retained} = await prepareMusic(storage, source, catalog, endpoint, token, store, native);
      return await withProject(storage, async () => {
        const doc = await readDocument(storage),
          project = currentProject(doc);
        assertSource(project, source);
        const prior = doc.states.find(s => s.musicImport?.requestKey === request.requestKey);
        if (prior) return {ok: true, error: ''};
        if (projectIdentity(project) !== expected)
          throw new Error(
            'The episode changed during the music download. Listen to the latest edit, then place the retained source.',
          );
        if (
          ![at, length, gain, fadeIn, fadeOut].every(Number.isFinite) ||
          length < 0.05 ||
          at < 0 ||
          at + Math.min(length, retained.duration) > 7200
        )
          throw new Error('Choose a valid placement and length within this two-hour episode.');
        await validateAssets(storage, project);
        let next = appendAsset(
          {...project, assets: project.assets.filter(a => a.id !== retained.id)},
          musicAsset(retained),
          'Music · ' + retained.credit.title,
        );
        const added = next.segments.at(-1)!;
        next = editTiming(next, added.id, at, 0, Math.min(length, retained.duration));
        next = editGain(next, added.id, gain);
        next = editClipMix(next, added.id, 'music', {
          fadeIn,
          fadeOut,
          ...(duck ? {duck: DEFAULT_DUCK} : {}),
        });
        const saved = commit(doc, next, 'Place music · ' + retained.credit.title),
          clip = currentProject(saved).segments.at(-1)!.id;
        saved.states[saved.cursor] = {
          ...saved.states[saved.cursor],
          musicImport: {requestKey: request.requestKey, asset: retained.id, clip, catalog},
        };
        await writeDocument(storage, saved);
        await writeMusicRequest(storage, {...request, appliedClip: clip});
        return {ok: true, error: ''};
      });
    } catch (e) {
      return refuse(e);
    }
  },
} satisfies Partial<Sources>;
