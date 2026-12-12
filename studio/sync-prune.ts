/**
 * Upkeep of the two sync file kinds that grow with use: cloud branch copies (`sync-branch-<version>.json`,
 * sync-client.ts) and restore points (`sync-backup-<id>.json`, sync-backup.ts).
 *
 * A branch copy is a cache of an immutable cloud version that the service keeps, so a missing one is fetched again
 * (`cachedBranch`, `fetchSyncBranch`). Readers that do not fetch are covered by the references below: an episode's
 * sync state (`base`, `head`, `mergeParents`, the pending publication's `base` and `parents`, the last arrival), an
 * open comparison or cloud audition (`sync-compare-*`, `sync-audition-*`), and every other `sync-*` file or state row
 * except the agent-edit lists (`sync-edits-*`). Those lists, like a sync state's `items`, are history: opening one
 * of their versions fetches it when online and reads the copy only offline.
 *
 * The rule. A branch copy is removed only when all of these hold:
 *   1. no sync state (its database row, or the file a build before the database left while the episode has no
 *      row) names its version as above;
 *   2. no other `sync-*` file or `sync-*` state row but the agent-edit lists mentions its version anywhere (a 64-hex
 *      match in the raw text; a file left by a build before the database is a sync state, read as in 1);
 *   3. this app run has not read or written it (`touchSyncFile`): a flow that holds a version it read before the
 *      sweep, and names it in a comparison or state after, keeps its copy;
 *   4. it was last written more than BRANCH_KEEP_MS before `now` (a file-clock time: the copy just written);
 *   5. no copy kept by 1 to 3 traces back to it through the parents each copy names, however old it is. Recompare
 *      finds where two versions split by walking their parents on this device, so cleanup never takes a step of
 *      that walk away; an episode with unshared edits or an unfinished merge keeps all it needs offline.
 * Rule 4 also keeps a week of history listenable offline. When Recompare still lacks a copy (one this device never
 * fetched), it says it needs a connection and runs by itself on the next online sync (sync-workbench.ts).
 *
 * A restore point is removed only when no sync state lists it in `backups` (nor any other `sync-*` file or row but
 * the agent-edit lists mentions it), this app run has not written it, and it is more than ORPHAN_BACKUP_MS old.
 * Restore offers only listed points, so an unlisted one is unreachable: it was written before an update, restore or
 * adopt that then failed, or dropped by a list that another service's state for the same episode shares.
 *
 * Every flow that writes a restore point and commits the list naming it (automatic update, restore, adopt) runs
 * under the project gate (withSyncProject), as does removeDroppedRestorePoints, so none drops another's
 * uncommitted point; the sweep never removes a point written this run.
 *
 * Rule 3 is checked again, synchronously, just before each removal is issued: a flow marks a file before it issues
 * its write, and storage runs calls in the order issued, so a rewrite of a content-addressed name lands after the
 * removal, never before it.
 *
 * Anything unreadable (a state that does not parse, an oversized file) stops the sweep before it removes anything.
 * Recordings are never touched: only these two file names are removed.
 */
import type {Storage} from './app.contract.d.ts';
import {database} from './db';
import {nextTurn} from './turns';

export const BRANCH_KEEP_MS = 7 * 86_400_000,
  ORPHAN_BACKUP_MS = 86_400_000;
