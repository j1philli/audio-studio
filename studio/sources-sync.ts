// Episode and cast sync.
// Part of the data module composed in app.ts.
import type {Sources, Storage} from './app.contract.d.ts';
import {commit, currentProject, type Document} from './model';
import type {Review} from './workspace';
import {
  allowSyncAudition,
  cachedSyncAncestor,
  downloadBranchAudio,
  fetchSyncBranch,
  findSyncAncestor,
  prepareSync,
  publishSync,
  readCloudBranch,
  readSync,
  refreshSync,
  resolveSync,
  syncFingerprintAsync,
  syncStatePath,
  syncValueHash,
  writeSync,
  type SyncHttp,
} from './sync-client';
import {
  clearRecompareWaiting,
  compareSync,
  markRecompareWaiting,
  readComparison,
  readRecompareWaiting,
  syncView,
  writeComparison,
} from './sync-workbench';
import {canonicalReview} from './sync-review';
import {deliveryIndex, noteContent, noteDeliveries, noteStatus, type Marker} from './review';
import {activationReply, beginActivation, completeActivation} from './app-activation';
import {readSnapshotPair, selectedSync, syncPair} from './app-sync';
import {syncHttp, holdServiceCredential} from './app-service';
import {changeLibrary, readLibrary} from './production';
import {assertSource, episodePath, ownerOf} from './navigation';
import {recordingId} from './recording-download';
import {
  archiveSession,
  readDocument,
  registeredDocument,
  withSyncProject,
  installDocument,
  documentChanged,
} from './app-document';
import {readReview, reviewDocument} from './app-review';
import {archiveForSync, unpackDocumentForEditingAsync} from './document-codec';
import {prepareDocumentSave} from './document-save';
import {applySync} from './sync-apply';
import {removeDroppedRestorePoints} from './sync-prune';
import {readSyncBackup, withRestorePoint, writeSyncBackup} from './sync-backup';
import {importBranchHistoryAsync} from './sync-history';
import {adoptCastSync, castSyncChoice, castSyncStatus} from './cast-sync';
import {serviceBase} from './service-url';
import {errorMessage} from './reply';
import {autoSync} from './sync-auto';
import {
  applyEdits,
  clearStopped,
  dismissEdits,
  editsView,
  emptyEditsView,
  refreshPendingEdits,
  revertChange,
  restoreVersion,
  type EditOutcome,
} from './sync-edits';
import {gate} from './gates';
/**
 * Adopt cloud's notes: the cloud's review, with every note this device has not delivered as it stands here (written
 * here and never sent, edited or deleted here since it was sent) taking its place in it. Josh (2026-12-11): local work
 * reaches the service even when Adopt cloud is chosen; the notes channel delivers these (the receipts this device
 * holds come along, so an edit or a deletion is delivered as one, by its entity).
 */
export function withUnsentNotes(cloud: Review, local: Review): Review {
  const index = deliveryIndex(local),
    mine = local.markers.filter(m => {
      if (noteStatus(local, m, index) === 'Sent') return false;
      // A note written and deleted here before it was ever sent has nothing to deliver.
      return !m.deleted || noteDeliveries(local, m, index).length > 0;
    });
  if (!mine.length) return cloud;
  const byEntity = new Map(mine.filter(m => m.entityId).map(m => [m.entityId!, m])),
    ids = new Set<string>(),
    markers: Marker[] = [];
  for (const m of cloud.markers) {
    const here = m.entityId ? byEntity.get(m.entityId) : undefined;
    if (here) byEntity.delete(m.entityId!);
    // The local note keeps the cloud's id for its place; its content is this device's.
    const next = here && noteContent(here) !== noteContent(m) ? {...here, id: m.id} : m;
    ids.add(next.id);
    markers.push(next);
  }
  let free = Math.max(0, ...cloud.markers.map(m => Number(m.id) || 0)) + 1;
  for (const m of mine) {
    if (m.entityId && !byEntity.has(m.entityId)) continue;
    if (ids.has(m.id)) {
      while (ids.has(String(free))) free++;
      markers.push({...m, id: String(free)});
      ids.add(String(free++));
    } else {
      markers.push(m);
      ids.add(m.id);
    }
  }
  const receipts = new Map((cloud.receipts ?? []).map(r => [r.id, r]));
  for (const r of local.receipts ?? []) if (!receipts.has(r.id)) receipts.set(r.id, r);
  return {...cloud, markers, receipts: [...receipts.values()]};
}
function mergeAncestry(
  state: {base: string | null; mergeParents?: string[]},
  version: string,
  publicationBase: string | null,
) {
  const parents = [...new Set([...(state.mergeParents ?? []), version, ...(state.base ? [state.base] : [])])].filter(
    id => id !== publicationBase,
  );
  if (parents.length > 64)
    throw new Error(
      'Share the retained branches before adopting another one. Your local edits and both archives are kept.',
    );
  return parents;
}
/** No answer from the service (no connection, a timeout, or a proxy's error page), as against a refusal. */
const unreachableService = (e: unknown) => {
  const error = e as {unreachable?: boolean; status?: number} | null;
  return (
    !!error?.unreachable ||
    e instanceof SyntaxError ||
    (typeof error?.status === 'number' && (error.status >= 500 || error.status === 408 || error.status === 429))
  );
};
const comparisonLock = (storage: Storage, service: string, source: string) =>
  gate(storage, syncStatePath(service, source) + '.compare.lock');
