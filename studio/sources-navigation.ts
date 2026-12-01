// Navigation, route activation, shows/drafts and listening state.
// Part of the data module composed in app.ts.
import {
  activateDocument,
  activationReply,
  beginActivation,
  completeActivation,
  observeActivation,
  repairEpisodeMedia,
} from './app-activation';
import {missingSession, read, readDocument, validateDocument} from './app-document';
import {
  assertSource,
  episodePath,
  navigationIndex,
  navigationLibrary,
  ownerOf,
  remoteOwner,
  viewLocation,
} from './navigation';
import {currentProject} from './model';
import {api, holdServiceCredential} from './app-service';
import {
  changeLibrary,
  chooseDraft,
  chooseLocalShow,
  createLocalShow,
  readLibrary,
  setDraft,
  adoptCloudShow,
} from './production';
import {listeningState, saveListening} from './listening';
import {productionSources} from './sources-production';
import type {Sources} from './app.contract.d.ts';
import {errorMessage, refuse} from './reply';
export const navigationSources = {
  repairMedia: async ([source, endpoint, token], liveStore, storage, native) => {
    const store = holdServiceCredential(liveStore, token);
    try {
      return await repairEpisodeMedia(storage, source, endpoint, token, store, native);
    } catch (error) {
      return refuse(error);
    }
  },
  navigation: async (_args, _store, storage) => {
    const project = await read(storage);
    return navigationIndex(project, await navigationLibrary(storage, project));
  },
  validateEpisode: async ([source, show], _store, storage) => {
    try {
      const doc = await readDocument(storage),
        project = currentProject(doc);
      assertSource(project, source);
      await validateDocument(storage, doc, await navigationLibrary(storage, project), source, show);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  activationScope: async ([entry, url, intent], _store, storage) => observeActivation(storage, {entry, url, intent}),
  activateRoute: async ([show, source, location, endpoint, token, entry, intent], liveStore, storage, native) => {
    const store = holdServiceCredential(liveStore, token);
    const scope = {entry, url: location, intent};
    let beforeSource = '';
    try {
      const context = await beginActivation(storage, scope, source);
      beforeSource = context.beforeSource;
      const initial = await readDocument(storage),
        library = await navigationLibrary(storage, currentProject(initial)),
        cached = navigationIndex(currentProject(initial), library).episodes.find(e => e.source === source && e.cached);
      let actual = cached?.showId,
        remote =
          library.episodes.find(ep => 'episode:' + ep.id === source)?.remoteShowId ||
          library.shows.find(s => s.id === actual)?.remoteId ||
          (actual?.startsWith('remote:') ? actual.slice(7) : '');
      if (!cached || !(show === actual || (!!remote && (show === remote || show === 'remote:' + remote)))) {
        if (!/^episode:[a-f0-9-]{36}$/i.test(source) || !/^(?:remote:)?[a-f0-9-]{36}$/i.test(show))
          throw new Error('This episode is not on this device under the requested show. Open it from its show first.');
        const ep = await api(endpoint, `/v1/sync/drafts/${source.slice(8)}`, token, store);
        remote = ep.show.id;
        if (show !== remote && show !== 'remote:' + remote && show !== remoteOwner(library, remote))
          throw new Error('Saved show identity does not match this link.');
      }
      if (cached) {
        const opened = await activateDocument(storage, source, undefined, actual, context.guard);
        if (!opened) throw new Error(missingSession);
      } else {
        const opened = await productionSources.openProduction(
          [endpoint, token, source.slice(8), location, entry, intent],
          store,
          storage,
          native,
        );
        if (!opened.ok) throw new Error(opened.error);
        actual = ownerOf(await read(storage), await readLibrary(storage));
      }
      const requested = episodePath(show, source),
        target = episodePath(actual!, source),
        canonical =
          location === requested || location.startsWith(requested + '/')
            ? target + location.slice(requested.length)
            : target;
      context.guard.check();
      return activationReply(
        scope,
        source,
        beforeSource,
        {ok: true, error: ''},
        viewLocation(actual!, source, canonical),
      );
    } catch (e) {
      return activationReply(scope, source, beforeSource, {ok: false, error: errorMessage(e)});
    }
  },
  openDraft: async ([show, draft, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      const next = chooseLocalShow(l, show);
      return draft ? chooseDraft(next, draft) : next;
    }),
  createDraft: async ([show, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      // A cloud-only show ("remote:<id>") gets a linked local copy first, so its + works like any show's.
      const target = show.startsWith('remote:') ? adoptCloudShow(l, show.slice(7)) : {library: l, id: show};
      return setDraft(chooseLocalShow(target.library, target.id), 'newEpisode', '');
    }),
  createShow: async ([name, stamp], _store, storage) => changeLibrary(storage, stamp, l => createLocalShow(l, name)),
  listeningState: async ([source], _store, storage) => listeningState(storage, source),
  saveListening: async (
    [
      source,
      at,
      selected,
      mode,
      rangeStart,
      rangeEnd,
      reviewRange,
      windowStart,
      zoom,
      follow,
      scoreKey,
      scoreOffset,
      arrangeScroll,
      location,
    ],
    _store,
    storage,
  ) => {
    try {
      const project = await read(storage),
        library = await readLibrary(storage),
        entry = navigationIndex(project, library).episodes.find(e => e.source === source && e.cached);
      if (!entry) throw new Error('This episode is no longer available for saving your place.');
      await saveListening(storage, {
        source,
        at,
        selected,
        mode,
        rangeStart,
        rangeEnd,
        reviewRange,
        windowStart,
        zoom,
        follow,
        scoreKey,
        scoreOffset,
        arrangeScroll,
        location: viewLocation(entry.showId, source, location),
      });
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  openSession: async ([src, requested, entry, intent], _store, storage) => {
    const scope = {entry, url: requested, intent};
    let beforeSource = '';
    try {
      const context = await beginActivation(storage, scope, src);
      beforeSource = context.beforeSource;
      const opened = await activateDocument(storage, src, undefined, undefined, context.guard);
      if (!opened) throw new Error(missingSession);
      return await completeActivation(storage, scope, src, beforeSource, context.guard, opened);
    } catch (e) {
      return activationReply(scope, src, beforeSource, {ok: false, error: errorMessage(e)});
    }
  },
} satisfies Partial<Sources>;
