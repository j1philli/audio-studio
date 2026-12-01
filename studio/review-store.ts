// Review notes in the app database (db.ts): a row per note and per receipt, and the rest of an episode's review
// (directions, mutes, contexts, the pending package) as one row. A change writes only the rows that changed, so a
// comment edit on a long episode is one row, not a rewrite of every episode's notes (docs/STATE-ARCHITECTURE.md).
//
// Changes are found by identity: reviews are never changed in place, so a note or receipt object that is the same
// object as before is unchanged. Tests freeze what is loaded, so an in-place change fails there.
import type {SQLCommand, Storage} from './app.contract.d.ts';
import {database, rows, sql} from './db';
import {emptyReview, type Marker, type Receipt, type Review} from './review';
import {withoutHeardBreaks} from './review-audio';

export type ReviewFile = {projects: Record<string, Review>};
/** Notes as builds before the database kept them; imported once, then renamed `.migrated`. */
const LEGACY = 'app:/data/review.json';
const reimport = new WeakSet<object>();
const testing = () => !!(globalThis as {studioTestSqlite?: unknown}).studioTestSqlite;

const metaOf = (review: Review) => {
  const {markers: _markers, receipts: _receipts, ...rest} = review;
  return JSON.stringify(rest);
};
const upsertMeta = (source: string, review: Review) =>
  sql(
    'INSERT INTO review_meta(source, body) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET body = excluded.body',
    source,
    metaOf(review),
  );
const upsertRow = (table: 'review_notes' | 'review_receipts', source: string, id: string, seq: number, body: unknown) =>
  sql(
    `INSERT INTO ${table}(source, id, seq, body) VALUES (?, ?, ?, ?) ON CONFLICT(source, id) DO UPDATE SET seq = excluded.seq, body = excluded.body`,
    source,
    id,
    seq,
    JSON.stringify(body),
  );
function allRows(source: string, review: Review): SQLCommand[] {
  return [
    upsertMeta(source, review),
    ...review.markers.map((m, i) => upsertRow('review_notes', source, m.id, i, m)),
    ...(review.receipts ?? []).map((r, i) => upsertRow('review_receipts', source, r.id, i, r)),
  ];
}
const clearSource = (source: string) => [
  sql('DELETE FROM review_notes WHERE source = ?', source),
  sql('DELETE FROM review_receipts WHERE source = ?', source),
  sql('DELETE FROM review_meta WHERE source = ?', source),
];
function unique(source: string, review: Review) {
  for (const [kind, list] of [
    ['note', review.markers],
    ['receipt', review.receipts ?? []],
  ] as const)
    if (new Set(list.map(x => x.id)).size !== list.length)
      throw new Error(`Two ${kind}s of ${source} share an id. The notes were left as they are.`);
}

async function importLegacy(storage: Storage, currentSource: () => Promise<string>) {
  const db = await database(storage),
    done = (await rows(db, 'SELECT done FROM imports WHERE name = ?', 'review.json')).length > 0;
  if (done && !reimport.has(storage)) return renameLegacy(storage);
  reimport.delete(storage);
  let text: string;
  try {
    text = new TextDecoder().decode(await storage.fs.readFile(LEGACY));
  } catch (e) {
    if ((e as {code?: string}).code !== 'ENOENT') throw e;
    if (!done) await db.transaction([sql('INSERT OR REPLACE INTO imports(name, done) VALUES (?, 1)', 'review.json')]);
    return;
  }
  const value = JSON.parse(text),
    file: ReviewFile = value.projects ? value : {projects: {[await currentSource()]: value}},
    commands = [sql('DELETE FROM review_notes'), sql('DELETE FROM review_receipts'), sql('DELETE FROM review_meta')];
  for (const [source, stored] of Object.entries(file.projects)) {
    const review = {...emptyReview(), ...stored};
    unique(source, review);
    commands.push(...allRows(source, review));
  }
  commands.push(sql('INSERT OR REPLACE INTO imports(name, done) VALUES (?, 1)', 'review.json'));
  await db.transaction(commands);
  await renameLegacy(storage);
}
async function renameLegacy(storage: Storage) {
  // Kept beside the database as a backup; a host without rename leaves it, and the import marker ignores it.
  if (typeof storage.fs.rename !== 'function') return;
  await storage.fs.rename(LEGACY, LEGACY + '.migrated').catch(() => {});
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) freeze(v);
  }
  return value;
}

/** Every episode's notes, from the database (importing the legacy file on first use). */
export async function loadReviews(storage: Storage, currentSource: () => Promise<string>): Promise<ReviewFile> {
  await importLegacy(storage, currentSource);
  const db = await database(storage),
    projects: Record<string, Review> = {};
  for (const row of await rows(db, 'SELECT source, body FROM review_meta'))
    projects[String(row.source)] = {...emptyReview(), ...JSON.parse(String(row.body)), markers: [], receipts: []};
  for (const row of await rows(db, 'SELECT source, body FROM review_notes ORDER BY source, seq'))
    projects[String(row.source)]?.markers.push(JSON.parse(String(row.body)) as Marker);
  for (const row of await rows(db, 'SELECT source, body FROM review_receipts ORDER BY source, seq'))
    projects[String(row.source)]?.receipts?.push(JSON.parse(String(row.body)) as Receipt);
  for (const review of Object.values(projects)) withoutHeardBreaks(review);
  return testing() ? freeze({projects}) : {projects};
}

/** Writes the rows of `after` that differ from `before`, the episode's review as last persisted, in one transaction. */
export async function persistReview(storage: Storage, source: string, before: Review | undefined, after: Review) {
  unique(source, after);
  const commands: SQLCommand[] = [];
  if (!before || metaOf(before) !== metaOf(after)) commands.push(upsertMeta(source, after));
  const diff = (table: 'review_notes' | 'review_receipts', old: {id: string}[], next: {id: string}[]) => {
    const previous = new Map(old.map((x, i) => [x.id, {x, i}]));
    next.forEach((x, i) => {
      const p = previous.get(x.id);
      if (!p || p.x !== x || p.i !== i) commands.push(upsertRow(table, source, x.id, i, x));
      previous.delete(x.id);
    });
    for (const id of previous.keys())
      commands.push(sql(`DELETE FROM ${table} WHERE source = ? AND id = ?`, source, id));
  };
  diff('review_notes', before?.markers ?? [], after.markers);
  diff('review_receipts', before?.receipts ?? [], after.receipts ?? []);
  if (commands.length) await (await database(storage)).transaction(commands);
  if (testing()) freeze(after);
}

/** The statements that replace an episode's review whole (a sync commit takes another device's notes). */
export function reviewRows(source: string, review: Review): SQLCommand[] {
  const full = {...emptyReview(), ...review};
  unique(source, full);
  return [...clearSource(source), ...allRows(source, full)];
}
export async function replaceReview(storage: Storage, source: string, review: Review) {
  await (await database(storage)).transaction(reviewRows(source, review));
}

/** Tests only: the legacy file was written behind the app, so the next load imports it again. */
export function reimportLegacy(storage: object) {
  reimport.add(storage);
}