/**
 * Builds (or rebuilds) the comparison with `version`. A version it needs may not be on
 * this device: a copy never fetched, or one tidied away (sync-prune.ts). Then the service is asked; when it cannot be
 * reached (or `http` is null: Recompare's cached pass), nothing is guessed: the episode is marked as waiting (the
 * Versions screen says Recompare needs a connection) and 'waiting' is returned, and the next online sync builds it
 * (recompareIfWaiting). A refusal from the service is thrown as itself. Any comparison built clears the mark.
 * `onlyFor`: build only while the mark still names this version (a background retry yields to a newer compare).
 */
async function buildComparison(
  storage: Storage,
  source: string,
  service: string,
  version: string,
  pair: {document: Document; review: Review},
  state: Awaited<ReturnType<typeof readSync>>,
  http: SyncHttp | null,
  native: import('./app.contract.d.ts').NativeModule | null | undefined,
  publicationBase: string | null,
  onlyFor?: string,
): Promise<'built' | 'waiting' | 'skipped'> {
  const current = async () => !onlyFor || (await readRecompareWaiting(storage, service, source))?.version === onlyFor;
  if (!(await current())) return 'skipped';
  const missing = (e: unknown) => (e as {code?: string})?.code === 'ENOENT',
    wait = async () => {
      const lock = await comparisonLock(storage, service, source);
      try {
        if (!(await current())) return 'skipped' as const;
        await markRecompareWaiting(storage, service, source, version);
        return 'waiting' as const;
      } finally {
        await lock.unlock();
      }
    };
  let branch;
  if (http) {
    try {
      branch = await fetchSyncBranch(storage, source, version, http);
    } catch (fetchError) {
      try {
        branch = await readCloudBranch(storage, version, source);
      } catch (e) {
        if (!missing(e)) throw e;
        if (!unreachableService(fetchError)) throw fetchError;
        return await wait();
      }
    }
  } else {
    try {
      branch = await readCloudBranch(storage, version, source);
    } catch (e) {
      if (!missing(e)) throw e;
      return await wait();
    }
  }
  const ancestry = [...new Set([...(state.base ? [state.base] : []), ...(state.mergeParents ?? [])])];
  let base: string | null | undefined = null;
  if (ancestry.length) {
    if (http) {
      try {
        base = await findSyncAncestor(storage, source, ancestry, version, http);
      } catch (askError) {
        base = await cachedSyncAncestor(storage, source, ancestry, version);
        if (base === undefined && !unreachableService(askError)) throw askError;
      }
    } else base = await cachedSyncAncestor(storage, source, ancestry, version);
  }
  if (base === undefined) return await wait();
  if (http) await downloadBranchAudio(storage, branch, http, native);
  await allowSyncAudition(storage, source, version, branch);
  const fingerprint = await syncFingerprintAsync(pair.document, canonicalReview(pair.review, state.device));
  // The check and the write are one step per episode (no request is made under a gate): a background retry that
  // a newer compare overtook while it downloaded writes nothing.
  const lock = await comparisonLock(storage, service, source);
  try {
    if (!(await current())) return 'skipped';
    await writeComparison(storage, {source, service, version, base, publicationBase, fingerprint, choices: {}});
    await clearRecompareWaiting(storage, service, source);
    return 'built';
  } finally {
    await lock.unlock();
  }
}
/**
 * Online again: builds the comparison a Recompare left waiting for a connection. Still unreachable, it stays
 * waiting. A refusal from the service, or a third failure of another kind (a recording that will not download),
 * is kept as the mark's reason, shown on the Versions screen with the Recompare button, and not tried again by
 * itself; it is returned too. A failure before the build (another episode opened meanwhile) leaves the mark as it is.
 */
