// The local episode document: read, write, lock, validate its media, archive and edit.
// Part of the data module composed in app.ts.
import {commit, currentProject, openDocument, type Document, type Project} from './model';
import {ExactReadFlight} from './document-flight';
import {serializeDocumentAsync, unpackDocumentForEditingAsync} from './document-codec';
import {loadPacked, persistPacked} from './document-store';
import type {Storage} from './app.contract.d.ts';
import {recoverSyncApply} from './sync-apply';
import {prepareDocumentSave} from './document-save';
import {changeLibrary, type readLibrary} from './production';
import {assertSource, ownerOf} from './navigation';
import type {AudioPlan} from './audition';
import {refuse} from './reply';
import {nextTurn} from './turns';
import {gate} from './gates';
import {onStoreChanged} from './store-events';
export const documentFlights = new ExactReadFlight<Document>();
/** An archived session file (another episode's document, kept while this one is open). */
async function decodeDocumentText(text: string): Promise<Document> {
  const value = JSON.parse(text);
  await nextTurn();
  return value?.version === 4 ? unpackDocumentForEditingAsync(value) : openDocument(value);
}
/**
 * The document this module last wrote or read, per storage. Every writer of the document is in this module, so a
 * read answers from it with no storage read (docs/STATE-ARCHITECTURE.md); a write replaces it, and a writer that
 * persists it by another path (a sync commit) installs what it wrote, or drops this copy (`storeChanged`).
 */
const trusted = new WeakMap<object, Promise<Document>>();
onStoreChanged((storage, file) => {
  if (file === 'project') documentChanged(storage);
});
/** The persisted document changed behind the cache: the next read loads it. */
export function documentChanged(storage: object) {
  documentFlights.invalidate(storage);
  trusted.delete(storage);
}
/** A document just persisted, as the next read's answer. */
export function installDocument(storage: object, document: Document) {
  documentFlights.invalidate(storage);
  trusted.set(storage, Promise.resolve(document));
}
export async function readDocument(storage: Storage): Promise<Document> {
  await recoverSyncApply(storage, () => documentChanged(storage));
  const known = trusted.get(storage);
  if (known) return known;
  return documentFlights.read(storage, async current => {
    const packed = await loadPacked(storage);
    if (!current()) return readDocument(storage);
    await nextTurn();
    const loading = packed ? unpackDocumentForEditingAsync(packed) : Promise.resolve(openDocument()),
      doc = await loading;
    if (!current()) return readDocument(storage);
    // No document yet is a new local session: it stays the answer until something is saved.
    trusted.set(storage, loading);
    return doc;
  });
}
export async function read(storage: Storage): Promise<Project> {
  return currentProject(await readDocument(storage));
}
export async function writeDocument(storage: Storage, doc: Document) {
  const {packed, document: compact} = await prepareDocumentSave(doc);
  try {
    await persistPacked(storage, packed);
  } catch (e) {
    // Whether the rows changed is unknown: load them again next time.
    documentChanged(storage);
    throw e;
  }
  installDocument(storage, compact);
  return {ok: true, error: ''};
}
export async function withProject<T>(storage: Storage, run: () => Promise<T>): Promise<T> {
  await recoverSyncApply(storage, () => documentChanged(storage));
  const lock = await gate(storage, 'app:/data/project.lock');
  try {
    return await run();
  } finally {
    await lock.unlock();
  }
}
/**
 * Note-only work (marking, comments, deleting, delivery and pulled notes): it finishes an interrupted sync commit,
 * then runs without the project lock. A note change takes review.lock alone (changeReview), so it never waits
 * behind a save or sync of the episode document, which on a long episode can hold the project lock for seconds.
 */
