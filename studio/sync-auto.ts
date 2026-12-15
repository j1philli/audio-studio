/**
 * Automatic episode sync: one cycle per call (members-autosync.contract schedules it). A device with
 * unshared edits on top of the cloud head publishes them; a device with none takes the newer cloud edit
 * (fast-forward); when both changed nothing is automatic and the Sync screen compares as before.
 *
 * Decisions use `documentPrint` (the timeline alone). Notes are never part of them and a fast-forward keeps
 * this device's notes exactly as they are: they sync on their own channel (members-delivery.contract).
 * After a fast-forward `sharedDocument` is the new local print and `base` the head, so the next cycle on
 * either device sees nothing to do: an update never publishes again.
 *
 * DEV-44: a service that keeps one live version per episode (/v1/library liveEditing) merges an edit made on an
 * older version onto live itself (the newer edit wins on the same item), so a device that already shared once
 * sends its edits even when live moved, then takes the merged live version at once. A copy the service could
 * not merge (it would put speech over speech) stays for Compare, as does a first share onto a cloud episode.
 */
import type {NativeModule, Storage, Store as SecretStore} from './app.contract.d.ts';
import {commit, currentProject} from './model';
import {
  decodeCloudBranch,
  amendSync,
  documentPrintAsync,
  downloadBranchAudio,
  fetchSyncBranch,
  prepareSync,
  publishSync,
  readCloudBranch,
  readSync,
  refreshSync,
  resolveSync,
  syncFingerprintAsync,
  syncStatePath,
  writeSync,
  type SyncHttp,
  type SyncState,
} from './sync-client';
import {canonicalReview} from './sync-review';
import {importBranchHistoryAsync} from './sync-history';
import {withRestorePoint, writeSyncBackup} from './sync-backup';
import {applySync} from './sync-apply';
import {removeDroppedRestorePoints} from './sync-prune';
import {syncPair} from './app-sync';
import {syncHttp} from './app-service';
import {readDocument, withSyncProject, installDocument, documentChanged} from './app-document';
import {readReview, reviewDocument} from './app-review';
import {prepareDocumentSave} from './document-save';
import {assertSource} from './navigation';
import {serviceBase} from './service-url';
import {errorMessage} from './reply';
import {nextTurn} from './turns';
import {arrivalStep, arrivalsSince, keepsLive, refreshPendingEdits, whatChanged} from './sync-edits';
import {changeSummary} from './sync-summary';
import {gate} from './gates';
import {readLibrary} from './production';

export type AutoSyncAction = 'none' | 'shared' | 'updated' | 'conflict' | 'waiting';
/** `incoming`: the agent whose newer edit waits for playback to pause ("" when none, or not an agent's). */
export type AutoSyncReply = {source: string; ok: boolean; error: string; action: AutoSyncAction; incoming: string};

/** Restore points kept when automatic updates add one each. */

export async function autoSync(
  storage: Storage,
  store: SecretStore,
  native: NativeModule | null | undefined,
  source: string,
  endpoint: string,
  token: string,
  playing: boolean,
  /** A live wake (members-live.contract): first a GET of the head; nothing more when it is the one this device has. */
  probe = false,
): Promise<AutoSyncReply> {
  if (!/^episode:[a-f0-9-]{36}$/i.test(source)) return {source, ok: true, error: '', action: 'none', incoming: ''};
  let connection: Awaited<ReturnType<typeof syncHttp>>;
  try {
    connection = await syncHttp(endpoint, token, store);
  } catch (error) {
    return {source, ok: false, error: errorMessage(error), action: 'waiting', incoming: ''};
  }
  // The sync state is kept under the endpoint as the person typed it (serviceBase), as every sync source does.
  const service = serviceBase(endpoint),
    reply = await syncOnce(storage, native, source, service, connection.http, playing, probe);
  // What waits for the owner ("Needs you") rides on the same cycle; a service without it changes nothing.
  if (reply.action !== 'waiting' || reply.ok)
    try {
      const {device} = await readSync(storage, service, source);
      // A probe that found nothing new only reads; tidying edits the service already holds waits for a full cycle.
      await refreshPendingEdits(storage, service, source, connection.http, device, !(probe && reply.action === 'none'));
    } catch {}
  return reply;
}

