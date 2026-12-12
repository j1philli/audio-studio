/**
 * Taking another branch (a cloud update, an adopted or restored version, a new cloud copy) changes the episode's
 * document, its notes and its sync state together. They commit in one database transaction (applySync), so a sync is
 * either wholly applied or not at all (docs/STATE-ARCHITECTURE.md).
 *
 * Builds before the database wrote a journal file (sync-apply.json) and then three files; one such journal left by
 * an interrupted build is replayed here.
 */
import {z} from 'zod';
import {unpackDocumentForEditingAsync, type PackedDocument} from './document-codec';
import {cloudReview} from './sync-format';
import {withoutHeardBreaks} from './review-audio';
import type {Storage} from './app.contract.d.ts';
import type {Document} from './model';
import type {Review} from './review';
import {gate} from './gates';
import {storeChanged} from './store-events';
import {reviewRows} from './review-store';
import {documentChanges, persistPacked} from './document-store';
import {database, sql} from './db';
import {nextTurn} from './turns';
import {syncRow, type SyncState} from './sync-client';

export type SyncCommit = {
  source: string;
  /** `prepareDocumentSave`'s result for the document being taken. */
  saved: {packed: PackedDocument; document: Document};
  review: Review;
  sync: SyncState;
  /** Navigation can supersede an opening while preparing the transaction, even under the project gate. */
  beforeCommit?: () => void;
};

/**
 * Receipt times a device stored before they were whole milliseconds (a note pulled from another device) fail the
 * cloud schema, and heard records from before a scene break's flag was dropped carry it; both are repaired here
 * instead of refusing every later update.
 */
function repaired(review: Review): Review {
  const copy = JSON.parse(JSON.stringify(review)) as Review;
  withoutHeardBreaks(copy);
  for (const r of copy.receipts ?? []) if (typeof r.created === 'number') r.created = Math.floor(r.created);
  return copy;
}
function check(source: string, document: Document, review: Review, syncSource: string) {
  if (
    !/^episode:[a-f0-9-]{36}$/i.test(source) ||
    document.states.some(s => s.project.src !== source) ||
    syncSource !== source
  )
    throw new Error('This sync belongs to another episode. Your edits are kept.');
  const parsed = cloudReview.parse(review),
    ids = new Set(document.states.map(s => s.id));
  if ([...Object.values(parsed.contexts ?? {}), ...Object.values(parsed.origins ?? {})].some(id => !ids.has(id)))
    throw new Error('A review context is outside its retained history. Your edits are kept.');
}

/** Commits the document, the notes and the sync state of a sync together. Caller holds the episode's gates. */
export async function applySync(storage: Storage, commit: SyncCommit, published: () => void) {
  // Each step reads the whole review or document: on a long episode, one turn each (studio/turns.ts).
  const review = repaired(commit.review);
  await nextTurn();
  check(commit.source, commit.saved.document, review, commit.sync.source);
  await nextTurn();
  const doc = documentChanges(storage, commit.saved.packed),
    db = await database(storage);
  commit.beforeCommit?.();
  await db.transaction([...doc.commands, ...reviewRows(commit.source, review), syncRow(commit.sync)]);
  doc.committed();
  storeChanged(storage, 'review');
  published();
}

// A journal left by a build before the database.
const path = 'app:/data/sync-apply.json',
  intentSchema = z
    .object({
      format: z.literal(1),
      source: z.string().regex(/^episode:[a-f0-9-]{36}$/i),
      project: z.string().max(32 * 1024 * 1024),
      review: z.string().max(32 * 1024 * 1024),
      syncPath: z.string().regex(/^app:\/data\/sync-[a-f0-9]{64}\.json$/),
      sync: z.string().max(32 * 1024 * 1024),
    })
    .strict();
const decode = (v: ArrayBuffer) => new TextDecoder().decode(v);
/** Storages whose journal is known absent: a document read then skips probing for it. */
const clear = new WeakSet<object>();
async function replay(storage: Storage, value: unknown, published: () => void) {
  const intent = intentSchema.parse(value),
    packed = JSON.parse(intent.project) as PackedDocument,
    document = await unpackDocumentForEditingAsync(packed),
    review = repaired(JSON.parse(intent.review).projects?.[intent.source]),
    sync = JSON.parse(intent.sync);
  check(intent.source, document, review, sync.source);
  // Each write covers what it replaces whole, so a replay interrupted and run again lands the same rows.
  await persistPacked(storage, packed);
  storeChanged(storage, 'project');
  await (await database(storage)).transaction([
    ...reviewRows(intent.source, review),
    sql(
      'INSERT INTO sync_state(path, body) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET body = excluded.body',
      intent.syncPath,
      intent.sync,
    ),
  ]);
  storeChanged(storage, 'review');
  published();
  await storage.fs.rm(path);
  clear.add(storage);
}
const recovery = new WeakMap<object, Promise<void>>();
/** Replays a journal an older build left. Call before taking project.lock, and before starting a document read. */
export async function recoverSyncApply(storage: Storage, published: () => void) {
  if (clear.has(storage)) return;
  const existing = recovery.get(storage);
  if (existing) return existing;
  const run = (async () => {
    try {
      await storage.fs.readFile(path);
    } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') throw e;
      clear.add(storage);
      return;
    }
    const lock = await gate(storage, 'app:/data/project.lock', 'recoverSyncApply');
    try {
      const reviewLock = await gate(storage, 'app:/data/review.lock', 'recoverSyncApply');
      try {
        let body;
        try {
          body = await storage.fs.readFile(path);
        } catch (e) {
          if ((e as {code?: string}).code === 'ENOENT') return;
          throw e;
        }
        await replay(storage, JSON.parse(decode(body)), published);
      } finally {
        await reviewLock.unlock();
      }
    } finally {
      await lock.unlock();
    }
  })();
  recovery.set(storage, run);
  try {
    await run;
  } finally {
    if (recovery.get(storage) === run) recovery.delete(storage);
  }
}