const HASH = /^[a-f0-9]{64}$/,
  ANY_HASH = /[a-f0-9]{64}/g,
  BRANCH = /^sync-branch-([a-f0-9]{64})\.json$/,
  BACKUP = /^sync-backup-([a-f0-9]{64})\.json$/,
  STATE = /^sync-[a-f0-9]{64}\.json$/,
  HISTORY = /^sync-edits-/,
  MAX_SCAN_BYTES = 8 * 1024 * 1024,
  MAX_TOUCHED = 65_536,
  PAGE = 64,
  // A branch copy starts with its identity and parents (cacheCloudBranch writes its checked metadata in this order).
  BRANCH_HEAD =
    /^\{"version":"([a-f0-9]{64})","episode":"[^"\\]*","device":"[^"\\]*","base":(?:null|"[a-f0-9]{64}"),"parents":\[((?:"[a-f0-9]{64}",?)*)\]/;

/** A file another flow removed meanwhile is skipped; any other failure stops the sweep. */
const gone = (e: unknown) => {
  if ((e as {code?: string}).code === 'ENOENT') return null;
  throw e;
};

const touched = new WeakMap<object, Map<string, number>>(),
  lastWrite = new WeakMap<object, number>();
let touches = 0;
/**
 * Marks a branch copy or restore point (`sync-branch-…json`, `sync-backup-…json`) as in use for this app run.
 * Call it before issuing the read or write (`write`: a write). Kept for the run (bounded), so a removal never races
 * a flow using it.
 */
export function touchSyncFile(storage: object, name: string, write = false) {
  let map = touched.get(storage);
  if (!map) touched.set(storage, (map = new Map()));
  map.delete(name);
  map.set(name, ++touches);
  if (write) lastWrite.set(storage, touches);
  if (map.size > MAX_TOUCHED) map.delete(map.keys().next().value!);
}
/** The current touch number, for syncWrittenSince. */
export const syncTouchCount = () => touches;
/**
 * Whether a flow wrote a branch copy or restore point after touch number `since`: recording cleanup
 * (sources-storage.ts) stops when one did, since the new file may name a recording it planned to remove.
 */
export const syncWrittenSince = (storage: object, since: number) => (lastWrite.get(storage) ?? -1) > since;
/** Whether a flow marked the named branch copy or restore point after touch number `since` (archive prune). */
export const syncFileTouchedSince = (storage: object, name: string, since: number) => isTouched(storage, name, since);
/** Whether a flow marked any branch copy after touch number `since`. */
function branchTouchedSince(storage: object, since: number) {
  for (const [name, at] of touched.get(storage) ?? []) if (at > since && BRANCH.test(name)) return true;
  return false;
}
/** Whether a flow marked the file after touch number `since` (-1: at any time this run). */
const isTouched = (storage: object, name: string, since = -1) => (touched.get(storage)?.get(name) ?? -1) > since;

type References = {versions: Set<string>; backups: Set<string>};

/** The references a sync state's fields hold: `s` is the state, or just those fields (pending's as `pending`). */
function fromState(s: unknown, refs: References) {
  if (!s || typeof s !== 'object') throw new Error('A sync state is not an object.');
  return fromFields(s as Record<string, any>, refs);
}
function fromFields(s: Record<string, any>, refs: References) {
  const version = (v: unknown) => {
    if (typeof v === 'string' && HASH.test(v)) refs.versions.add(v);
  };
  version(s.base);
  version(s.head);
  for (const v of Array.isArray(s.mergeParents) ? s.mergeParents : []) version(v);
  if (s.pending) {
    version(s.pending.base);
    for (const v of Array.isArray(s.pending.parents) ? s.pending.parents : []) version(v);
  }
  if (s.arrival) version(s.arrival.version);
  for (const b of Array.isArray(s.backups) ? s.backups : [])
    if (typeof b?.id === 'string' && HASH.test(b.id)) refs.backups.add(b.id);
}

function mentioned(text: string, refs: References) {
  for (const match of text.match(ANY_HASH) ?? []) {
    refs.versions.add(match);
    refs.backups.add(match);
  }
}

/** Every branch version and restore point that saved sync data still needs (the rule above, 1 and 2). */
export async function syncReferences(storage: Storage, names: string[]): Promise<References> {
  const refs: References = {versions: new Set(), backups: new Set()},
    db = await database(storage);
  // SQLite reads the fields: a state with a pending package can be megabytes, too much to parse in one turn. A
  // body that is not JSON fails the query, which stops the sweep.
  const states = new Set<string>(),
    list = (v: unknown) => (v == null ? [] : JSON.parse(String(v)));
  // Pages of rows, a turn apiece.
  for (let after = -1; ; ) {
    const {rows} = await db.query(
      "SELECT rowid, path, json_extract(body, '$.base'), json_extract(body, '$.head'), json_extract(body, '$.mergeParents'), json_extract(body, '$.pending.base'), json_extract(body, '$.pending.parents'), json_extract(body, '$.arrival.version'), json_extract(body, '$.backups') FROM sync_state WHERE rowid > ? ORDER BY rowid LIMIT ?",
      [after, PAGE],
    );
    for (const [rowid, path, base, head, mergeParents, pendingBase, pendingParents, arrival, backups] of rows) {
      after = Number(rowid);
      states.add(String(path));
      fromFields(
        {
          base,
          head,
          mergeParents: list(mergeParents),
          pending: {base: pendingBase, parents: list(pendingParents)},
          arrival: {version: arrival},
          backups: list(backups),
        },
        refs,
      );
    }
    await nextTurn();
    if (rows.length < PAGE) break;
  }
  for (let after = -1; ; ) {
    const {rows} = await db.query(
      "SELECT rowid, path FROM state_files WHERE rowid > ? AND path LIKE 'app:/data/sync-%' ORDER BY rowid LIMIT ?",
      [after, PAGE],
    );
    for (const [rowid, path] of rows) {
      after = Number(rowid);
      if (HISTORY.test(String(path).slice('app:/data/'.length))) continue;
      const row = (await db.query('SELECT body FROM state_files WHERE rowid = ?', [rowid])).rows[0];
      if (row) mentioned(String(row[0]), refs);
      await nextTurn();
    }
    if (rows.length < PAGE) break;
  }
  for (const name of names) {
    if (!name.startsWith('sync-') || !name.endsWith('.json') || BRANCH.test(name) || BACKUP.test(name)) continue;
    if (HISTORY.test(name)) continue;
    // A state file a build before the database left is read only while its episode has no row (storedSync).
    if (STATE.test(name) && states.has('app:/data/' + name)) continue;
    const path = 'app:/data/' + name,
      stat = await storage.fs.stat(path).catch(gone);
    if (!stat || !stat.isFile) continue;
    if (stat.size > MAX_SCAN_BYTES) throw new Error(`${name} is too large to check for sync references.`);
    const text = new TextDecoder().decode(await storage.fs.readFile(path));
    if (STATE.test(name)) fromState(JSON.parse(text), refs);
    else mentioned(text, refs);
    await nextTurn();
  }
  return refs;
}

/** The parents a branch copy names, read from its first bytes. An unreadable head stops the sweep. */
async function branchParents(storage: Storage, version: string) {
  const bytes = new Uint8Array(await storage.fs.readFile(`app:/data/sync-branch-${version}.json`)),
    head = BRANCH_HEAD.exec(new TextDecoder().decode(bytes.subarray(0, 64 * 1024)));
  if (!head || head[1] !== version) throw new Error(`The cached branch ${version} has no readable parents.`);
  return head[2].match(ANY_HASH) ?? [];
}

/**
 * Adds every cached ancestor of a kept copy (rule 5): Recompare walks a comparison's versions back through their
 * parents on this device, so an older copy that a kept one traces back to stays, whatever its age. `kept` is every
 * copy the sweep keeps for any reason (named, in use, or young), so none is left without its ancestors.
 */
async function withAncestors(storage: Storage, cached: Set<string>, kept: string[], refs: References) {
  const queue = [...kept],
    seen = new Set<string>();
  while (queue.length) {
    const version = queue.pop()!;
    if (seen.has(version)) continue;
    seen.add(version);
    refs.versions.add(version);
    let parents: string[];
    try {
      parents = await branchParents(storage, version);
    } catch (e) {
      if ((e as {code?: string}).code === 'ENOENT') parents = [];
      // A copy whose parents cannot be read (an older or damaged one) could trace back to any other: every branch
      // copy stays this sweep. Restore points are still tidied.
      else return false;
    }
    for (const parent of parents) if (cached.has(parent) && !seen.has(parent)) queue.push(parent);
    await nextTurn();
  }
  return true;
}

/** Issues the removal only if no flow has marked the file since `since`; the caller's checks precede it. */
async function removeUntouched(storage: Storage, name: string, since = -1) {
  if (isTouched(storage, name, since)) return false;
  return (await storage.fs.rm('app:/data/' + name).then(() => true, gone)) === true;
}

/**
 * Removes branch copies and restore points the rule above allows, given `now` on the file clock. Returns what it
 * removed.
 */
export async function pruneSyncFiles(storage: Storage, now: number) {
  if (!Number.isFinite(now) || now <= 0) throw new Error('No file clock to judge sync file ages by.');
  const since = touches,
    names = await storage.fs.readdir('app:/data'),
    refs = await syncReferences(storage, names),
    removed: string[] = [],
    candidates: {name: string; size: number}[] = [],
    cached = new Set<string>(),
    kept: string[] = [];
  // Which files the rule allows removing; every branch copy it keeps is a root for its ancestors (rule 5).
  for (const name of names) {
    const branch = BRANCH.exec(name),
      backup = branch ? null : BACKUP.exec(name);
    if (!branch && !backup) continue;
    if (branch) cached.add(branch[1]);
    const keep = async () => {
      if (branch ? refs.versions.has(branch[1]) : refs.backups.has(backup![1])) return null;
      if (isTouched(storage, name)) return null;
      const stat = await storage.fs.lstat('app:/data/' + name).catch(gone);
      if (!stat || !stat.isFile || stat.isSymbolicLink || !Number.isFinite(stat.modifiedMs)) return null;
      if (stat.modifiedMs > now - (branch ? BRANCH_KEEP_MS : ORPHAN_BACKUP_MS)) return null;
      return stat.size;
    };
    const size = await keep();
    if (size === null) {
      if (branch) kept.push(branch[1]);
    } else candidates.push({name, size});
  }
  const ancestry = await withAncestors(storage, cached, kept, refs);
  let bytes = 0;
  for (const {name, size} of candidates) {
    const branch = BRANCH.exec(name);
    if (branch ? refs.versions.has(branch[1]) : refs.backups.has(BACKUP.exec(name)![1])) continue;
    // A flow that reached for a branch copy during the sweep may walk to any of them: branch copies wait for the
    // next sweep.
    if (branch && (!ancestry || branchTouchedSince(storage, since))) continue;
    if (!(await removeUntouched(storage, name))) continue;
    removed.push(name);
    bytes += size;
    await nextTurn();
  }
  return {removed, bytes};
}

/**
 * Removes restore points an episode's list just dropped (after that list is committed), unless another sync state
 * still lists them (the same episode under another service address) or a flow writes them again meanwhile. It
 * never fails its caller.
 */
export async function removeDroppedRestorePoints(storage: Storage, ids: string[]) {
  if (!ids.length) return;
  const since = touches;
  try {
    const refs = await syncReferences(storage, await storage.fs.readdir('app:/data'));
    for (const id of ids)
      if (HASH.test(id) && !refs.backups.has(id)) await removeUntouched(storage, `sync-backup-${id}.json`, since);
  } catch {
    // Upkeep after a committed change: a file left here is an orphan the next sweep removes.
  }
}
