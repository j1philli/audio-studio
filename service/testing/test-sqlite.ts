/**
 * Exact's `storage.sqlite` for Bun tests, over bun:sqlite with Exact's rules (vendor/exact/docs/reference.md,
 * "storage.sqlite"): integers come back as bigint, `transaction` is one atomic batch with no callback, and BEGIN,
 * COMMIT, ROLLBACK, SAVEPOINT, ATTACH and every PRAGMA but the listed ones are refused. Each fake storage gets its
 * own in-memory database, per path (installed by gate-watchdog.ts as `studioTestSqlite`).
 */
import {Database as BunDatabase} from 'bun:sqlite';

type Value = null | bigint | number | string | Uint8Array;
const ALLOWED_PRAGMAS =
  /^PRAGMA\s+(user_version|application_id|table_info|table_xinfo|index_list|index_info|foreign_key_list|foreign_key_check|integrity_check|quick_check)\b/i;
function refuse(sql: string) {
  const text = sql.trim();
  if (/^(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(text) || /^ATTACH\b/i.test(text))
    throw Object.assign(new Error(`Unavailable: ${text.split(/\s/)[0]} is refused (use transaction)`), {
      code: 'denied',
    });
  if (/^PRAGMA\b/i.test(text) && !ALLOWED_PRAGMAS.test(text))
    throw Object.assign(new Error(`Unavailable: ${text} is refused`), {code: 'denied'});
}
function open(): ReturnType<typeof wrap> {
  const db = new BunDatabase(':memory:', {safeIntegers: true});
  db.exec('PRAGMA foreign_keys = ON');
  return wrap(db);
}
function wrap(db: BunDatabase) {
  const run = (sql: string, params: Value[] = []) => {
    refuse(sql);
    const statement = db.query(sql);
    const changes = statement.run(...(params as never[]));
    return {changes: Number(changes.changes), lastInsertRowid: BigInt(changes.lastInsertRowid)};
  };
  const query = (sql: string, params: Value[] = []) => {
    refuse(sql);
    const statement = db.query(sql);
    return {columns: statement.columnNames, rows: statement.values(...(params as never[])) as Value[][]};
  };
  return {
    execute: async (sql: string, params?: Value[]) => run(sql, params),
    query: async (sql: string, params?: Value[]) => query(sql, params),
    prepare: async (sql: string) => ({
      execute: async (params?: Value[]) => run(sql, params),
      query: async (params?: Value[]) => query(sql, params),
      close: async () => {},
    }),
    transaction: async (commands: {sql: string; params?: Value[]}[]) => {
      for (const c of commands) refuse(c.sql);
      return db.transaction(() => commands.map(c => run(c.sql, c.params)))();
    },
    close: async () => {},
  };
}

const databases = new WeakMap<object, Map<string, ReturnType<typeof wrap>>>();
export function testSqlite(storage: object) {
  return {
    open: async (path: string) => {
      let map = databases.get(storage);
      if (!map) databases.set(storage, (map = new Map()));
      let db = map.get(path);
      if (!db) map.set(path, (db = open()));
      return db;
    },
  };
}