/**
 * Archive prune (docs/archive-prune/PLAN.md): shares a saved copy, an episode not open on this device, before its
 * copy is removed. The same cycle as an open episode's, on the saved document and its notes, except that a saved copy
 * is never updated from the cloud (nothing here to take it into) and a copy the service can't merge stays for Compare.
 */
export async function shareSavedCopy(
  storage: Storage,
  store: SecretStore,
  native: NativeModule | null | undefined,
  source: string,
  endpoint: string,
  token: string,
  saved: SyncPair,
): Promise<AutoSyncReply> {
  if (!/^episode:[a-f0-9-]{36}$/i.test(source)) return {source, ok: true, error: '', action: 'none', incoming: ''};
  let connection: Awaited<ReturnType<typeof syncHttp>>;
  try {
    connection = await syncHttp(endpoint, token, store);
  } catch (error) {
    return {source, ok: false, error: errorMessage(error), action: 'waiting', incoming: ''};
  }
  return syncOnce(storage, native, source, serviceBase(endpoint), connection.http, false, false, saved);
}
type SyncPair = Awaited<ReturnType<typeof syncPair>>;

async function syncOnce(
  storage: Storage,
  native: NativeModule | null | undefined,
  source: string,
  service: string,
  http: SyncHttp,
  playing: boolean,
  probe = false,
  saved?: SyncPair,
): Promise<AutoSyncReply> {
  const done = (action: AutoSyncAction, error = '', incoming = ''): AutoSyncReply => ({
    source,
    ok: error === '',
    error,
    action,
    incoming,
  });
  try {
    const waiting = await readSync(storage, service, source);
    // An earlier publication is settled first (the same request key, so a lost reply never duplicates it).
    if (waiting.pending) return done(await settlePending(storage, service, source, http, native, waiting));
    const pair = saved ?? (await syncPair(storage, source)),
      local = await documentPrintAsync(pair.document);
    // On reopen (also after a pause or a missed event), a service with live editing has already put
    // adopted takes on the head. Preparing the generation again can register every recording before
    // the device even asks for that head. A first share or an unshared edit still takes the full path.
    const clean = !saved && waiting.base && local === waiting.sharedDocument && !publicationOwed(waiting),
      liveEditing = !!clean && (await keepsLive(storage, service, source)),
      check =
        clean && (liveEditing || (probe && waiting.head === waiting.base)) ? {before: waiting, liveEditing} : undefined;
    let state = await refreshSync(storage, service, source, http, false, pair.document, pair.review, check);
    await nextTurn();
    let shared = state.sharedDocument;
    // A state from before automatic sync: the base branch says what was last shared.
    if (shared === undefined && state.base) {
      shared = await documentPrintAsync((await branch(storage, source, state.base, http)).document);
      state = await amendSync(storage, service, source, s =>
        s.base === state.base ? {...s, sharedDocument: shared} : s,
      );
    }
    // After an adoption (Compare's Adopt cloud or merge) the local states it kept in history are owed to the
    // service: the next publication carries them, with the adopted version as a parent, even when the timeline now
    // equals the cloud's. Josh (2026-12-11): those local edits are synced to the service, even if Adopt cloud is chosen.
    const owed = publicationOwed(state);
    if (local !== shared || owed) {
      if (state.head && !owed) {
        // Already the cloud's edit (both made it, or a comparison adopted it): nothing to publish.
        const head = await branch(storage, source, state.head, http);
        await nextTurn();
        if ((await documentPrintAsync(head.document)) === local) {
          await amendSync(storage, service, source, s =>
            s.head === state.head && !s.pending ? {...s, base: s.head, sharedDocument: local} : s,
          );
          return done('none');
        }
        if (state.head !== state.base && !(await mergesOnLive(storage, service, source, http, state)))
          return done('conflict');
      }
      await prepareSync(
        storage,
        service,
        source,
        pair.document,
        pair.review,
        currentProject(pair.document).episode,
        http,
        native,
      );
      const prepared = await readSync(storage, service, source);
      if (!prepared.pending) return done('none');
      const settled = await settlePending(storage, service, source, http, native, prepared);
      if (saved) return done(settled);
      return done(settled === 'shared' ? await followMerge(storage, service, source, http, native, playing) : settled);
    }
    if (saved || !state.head || state.head === state.base) return done('none');
    const author = state.items.find(i => i.version === state.head)?.author,
      incoming = author?.kind === 'agent' ? author.name || 'The agent' : '';
    if (playing) return done('waiting', '', incoming);
    return done(
      (await fastForward(storage, service, source, state.head, http, native)) ? 'updated' : 'waiting',
      '',
      incoming,
    );
  } catch (error) {
    return done('waiting', errorMessage(error));
  }
}

