/**
 * Upkeep of the two sync file kinds that grow with use: cloud branch copies (`sync-branch-<version>.json`,
 * sync-client.ts) and restore points (`sync-backup-<id>.json`, sync-backup.ts).
 *
 * A branch copy is a cache of an immutable cloud version that the service keeps, so a missing one is fetched again
 * (`cachedBranch`, `fetchSyncBranch`). Readers that do not fetch are covered by the references below: an episode's
 * sync state (`base`, `head`, `mergeParents`, the pending publication's `base` and `parents`, the last arrival), an
 * open comparison or cloud audition (`sync-compare-*`, `sync-audition-*`), and every other `sync-*` file or state row.
 *
 * The rule. A branch copy is removed only when all of these hold:
 *   1. no sync state (database row, or a file left by a build before the database) names its version as above;
 *   2. no other `sync-*` file or `sync-*` state row mentions its version anywhere (a 64-hex match in the raw text;
 *      a file left by a build before the database is a sync state, read as in 1);
 *   3. it is not one the caller is using (the copy just written and the in-memory branch cache);
 *   4. it was last written more than BRANCH_KEEP_MS before `now` (a file-clock time: the copy just written).
 * Rule 4 covers a flow that has just fetched a version it is about to read (an adopt, a comparison, an ancestor),
 * and keeps a week of history listenable offline.
 *
 * A restore point is removed only when no sync state lists it in `backups` (nor any other `sync-*` file or row
 * mentions it) and it is more than ORPHAN_BACKUP_MS old. Restore offers only listed points, so an unlisted one is
 * unreachable: it was written before an update, restore or adopt that then failed. The age covers one that is
 * being committed now.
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
  MAX_SCAN_BYTES = 8 * 1024 * 1024;

/** A file another flow removed meanwhile is skipped; any other failure stops the sweep. */
const gone = (e: unknown) => {
  if ((e as {code?: string}).code === 'ENOENT') return null;
  throw e;
};

type References = {versions: Set<string>; backups: Set<string>};

function fromState(body: string, refs: References) {
  const s = JSON.parse(body);
  if (!s || typeof s !== 'object') throw new Error('A sync state is not an object.');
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
  for (const row of (await db.query('SELECT body FROM sync_state')).rows) fromState(String(row[0]), refs);
  await nextTurn();
  for (const row of (await db.query("SELECT body FROM state_files WHERE path LIKE 'app:/data/sync-%'")).rows)
    mentioned(String(row[0]), refs);
  await nextTurn();
  for (const name of names) {
    if (!name.startsWith('sync-') || !name.endsWith('.json') || BRANCH.test(name) || BACKUP.test(name)) continue;
    const path = 'app:/data/' + name,
      stat = await storage.fs.stat(path);
    if (!stat.isFile) continue;
    if (stat.size > MAX_SCAN_BYTES) throw new Error(`${name} is too large to check for sync references.`);
    const text = new TextDecoder().decode(await storage.fs.readFile(path));
    if (STATE.test(name)) fromState(text, refs);
    else mentioned(text, refs);
    await nextTurn();
  }
  return refs;
}

/**
 * Removes branch copies and restore points the rule above allows, given `now` on the file clock and the versions
 * the caller still uses. Returns what it removed.
 */
export async function pruneSyncFiles(storage: Storage, now: number, using: Iterable<string> = []) {
  if (!Number.isFinite(now) || now <= 0) throw new Error('No file clock to judge sync file ages by.');
  const names = await storage.fs.readdir('app:/data'),
    refs = await syncReferences(storage, names);
  for (const v of using) refs.versions.add(v);
  const removed: string[] = [];
  let bytes = 0;
  for (const name of names) {
    const branch = BRANCH.exec(name),
      backup = branch ? null : BACKUP.exec(name);
    if (!branch && !backup) continue;
    if (branch ? refs.versions.has(branch[1]) : refs.backups.has(backup![1])) continue;
    const path = 'app:/data/' + name,
      stat = await storage.fs.lstat(path).catch(gone);
    if (!stat || !stat.isFile || stat.isSymbolicLink || !Number.isFinite(stat.modifiedMs)) continue;
    if (stat.modifiedMs > now - (branch ? BRANCH_KEEP_MS : ORPHAN_BACKUP_MS)) continue;
    if ((await storage.fs.rm(path).then(() => true, gone)) === null) continue;
    removed.push(name);
    bytes += stat.size;
    await nextTurn();
  }
  return {removed, bytes};
}
