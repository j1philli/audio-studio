// Opening an episode: navigation-intent scopes, activation, media repair and cloud open.
// Part of the data module composed in app.ts.
import {currentProject, type Document, type Project} from './model';
import type {Storage, Store as SecretStore} from './app.contract.d.ts';
import {
  MissingRecording,
  archiveSession,
  localMediaAvailable,
  missingSession,
  read,
  readDocument,
  registeredDocument,
  validateAssets,
  validateDocument,
  withProject,
  withSyncProject,
  writeDocument,
  installDocument,
  documentChanged,
} from './app-document';
import {projectIdentity} from './proposals';
import {assertSource, episodePath, navigationLibrary, ownerOf, remoteOwner} from './navigation';
import {readLibrary} from './production';
import {
  decodeCloudBranch,
  documentPrintAsync,
  downloadBranchAudio,
  fetchSyncBranch,
  readCloudBranch,
  readSync,
  syncFingerprintAsync,
  syncStatePath,
} from './sync-client';
import {api, syncHttp} from './app-service';
import {downloadRecordings, recordingId} from './recording-download';
import {readReview, reviewDocument} from './app-review';
import {unpackDocumentForEditingAsync} from './document-codec';
import {prepareDocumentSave} from './document-save';
import {applySync} from './sync-apply';
import {serviceBase} from './service-url';
import {errorMessage} from './reply';
declare const scheduler: {yield(): Promise<void>};
type ActivationScope = {entry: number; url: string; intent: number};
/** The person navigated elsewhere while an episode opened; what it downloaded stays cached. */
export const SUPERSEDED = 'This episode opening was superseded by newer navigation.';
type ActivationGuard = {check: (project?: Project) => void};
// Window-local navigation intent, scoped to this data-module Storage instance.
// The reactive read observes native Back as well as authored navigation. It
// writes no files, and an older queued request cannot reclaim a newer scope.
const activationScopes = new WeakMap<Storage, ActivationScope>();
export function observeActivation(storage: Storage, scope: ActivationScope) {
  const old = activationScopes.get(storage);
  if (!old || scope.intent >= old.intent) activationScopes.set(storage, scope);
  return scope;
}
export async function beginActivation(storage: Storage, scope: ActivationScope, target: string) {
  const old = activationScopes.get(storage);
  if (!old || scope.intent > old.intent) activationScopes.set(storage, scope);
  const checkScope = () => {
    const latest = activationScopes.get(storage);
    if (!latest || latest.intent !== scope.intent || latest.entry !== scope.entry || latest.url !== scope.url)
      throw new Error(SUPERSEDED);
  };
  checkScope();
  const before = await withProject(storage, () => read(storage)),
    identity = projectIdentity(before);
  checkScope();
  const guard: ActivationGuard = {
    check: project => {
      checkScope();
      if (project && project.src !== target && projectIdentity(project) !== identity)
        throw new Error(
          'Newer local work became active during opening. Your edits are retained; open the episode again when ready.',
        );
    },
  };
  return {guard, beforeSource: before.src};
}
export function activationReply(
  scope: ActivationScope,
  source: string,
  beforeSource: string,
  result: {ok: boolean; error: string},
  location = '',
) {
  return {
    ...result,
    location,
    requested: scope.url,
    entry: scope.entry,
    intent: scope.intent,
    source,
    beforeSource,
    superseded: !result.ok && result.error === SUPERSEDED,
  };
}
export async function completeActivation(
  storage: Storage,
  scope: ActivationScope,
  source: string,
  beforeSource: string,
  guard: ActivationGuard,
  result: {ok: boolean; error: string},
) {
  const project = await read(storage);
  guard.check(project);
  assertSource(project, source);
  return activationReply(
    scope,
    source,
    beforeSource,
    result,
    episodePath(ownerOf(project, await readLibrary(storage)), source),
  );
}
export async function activateDocument(
  storage: Storage,
  source: string,
  fallback?: Document,
  show?: string,
  guard?: ActivationGuard,
) {
  return withProject(storage, async () => {
    const current = await readDocument(storage),
      project = currentProject(current),
      library = await navigationLibrary(storage, project);
    guard?.check(project);
    // A late open/download never outranks work that became active or was archived
    // while it ran. Select the authoritative target while holding the writer lock.
    const target = (await registeredDocument(storage, source, current, library)) || fallback;
    if (!target) return undefined;
    const validated = await validateDocument(storage, target, library, source, show);
    guard?.check(project);
    if (project.src === source) return {ok: true, error: ''};
    await archiveSession(storage);
    guard?.check(project);
    return writeDocument(storage, validated);
  });
}
export async function repairEpisodeMedia(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  native?: import('./app.contract.d.ts').NativeModule | null,
  guard?: ActivationGuard,
) {
  const snapshot = await withProject(storage, async () => {
    const current = await readDocument(storage),
      library = await navigationLibrary(storage, currentProject(current));
    const target = await registeredDocument(storage, source, current, library);
    if (!target) throw new Error(missingSession);
    return target;
  });
  if (source.startsWith('episode:')) {
    const service = serviceBase(endpoint),
      sync = await readSync(storage, service, source),
      version = sync.head ?? sync.base;
    if (version) {
      const connection = await syncHttp(endpoint, token, store);
      let branch;
      try {
        branch = await readCloudBranch(storage, version, source);
      } catch {
        branch = await fetchSyncBranch(storage, source, version, connection.http);
      }
      await downloadBranchAudio(storage, branch, connection.http, native, undefined, guard);
    }
  }
  const project = currentProject(snapshot),
    required = new Set(project.segments.map(c => project.assets.find(a => a.id === c.assetId)!.src));
  const assets = new Map<string, number>(),
    seen = new Set<object>();
  for (let i = 0; i < snapshot.states.length; i++) {
    const list = snapshot.states[i].project.assets;
    if (!seen.has(list)) {
      seen.add(list);
      for (const asset of list) assets.set(asset.src, Math.max(assets.get(asset.src) || 0, asset.duration));
    }
    if (i % 16 === 15 && typeof scheduler !== 'undefined') await scheduler.yield();
  }
  const missing: {id: string; duration: number; required: boolean}[] = [];
  for (const [src, duration] of assets) {
    if (await localMediaAvailable(storage, src)) continue;
    const match = /^app:\/data\/([a-f0-9-]{36})\.wav$/i.exec(src);
    if (!match)
      throw new Error(
        `An imported recording is missing from ${required.has(src) ? 'the current episode' : 'retained history'}. Restore the original file from your backup. Download repair cannot recreate imported audio.`,
      );
    missing.push({id: recordingId(match[1]), duration, required: required.has(src)});
  }
  if (missing.length) {
    if (token.trim()) await store.set('trial.service', token.trim());
    const credential = token.trim() || (await store.get('trial.service'));
    if (!credential) throw new Error('Pair this device in Settings first.');
    // Repair the current edit before spending bandwidth on history. Within each group use the
    // same bounded native transfers as a first open, keeping every verified file on partial failure.
    for (const current of [true, false]) {
      const group = missing.filter(r => r.required === current);
      if (!group.length) continue;
      const completed = new Set<string>();
      try {
        await downloadRecordings(storage, endpoint, credential, group, native, id => completed.add(id), guard);
      } catch (error) {
        guard?.check();
        const recording = group.find(r => !completed.has(r.id));
        if (!recording) throw error;
        throw new Error(
          `Could not repair ${current ? 'current episode' : 'history'} recording ${recording.id.slice(0, 8)}. Your edits are unchanged. ${errorMessage(error)}`,
        );
      }
    }
  }
  // Downloads hold no document lock. Resolve the current/archive again before
  // activation so edits made during repair always remain authoritative.
  const opened = await activateDocument(storage, source, undefined, undefined, guard);
  if (!opened) throw new Error('This saved episode changed during repair. Open it again.');
  return opened;
}
export async function openOrRepairDocument(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  native?: import('./app.contract.d.ts').NativeModule | null,
  guard?: ActivationGuard,
) {
  try {
    return await activateDocument(storage, source, undefined, undefined, guard);
  } catch (error) {
    if (!(error instanceof MissingRecording)) throw error;
    return repairEpisodeMedia(storage, source, endpoint, token, store, native, guard);
  }
}
export async function openPublishedEpisode(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  native?: import('./app.contract.d.ts').NativeModule | null,
  guard?: ActivationGuard,
  progress?: {plan(total: number): void; add(bytes: number): void; preparing(): void},
) {
  const connection = await syncHttp(endpoint, token, store),
    pageResponse = await connection.http(`/v1/sync/episodes/${source.slice(8)}`);
  if (pageResponse.status === 404) return null;
  if (!pageResponse.ok) throw new Error((await pageResponse.json()).error ?? 'Could not read the cloud edit.');
  const page = await pageResponse.json();
  if (!page.head) return null;
  const before = await withProject(storage, async () => {
      const document = await readDocument(storage);
      return {document, review: await readReview(storage, currentProject(document).src)};
    }),
    fingerprint = await syncFingerprintAsync(before.document, before.review),
    [branch, ep] = await Promise.all([
      fetchSyncBranch(storage, source, page.head, connection.http),
      api(connection.service, `/v1/sync/drafts/${source.slice(8)}`, '', store),
    ]),
    decoded = await decodeCloudBranch(branch);
  progress?.plan(branch.snapshot.media.reduce((sum, audio) => sum + audio.bytes, 0));
  await downloadBranchAudio(storage, branch, connection.http, native, progress, guard);
  progress?.preparing();
  return withSyncProject(storage, async () => {
    const current = await readDocument(storage);
    guard?.check(currentProject(current));
    const currentReview = await readReview(storage, currentProject(current).src),
      library = await navigationLibrary(storage, currentProject(current)),
      existing = await registeredDocument(storage, source, current, library);
    if (existing) {
      const normalized = await validateDocument(storage, existing, library, source);
      if (currentProject(current).src === source) return {ok: true, error: ''};
      await archiveSession(storage);
      guard?.check(currentProject(current));
      return writeDocument(storage, normalized);
    }
    if ((await syncFingerprintAsync(current, currentReview)) !== fingerprint)
      throw new Error(
        'Newer local work became active during download. The cloud audio is cached; open it again when ready.',
      );
    const owner = remoteOwner(library, ep.show.id),
      packed = decoded.snapshot.document,
      document = await unpackDocumentForEditingAsync({
        ...packed,
        states: packed.states.map(s => ({...s, header: {...s.header, showId: owner}})),
      });
    await validateAssets(storage, currentProject(document));
    await archiveSession(storage);
    const saved = await prepareDocumentSave(document),
      all = await reviewDocument(storage);
    all.projects[source] = decoded.snapshot.review;
    const state = await readSync(storage, connection.service, source),
      sync = {
        ...state,
        base: branch.version,
        head: page.head,
        shared: await syncFingerprintAsync(saved.document, decoded.snapshot.review),
        sharedDocument: await documentPrintAsync(saved.document),
        items: page.items,
        hasMore: page.hasMore,
        next: page.next,
        pending: null,
        progress: 'Cloud edit cached · available offline',
        error: '',
      };
    guard?.check(currentProject(current));
    await applySync(
      storage,
      {source: source, saved, review: all.projects[source], sync, beforeCommit: () => guard?.check()},
      () => documentChanged(storage),
    );
    installDocument(storage, saved.document);
    return {ok: true, error: ''};
  });
}
