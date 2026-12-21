// Production: script, cast, generation and opening a produced episode.
// Part of the data module composed in app.ts.
import {
  assertDraft,
  changeLibrary,
  chooseDraft,
  chooseLocalShow,
  createLocalShow,
  boundDraft,
  deleteDraft as deleteLocalDraft,
  deleteShow as deleteLocalShow,
  remoteShowOf,
  detectCast,
  fishBudget,
  productionView,
  readLibrary,
  type Library,
  selectedShow,
  setDraft,
  setMember,
  useCloudShow,
  useRemoteDraft,
} from './production';
import {api, holdServiceCredential, saveProviderAvailability, syncHttp} from './app-service';
import {downloadAudioFiles} from './sync-client';
import {cacheMusicImport} from './music';
import {serviceBase} from './service-url';
import {ledgerDeletedCopies} from './episode-prune';
import {downloadRecordings, recordingId} from './recording-download';
import {z} from 'zod';
import {navigationLibrary, ownerOf, remoteOwner} from './navigation';
import {
  SUPERSEDED,
  activateDocument,
  activationReply,
  beginActivation,
  completeActivation,
  openOrRepairDocument,
  openPublishedEpisode,
} from './app-activation';
import {localMediaAvailable, read} from './app-document';
import {openProgressView, speechBytes, trackOpen, type OpenTracker} from './open-progress';
import {episodeProject, readEpisodeManifest} from './episode-project';
import {drawPeakBins, makeProject, openDocument, peakBins, type Project} from './model';
import {nextTurn} from './turns';
import {DEMO_SOURCE, isDemoSource} from './demo';
import {changeCache, type Candidate} from './takes';
import type {Sources, Store} from './app.contract.d.ts';
import {errorMessage, refuse} from './reply';
/** DEV-43: an episode's archive fields (absent when it has none, as from an older service). */
function archiveOf(e: Partial<Library['episodes'][number]> | undefined) {
  if (!e || typeof e.archived !== 'boolean') return {};
  return {
    archived: e.archived,
    archivedAt: e.archivedAt ?? null,
    archivedBy: e.archivedBy ?? null,
    heldCredits: e.heldCredits ?? null,
    heldProviderMicroUSD: e.heldProviderMicroUSD ?? null,
  };
}
// Servers predating the combined reply ignore the query and still serve status separately.
async function fetchLibrary(endpoint: string, token: string, store: Store) {
  const remote = await api(endpoint, '/v1/library?status=1', token, store);
  const status = remote.status ?? (await api(endpoint, '/v1/status?jobs=0', token, store));
  return {remote, status};
}
export const productionSources = {
  production: async (_args, _store, storage) => productionView(await readLibrary(storage)),
  draftField: async ([show, draft, field, value, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      assertDraft(l, show, draft);
      return setDraft(l, field, value);
    }),
  castField: async ([show, draft, name, field, value, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      assertDraft(l, show, draft);
      return setMember(l, name, field, value);
    }),
  detectSpeakers: async ([show, draft, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      assertDraft(l, show, draft);
      return detectCast(l);
    }),
  chooseShow: async ([show, draft, id, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      assertDraft(l, show, draft);
      return chooseLocalShow(l, id);
    }),
  chooseDraft: async ([show, draft, id, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      assertDraft(l, show, draft);
      return chooseDraft(l, id);
    }),
  newShow: async ([show, draft, name, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      assertDraft(l, show, draft);
      return createLocalShow(l, name);
    }),
  cloudDraft: async ([show, draft, id, endpoint, token, stamp], store, storage) => {
    try {
      assertDraft(await readLibrary(storage), show, draft);
      const remote = await api(endpoint, `/v1/sync/drafts/${recordingId(id)}`, token, store);
      return changeLibrary(storage, stamp, l => {
        assertDraft(l, show, draft);
        return useRemoteDraft(l, remote);
      });
    } catch (e) {
      return refuse(e);
    }
  },
  copyCatalogDraft: async ([show, episode, endpoint, token, stamp], store, storage) => {
    try {
      const id = recordingId(episode),
        value = await api(endpoint, `/v1/sync/drafts/${id}`, token, store);
      const member = z.object({
        name: z.string().min(1).max(80),
        voiceId: z.string(),
        personality: z.string(),
        provider: z.enum(['fish', 'openai', 'xai']).optional(),
        language: z.string().optional(),
        speed: z.number().positive().optional(),
        options: z.record(z.string(), z.unknown()).optional(),
        // The Fish model (e.g. drama-3) travels with the copy; without it the copy would generate with the default.
        model: z.string().max(64).optional(),
      });
      const remote = z
        .object({
          id: z.string(),
          title: z.string().max(160),
          script: z.string().max(1000000),
          pause: z.number().min(0).max(30),
          show: z.object({
            id: z.string(),
            revision: z.number().int().nonnegative(),
            name: z.string().min(1).max(160),
            cast: z.array(member).max(64),
          }),
        })
        .parse(value);
      if (recordingId(remote.id) !== id) throw new Error('The service returned another episode draft.');
      recordingId(remote.show.id);
      return await changeLibrary(storage, stamp, l => {
        const local = l.shows.find(item => item.id === show);
        if (local ? local.remoteId !== remote.show.id : remoteOwner(l, remote.show.id) !== show)
          throw new Error('This cloud draft belongs to another show. Open it from its matching show.');
        return useRemoteDraft(l, remote);
      });
    } catch (e) {
      return refuse(e);
    }
  },
  cloudCast: async ([show, draft, id, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => {
      assertDraft(l, show, draft);
      return useCloudShow(l, id);
    }),
  importScript: async ([show, draft, path, name, stamp], _store, storage) => {
    try {
      if (!path.startsWith('app:/tmp/picked/') || !/\.(txt|md)$/i.test(name))
        throw new Error('Import a UTF-8 .txt or .md script. Paste text from other document formats.');
      const bytes = await storage.fs.readFile(path);
      if (bytes.byteLength > 1000000) throw new Error('Keep the script under 1 MB.');
      return changeLibrary(storage, stamp, l => {
        assertDraft(l, show, draft);
        return setDraft(l, 'script', new TextDecoder('utf-8', {fatal: true}).decode(bytes));
      });
    } catch (e) {
      return refuse(e);
    }
  },
  refreshProduction: async ([endpoint, token, stamp], store, storage) => {
    try {
      const seen = (await readLibrary(storage)).archiveSeq ?? 0;
      const [{remote, status}, providers] = await Promise.all([
        fetchLibrary(endpoint, token, store),
        // Only the local provider limits are used here. A Fish account read can block on its upstream.
        api(endpoint, '/v1/providers?account=cached', token, store),
      ]);
      await saveProviderAvailability(storage, providers);
      return changeLibrary(storage, stamp, l => mergeCloudLibrary(l, remote, status, seen, endpoint));
    } catch (e) {
      return refuse(e);
    }
  },
  /**
   * The library as the service has it now, quietly (members-live.contract: a live change, a launch, a reconnect):
   * no provider read, and no write or refresh when nothing changed (`changed` 0).
   */
  pullLibrary: async ([endpoint, token, stamp], store, storage) => {
    try {
      const before = await readLibrary(storage),
        seen = before.archiveSeq ?? 0;
      const {remote, status} = await fetchLibrary(endpoint, token, store);
      const next = mergeCloudLibrary(before, remote, status, seen, endpoint);
      if (sameCloudLibrary(before, next)) return {ok: true, error: '', changed: 0};
      const changed = await changeLibrary(storage, stamp, l => mergeCloudLibrary(l, remote, status, seen, endpoint));
      return {...changed, changed: changed.ok ? 1 : 0};
    } catch (e) {
      return {...refuse(e), changed: 0};
    }
  },
  /** Removes a local draft from its show; a cloud episode prepared from it stays (`deleteDraft`). */
  deleteDraft: async ([show, draft, stamp], _store, storage) =>
    changeLibrary(storage, stamp, l => deleteLocalDraft(l, show, draft)),
  /**
   * Deletes a show: on the service first (its episodes too; refused while one generates), then from this
   * device with its drafts and downloaded episode copies. The show of the open episode can't be deleted.
   */
  deleteShow: async ([endpoint, token, show, stamp], store, storage) => {
    try {
      const library = await readLibrary(storage),
        remote = remoteShowOf(library, show);
      if (remote) {
        if (!/^[a-f0-9-]{36}$/i.test(remote)) throw new Error('Refresh the library, then try again.');
        await api(endpoint, `/v1/shows/${remote}/delete`, token, store, {});
      }
      // Everything of the show goes, the bundled sample too when it sits in this show. An open episode
      // of the show closes first: the sample is opened in its place (archiving the episode, so its saved
      // copy is removed below with the show's other downloads), and is listed nowhere if it went too.
      const project = await read(storage),
        sampleGoes = ownerOf(isDemoSource(project.src) ? project : makeProject(), library) === show;
      if (ownerOf(project, library) === show && !isDemoSource(project.src)) {
        const opened = await activateDocument(storage, DEMO_SOURCE, openDocument());
        if (!opened?.ok) throw new Error(opened?.error || 'The episode could not be closed. Try again.');
      }
      const removed = (await readLibrary(storage)).sessions.filter(s => s.showId === show);
      const changed = await changeLibrary(storage, stamp, l => {
        const next = deleteLocalShow(l, show);
        return sampleGoes ? {...next, sampleRemoved: true} : next;
      });
      // Archive prune: the sweep removes the copies and the recordings only they name (episode-prune.ts). A copy
      // that is not a cloud episode (the sample, a local session) goes at once, as before.
      if (changed.ok) {
        await ledgerDeletedCopies(
          storage,
          removed.filter(s => s.src.startsWith('episode:')),
        );
        for (const s of removed) if (!s.src.startsWith('episode:')) await storage.fs.rm(s.path).catch(() => {});
      }
      return changed;
    } catch (e) {
      return refuse(e);
    }
  },
  /** The rows' view of cloud episodes opening in this window (polled while one opens). */
  openProgress: async (_args, _store, storage) => openProgressView(storage),
  /**
   * W11: soft-deletes a cloud episode on the service, then drops it from this device: the cached library
   * and its downloaded copy. A kept copy listed the episode again as "On this device", and deleting that
   * row only replayed the service's delete, so it looked like nothing happened (2026-11-25). An open copy
   * closes first and the sample opens in its place, as deleting its show does.
   */
  deleteCloudEpisode: async ([endpoint, token, id, stamp], store, storage) => {
    try {
      if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Choose a cloud episode to delete.');
      await api(endpoint, `/v1/episodes/${id}/delete`, token, store, {});
      const source = `episode:${id}`;
      if ((await read(storage)).src === source) {
        const opened = await activateDocument(storage, DEMO_SOURCE, openDocument());
        if (!opened?.ok) throw new Error(opened?.error || 'The episode could not be closed. Try again.');
      }
      const removed = (await readLibrary(storage)).sessions.filter(s => s.src === source);
      const changed = await changeLibrary(storage, stamp, l => ({
        ...l,
        episodes: l.episodes.filter(e => e.id !== id),
        sessions: l.sessions.filter(s => s.src !== source),
      }));
      // Archive prune: the sweep removes the copy and the recordings only it names; its notes and sync state go
      // with the next tidy, once the service lists it as deleted (episode-prune.ts).
      if (changed.ok) await ledgerDeletedCopies(storage, removed);
      return changed;
    } catch (e) {
      return refuse(e);
    }
  },
  /**
   * DEV-43: archives (or unarchives) a cloud episode on the service, then updates this device's cached library
   * so the lists move it at once. Online only, like delete: offline it says so and changes nothing. Nothing
   * on this device is removed: an archived episode stays readable and downloadable.
   */
  setEpisodeArchived: async ([endpoint, token, id, archived, stamp], store, storage) => {
    try {
      if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Choose a cloud episode.');
      let result: {
        archived: boolean;
        archivedAt: number | null;
        archivedBy: string | null;
        heldCredits: number;
        heldProviderMicroUSD?: number;
      };
      try {
        result = await api(endpoint, `/v1/episodes/${id}/${archived ? 'archive' : 'unarchive'}`, token, store, {});
      } catch (e) {
        const message = (e as Error).message || '';
        if (/\b404\b|not found/i.test(message) && !/episode/i.test(message))
          throw new Error('Update your service to archive episodes. Nothing was changed.');
        throw e;
      }
      return await changeLibrary(storage, stamp, l => {
        const seq = (l.archiveSeq ?? 0) + 1;
        return {
          ...l,
          archiveSeq: seq,
          archiveEdits: {...l.archiveEdits, [id]: seq},
          episodes: l.episodes.map(e =>
            e.id === id
              ? {
                  ...e,
                  archived: result.archived,
                  archivedAt: result.archivedAt,
                  archivedBy: result.archivedBy,
                  heldCredits: result.archived ? result.heldCredits : null,
                  heldProviderMicroUSD: result.archived ? (result.heldProviderMicroUSD ?? 0) : null,
                }
              : e,
          ),
        };
      });
    } catch (e) {
      return refuse(e);
    }
  },
  prepareProduction: async ([expectedShow, expectedDraft, endpoint, token, stamp], store, storage) => {
    // The local draft is persisted before upload, so a lost response uses the same request key.
    let snapshot: Awaited<ReturnType<typeof readLibrary>> | undefined;
    const initialized = await changeLibrary(storage, stamp, l => {
      assertDraft(l, expectedShow, expectedDraft);
      snapshot = l;
      return l;
    });
    if (!initialized.ok) return initialized;
    const library = snapshot!,
      show = selectedShow(library),
      revision = library.draft.revision;
    try {
      const ep = await api(endpoint, '/v1/episodes', token, store, {
        requestKey: `${library.clientId}:draft:${show.id}:${library.draft.id}:${revision}`,
        show: {
          ...(show.remoteId ? {id: show.remoteId} : {}),
          expectedRevision: show.remoteRevision,
          name: show.name,
          cast: show.cast,
        },
        title: library.draft.title,
        script: library.draft.script,
        pause: library.draft.pause,
      });
      return changeLibrary(storage, stamp, l => ({
        ...l,
        shows: l.shows.map(s =>
          s.id === show.id ? {...s, remoteId: ep.show.id, remoteRevision: ep.show.revision} : s,
        ),
        draft:
          l.selectedShow === show.id && l.draft.id === library.draft.id && l.draft.revision === revision
            ? boundDraft(l.draft, ep.id)
            : l.draft,
        drafts: {
          ...l.drafts,
          [show.id]: (l.drafts?.[show.id] || []).map(d =>
            d.id === library.draft.id && d.revision === revision ? boundDraft(d, ep.id) : d,
          ),
        },
        episodes: [
          ...l.episodes.filter(e => e.id !== ep.id),
          {
            id: ep.id,
            title: ep.title,
            showId: show.id,
            remoteShowId: ep.show.id,
            showName: ep.show.name,
            status: ep.status,
            lineCount: ep.lines.length,
            completed: ep.lines.filter((line: any) => line.status === 'succeeded').length,
            reserved: ep.reserved,
            created: ep.created,
            // DEV-43: a repeated save of an archived draft keeps it archived here (the reply says so; an older
            // service's reply says nothing, so the cached state stands).
            ...(typeof ep.archived === 'boolean' ? archiveOf(ep) : archiveOf(l.episodes.find(e => e.id === ep.id))),
          },
        ],
        // With both limits set, remaining may be clamped by the global cap. Keep the
        // independent show balance from /v1/status until the next refresh.
        showAvailable:
          ep.showCreditLimit != null && ep.creditLimit !== null
            ? l.showAvailable
            : {...l.showAvailable, [ep.show.id]: ep.showCreditLimit == null ? null : ep.remaining},
      }));
    } catch (e) {
      return refuse(e);
    }
  },
  generateProduction: async ([endpoint, token, id, stamp], store, storage) => {
    try {
      await api(endpoint, `/v1/episodes/${encodeURIComponent(id)}/generate`, token, store, {revision: 1});
      return changeLibrary(storage, stamp, l => ({
        ...l,
        episodes: l.episodes.map(e => (e.id === id ? {...e, status: 'generating'} : e)),
      }));
    } catch (e) {
      return refuse(e);
    }
  },
  fishConnection: async ([endpoint, token], store) => {
    try {
      const result = await api(endpoint, '/connect', token, store, {});
      const u = new URL(result.url);
      if (u.protocol !== 'https:' || u.hostname !== 'fish.audio') throw new Error('Unexpected Fish sign-in address.');
      return {ok: true, error: '', url: result.url};
    } catch (e) {
      return {ok: false, error: errorMessage(e), url: ''};
    }
  },
  openProduction: async ([endpoint, token, id, requested, entry, intent], liveStore, storage, native) => {
    // Opening downloads for minutes; every later request uses the credential read here.
    const store = holdServiceCredential(liveStore, token);
    const scope = {entry, url: requested, intent},
      identity = `episode:${id}`;
    let beforeSource = '',
      tracker: OpenTracker | undefined,
      guard: {check(): void} | undefined;
    try {
      const context = await beginActivation(storage, scope, identity);
      beforeSource = context.beforeSource;
      guard = context.guard;
      if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Select an episode.');
      // The show row reads this opening's progress (`openProgress`) while the reply is pending.
      tracker = trackOpen(storage, id);
      const existing = await openOrRepairDocument(storage, identity, endpoint, token, store, native, context.guard);
      if (existing) {
        const reply = await completeActivation(storage, scope, identity, beforeSource, context.guard, existing);
        tracker.opened();
        return reply;
      }
      const shared = await openPublishedEpisode(
        storage,
        identity,
        endpoint,
        token,
        store,
        native,
        context.guard,
        tracker,
      );
      if (shared) {
        const reply = await completeActivation(storage, scope, identity, beforeSource, context.guard, shared);
        tracker.opened();
        return reply;
      }
      context.guard.check();
      const library = await navigationLibrary(storage, await read(storage));
      const ep = await api(endpoint, `/v1/episodes/${id}`, token, store);
      // A long episode's manifest is close to a megabyte: reading, checking and laying it out are
      // each a turn of their own (or several), as one turn over the runtime's budget ends the open.
      await nextTurn();
      if (ep.status !== 'ready_for_review')
        throw new Error('The episode is not ready for review yet. Refresh its progress.');
      if (
        !Number.isFinite(ep.pause) ||
        ep.pause < 0 ||
        ep.pause > 30 ||
        !Array.isArray(ep.lines) ||
        !ep.lines.length ||
        ep.lines.some(
          (l: any) =>
            !l.project ||
            !Number.isFinite(l.project.duration) ||
            l.project.duration <= 0 ||
            !Array.isArray(l.project.peaks),
        ) ||
        ep.lines.reduce((n: number, l: any) => n + l.project.duration, 0) + ep.pause * (ep.lines.length - 1) > 7200
      )
        throw new Error('The episode manifest has invalid timing or exceeds two hours.');
      await nextTurn();
      const checked = readEpisodeManifest(ep);
      await nextTurn();
      await drawPeakBins([
        ...checked.lines.map(line => line.project),
        ...(checked.music ?? []).map(m => ({peaks: m.peaks, duration: m.duration})),
      ]);
      await nextTurn();
      const canonical = episodeProject(checked, remoteOwner(library, ep.show.id));
      await nextTurn();
      // Every line and every cued music bed, in bytes: music says its own; a line is sized from its duration.
      const cued = Array.isArray(ep.music) ? ep.music : [];
      tracker.plan(
        ep.lines.reduce((sum: number, line: any) => sum + speechBytes(line.project.duration), 0) +
          cued.reduce((sum: number, item: any) => sum + (Number(item?.audio?.bytes) || 0), 0),
      );
      const assets: Project['assets'] = [],
        openedTakes: {
          key: string;
          provider: 'fish' | 'openai' | 'xai';
          personality: string;
          current: Candidate;
          original: Candidate;
        }[] = [];
      // A recording is immutable and renamed into place only once verified: one already on this
      // device (an opening the person left, a repair) is not fetched again. The rest are fetched
      // several at a time; each line's bytes count once its recording is here.
      const absent = new Map<string, {duration: number; bytes: number}>();
      for (const line of ep.lines) {
        if (
          !/^[a-f0-9-]{36}$/.test(line.jobId) ||
          !line.project ||
          !Number.isFinite(line.project.duration) ||
          line.project.duration <= 0
        )
          throw new Error('The episode manifest is incomplete.');
        const bytes = speechBytes(line.project.duration),
          known = absent.get(line.jobId);
        if (known) known.bytes += bytes;
        else if (await localMediaAvailable(storage, `app:/data/${recordingId(line.jobId)}.wav`)) tracker.add(bytes);
        else absent.set(line.jobId, {duration: line.project.duration, bytes});
      }
      if (absent.size) {
        const credential = token.trim() || (await store.get('trial.service'));
        await downloadRecordings(
          storage,
          endpoint,
          credential || '',
          [...absent].map(([id, a]) => ({id, duration: a.duration})),
          native,
          id => tracker?.add(absent.get(id)!.bytes),
          context.guard,
        );
      }
      for (const line of ep.lines) {
        const src = `app:/data/${recordingId(line.jobId)}.wav`;
        const assetId = line.originalJobId && line.originalJobId !== line.jobId ? `${line.id}@${line.jobId}` : line.id;
        assets.push({
          id: assetId,
          src,
          duration: line.project.duration,
          bins: peakBins(line.project.peaks, line.project.duration),
        });
        if (!/^[a-f0-9-]{36}$/.test(line.originalJobId))
          throw new Error('The original recording identity is missing from this episode.');
        const current: Candidate = {
          id: line.jobId,
          original: line.jobId === line.originalJobId,
          text: line.text,
          direction: line.direction || '',
          status: 'succeeded',
          error: '',
          created: 0,
          reserved: 0,
          duration: line.project.duration,
          adopted: true,
          sourceStart: 0,
          sourceEnd: line.project.duration,
          asset: assets.at(-1)!,
        };
        openedTakes.push({
          key: `${identity}:${line.id}`,
          provider: line.provider ?? 'fish',
          personality: ep.show.cast?.find((c: any) => c.name === line.speaker)?.personality ?? '',
          current,
          original:
            line.jobId === line.originalJobId
              ? current
              : {
                  id: line.originalJobId,
                  original: true,
                  text: line.originalText,
                  direction: '',
                  status: 'succeeded',
                  error: '',
                  created: 0,
                  reserved: 0,
                  duration: 0,
                  adopted: false,
                  sourceStart: 0,
                  sourceEnd: 0,
                },
        });
      }
      // Script music cues place retained library tracks: fetch their verified audio and keep their credits.
      if (cued.length) {
        const connection = await syncHttp(endpoint, token, store);
        await downloadAudioFiles(
          storage,
          cued.map((item: any) => ({
            hash: item.audio.hash,
            bytes: item.audio.bytes,
            duration: item.duration,
            src: item.src,
          })),
          connection.http,
          native,
          tracker,
          context.guard,
        );
        for (const item of cued) await cacheMusicImport(storage, item, item.credit.id, serviceBase(endpoint));
      }
      tracker.preparing();
      const project = canonical;
      await changeCache(
        storage,
        cache => {
          for (const opened of openedTakes) {
            const old = cache.entries[opened.key],
              takes = [...(old?.takes || [])];
            for (const take of [opened.original, opened.current]) {
              const i = takes.findIndex(t => t.id === take.id);
              if (i < 0) takes.push(take);
              else
                takes[i] = {
                  ...takes[i],
                  ...take,
                  asset: take.asset || takes[i].asset,
                  duration: take.duration || takes[i].duration,
                  sourceEnd: take.sourceEnd || takes[i].sourceEnd,
                };
            }
            cache.entries[opened.key] = {
              ...old,
              provider: opened.provider,
              personality: opened.personality,
              audioRevision: ep.audioRevision,
              total: Math.max(old?.total || 0, takes.length),
              takes,
            };
          }
        },
        identity,
      );
      const result = (await activateDocument(storage, identity, openDocument(project), undefined, context.guard))!;
      const reply = await completeActivation(storage, scope, identity, beforeSource, context.guard, result);
      tracker.opened();
      return reply;
    } catch (e) {
      // Another open taking over lets this answer go, so its next request fails with the runtime's
      // abort rather than SUPERSEDED: the row then says what was kept (partly downloaded), not the abort.
      let error = errorMessage(e);
      if (error !== SUPERSEDED)
        try {
          guard?.check();
        } catch (newer) {
          if (errorMessage(newer) === SUPERSEDED) error = SUPERSEDED;
        }
      tracker?.failed(error, error === SUPERSEDED);
      return activationReply(scope, identity, beforeSource, {ok: false, error});
    }
  },
} satisfies Partial<Sources>;

/** The service's library and status merged into this device's (refreshProduction, pullLibrary). */
function mergeCloudLibrary(l: Library, remote: any, status: any, seen: number, endpoint: string): Library {
  return {
    ...l,
    // Archive prune: whose library this is, and the episodes it says were deleted (an older service sends none).
    service: serviceBase(endpoint),
    deleted: Array.isArray(remote.deleted) ? remote.deleted.filter((id: unknown) => typeof id === 'string') : undefined,
    // DEV-43: set on every refresh, so a service rolled back to one without archiving clears it.
    archiving: remote.archiving === true,
    liveEditing: remote.liveEditing === true,
    cloudShows: remote.shows,
    episodes: remote.episodes.map((e: any) => ({
      ...e,
      // DEV-43: an archive or unarchive made here after this refresh began is newer than its list.
      ...((l.archiveEdits?.[e.id] ?? 0) > seen ? archiveOf(l.episodes.find(local => local.id === e.id)) : {}),
      remoteShowId: e.showId,
      showId: e.showId ? remoteOwner(l, e.showId) : `legacy:${e.showName}`,
    })),
    remoteOwners: {
      ...l.remoteOwners,
      ...Object.fromEntries(remote.shows.map((s: any) => [s.id, remoteOwner(l, s.id)])),
    },
    connected: status.connected,
    ...fishBudget(status),
  };
}
/** Whether a pull changed nothing this device shows from the service. */
function sameCloudLibrary(a: Library, b: Library) {
  const view = (l: Library) =>
    JSON.stringify([
      l.archiving,
      l.liveEditing,
      l.cloudShows,
      l.episodes,
      l.remoteOwners,
      l.connected,
      l.remaining,
      l.unlimited,
      l.showAvailable,
      l.service,
      l.deleted,
    ]);
  return view(a) === view(b);
}
