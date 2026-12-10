/** Local candidate eviction never deletes originals or audio referenced by retained work. */
import type {Storage} from './app.contract.d.ts';
import type {TakeCache, Candidate} from './takes';
import {database} from './db';
import {nextTurn} from './turns';
const candidatePath = /^app:\/data\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.wav$/i;
/** Cleanup reads every saved reference file whole: at most this many, each at most this size. */
export const MAX_REFERENCE_FILES = 2048,
  MAX_REFERENCE_BYTES = 8 * 1024 * 1024;
const metadata = (name: string) =>
  name.endsWith('.json') && name !== 'takes.json' && name !== 'sync-recordings.json' && !name.startsWith('take-asset-');
export function referencedAudio(value: unknown, found = new Set<string>()) {
  const stack: unknown[] = [value];
  let visited = 0;
  while (stack.length) {
    if (++visited > 2000000)
      throw new Error('The reference index exceeds its safe scan bound. No recordings were removed.');
    const node = stack.pop();
    if (typeof node === 'string') {
      if (node.startsWith('app:/data/') && node.endsWith('.wav')) found.add(node);
    } else if (node && typeof node === 'object') {
      for (const [key, v] of Object.entries(node)) {
        if (key.startsWith('app:/data/') && key.endsWith('.wav')) found.add(key);
        stack.push(v);
      }
    }
  }
  return found;
}
export function candidateRetention(
  cache: TakeCache,
  keep: number,
  protectedPaths: Set<string>,
  stats: Map<string, {size: number; modifiedMs: number}>,
  now: number,
) {
  if (!Number.isInteger(keep) || keep < 0 || keep > 5000 || !Number.isFinite(now) || now < 0)
    throw new Error('Choose a retention count from 0 (everything) to 5,000.');
  const eligible = new Map<string, {src: string; bytes: number; id: string}>(),
    protectedCandidates = new Set<string>(),
    hard = new Set(protectedPaths);
  for (const entry of Object.values(cache.entries))
    for (const take of entry.takes ?? [])
      if (take.asset && (take.original === true || take.adopted === true || take.created <= 0))
        hard.add(take.asset.src);
  for (const entry of Object.values(cache.entries)) {
    if (!entry || !Array.isArray(entry.takes))
      throw new Error('The take index is damaged. Restore it before removing downloads.');
    const downloaded = entry.takes.filter(t => t.asset && candidatePath.test(t.asset.src));
    for (const take of downloaded) {
      if (!Number.isFinite(take.created) || typeof take.id !== 'string')
        throw new Error('The take index lacks a trustworthy age or identity. No recordings were removed.');
    }
    const recent = new Set(
      downloaded
        .filter(t => !hard.has(t.asset!.src))
        .sort((a, b) => b.created - a.created)
        .slice(0, keep || downloaded.length)
        .map(t => t.asset!.src),
    );
    for (const take of downloaded) {
      const src = take.asset!.src,
        stat = stats.get(src);
      if (!stat) continue;
      const guarded =
        keep === 0 ||
        recent.has(src) ||
        take.original === true ||
        take.adopted === true ||
        take.created <= 0 ||
        hard.has(src) ||
        !Number.isFinite(stat.modifiedMs) ||
        stat.modifiedMs > now - 86400000;
      if (guarded) protectedCandidates.add(src);
      else eligible.set(src, {src, bytes: stat.size, id: take.id});
    }
  }
  for (const src of protectedCandidates) eligible.delete(src);
  return {
    files: [...eligible.values()],
    bytes: [...eligible.values()].reduce((sum, f) => sum + f.bytes, 0),
    protected: protectedCandidates.size,
  };
}
/**
 * Every recording the app database names (docs/STATE-ARCHITECTURE.md): the open document, notes, sync state and the
 * other state rows. Waveform bins name none and are skipped. Cleanup never removes one of these.
 */
