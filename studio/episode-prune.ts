/**
 * Archive prune (docs/archive-prune/PLAN.md). A device keeps no local copy of an episode its paired service has
 * archived or deleted. Josh (2026-12-11): "I expect archiving to prune the episode from devices", and "deleted should
 * be deleted everywhere".
 *
 * - An archived copy goes only once the service holds all of its work: the timeline shared (`documentPrint` equals
 *   `sharedDocument` on a known base, nothing pending) and every note delivered. Until then it is shared (autosync for
 *   the open episode, `shareSavedCopy` for a saved one) and kept.
 * - A deleted copy goes as it is, unshared edits included. Only bytes another episode still uses stay.
 * - The open episode closes first (the sample opens in its place, as deleting it here does), unless the person opened
 *   it from the Archived list on purpose (`keep`); it goes once they leave it, or at the next launch.
 *
 * Phase 1 (`tidyEpisodes`, no network) delists a copy: the library's session row, its notes, its sync state and its
 * listening place, in one pass under the project and review gates, after writing what is left to remove to a ledger
 * (`prune_ledger`, a table the recording scan never reads). Phase 2 (`sweepPruned`, in the background) removes what
 * the ledger names: each file is scanned for the recordings it names before it goes, and a recording goes only once
 * nothing retained names it, and, for an archived episode, once its bytes match what the service confirms it holds.
 * The ledger survives restarts, so an interrupted prune finishes later.
 */
import type {NativeModule, Storage, Store as SecretStore} from './app.contract.d.ts';
import {currentProject, openDocument, type Document} from './model';
import {readDocument, registeredDocument, withProject, withSyncProject} from './app-document';
import {activateDocument} from './app-activation';
import {readReview, deliverNotes} from './app-review';
import {pendingCount} from './review';
import {changeLibrary, readLibrary, type Library} from './production';
import {database, rows, sql} from './db';
import {stateFs} from './state-files';
import {storeChanged} from './store-events';
import {forgetListening} from './listening';
import {changeCache, type TakeCache} from './takes';
import {scanReferences} from './reference-scan';
import {scanRetainedReferences, validateRetentionScan} from './retention';
import {syncTouchCount, syncWrittenSince, syncFileTouchedSince} from './sync-prune';
import {
  documentPrint,
  downloadsInFlight,
  fetchSyncBranch,
  readCloudBranch,
  readSync,
  syncStatePath,
  syncValueHash,
  type SyncHttp,
} from './sync-client';
import {historyContent} from './sync-origins';
import {publicationOwed, shareSavedCopy} from './sync-auto';
import {syncHttp} from './app-service';
import {serviceBase} from './service-url';
import {DEMO_SOURCE} from './demo';
import {sha256Hex, sha256HexJSON} from './hash';
import {stableJSON} from './stable-json';
import {errorMessage} from './reply';
import {nextTurn} from './turns';
import {gate, singleFlight} from './gates';

export type PruneKind = 'archived' | 'deleted';
const EPISODE = /^episode:[a-f0-9-]{36}$/i,
  RECORDING = /^app:\/data\/(?:recordings\/)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.wav$/i,
  HASH = /^[a-f0-9]{64}$/,
  LEDGER = 'CREATE TABLE IF NOT EXISTS prune_ledger(path TEXT PRIMARY KEY, body TEXT NOT NULL)';

/** What the ledger holds: an episode's record (`source:<src>`), a file or row to remove, or a recording to check. */
type SourceEntry = {
  role: 'source';
  source: string;
  kind: PruneKind;
  base: string | null;
  added: number;
  /** The saved copy's file as the delist found it: a copy saved again since is back, not pruned. */
  session?: Signature;
  /** The base version's recordings and hashes, read before its branch copy goes: [src, hash, bytes]. */
  media?: [string, string, number][];
};
type FileEntry = {role: 'file' | 'branch' | 'shard'; source: string; kind: PruneKind};
type RecordingEntry = {role: 'recording'; source: string; kind: PruneKind; take?: boolean};
type Entry = SourceEntry | FileEntry | RecordingEntry;
type Signature = {size: number; modifiedMs: number} | null;
const sameSignature = (a: Signature | undefined, b: Signature | undefined) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** How much checking a recording needs before it goes: an archived episode's own (2), a cached take (1), deleted (0). */
const strictness = (e: RecordingEntry) => (e.kind === 'deleted' ? 0 : e.take ? 1 : 2);