async function recompareIfWaiting(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  native: import('./app.contract.d.ts').NativeModule | null | undefined,
) {
  const waiting = await readRecompareWaiting(storage, service, source);
  if (!waiting || waiting.error) return '';
  const pair = await syncPair(storage, source),
    state = await readSync(storage, service, source);
  try {
    await buildComparison(
      storage,
      source,
      service,
      waiting.version,
      pair,
      state,
      http,
      native,
      state.head === waiting.version ? waiting.version : state.base,
      waiting.version,
    );
    return '';
  } catch (e) {
    if (unreachableService(e)) return '';
    const status = (e as {status?: number})?.status,
      refused = typeof status === 'number' && status >= 400 && status < 500,
      attempts = waiting.attempts + 1,
      message = errorMessage(e);
    // Unless a newer compare replaced the mark meanwhile.
    if ((await readRecompareWaiting(storage, service, source))?.version !== waiting.version) return '';
    if (!refused && attempts < 3) {
      await markRecompareWaiting(storage, service, source, waiting.version, '', attempts);
      return '';
    }
    await markRecompareWaiting(storage, service, source, waiting.version, message, attempts);
    return message;
  }
}
export const syncSources = {
  enableEpisodeSync: async ([source, endpoint, token, requested, entry, intent], liveStore, storage) => {
    const store = holdServiceCredential(liveStore, token);
    const scope = {entry, url: requested, intent};
    let beforeSource = '';
    try {
      const context = await beginActivation(storage, scope, source);
      beforeSource = context.beforeSource;
      const pair = await syncPair(storage, source),
        project = currentProject(pair.document);
      if (source.startsWith('episode:'))
        return await completeActivation(storage, scope, source, beforeSource, context.guard, {ok: true, error: ''});
      const connection = await syncHttp(endpoint, token, store),
        library = await readLibrary(storage),
        owner = ownerOf(project, library),
        show = library.shows.find(s => s.id === owner),
        device = (await readSync(storage, connection.service, source)).device,
        fingerprint = await syncFingerprintAsync(pair.document, pair.review),
        requestIdentity = syncValueHash([fingerprint, show ?? null]),
        input = {
          requestKey: 'sync-fork:' + device + ':' + requestIdentity,
          show: {
            ...(show?.remoteId ? {id: show.remoteId} : {}),
            expectedRevision: show?.remoteRevision ?? 0,
            name: show?.name ?? project.title,
            cast:
              show?.cast ??
              [...new Set(project.segments.map(c => c.speaker))].map(name => ({name, voiceId: '', personality: ''})),
          },
          title: project.episode,
          script: project.segments.map(c => c.speaker + ': ' + c.text).join('\n'),
        };
      await storage.fs.atomicWriteFile(
        'app:/data/sync-fork-' + requestIdentity + '.json',
        new TextEncoder().encode(JSON.stringify(input)),
      );
      const response = await connection.http('/v1/sync/sessions', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(input),
        }),
        result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Could not create this cloud session.');
      const target = 'episode:' + recordingId(result.episode);
      return await withSyncProject(storage, async () => {
        const current = await readDocument(storage);
        context.guard.check(currentProject(current));
        const review = await readReview(storage, source);
        if (currentProject(current).src !== source || (await syncFingerprintAsync(current, review)) !== fingerprint)
          throw new Error(
            'Local edits changed during cloud preparation. They are retained; retry from the latest edit.',
          );
        const l = await readLibrary(storage);
        if (JSON.stringify(l.shows.find(s => s.id === owner)) !== JSON.stringify(show))
          throw new Error(
            'The show changed during cloud preparation. Your local copy is retained; retry with the latest cast.',
          );
        if (await registeredDocument(storage, target, current, l))
          throw new Error('This cloud copy already has saved edits. Open it from Shows.');
        await archiveSession(storage);
        const packed = archiveForSync(current),
          document = await unpackDocumentForEditingAsync({
            ...packed,
            states: packed.states.map(s => ({...s, header: {...s.header, src: target, showId: owner}})),
          }),
          all = await reviewDocument(storage);
        all.projects[target] = review;
        const saved = await prepareDocumentSave(document),
          state = await readSync(storage, connection.service, target);
        context.guard.check(currentProject(current));
        await applySync(
          storage,
          {
            source: target,
            saved,
            review: all.projects[target],
            beforeCommit: () => context.guard.check(),
            sync: {...state, progress: 'Cloud session created · share your audio and edits when ready'},
          },
          () => documentChanged(storage),
        );
        installDocument(storage, saved.document);
        await changeLibrary(storage, '', l => ({
          ...l,
          remoteOwners: {...l.remoteOwners, [result.show]: owner},
          shows: l.shows.map(s =>
            s.id === owner ? {...s, remoteId: result.show, remoteRevision: result.revision} : s,
          ),
        }));
        return activationReply(scope, target, beforeSource, {ok: true, error: ''}, episodePath(owner, target));
      });
    } catch (e) {
      return activationReply(scope, source, beforeSource, {ok: false, error: errorMessage(e)});
    }
  },
  /** One automatic sync cycle (members-autosync.contract): share local edits or take newer cloud ones. */
  autoSync: async ([source, endpoint, token, playing, probe], liveStore, storage, native) => {
    const store = holdServiceCredential(liveStore, token),
      reply = await autoSync(storage, store, native, source, endpoint, token, playing, probe);
    // Back online: a Recompare that waited for a connection runs now (buildComparison).
    if (reply.ok && /^episode:[a-f0-9-]{36}$/i.test(source))
      try {
        const service = serviceBase(endpoint);
        const waiting = await readRecompareWaiting(storage, service, source);
        if (waiting && !waiting.error)
          await recompareIfWaiting(storage, service, source, (await syncHttp(endpoint, token, store)).http, native);
      } catch {}
    return reply;
  },
  /** The episode's agent edits: "Needs you", the arrival notice and the Versions screen (sync-edits.ts). */
  syncEdits: async ([source, endpoint, offset], _store, storage) => {
    if (!/^episode:[a-f0-9-]{36}$/i.test(source)) return emptyEditsView(source);
    try {
      const pair = await readSnapshotPair(storage);
      if (currentProject(pair.document).src !== source) return emptyEditsView(source);
      return await editsView(storage, serviceBase(endpoint), source, pair.document, offset);
    } catch {
      return emptyEditsView(source);
    }
  },
  /**
   * Puts away the "Grokbot updated this episode" notice for good: the change stays, and Undo, History and
   * Revert in Versions still reach it. The notice is the sync state's `arrival`, so it stays away after a relaunch.
   */
  dismissArrival: async ([source, endpoint], _store, storage) => {
    try {
      const service = serviceBase(endpoint),
        lock = await gate(storage, syncStatePath(service, source) + '.lock');
      try {
        const state = await readSync(storage, service, source);
        if (state.arrival) await writeSync(storage, {...state, arrival: null});
      } finally {
        await lock.unlock();
      }
      return {ok: true, error: ''};
    } catch (e) {
      return {ok: false, error: errorMessage(e)};
    }
  },
  /**
   * The owner's decision on agent edits: "apply" (versions, comma-separated; none = all waiting), "revert"
   * (one applied change; `before` is what Review compares when it overlaps), "dismiss", "restore" (DEV-44: one
   * version back on top of live), or "clear" (forget an apply's overlap message). This device's own edits are
   * shared first, and it takes the new head after.
   */
  syncEditAction: async ([source, endpoint, token, kind, versions, before, playing], liveStore, storage, native) => {
    const reply = (outcome: Partial<EditOutcome> & {error?: string; restored?: boolean}) => ({
      source,
      ok: !outcome.error,
      error: outcome.error ?? '',
      kind,
      applied: outcome.applied ?? 0,
      reverted: outcome.reverted ?? false,
      restored: outcome.restored ?? false,
      message: outcome.message ?? '',
      review: outcome.review ?? '',
    });
    try {
      if (!/^episode:[a-f0-9-]{36}$/i.test(source)) throw new Error('Open a cloud episode first.');
      const service = serviceBase(endpoint);
      if (kind === 'clear') {
        await clearStopped(storage, service, source);
        return reply({});
      }
      const store = holdServiceCredential(liveStore, token),
        {http} = await syncHttp(endpoint, token, store),
        listed = versions.split(',').filter(v => /^[a-f0-9]{64}$/.test(v)),
        follow = () => autoSync(storage, store, native, source, endpoint, token, playing);
      if (kind === 'dismiss') {
        if (!listed.length) throw new Error('Choose the edits to dismiss.');
        const outcome = await dismissEdits(storage, service, source, http, listed);
        await refreshPendingEdits(storage, service, source, http, (await readSync(storage, service, source)).device);
        return reply(outcome);
      }
      if (kind !== 'apply' && kind !== 'revert' && kind !== 'restore')
        throw new Error('Choose apply, revert, restore or dismiss.');
      if (kind === 'revert' && listed.length !== 1) throw new Error('Choose one change to revert.');
      if (kind === 'restore' && listed.length !== 1) throw new Error('Choose one version to restore.');
      // Unshared edits on this device go first, so the service decides on top of them.
      await follow();
      const outcome =
        kind === 'apply'
          ? await applyEdits(storage, service, source, http, listed)
          : kind === 'restore'
            ? await restoreVersion(storage, service, source, http, listed[0])
            : await revertChange(storage, service, source, http, listed[0], before);
      await follow();
      return reply(outcome);
    } catch (e) {
      return reply({error: errorMessage(e)});
    }
  },
  syncStatus: async ([source, endpoint], _store, storage) => {
    const pair = await readSnapshotPair(storage);
    assertSource(currentProject(pair.document), source);
    return syncView(storage, serviceBase(endpoint), source, pair.document, pair.review);
  },
  syncAction: async ([source, endpoint, token, kind, version, fingerprint], store, storage, native) => {
    try {
      const service = serviceBase(endpoint);
      if (kind === 'restore-local') {
        const lock = await gate(storage, syncStatePath(service, source) + '.lock');
        try {
          return await withSyncProject(storage, async () => {
            const doc = await readDocument(storage);
            assertSource(currentProject(doc), source);
            const state = await readSync(storage, service, source);
            if (state.pending) throw new Error('Resolve the pending publication before restoring.');
            if (!state.backups?.some(b => b.id === version)) throw new Error('This restore point is unavailable.');
            const review = await readReview(storage, source);
            if (review.pending?.attempted) throw new Error('Resolve the pending Send package before restoring.');
            const backup = await readSyncBackup(storage, version, source),
              before = await writeSyncBackup(storage, doc, review, state.device),
              imported = await importBranchHistoryAsync(
                doc,
                backup.document,
                backup.review,
                review,
                backup.review,
                state.device,
              ),
              saved = await prepareDocumentSave(
                commit(imported.document, currentProject(backup.document), 'Restore pre-adoption edit', true),
              ),
              all = await reviewDocument(storage);
            all.projects[source] = imported.review;
            const backups = withRestorePoint(state.backups, before),
              sync = {
                ...state,
                backups: backups.kept,
                shared: '',
                progress: 'Restore point adopted locally · share when ready',
              };
            if (native?.available) {
              const parked = await native.later({op: 'live', command: 'pause', source});
              if (parked.ok !== true) throw new Error('Pause playback before restoring.');
            }
            await applySync(storage, {source: source, saved, review: all.projects[source], sync: sync}, () =>
              documentChanged(storage),
            );
            installDocument(storage, saved.document);
            await removeDroppedRestorePoints(
              storage,
              backups.dropped.map(b => b.id),
            );
            return {source, ok: true, error: ''};
          });
        } finally {
          await lock.unlock();
        }
      }
      if (kind === 'adopt-cloud' || kind === 'adopt-merge') {
        const syncLock = await gate(storage, syncStatePath(service, source) + '.lock');
        try {
          return await withSyncProject(storage, async () => {
            const document = await readDocument(storage);
            assertSource(currentProject(document), source);
            const review = await readReview(storage, source),
              state = await readSync(storage, service, source),
              comparison = await compareSync(storage, state, document, review);
            if (!comparison || comparison.fingerprint !== fingerprint || comparison.branch.version !== version)
              throw new Error('This comparison changed. Reopen it before adopting.');
            if (state.pending) throw new Error('Resolve the pending publication before adopting another branch.');
            if (review.pending?.attempted)
              throw new Error('Resolve the pending Send package before replacing its review state.');
            if (kind === 'adopt-merge' && !comparison.ready)
              throw new Error('Choose an answer for every conflict first.');
            const incoming = kind === 'adopt-cloud' ? comparison.remote.project : comparison.timeline!.project,
              // Josh (2026-12-11): adopting the cloud never loses local work on the service. The timeline's local
              // states stay in history (importBranchHistoryAsync) and go up with the next share; notes not yet sent
              // stay too, and the notes channel delivers them.
              notes =
                kind === 'adopt-cloud'
                  ? withUnsentNotes(comparison.remote.snapshot.review, review)
                  : comparison.notes!.review;
            const imported = await importBranchHistoryAsync(
              document,
              comparison.remote.document,
              notes,
              comparison.mine,
              comparison.remote.snapshot.review,
              state.device,
            );
            const next = commit(
              imported.document,
              {...incoming, showId: currentProject(document).showId},
              kind === 'adopt-cloud' ? 'Adopt cloud branch' : 'Merge local and cloud edits',
              true,
            );
            // A review-only merge still retains the imported states, without inventing an audio edit.
            const saved = await prepareDocumentSave(next),
              all = await reviewDocument(storage);
            all.projects[source] = imported.review;
            const before = await writeSyncBackup(storage, document, review, state.device),
              backups = withRestorePoint(state.backups, before);
            const sync = {
              ...state,
              backups: backups.kept,
              base: comparison.comparison.publicationBase,
              mergeParents: mergeAncestry(state, version, comparison.comparison.publicationBase),
              shared: '',
              progress: 'Adopted locally · share when ready',
              error: '',
            };
            if (native?.available) {
              const parked = await native.later({op: 'live', command: 'pause', source});
              if (parked.ok !== true) throw new Error('Pause the episode before adopting this branch.');
            }
            await applySync(storage, {source: source, saved, review: all.projects[source], sync: sync}, () =>
              documentChanged(storage),
            );
            installDocument(storage, saved.document);
            await removeDroppedRestorePoints(
              storage,
              backups.dropped.map(b => b.id),
            );
            return {source, ok: true, error: ''};
          });
        } finally {
          await syncLock.unlock();
        }
      }
      if (kind === 'reopen') {
        const pair = await syncPair(storage, source),
          old = await readComparison(storage, service, source),
          state = await readSync(storage, service, source);
        if (!old) throw new Error('Choose a cached branch first.');
        const publicationBase = state.head === old.version ? old.version : state.base;
        // Cached versions first; one that is not on this device is fetched when there is a connection, and
        // otherwise the Recompare waits for one (buildComparison) and the screen says so.
        if (
          (await buildComparison(storage, source, service, old.version, pair, state, null, native, publicationBase)) ===
          'waiting'
        ) {
          let http: SyncHttp | null = null;
          try {
            http = (await syncHttp(endpoint, token, store)).http;
          } catch {}
          if (http)
            try {
              await buildComparison(storage, source, service, old.version, pair, state, http, native, publicationBase);
            } catch (e) {
              // Refused rather than unreachable: said once, with its reason, and not retried by itself.
              if (!unreachableService(e))
                await markRecompareWaiting(storage, service, source, old.version, errorMessage(e));
              throw e;
            }
        }
        return {source, ok: true, error: ''};
      }
      if (kind === 'recompare') {
        // The Versions screen's retry of a Recompare waiting for a connection.
        const error = await recompareIfWaiting(
          storage,
          service,
          source,
          (await syncHttp(endpoint, token, store)).http,
          native,
        );
        return {source, ok: !error, error};
      }
      const connection = await syncHttp(endpoint, token, store),
        pair = await syncPair(storage, source);
      if (kind === 'refresh' || kind === 'older') {
        const refreshed = await refreshSync(
          storage,
          service,
          source,
          connection.http,
          kind === 'older',
          pair.document,
          pair.review,
        );
        if (kind === 'refresh')
          await refreshPendingEdits(storage, service, source, connection.http, refreshed.device).catch(() => null);
      } else if (kind === 'share') {
        await prepareSync(
          storage,
          service,
          source,
          pair.document,
          pair.review,
          currentProject(pair.document).episode,
          connection.http,
          native,
        );
        if ((await readSync(storage, service, source)).pending)
          await publishSync(storage, service, source, connection.http, native);
        await refreshSync(storage, service, source, connection.http, false);
      } else if (kind === 'repair') {
        const state = await readSync(storage, service, source),
          chosen = version || state.head;
        if (!chosen) throw new Error('Choose a cloud branch first.');
        // An older version's copy may have been tidied away (sync-prune.ts): the service still has it.
        const branch = await readCloudBranch(storage, chosen, source).catch(() =>
          fetchSyncBranch(storage, source, chosen, connection.http),
        );
        for (const media of branch.snapshot.media) {
          const r = await connection.http('/v1/sync/audio/' + media.hash + '/repair', {method: 'POST'});
          if (!r.ok)
            throw new Error((await r.json()).error ?? 'Cloud audio needs its verified original uploaded again.');
        }
      } else if (kind === 'check') await resolveSync(storage, service, source, connection.http);
      else if (kind === 'compare') {
        const state = await readSync(storage, service, source);
        await buildComparison(
          storage,
          source,
          service,
          version,
          pair,
          state,
          connection.http,
          native,
          state.head === version ? version : state.base,
        );
      } else throw new Error('Choose a sync action.');
      return {source, ok: true, error: ''};
    } catch (error) {
      return {source, ok: false, error: errorMessage(error)};
    }
  },
  syncChoice: async ([source, endpoint, version, fingerprint, id, choice], _store, storage) => {
    try {
      if (!['local', 'remote', 'both'].includes(choice)) throw new Error('Choose this device, cloud, or both.');
      const selected = await selectedSync(storage, source, serviceBase(endpoint)),
        comparison = selected.comparison;
      if (comparison.fingerprint !== fingerprint || comparison.branch.version !== version)
        throw new Error('This comparison changed. Reopen it.');
      const conflict = comparison.conflicts.find(c => c.id === id);
      if (!conflict || (choice === 'both' && !conflict.allowBoth)) throw new Error('This choice is not available.');
      await writeComparison(storage, {
        ...comparison.comparison,
        choices: {...comparison.comparison.choices, [id]: choice as 'local' | 'remote' | 'both'},
      });
      return {source, ok: true, error: ''};
    } catch (e) {
      return {source, ok: false, error: errorMessage(e)};
    }
  },
  castSyncStatus: async ([show, draft], _store, storage) => castSyncStatus(storage, show, draft),
  castSyncChoose: async ([show, draft, fingerprint, id, choice], _store, storage) => {
    try {
      await castSyncChoice(storage, show, draft, fingerprint, id, choice);
      return {ok: true, error: '', show, draft, fingerprint};
    } catch (e) {
      return {ok: false, error: errorMessage(e), show, draft, fingerprint};
    }
  },
  castSyncAdopt: async ([show, draft, fingerprint], _store, storage) => {
    try {
      await adoptCastSync(storage, show, draft, fingerprint);
      return {ok: true, error: '', show, draft, fingerprint};
    } catch (e) {
      return {ok: false, error: errorMessage(e), show, draft, fingerprint};
    }
  },
} satisfies Partial<Sources>;