async function databaseReferences(storage: Storage) {
  const db = await database(storage),
    found = new Set<string>();
  for (const [table, where] of [
    ['doc_meta', ''],
    ['doc_states', ''],
    ['doc_pool', " WHERE kind <> 'bins'"],
    ['review_meta', ''],
    ['review_notes', ''],
    ['review_receipts', ''],
    ['sync_state', ''],
    ['state_files', ''],
  ]) {
    for (const row of (await db.query(`SELECT body FROM ${table}${where}`)).rows)
      referencedAudio(JSON.parse(String(row[0])), found);
    await nextTurn();
  }
  return [...found].sort();
}
export async function retentionPlan(
  storage: Storage,
  cache: TakeCache,
  keep: number,
  now: number,
  active: string[] = [],
) {
  const names = (await storage.fs.readdir('app:/data')).filter(metadata).sort();
  if (names.length > MAX_REFERENCE_FILES)
    throw new Error(
      `There are ${names.length} saved reference files, more than the ${MAX_REFERENCE_FILES} cleanup can check. No recordings were removed.`,
    );
  const refs = new Set(active),
    signatures: {path: string; size: number; modifiedMs: number}[] = [];
  // Each file is parsed and dropped before the next, so only the per-file size bounds memory; there is no limit
  // on the total. A turn ends after each file to hold the data module's turn budget.
  for (const name of names) {
    if (name.includes('/') || name.includes('\\')) throw new Error('The data index returned an invalid file name.');
    const path = 'app:/data/' + name,
      stat = await storage.fs.stat(path);
    if (!stat.isFile) throw new Error(`The saved reference ${name} is not a regular file. No recordings were removed.`);
    if (stat.size > MAX_REFERENCE_BYTES)
      throw new Error(
        `The saved reference ${name} is ${(stat.size / 1048576).toFixed(1)} MB, over the ${MAX_REFERENCE_BYTES / 1048576} MB cleanup can check. No recordings were removed.`,
      );
    const body = await storage.fs.readFile(path);
    referencedAudio(JSON.parse(new TextDecoder().decode(body)), refs);
    signatures.push({path, size: stat.size, modifiedMs: stat.modifiedMs});
    await nextTurn();
  }
  const stored = await databaseReferences(storage);
  for (const src of stored) refs.add(src);
  const paths = [
      ...new Set(
        Object.values(cache.entries).flatMap(e =>
          e.takes.filter(t => t.asset && candidatePath.test(t.asset.src)).map(t => t.asset!.src),
        ),
      ),
    ],
    stats = new Map<string, {size: number; modifiedMs: number}>();
  for (let i = 0; i < paths.length; i += 16) {
    for (const result of await Promise.all(
      paths.slice(i, i + 16).map(async src => {
        try {
          const stat = await storage.fs.lstat(src);
          if (stat.isFile && !stat.isSymbolicLink) return {src, stat};
          return null;
        } catch (e) {
          if ((e as {code?: string}).code === 'ENOENT') return null;
          throw e;
        }
      }),
    ))
      if (result) stats.set(result.src, result.stat);
  }
  return {...candidateRetention(cache, keep, refs, stats, now), names, signatures, stored};
}
export async function validateRetentionScan(storage: Storage, plan: Awaited<ReturnType<typeof retentionPlan>>) {
  const names = (await storage.fs.readdir('app:/data')).filter(metadata).sort();
  if (JSON.stringify(names) !== JSON.stringify(plan.names))
    throw new Error('New reference data arrived during cleanup. Nothing else was removed; scan again.');
  for (let i = 0; i < plan.signatures.length; i += 16) {
    const valid = await Promise.all(
      plan.signatures.slice(i, i + 16).map(async expected => {
        const actual = await storage.fs.stat(expected.path);
        return actual.isFile && actual.size === expected.size && actual.modifiedMs === expected.modifiedMs;
      }),
    );
    if (valid.some(v => !v))
      throw new Error('Saved work changed during cleanup. Nothing else was removed; scan again.');
  }
  if (JSON.stringify(await databaseReferences(storage)) !== JSON.stringify(plan.stored))
    throw new Error('Saved work changed during cleanup. Nothing else was removed; scan again.');
}
export function withoutDownloadedAssets(cache: TakeCache, removed: Set<string>): TakeCache {
  return {
    ...cache,
    entries: Object.fromEntries(
      Object.entries(cache.entries).map(([key, entry]) => [
        key,
        // An entry with no removed copy stays the same object, so its source's file is not rewritten.
        !entry.takes.some(t => t.asset && removed.has(t.asset.src))
          ? entry
          : {
              ...entry,
              takes: entry.takes.map(t => {
                if (!t.asset || !removed.has(t.asset.src)) return t;
                const {asset, ...take} = t;
                return take as Candidate;
              }),
            },
      ]),
    ),
  };
}
