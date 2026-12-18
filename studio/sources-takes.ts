// Takes, retakes and passage controls.
// Part of the data module composed in app.ts.
import type {Sources, Storage, Store as SecretStore} from './app.contract.d.ts';
import {edit, localMediaAvailable, read} from './app-document';
import {changeCache, contextFor, entryFor, hydratePanelCache, mergeRemote, panelFor, readCache} from './takes';
import {api, reviewConnection, holdServiceCredential} from './app-service';
import {syncValueHash} from './sync-client';
import {buildWorkspace, emptyReview} from './workspace';
import {speechEstimate} from './provider-estimate';
import {readLibrary} from './production';
import {readReview} from './app-review';
import {changePassageControls, passageControlView, readPassageControls} from './passage-controls';
import {assertSource} from './navigation';
import {saveModelSchema} from './model-controls';
import {candidateFor} from './app-audition';
import {replaceTake} from './model';
import {errorMessage, refuse} from './reply';
async function requestRetakeWork(
  source: string,
  clipId: string,
  text: string,
  direction: string,
  stamp: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  storage: Storage,
  options: Record<string, unknown>,
  confirmUncertain = false,
) {
  try {
    const project = await read(storage);
    if (project.src !== source) throw new Error('The active session changed.');
    const context = contextFor(project, clipId);
    if (context.demo)
      throw new Error(
        'This local demo uses bundled system voices. Open a generated episode to request a new voice take.',
      );
    const connection = await reviewConnection(endpoint, token, store);
    let reused = false;
    const pending = await changeCache(
      storage,
      cache => {
        const entry = entryFor(context, cache);
        cache.entries[context.key] = entry;
        if (entry.pending) {
          if (
            entry.pending.text !== text ||
            entry.pending.direction !== direction ||
            syncValueHash(entry.pending.options || {}) !== syncValueHash(options)
          )
            throw new Error(
              'A saved retake request is unresolved. Refresh takes or retry its unchanged settings before preparing different paid work.',
            );
          reused = true;
          return entry.pending;
        }
        const pending = {key: `${stamp.slice(0, 50)}:${cache.nextRequest++}`, text, direction, options};
        entry.pending = pending;
        return pending;
      },
      source,
    );
    const response = await fetch(connection.base + `/v1/episodes/${context.episodeId}/retake`, {
        method: 'POST',
        headers: {Authorization: `Bearer ${connection.credential}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({
          lineId: context.lineId,
          requestKey: pending.key,
          text,
          direction,
          options,
          confirmUncertain,
        }),
      }),
      remote = await response.json();
    if (!response.ok) {
      if (response.status >= 400 && response.status < 500 && !reused)
        await changeCache(
          storage,
          c => {
            if (c.entries[context.key]?.pending?.key === pending.key) delete c.entries[context.key].pending;
          },
          source,
        );
      throw new Error(remote.error ?? 'The retake request did not complete.');
    }
    await changeCache(
      storage,
      cache => {
        mergeRemote(context, remote, cache);
        delete cache.entries[context.key].pending;
        (cache.entries[context.key] as any).remaining = remote.remaining;
      },
      source,
    );
    return {ok: true, error: ''};
  } catch (e) {
    return refuse(e);
  }
}
export const takeSources = {
  focusedWave: async ([source, revision, id], _store, storage) => {
    const project = await read(storage);
    if (project.src !== source || project.revision !== revision) return {id, path: ''};
    return {id, path: buildWorkspace(project, emptyReview(), c => c.id === id).clips[0]?.path || ''};
  },
  quoteRetake: async ([text, direction, personality, provider, directionMode], _store, storage) => {
    const estimate = speechEstimate(
        text,
        direction,
        personality,
        provider,
        directionMode === 'instructions' || directionMode === 'inline' ? directionMode : '',
      ),
      library = await readLibrary(storage),
      cached = provider === 'openai' || provider === 'xai' ? library.providerStatus?.[provider] : undefined;
    return {
      credits:
        provider === 'fish'
          ? new TextEncoder().encode([personality, direction.trim(), text.trim()].filter(Boolean).join('\n')).length * 2
          : 0,
      valid: estimate.valid,
      error: estimate.error,
      dollars: provider === 'fish' ? '' : '$' + (estimate.micros / 1000000).toFixed(6),
      available: cached
        ? 'Last checked available: $' + (cached.available / 1000000).toFixed(6)
        : 'Refresh provider settings to check the current available limit.',
    };
  },
  takePanel: async ([source, revision, id, limit], _store, storage) => {
    const blank = {
      source,
      revision,
      clipId: id,
      ok: false,
      error: '',
      uncertain: false,
      waveSpan: 0,
      provider: 'fish',
      personality: '',
      directionMode: '',
      episodeId: '',
      lineId: '',
      lineLabel: '',
      demo: false,
      currentId: '',
      audioRevision: -1,
      total: 0,
      text: '',
      direction: '',
      directionReference: '',
      remaining: 0,
      unlimited: false,
      takes: [],
    };
    try {
      const project = await read(storage);
      if (project.src !== source || project.revision !== revision) return blank;
      const context = contextFor(project, id),
        cache = await hydratePanelCache(storage, project, id, limit, await readCache(storage, source)),
        review = await readReview(storage);
      const panel = panelFor(project, id, limit, cache, review.directions[id] || ''),
        entry = entryFor(context, cache);
      const takes = await Promise.all(
        panel.takes.map(async take => {
          const asset = entry.takes.find(t => t.id === take.id)?.asset;
          return {...take, cached: !!asset && (await localMediaAvailable(storage, asset.src))};
        }),
      );
      return {
        ...panel,
        source,
        revision,
        clipId: id,
        takes,
        // No limit reads null, never 0 left (which would refuse every retake).
        ...retakeCredits(cache.entries[context.key]?.remaining),
      };
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  // `quiet` (a live pull, members-live.contract): reads only; a retake missing from the list is settled by the
  // full refresh when the takes are opened, not here.
  refreshTakes: async ([source, clipId, endpoint, token, quiet], store, storage) => {
    try {
      const project = await read(storage);
      if (project.src !== source) throw new Error('The active session changed.');
      const context = contextFor(project, clipId);
      if (context.demo) return {ok: true, error: ''};
      let remote = await api(
        endpoint,
        `/v1/episodes/${context.episodeId}/takes?lineId=${encodeURIComponent(context.lineId)}&limit=0`,
        token,
        store,
      );
      const pending = entryFor(context, await readCache(storage, source)).pending;
      if (!quiet && pending && !remote.takes.some((t: any) => t.requestKey === pending.key)) {
        const resolved = await api(endpoint, `/v1/episodes/${context.episodeId}/retake/resolve`, token, store, {
          lineId: context.lineId,
          requestKey: pending.key,
        });
        remote = resolved.panel;
        if (resolved.fenced)
          await changeCache(
            storage,
            c => {
              if (c.entries[context.key]?.pending?.key === pending.key) delete c.entries[context.key].pending;
            },
            source,
          );
      }
      await changeCache(
        storage,
        cache => {
          mergeRemote(context, remote, cache);
          (cache.entries[context.key] as any).remaining = remote.remaining;
        },
        source,
      );
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  requestRetake: async ([source, clipId, text, direction, stamp, endpoint, token], store, storage) =>
    requestRetakeWork(
      source,
      clipId,
      text,
      direction,
      stamp,
      endpoint,
      token,
      store,
      storage,
      await readPassageControls(storage, source, clipId),
    ),
  requestUncertainRetake: async ([source, clipId, text, direction, stamp, endpoint, token], store, storage) =>
    requestRetakeWork(
      source,
      clipId,
      text,
      direction,
      stamp,
      endpoint,
      token,
      store,
      storage,
      await readPassageControls(storage, source, clipId),
      true,
    ),
  passageControls: async ([source, id], _store, storage) => {
    try {
      const p = await read(storage);
      assertSource(p, source);
      const context = contextFor(p, id),
        entry = entryFor(context, await readCache(storage, source));
      return {
        ...(await passageControlView(storage, source, id)),
        provider: entry.provider ?? 'fish',
        available: !context.demo,
      };
    } catch (e) {
      return {message: errorMessage(e), fields: [], provider: 'none', available: false};
    }
  },
  passageControl: async ([source, id, key, value, reset], _store, storage) => {
    try {
      const p = await read(storage);
      assertSource(p, source);
      contextFor(p, id);
      await changePassageControls(storage, source, id, key, value, reset);
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  refreshPassageControls: async ([endpoint, token], store, storage) => {
    try {
      await saveModelSchema(storage, await api(endpoint, '/v1/provider-capabilities?provider=fish', token, store));
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
  adoptLocalTake: async ([source, revision, clipId, takeId, ripple, endpoint, token], liveStore, storage, native) => {
    const store = holdServiceCredential(liveStore, token);
    try {
      const project = await read(storage);
      if (project.src !== source || project.revision !== revision)
        throw new Error('The session changed. Refresh before choosing a take.');
      const take = await candidateFor(storage, project, clipId, takeId, endpoint, token, store, native);
      return edit(storage, 'Adopt performance take', current => {
        if (current.src !== source || current.revision !== revision)
          throw new Error('The session changed during download. No take was adopted.');
        return replaceTake(current, clipId, take.asset!, take.sourceStart, take.sourceEnd, take.text, ripple);
      });
    } catch (e) {
      return refuse(e);
    }
  },
  publishTake: async ([source, clipId, endpoint, token], store, storage) => {
    try {
      const project = await read(storage);
      if (project.src !== source) throw new Error('The active session changed.');
      const context = contextFor(project, clipId);
      if (context.demo) throw new Error('The local demo has no cloud choice.');
      const cache = await readCache(storage, source),
        entry = entryFor(context, cache);
      // DEV-44: a live-editing service takes the choice without the episode-wide counter: the take is also on the
      // timeline this device shares, and the live episode decides (the newer edit wins).
      const liveEditing = (await readLibrary(storage).catch(() => null))?.liveEditing === true;
      if (!liveEditing && entry.audioRevision < 0) throw new Error('Refresh the cloud take list before publishing.');
      const remote = await api(endpoint, `/v1/episodes/${context.episodeId}/adopt`, token, store, {
        lineId: context.lineId,
        takeId: context.currentId,
        ...(liveEditing ? {} : {expectedAudioRevision: entry.audioRevision}),
      });
      await changeCache(
        storage,
        c => {
          mergeRemote(context, remote, c);
          (c.entries[context.key] as any).remaining = remote.remaining;
        },
        source,
      );
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
} satisfies Partial<Sources>;
/** A line's credits left for retakes as the panel reads them: null is No limit; missing (older) is 0 left. */
function retakeCredits(remaining: unknown) {
  if (remaining === null) return {remaining: 0, unlimited: true};
  return {remaining: typeof remaining === 'number' && Number.isFinite(remaining) ? remaining : 0, unlimited: false};
}