/**
 * An adoption whose local ancestry (`mergeParents`) is not on the service yet: the parents name the version it adopted,
 * which is still the head (or the head is the base it publishes onto). A copy the service refused to merge also
 * carries `mergeParents`, its own version, while the head is another: that one waits for Compare.
 */
export const publicationOwed = (state: Pick<SyncState, 'base' | 'head' | 'mergeParents'>) =>
  (state.mergeParents?.length ?? 0) > 0 &&
  !!state.base &&
  (!state.head || state.head === state.base || state.mergeParents!.includes(state.head));

/**
 * DEV-44: whether this device's edits on an older version go to the service to merge onto live: the service
 * keeps one live version, this device shared before (a first share onto a cloud episode keeps Compare), and no
 * copy the service refused to merge is waiting for Compare (mergeParents).
 */
async function mergesOnLive(storage: Storage, service: string, source: string, http: SyncHttp, state: SyncState) {
  if (!state.base || (state.mergeParents?.length ?? 0) > 0) return false;
  try {
    // The episode's own /live answer (cached each cycle), else the library's flag, else ask (an older service
    // answers 404).
    if ((await keepsLive(storage, service, source)) || (await readLibrary(storage)).liveEditing === true) return true;
    const probe = await http(`/v1/sync/episodes/${source.slice(8)}/live`);
    await probe.text().catch(() => '');
    return probe.ok;
  } catch {
    return false;
  }
}
/**
 * DEV-44: after a share the service merged onto a newer live version, take that version now (it holds this
 * device's edits) instead of on the next cycle; while playing, the next cycle does.
 */
async function followMerge(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  native: NativeModule | null | undefined,
  playing: boolean,
): Promise<AutoSyncAction> {
  const after = await readSync(storage, service, source);
  if (!after.head || after.head === after.base || after.pending || playing) return 'shared';
  return (await fastForward(storage, service, source, after.head, http, native)) ? 'updated' : 'shared';
}

/** Sends (or re-sends) the saved publication; one that may have arrived but now fails is looked up. */
async function settlePending(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  native: NativeModule | null | undefined,
  state: SyncState,
): Promise<AutoSyncAction> {
  try {
    const result = await publishSync(storage, service, source, http, native);
    return result.published ? 'shared' : 'conflict';
  } catch (error) {
    if (!state.pending?.attempted) throw error;
    // The service may have kept it under a reply that was lost, or refuse it now: ask, then go on.
    const resolved = await resolveSync(storage, service, source, http).catch(() => null);
    if (!resolved) throw error;
    return resolved.base && resolved.base === resolved.head ? 'shared' : 'waiting';
  }
}

/** A cloud branch, from this device's cache when it has it. */
async function cachedBranch(storage: Storage, source: string, version: string, http: SyncHttp) {
  try {
    return await readCloudBranch(storage, version, source);
  } catch {
    return fetchSyncBranch(storage, source, version, http);
  }
}
const branch = async (storage: Storage, source: string, version: string, http: SyncHttp) =>
  decodeCloudBranch(await cachedBranch(storage, source, version, http));