/**
 * The episodes to prune: archived on, or deleted by, the paired service (its last library). Nothing is inferred from
 * an episode missing from the list, and nothing from a library another service sent.
 */
export function pruneTargets(library: Library, endpoint: string): Map<string, PruneKind> {
  const targets = new Map<string, PruneKind>();
  if (!endpoint || !library.service || library.service !== serviceBase(endpoint)) return targets;
  for (const episode of library.episodes)
    if (episode.archived === true) targets.set(`episode:${episode.id}`, 'archived');
  for (const id of library.deleted ?? []) targets.set(`episode:${id}`, 'deleted');
  for (const source of [...targets.keys()]) if (!EPISODE.test(source)) targets.delete(source);
  return targets;
}

async function ledger(storage: Storage) {
  const db = await database(storage);
  await db.transaction([sql(LEDGER)]);
  return db;
}
async function ledgerEntries(storage: Storage): Promise<Map<string, Entry>> {
  const db = await ledger(storage);
  return new Map(
    (await rows(db, 'SELECT path, body FROM prune_ledger')).map(r => [String(r.path), JSON.parse(String(r.body))]),
  );
}
const sourceKey = (source: string) => 'source:' + source;
const shardPath = (source: string) => 'app:/data/takes/episode-' + source.slice(8) + '.json';
function recordOf(entries: Map<string, Entry>, source: string): SourceEntry | undefined {
  const record = entries.get(sourceKey(source));
  return record?.role === 'source' ? record : undefined;
}
const putEntry = (path: string, entry: Entry) =>
  sql(
    'INSERT INTO prune_ledger(path, body) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET body = excluded.body',
    path,
    JSON.stringify(entry),
  );
const addEntry = (path: string, entry: Entry) =>
  sql('INSERT OR IGNORE INTO prune_ledger(path, body) VALUES (?, ?)', path, JSON.stringify(entry));
const dropEntry = (path: string) => sql('DELETE FROM prune_ledger WHERE path = ?', path);

/** The sources this device holds anything for: a saved copy, the open document, notes, sync state, takes. */
async function localSources(
  storage: Storage,
  service: string,
  targets: Map<string, PruneKind>,
  open: string,
  entries: Map<string, Entry>,
) {
  const library = await readLibrary(storage),
    db = await database(storage),
    held = new Set<string>(library.sessions.map(s => s.src));
  held.add(open);
  for (const table of ['review_meta', 'review_notes', 'review_receipts'])
    for (const r of await rows(db, `SELECT DISTINCT source FROM ${table}`)) held.add(String(r.source));
  const syncRows = new Set((await rows(db, 'SELECT path FROM sync_state')).map(r => String(r.path)));
  let shards: string[] = [];
  try {
    shards = await storage.fs.readdir('app:/data/takes');
  } catch {}
  const local = new Set<string>();
  for (const source of targets.keys())
    if (
      held.has(source) ||
      syncRows.has(syncStatePath(service, source)) ||
      // A takes shard the ledger already names is the sweep's, not a copy.
      (shards.includes(shardPath(source).slice('app:/data/takes/'.length)) && !entries.has(shardPath(source)))
    )
      local.add(source);
  return local;
}

async function hasNotes(storage: Storage, source: string) {
  const db = await database(storage);
  for (const table of ['review_meta', 'review_notes', 'review_receipts'])
    if ((await rows(db, `SELECT 1 AS n FROM ${table} WHERE source = ? LIMIT 1`, source)).length) return true;
  return false;
}
/**
 * Whether a copy delisted earlier is on this device again: open, with notes, or with a saved copy other than the one
 * the delist found (opened from Archived and left). Its sync state alone is not: a cycle in flight when it closed
 * can write that back.
 */
async function revived(storage: Storage, source: string, open: string, record: SourceEntry | undefined) {
  if (source === open || (await hasNotes(storage, source))) return true;
  const session = await sessionSignature(storage, source);
  return !!session && !sameSignature(session, record?.session);
}