export async function withNotes<T>(storage: Storage, run: () => Promise<T>): Promise<T> {
  await recoverSyncApply(storage, () => documentChanged(storage));
  return run();
}
export async function withSyncProject<T>(storage: Storage, run: () => Promise<T>): Promise<T> {
  return withProject(storage, async () => {
    const lock = await gate(storage, 'app:/data/review.lock');
    try {
      return await run();
    } finally {
      await lock.unlock();
    }
  });
}
export class MissingRecording extends Error {}
export async function localMediaAvailable(storage: Storage, src: string) {
  if (!src.startsWith('app:/data/')) return true;
  try {
    const stat = storage.fs.stat ? await storage.fs.stat(src) : {size: (await storage.fs.readFile(src)).byteLength};
    return stat.size > 0;
  } catch (error) {
    if ((error as {code?: string}).code === 'ENOENT') return false;
    throw error;
  }
}
async function validateMediaPaths(
  storage: Storage,
  paths: string[],
  unavailable: () => Error,
  native?: import('./app.contract.d.ts').NativeModule | null,
) {
  const local = [...new Set(paths)].filter(src => src.startsWith('app:/data/'));
  if (local.length && native?.available) {
    const result = await native.later({op: 'mediaStatus', paths: local});
    if (result.mediaStatus === true) {
      if (result.available !== true) throw unavailable();
      return;
    }
  }
  // Bound native I/O while allowing independent immutable sources to validate together.
  // Completed checks are never cached: external deletion must remain detectable.
  for (let i = 0; i < local.length; i += 16) {
    const results = await Promise.allSettled(
      local.slice(i, i + 16).map(async src => {
        if (!(await localMediaAvailable(storage, src))) throw unavailable();
      }),
    );
    const failure = results.find(r => r.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
}
export async function validateAssets(
  storage: Storage,
  project: Project,
  native?: import('./app.contract.d.ts').NativeModule | null,
) {
  const needed = new Set(project.segments.map(c => c.assetId));
  await validateMediaPaths(
    storage,
    project.assets.filter(a => needed.has(a.id)).map(a => a.src),
    () =>
      new MissingRecording(
        'A recording used by this episode is unavailable on this device. Repair its downloaded audio, or restore an imported original from backup.',
      ),
    native,
  );
}
export async function validateDocument(
  storage: Storage,
  doc: Document,
  library: Awaited<ReturnType<typeof readLibrary>>,
  source: string,
  show?: string,
) {
  const current = currentProject(doc);
  if (current.src !== source) throw new Error('Saved episode identity does not match this link.');
  const owner = ownerOf(current, library);
  if (show && show !== owner) throw new Error('Saved show identity does not match this link.');
  const normalized = doc.states.every(s => s.project.showId === owner)
    ? doc
    : {
        ...doc,
        states: doc.states.map(s => (s.project.showId === owner ? s : {...s, project: {...s.project, showId: owner}})),
      };
  await validateAssets(storage, currentProject(normalized));
  return normalized;
}
export const missingSession =
  'The saved edit file is missing. Open the episode from its show to download the cloud version, or restore local edits from backup.';
export async function registeredDocument(
  storage: Storage,
  source: string,
  current: Document,
  library: Awaited<ReturnType<typeof readLibrary>>,
) {
  if (currentProject(current).src === source) return current;
  const saved = library.sessions.find(s => s.src === source);
  if (!saved) return undefined;
  try {
    return await decodeDocumentText(new TextDecoder().decode(await storage.fs.readFile(saved.path)));
  } catch (error) {
    if ((error as {code?: string}).code !== 'ENOENT') throw error;
    const cleaned = await changeLibrary(storage, '', l => ({
      ...l,
      sessions: l.sessions.filter(s => s.src !== source || s.path !== saved.path),
    }));
    if (!cleaned.ok) throw new Error(cleaned.error);
    return undefined;
  }
}
export async function edit(
  storage: Storage,
  label: string,
  change: (project: Project) => Project,
  source?: string,
  native?: import('./app.contract.d.ts').NativeModule | null,
) {
  try {
    return await withProject(storage, async () => {
      const doc = await readDocument(storage);
      if (source) assertSource(currentProject(doc), source);
      await validateAssets(storage, currentProject(doc), native);
      const next = commit(doc, change(currentProject(doc)), label);
      return next === doc ? {ok: true, error: ''} : writeDocument(storage, next);
    });
  } catch (e) {
    return refuse(e);
  }
}
export async function archiveSession(storage: Storage) {
  const doc = await readDocument(storage),
    project = currentProject(doc);
  const path = `app:/data/session-${encodeURIComponent(project.src)}.json`;
  await storage.fs.atomicWriteFile(path, new TextEncoder().encode(await serializeDocumentAsync(doc)));
  const archived = await changeLibrary(storage, '', library => ({
    ...library,
    sessions: [
      ...library.sessions.filter(s => s.src !== project.src),
      {src: project.src, title: project.episode, path, showId: ownerOf(project, library), showName: project.title},
    ],
  }));
  if (!archived.ok) throw new Error(archived.error);
}
export async function validateAudioFiles(
  storage: Storage,
  plan: AudioPlan,
  native?: import('./app.contract.d.ts').NativeModule | null,
) {
  await validateMediaPaths(
    storage,
    plan.clips.map(c => c.src),
    () =>
      new Error(
        'Audio for this listening target is unavailable on this device. Repair its downloaded recording or restore an imported original from backup.',
      ),
    native,
  );
}