/**
 * Takes the cloud head's timeline into this device's document, which has no unshared edit. Its audio is
 * downloaded before any lock is taken; the document is replaced only if it is still unedited and the head
 * unchanged. The review (notes, receipts, a pending package) stays as it is; only its history origins grow.
 */
async function fastForward(
  storage: Storage,
  service: string,
  source: string,
  version: string,
  http: SyncHttp,
  native: NativeModule | null | undefined,
) {
  const cached = await cachedBranch(storage, source, version, http),
    remote = await decodeCloudBranch(cached);
  await nextTurn();
  await downloadBranchAudio(storage, cached, http, native);
  await nextTurn();
  // Playback may have started while the audio downloaded: never change the episode under it.
  if (native?.available) {
    const live = (await native
      .later({op: 'live', command: 'status', source, ticket: 0})
      .catch(() => ({playing: false}))) as {playing?: boolean};
    if (live.playing) return false;
  }
  const syncLock = await gate(storage, syncStatePath(service, source) + '.lock');
  try {
    await withSyncProject(storage, async () => {
      const document = await readDocument(storage);
      assertSource(currentProject(document), source);
      const review = await readReview(storage, source),
        state = await readSync(storage, service, source);
      if (state.pending || state.head !== version || (await documentPrintAsync(document)) !== state.sharedDocument)
        throw new Error('This episode changed while the newer edit downloaded. The next sync tries again.');
      // The undo step names who made the change: "Grokbot · Name retakes and master −6 dB".
      const head = state.items.find(i => i.version === version),
        step = arrivalStep(head, head?.author?.kind === 'agent' ? arrivalsSince(state.items, version, state.base) : 0),
        summary = changeSummary(currentProject(document), remote.project);
      await nextTurn();
      const imported = await importBranchHistoryAsync(
        document,
        remote.document,
        review,
        review,
        remote.snapshot.review,
        state.device,
      );
      await nextTurn();
      const next = commit(imported.document, {...remote.project, showId: currentProject(document).showId}, step, true);
      const saved = await prepareDocumentSave(next);
      await nextTurn();
      const before = await writeSyncBackup(storage, document, review, state.device);
      await nextTurn();
      // Hashed from the saved document, the one later cycles read: it is already packed (`archiveForSync` packs
      // `next` whole, in one turn), and the identity of its new version is kept for them.
      // Origins are excluded from the fingerprint, so there is no need to rebuild them.
      const shared = await syncFingerprintAsync(saved.document, canonicalReview(imported.review, state.device)),
        print = await documentPrintAsync(saved.document);
      const backups = withRestorePoint(state.backups, {
          ...before,
          label: `Before ${step} · ${currentProject(document).episode}`.slice(0, 300),
        }),
        all = await reviewDocument(storage);
      all.projects[source] = imported.review;
      await applySync(
        storage,
        {
          source,
          saved,
          review: all.projects[source],
          sync: {
            ...state,
            base: version,
            shared,
            sharedDocument: print,
            mergeParents: [],
            backups: backups.kept,
            progress: step.startsWith('Update from') ? 'Updated' + step.slice(6) : 'Updated · ' + step,
            arrival: head?.author
              ? {
                  version,
                  kind: head.author.kind,
                  name: head.author.name || (head.author.kind === 'agent' ? 'An agent' : 'Another device'),
                  label: step.includes(' · ') ? step.slice(step.indexOf(' · ') + 3) : whatChanged(head),
                  summary,
                  revision: currentProject(next).revision,
                  at: head.created,
                }
              : null,
            error: '',
          } satisfies SyncState,
        },
        () => documentChanged(storage),
      );
      installDocument(storage, saved.document);
      await removeDroppedRestorePoints(
        storage,
        backups.dropped.map(b => b.id),
      );
    });
  } finally {
    await syncLock.unlock();
  }
  return true;
}