/** Why an archived copy can't go yet: '' when the service holds all of it. */
export type Unshared = '' | 'timeline' | 'notes' | 'choice';
/** Saved copies whose last share the service refused to merge (a Compare is the person's): per window. */
const conflicted = new WeakMap<object, Set<string>>();
const conflicts = (storage: object) => {
  let set = conflicted.get(storage);
  if (!set) conflicted.set(storage, (set = new Set()));
  return set;
};
export async function unsharedWork(
  storage: Storage,
  service: string,
  source: string,
  document: Document | undefined,
  /** The document's print, when the caller has it (`printOf`). */
  print?: string,
): Promise<Unshared> {
  const review = await readReview(storage, source);
  if (review.pending || pendingCount(review) > 0) return 'notes';
  if (!document) return '';
  const state = await readSync(storage, service, source);
  if (state.pending) return 'timeline';
  // Never shared onto this cloud episode: the first share is a Compare (sync-auto.ts), the person's to make.
  if (!state.base) return 'choice';
  // An adoption's local states go up with the next share; a copy the service refused to merge waits for Compare.
  if ((state.mergeParents?.length ?? 0) > 0) return publicationOwed(state) ? 'timeline' : 'choice';
  if (state.sharedDocument === undefined || (print ?? (await printOf(document))) !== state.sharedDocument)
    return conflicts(storage).has(source) ? 'choice' : 'timeline';
  return '';
}

/**
 * A document's print (a SHA-256 of its canonical JSON: 30–40 ms of CPU for a long episode in Bun with the JIT off,
 * about twice that on the device) in a turn of its own, so no turn holds two (the runtime ends a turn over 100 ms).
 */
async function printOf(document: Document) {
  await nextTurn();
  const print = documentPrint(document);
  await nextTurn();
  return print;
}

/** In-memory, per window: the episode the person opened from the Archived list, kept open until they leave it. */
const keptOpen = new WeakMap<object, string>();

export type TidyReply = {
  ok: boolean;
  error: string;
  /** The open episode closed: its title, and why ('archived' or 'deleted'); "" when none closed. */
  closed: string;
  closedKind: string;
  pruned: number;
  /** Archived copies kept until their work is shared (autosync or a background share is on it). */
  waiting: number;
  /** Archived copies kept until the person chooses (a Compare). */
  choice: number;
  /** The ledger holds something for the sweep. */
  sweep: boolean;
};
const blank = (): TidyReply => ({
  ok: true,
  error: '',
  closed: '',
  closedKind: '',
  pruned: 0,
  waiting: 0,
  choice: 0,
  sweep: false,
});
/** Closing found another episode open (the person opened one meanwhile): nothing to close. */
const MOVED_ON = 'Another episode opened while this one was closing.';

/**
 * Phase 1 for every target this device holds: prove (archived), close the open one, delist. No network: an archived
 * saved copy with unshared work is left `waiting` for `shareArchived`. One tidy runs at a time per storage; a second
 * call joins it.
 */
