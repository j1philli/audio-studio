// app:/data/studio.db: the app's structured state, one SQLite database so that state which changes together commits
// in one transaction (docs/STATE-ARCHITECTURE.md). Exact's transactions are batches: no statement in one can
// await, so no write holds anything across a fetch or a native call.
import type {Database, SQLCommand, SQLValue, Storage} from './app.contract.d.ts';

export const DB_PATH = 'app:/data/studio.db';

/** Each schema version's statements, applied in order inside one transaction with the version they reach. */
const MIGRATIONS: string[][] = [
  [
    // An episode's notes: one row per note and per receipt, and the rest of its review as one row.
    'CREATE TABLE review_meta(source TEXT PRIMARY KEY, body TEXT NOT NULL)',
    'CREATE TABLE review_notes(source TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(source, id))',
    'CREATE TABLE review_receipts(source TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(source, id))',
    // One-time imports of a legacy file, by name, so an interrupted import runs again and a finished one never.
    'CREATE TABLE imports(name TEXT PRIMARY KEY, done INTEGER NOT NULL)',
  ],
  [
    // The open episode's document (document-store.ts): its header, one row per history state, and its content
    // pools (clips, layouts, asset lists, assets, waveform bins) one row per entry, as document-codec.ts packs them.
    'CREATE TABLE doc_meta(k TEXT PRIMARY KEY, body TEXT NOT NULL)',
    'CREATE TABLE doc_states(seq INTEGER PRIMARY KEY, body TEXT NOT NULL)',
    'CREATE TABLE doc_pool(kind TEXT NOT NULL, ref TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind, ref))',
    // Each episode's sync state with a service (sync-client.ts), keyed as its legacy file was named.
    'CREATE TABLE sync_state(path TEXT PRIMARY KEY, body TEXT NOT NULL)',
  ],
  [
    // The app's other small state (library, listening place, mailboxes, provider caches…), each as the JSON its
    // legacy file held, keyed by that file's path (state-files.ts).
    'CREATE TABLE state_files(path TEXT PRIMARY KEY, body TEXT NOT NULL)',
  ],
];

type TestSqlite = (storage: object) => {open(path: string): Promise<Database>};
/** Bun tests give a fake storage without `sqlite` an in-memory database here (service/testing/gate-watchdog.ts). */
function sqliteFor(storage: Storage) {
  if (storage.sqlite) return storage.sqlite;
  const test = (globalThis as {studioTestSqlite?: TestSqlite}).studioTestSqlite;
  if (test) return test(storage);
  throw new Error('This build has no app database. Update the app.');
}

const opened = new WeakMap<object, Promise<Database>>();
/** The app database, opened and migrated once per storage. */
export function database(storage: Storage): Promise<Database> {
  let db = opened.get(storage);
  if (!db) {
    db = (async () => {
      const handle = await sqliteFor(storage).open(DB_PATH),
        version = Number((await handle.query('PRAGMA user_version')).rows[0]?.[0] ?? 0);
      if (version > MIGRATIONS.length)
        throw new Error('This app database was written by a newer build. Update the app to open it.');
      for (let v = version; v < MIGRATIONS.length; v++)
        await handle.transaction([...MIGRATIONS[v].map(sql => ({sql})), {sql: `PRAGMA user_version = ${v + 1}`}]);
      return handle;
    })();
    opened.set(storage, db);
    void db.catch(() => {
      if (opened.get(storage) === db) opened.delete(storage);
    });
  }
  return db;
}

export const sql = (text: string, ...params: SQLValue[]): SQLCommand => ({sql: text, params});

/** Rows of a query as objects keyed by column. */
export async function rows(db: Database, text: string, ...params: SQLValue[]) {
  const result = await db.query(text, params);
  return result.rows.map(row => Object.fromEntries(result.columns.map((c, i) => [c, row[i]])));
}