export function tidyEpisodes(storage: Storage, endpoint: string, keep: string, native?: NativeModule | null) {
  return singleFlight(storage, 'episode-prune.tidy', () => tidyOnce(storage, endpoint, keep, native));
}
async function tidyOnce(
  storage: Storage,
  endpoint: string,
  keep: string,
  native?: NativeModule | null,
): Promise<TidyReply> {
  const reply = blank();
  try {
    const service = serviceBase(endpoint),
      library = await readLibrary(storage),
      targets = pruneTargets(library, endpoint);
    // The mark lives while the person stays on the episode they opened from Archived; a deleted one never keeps it.
    if (keep && targets.get(keep) === 'archived') keptOpen.set(storage, keep);
    else keptOpen.delete(storage);
    const entries = await ledgerEntries(storage);
    reply.sweep = [...entries.values()].some(e => e.role !== 'source');
    if (!targets.size) return reply;
    let current = await readDocument(storage);
    const open = currentProject(current).src,
      local = await localSources(storage, service, targets, open, entries);
    for (const source of local) {
      await nextTurn();
      const kind = targets.get(source)!;
      if (source === open && keptOpen.get(storage) === source) continue;
      const record = recordOf(entries, source);
      // A delist that began and was cut short (its saved-copy row still listed, a sync state written back by a cycle
      // in flight) finishes as it began. A copy that is back (opened from Archived since) is proved again.
      const resume =
        !!record &&
        (kind === 'deleted' || record.kind === 'archived') &&
        !(await revived(storage, source, open, record));
      let proof: Proof | null = null;
      if (kind === 'archived' && !resume) {
        // The signature first: a save after it shows as a different file under the gate.
        const session = await sessionSignature(storage, source),
          document =
            source === open ? current : await registeredDocument(storage, source, current, await readLibrary(storage));
        const print = document ? await printOf(document) : '',
          why = await unsharedWork(storage, service, source, document, print);
        if (why === 'choice' || (why === 'notes' && !document)) {
          reply.choice++;
          continue;
        }
        if (why) {
          reply.waiting++;
          continue;
        }
        proof = {print, session: source === open ? null : session};
      }
      if (source === open) {
        if (native?.available) await native.later({op: 'live', command: 'pause', source}).catch(() => null);
        const print = proof?.print ?? '';
        // The check runs up to three times on one project: its print is worked out once (the proof's, for the
        // project proved).
        const printed = new WeakMap<object, string>();
        if (print) printed.set(currentProject(current), print);
        let opened;
        try {
          opened = await activateDocument(storage, DEMO_SOURCE, openDocument(), undefined, {
            check: project => {
              if (!project) return;
              // The person opened another episode meanwhile: that one stays.
              if (project.src !== source) throw new Error(MOVED_ON);
              // An edit made since the proof keeps the episode open: the next tidy proves it again.
              if (
                print &&
                (printed.get(project) ?? printed.set(project, historyContent(project)).get(project)) !== print
              )
                throw new Error('This episode changed while it was being closed. It stays open; try again.');
            },
          });
        } catch (e) {
          if (errorMessage(e) === MOVED_ON) continue;
          throw e;
        }
        if (!opened?.ok) throw new Error(opened?.error || 'The episode could not be closed. Try again.');
        reply.closed = currentProject(current).episode || 'This episode';
        reply.closedKind = kind;
        current = await readDocument(storage);
        // The saved copy just written is the one proved (the proof was of the open document).
        if (proof) proof.session = await sessionSignature(storage, source);
      }
      if (await delist(storage, service, source, kind, proof, resume ? record! : null)) {
        if (!resume) reply.pruned++;
        reply.sweep = true;
      } else reply.waiting++;
    }
    return reply;
  } catch (e) {
    return {...reply, ok: false, error: errorMessage(e)};
  }
}

/**
 * Delists one copy: records what is left to remove in the ledger, then removes its notes, sync state, saved-copy row
 * and listening place. Under the episode's sync gate, then the project and review gates, the proof is checked again
 * (an archived copy whose saved document or notes changed meanwhile is left for the next tidy). A delist that resumes
 * keeps the record it began with (its base and media) and adds only what is missing. Returns false when it was left.
 */
async function delist(
  storage: Storage,
  service: string,
  source: string,
  kind: PruneKind,
  proof: Proof | null,
  resume: SourceEntry | null,
) {
  const syncPath = syncStatePath(service, source),
    syncLock = await gate(storage, syncPath + '.lock');
  let done = false;
  try {
    done = await withProject(storage, async () => {
      const review = await gate(storage, 'app:/data/review.lock');
      try {
        const current = await readDocument(storage);
        if (currentProject(current).src === source) return false;
        const state = await readSync(storage, service, source),
          session = await sessionSignature(storage, source);
        if (resume) {
          if (await hasNotes(storage, source)) return false;
          if (session && !sameSignature(session, resume.session)) return false;
        } else if (kind === 'archived') {
          // The proof again, cheaply: the saved copy is the file proved (only switching away from it rewrites it,
          // under the project gate held here), its notes are all delivered, and its sync state still says that print
          // is shared.
          if (!proof || !sameSignature(session, proof.session)) return false;
          if ((await unsharedWork(storage, service, source, undefined)) !== '') return false;
          if (
            proof.print &&
            (state.pending ||
              !state.base ||
              state.sharedDocument !== proof.print ||
              (state.mergeParents?.length ?? 0) > 0)
          )
            return false;
        }
        const versions = new Set<string>(),
          backups = new Set<string>();
        for (const v of [state.base, state.head, ...(state.mergeParents ?? []), state.pending?.base ?? null])
          if (v && HASH.test(v)) versions.add(v);
        for (const v of state.pending?.parents ?? []) if (HASH.test(v)) versions.add(v);
        if (state.arrival?.version && HASH.test(state.arrival.version)) versions.add(state.arrival.version);
        for (const item of state.items) if (HASH.test(item.version)) versions.add(item.version);
        for (const b of state.backups ?? []) if (HASH.test(b.id)) backups.add(b.id);
        const library = await readLibrary(storage),
          saved = library.sessions.find(s => s.src === source),
          file = (path: string): [string, Entry] => [path, {role: 'file', source, kind}];
        const plan: [string, Entry][] = [
          ...(saved ? [file(saved.path)] : []),
          ...[...versions].map((v): [string, Entry] => [
            `app:/data/sync-branch-${v}.json`,
            {role: 'branch', source, kind},
          ]),
          ...[...backups].map(b => file(`app:/data/sync-backup-${b}.json`)),
          [shardPath(source), {role: 'shard', source, kind}],
          ...perEpisodeFiles(service, source).map(file),
        ];
        const record: SourceEntry | null = resume
          ? resume.kind === kind
            ? null
            : {...resume, kind}
          : {role: 'source', source, kind, base: state.base, added: Date.now(), session};
        const db = await ledger(storage);
        await db.transaction([
          ...(record ? [putEntry(sourceKey(source), record)] : []),
          ...plan.map(([path, entry]) => (resume ? addEntry(path, entry) : putEntry(path, entry))),
          sql('DELETE FROM review_meta WHERE source = ?', source),
          sql('DELETE FROM review_notes WHERE source = ?', source),
          sql('DELETE FROM review_receipts WHERE source = ?', source),
          sql('DELETE FROM sync_state WHERE path = ?', syncPath),
        ]);
        storeChanged(storage, 'review');
      } finally {
        await review.unlock();
      }
      // A sync state from before the database, which reading falls back to, goes with the row.
      await storage.fs.rm(syncPath).catch(() => {});
      // Still under the project gate: the copy can't be opened again between its checks and its row going.
      const changed = await changeLibrary(storage, '', l => ({
        ...l,
        sessions: l.sessions.filter(s => s.src !== source),
      }));
      if (!changed.ok) throw new Error(changed.error);
      return true;
    });
  } finally {
    await syncLock.unlock();
  }
  if (!done) return false;
  await forgetListening(storage, source);
  return true;
}

type Proof = {print: string; session: Signature};
/** The saved copy's file as it is now (null: none), so a rewrite between proof and delist is seen. */
async function sessionSignature(storage: Storage, source: string): Promise<Signature> {
  const session = (await readLibrary(storage)).sessions.find(s => s.src === source);
  if (!session) return null;
  try {
    const stat = await storage.fs.stat(session.path);
    return {size: stat.size, modifiedMs: stat.modifiedMs ?? 0};
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    throw e;
  }
}
/**
 * Deleting here (an episode, or a show with its episodes) hands the saved copies' files to the sweep instead of
 * removing them at once, so the recordings only they name are found and removed too. The rest of each episode's state
 * goes with the next tidy, once the service lists it as deleted.
 */
export async function ledgerDeletedCopies(storage: Storage, copies: {src: string; path: string}[]) {
  if (!copies.length) return;
  await (await ledger(storage)).transaction(
    copies.map(c => putEntry(c.path, {role: 'file', source: c.src, kind: 'deleted'})),
  );
}
/** An episode's own state rows and files, by the name each module gives them (each module's path helper). */
export function perEpisodeFiles(service: string, source: string) {
  const enc = encodeURIComponent(source),
    pair = sha256HexJSON([service, source]);
  return [
    `app:/data/quality-${enc}.json`,
    `app:/data/proposals-${enc}.json`,
    `app:/data/assistant-${enc}.json`,
    `app:/data/assistant-requests-${enc}.json`,
    `app:/data/assistant-draft-${enc}.json`,
    `app:/data/approval-${enc}.json`,
    `app:/data/sync-audition-${enc}.json`,
    `app:/data/transcription-current-${syncValueHash(source)}.json`,
    `app:/data/sync-edits-${sha256Hex(stableJSON([service, source]))}.json`,
    `app:/data/sync-compare-${pair}.json`,
    `app:/data/sync-recompare-${pair}.json`,
  ];
}

/**
 * The archived copies kept only because their work isn't on the service yet, shared now from where they are saved
 * (the open one is autosync's). Returns how many went up; the caller tidies again.
 */
export async function shareArchived(
  storage: Storage,
  store: SecretStore,
  native: NativeModule | null | undefined,
  endpoint: string,
  token: string,
  stamp: string,
) {
  let shared = 0;
  const errors: string[] = [];
  try {
    const service = serviceBase(endpoint),
      targets = pruneTargets(await readLibrary(storage), endpoint),
      current = await readDocument(storage),
      open = currentProject(current).src;
    for (const [source, kind] of targets) {
      if (kind !== 'archived' || source === open) continue;
      const library = await readLibrary(storage);
      if (!library.sessions.some(s => s.src === source)) continue;
      const document = await registeredDocument(storage, source, current, library);
      if (!document) continue;
      const why = await unsharedWork(storage, service, source, document, await printOf(document));
      if (why === 'notes') {
        const sent = await deliverNotes(storage, source, endpoint, token, store, stamp, currentProject(document));
        if (sent.ok) shared++;
        else errors.push(sent.error);
      } else if (why === 'timeline') {
        const result = await shareSavedCopy(storage, store, native, source, endpoint, token, {
          document,
          review: await readReview(storage, source),
        });
        if (result.action === 'conflict') conflicts(storage).add(source);
        else if (result.ok && result.action === 'shared') {
          conflicts(storage).delete(source);
          shared++;
        } else if (!result.ok) errors.push(result.error);
      }
      await nextTurn();
    }
    return {ok: errors.length === 0, error: errors[0] ?? '', shared};
  } catch (e) {
    return {ok: false, error: errorMessage(e), shared};
  }
}

/** How a recording's bytes are confirmed before an archived episode's copy of it goes. */
type Media = Map<string, {hash: string; bytes: number}>;

/**
 * Phase 2: removes what the ledger names. Files first, each scanned for the recordings it names (added to the ledger
 * before the file goes). Then one scan of everything retained: a recording nothing names goes (a deleted episode's at
 * once; an archived one's once its bytes match the media the service confirms it holds). A recording still named
 * leaves the ledger and stays. Offline, or a check that fails, keeps it for a later sweep.
 */
export function sweepPruned(
  storage: Storage,
  store: SecretStore,
  native: NativeModule | null | undefined,
  endpoint: string,
  token: string,
) {
  return singleFlight(storage, 'episode-prune.sweep', () => sweepOnce(storage, store, native, endpoint, token));
}
async function sweepOnce(
  storage: Storage,
  store: SecretStore,
  native: NativeModule | null | undefined,
  endpoint: string,
  token: string,
) {
  let removed = 0,
    bytes = 0;
  try {
    const db = await ledger(storage);
    let entries = await ledgerEntries(storage);
    if (!entries.size) return {ok: true, error: '', removed, bytes, left: 0};
    const service = serviceBase(endpoint),
      open = currentProject(await readDocument(storage)).src,
      targets = pruneTargets(await readLibrary(storage), endpoint);
    // An archived episode opened again (from Archived) is on this device once more: its entries wait until it is
    // delisted again (the next tidy proves it afresh), or leave the ledger once it is no longer archived.
    const back = new Set<string>();
    for (const e of entries.values())
      if (e.role === 'source' && e.kind === 'archived' && (await revived(storage, e.source, open, e)))
        back.add(e.source);
    const unarchived = [...entries].filter(([, e]) => back.has(e.source) && !targets.has(e.source));
    if (unarchived.length) {
      await db.transaction(unarchived.map(([path]) => dropEntry(path)));
      entries = await ledgerEntries(storage);
    }
    // An archived episode's shared version names its recordings and their hashes: read before its copy goes (fetched
    // when this device never cached it, or when offline left for a later sweep).
    let http: SyncHttp | null = null;
    const connect = async () => {
      if (!http)
        try {
          http = (await syncHttp(endpoint, token, store)).http;
        } catch {}
      return http;
    };
    for (const [path, entry] of entries) {
      if (entry.role !== 'source' || entry.kind !== 'archived' || !entry.base || entry.media || back.has(entry.source))
        continue;
      let branch;
      try {
        branch = await readCloudBranch(storage, entry.base, entry.source);
      } catch {
        const online = await connect();
        if (online)
          try {
            branch = await fetchSyncBranch(storage, entry.source, entry.base, online);
          } catch {}
      }
      // Without it, this episode's files wait: the branch copy they would remove is what proves its recordings.
      if (!branch) continue;
      const media: SourceEntry['media'] = branch.snapshot.media.map(m => [m.src, m.hash, m.bytes]);
      await db.transaction([putEntry(path, {...entry, media})]);
      await nextTurn();
    }
    entries = await ledgerEntries(storage);
    const waiting = new Set(back);
    for (const e of entries.values())
      if (e.role === 'source' && e.kind === 'archived' && e.base && !e.media) waiting.add(e.source);
    // The recordings already listed, so one named again keeps the strictest check any of its episodes asks for.
    const recordings = new Map([...entries].filter((e): e is [string, RecordingEntry] => e[1].role === 'recording'));
    const listRecordings = (found: Set<string>, entry: FileEntry) => {
      const puts = [];
      for (const src of found) {
        if (!RECORDING.test(src)) continue;
        const next: RecordingEntry = {
            role: 'recording',
            source: entry.source,
            kind: entry.kind,
            take: entry.role === 'shard',
          },
          known = recordings.get(src);
        if (known && strictness(known) >= strictness(next)) continue;
        recordings.set(src, next);
        puts.push(putEntry(src, next));
      }
      return puts;
    };
    const since = syncTouchCount();
    // Files and rows: scanned, then removed.
    for (const [path, entry] of entries) {
      if (entry.role === 'source' || entry.role === 'recording' || waiting.has(entry.source)) continue;
      await nextTurn();
      if (entry.role === 'shard') {
        const found = new Set<string>();
        if (entry.kind === 'archived' && (await revived(storage, entry.source, open, recordOf(entries, entry.source))))
          continue;
        const cleared = await changeCache(
          storage,
          (cache: TakeCache) => {
            const all = Object.values(cache.entries);
            // A retake in flight keeps the shard; the next sweep tries again.
            if (all.some(t => t.pending)) return false;
            for (const t of all) for (const take of t.takes) if (take.asset?.src) found.add(take.asset.src);
            cache.entries = {};
            return true;
          },
          entry.source,
        );
        if (cleared) await db.transaction([...listRecordings(found, entry), dropEntry(path)]);
        continue;
      }
      // A version another episode's sync state names, or one a flow used since this sweep began, stays.
      if (entry.role === 'branch') {
        const version = /sync-branch-([a-f0-9]{64})\.json$/.exec(path)?.[1] ?? '';
        const named =
          (await rows(db, 'SELECT 1 AS n FROM sync_state WHERE instr(body, ?) > 0 LIMIT 1', version)).length > 0;
        if (named) {
          await db.transaction([dropEntry(path)]);
          continue;
        }
        if (syncFileTouchedSince(storage, `sync-branch-${version}.json`, since)) continue;
      }
      // Checked, scanned and removed under the project and review gates: an episode opened again meanwhile (a saved
      // copy written at this path, its state recreated) keeps it.
      await withSyncProject(storage, async () => {
        const now = currentProject(await readDocument(storage)).src;
        if (entry.kind === 'archived' && (await revived(storage, entry.source, now, recordOf(entries, entry.source))))
          return;
        const found = new Set<string>();
        let text: Uint8Array | null = null;
        try {
          text = new Uint8Array(await stateFs(storage).readFile(path));
        } catch (e) {
          if ((e as {code?: string}).code !== 'ENOENT') throw e;
        }
        if (text) await scanReferences(text, found);
        await db.transaction([...listRecordings(found, entry), dropEntry(path)]);
        await stateFs(storage).rm(path);
      });
    }
    entries = await ledgerEntries(storage);
    const listed = [...entries].filter((e): e is [string, RecordingEntry] => e[1].role === 'recording');
    if (!listed.length) return {ok: true, error: '', removed, bytes, left: await finishSources(storage)};

    // Everything retained, once; then the takes still cached (their own index, which the scan doesn't read).
    const scan = await scanRetainedReferences(storage),
      refs = new Set(scan.refs);
    await scanTakeShards(storage, refs);
    // The files of an archived copy still waiting (its media unread, or opened again) are delisted, so the scan above
    // doesn't read them; what they name stays too.
    for (const [path, e] of entries)
      if ((e.role === 'file' || e.role === 'branch') && waiting.has(e.source))
        try {
          await scanReferences(new Uint8Array(await stateFs(storage).readFile(path)), refs);
        } catch (error) {
          if ((error as {code?: string}).code !== 'ENOENT') throw error;
        }
    const drop: string[] = [],
      remove: {src: string; bytes: number}[] = [];
    const media = new Map<string, Media | null>();
    for (const [src, entry] of listed) {
      if (waiting.has(entry.source)) continue;
      if (refs.has(src)) {
        drop.push(src);
        continue;
      }
      let size = 0;
      try {
        size = (await storage.fs.stat(src)).size;
      } catch (e) {
        if ((e as {code?: string}).code !== 'ENOENT') throw e;
        drop.push(src);
        continue;
      }
      // A deleted episode's recording (deleted here, or archived and since deleted), or a downloaded alternate take
      // (the service keeps every take), needs no check.
      if (entry.kind === 'deleted' || recordOf(entries, entry.source)?.kind === 'deleted' || entry.take) {
        remove.push({src, bytes: size});
        continue;
      }
      // An archived episode's recording goes once the service confirms it holds exactly these bytes.
      if (!media.has(entry.source)) media.set(entry.source, baseMedia(entry.source, entries));
      const known = media.get(entry.source)?.get(src);
      if (!known) {
        // Not in the shared version (a recording only an old restore point named): kept, not retried.
        drop.push(src);
        continue;
      }
      if (!native?.available) continue;
      const local = (await native.later({op: 'syncHash', src}).catch(() => null)) as {
        ok?: boolean;
        hash?: string;
        bytes?: number;
      } | null;
      if (!local?.ok) continue;
      if (local.hash !== known.hash || local.bytes !== known.bytes) {
        drop.push(src);
        continue;
      }
      const online = await connect();
      if (!online) break;
      let confirmed = false;
      try {
        const response = await online(`/v1/sync/audio/${known.hash}/repair`, {method: 'POST'});
        const body = (await response.json().catch(() => null)) as {ready?: boolean; bytes?: number} | null;
        confirmed = response.ok && body?.ready === true && body.bytes === known.bytes;
      } catch {
        // Unreachable: kept for a later sweep.
        continue;
      }
      if (confirmed) remove.push({src, bytes: size});
      await nextTurn();
    }
    if (drop.length) await db.transaction(drop.map(dropEntry));
    if (remove.length) {
      await withSyncProject(storage, async () => {
        await validateRetentionScan(storage, scan);
        if (syncWrittenSince(storage, since) || downloadsInFlight(storage) > 0)
          throw new Error('Sync data arrived during the sweep. Nothing else was removed; the next sweep scans again.');
        if (currentProject(await readDocument(storage)).src !== open)
          throw new Error('Another episode opened during the sweep. The next sweep scans again.');
        // A take downloaded meanwhile is written under the takes gate, not these: its shards are read again.
        const takes = new Set<string>();
        await scanTakeShards(storage, takes);
        const going = remove.filter(file => !takes.has(file.src)),
          named = remove.filter(file => takes.has(file.src));
        for (const file of going) {
          await storage.fs.rm(file.src);
          await storage.fs
            .rm('app:/data/normalized/' + sha256Hex('normalized-v2:' + file.src) + '.wav')
            .catch(() => {});
          removed++;
          bytes += file.bytes;
        }
        await db.transaction([...going, ...named].map(file => dropEntry(file.src)));
      });
    }
    return {ok: true, error: '', removed, bytes, left: await finishSources(storage)};
  } catch (e) {
    return {ok: false, error: errorMessage(e), removed, bytes, left: -1};
  }
}

/** Adds the recordings every cached takes shard names; one shard removed meanwhile is skipped, not the rest. */
async function scanTakeShards(storage: Storage, refs: Set<string>) {
  let names: string[] = [];
  try {
    names = await storage.fs.readdir('app:/data/takes');
  } catch (e) {
    if ((e as {code?: string}).code !== 'ENOENT') throw e;
  }
  for (const name of names) {
    if (!name.endsWith('.json') || name === 'index.json') continue;
    try {
      await scanReferences(new Uint8Array(await storage.fs.readFile('app:/data/takes/' + name)), refs);
    } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') throw e;
    }
  }
}

/** The recordings and hashes of the version the archived copy last shared (`base`), as the service holds it. */
function baseMedia(source: string, entries: Map<string, Entry>): Media | null {
  const record = entries.get(sourceKey(source));
  if (!record || record.role !== 'source' || !record.media) return null;
  return new Map(record.media.map(([src, hash, bytes]) => [src, {hash, bytes}]));
}

/** Drops each episode record whose files and recordings are all gone; returns how many entries are left. */
async function finishSources(storage: Storage) {
  const entries = await ledgerEntries(storage),
    busy = new Set([...entries.values()].filter(e => e.role !== 'source').map(e => e.source)),
    done = [...entries].filter(([, e]) => e.role === 'source' && !busy.has(e.source)).map(([path]) => path);
  if (done.length) await (await ledger(storage)).transaction(done.map(dropEntry));
  return entries.size - done.length;
}
