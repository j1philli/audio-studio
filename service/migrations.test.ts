import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {Store} from './store';
import {TaskJournal} from './providers/journal';
import {
  baselineTables,
  fishBillingTables,
  migrate,
  migrations,
  pairingTables,
  qaTables,
  renderTables,
  editingTables,
  schemaVersion,
  loudnessTables,
  showDeletionTables,
  creditTables,
  agentEditTables,
  pronunciationChoiceTables,
  markerAnchorTables,
  episodeArchiveTables,
  noteReviewTables,
  musicHiddenTables,
  type Migration,
} from './migrations';

/** `store.ts`'s statements before ARCH-4, including the `ALTER TABLE` it ran on every start. */
const legacyStore = [
  'CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,args TEXT NOT NULL,status TEXT NOT NULL,reserved INTEGER NOT NULL,task_id TEXT,result TEXT,error TEXT,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,job TEXT,action TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS provider_jobs(job TEXT PRIMARY KEY,task TEXT UNIQUE NOT NULL)',
];
const legacyAlter = ['retry_count', 'next_attempt', 'poll_started'].map(
  name => `ALTER TABLE jobs ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`,
);

/** Every `CREATE TABLE IF NOT EXISTS name(...)` still executed by a service module, keyed by table. */
function moduleTables() {
  const root = import.meta.dir,
    found = new Map<string, {sql: string; file: string}>();
  for (const file of new Bun.Glob('**/*.ts').scanSync(root)) {
    if (file.endsWith('.test.ts') || file === 'migrations.ts' || file.startsWith('testing/')) continue;
    const text = readFileSync(join(root, file), 'utf8'),
      pattern = /CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(/g;
    for (let m; (m = pattern.exec(text)); ) {
      let depth = 0,
        end = m.index + m[0].length - 1;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth++;
        else if (text[end] === ')' && --depth === 0) break;
      }
      const sql = text.slice(m.index, end + 1),
        previous = found.get(m[1]);
      if (previous && squash(previous.sql) !== squash(sql))
        throw new Error(`${m[1]} is declared differently in ${previous.file} and ${file}.`);
      found.set(m[1], {sql, file: relative(root, join(root, file))});
    }
  }
  return found;
}
const squash = (sql: string) => sql.replace(/\s+/g, '').replace(/IFNOTEXISTS/i, '');
/** Table definitions as SQLite stores them (ALTERed columns appear inline), whitespace-insensitive. */
function schemaOf(db: Database) {
  const rows = db
    .query("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
    .all() as {type: string; name: string; sql: string | null}[];
  return Object.fromEntries(rows.map(r => [`${r.type}:${r.name}`, r.sql ? squash(r.sql) : null]));
}
function dump(db: Database) {
  const tables = (
    db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
      name: string;
    }[]
  ).map(r => r.name);
  return Object.fromEntries(
    tables.map(t => [t, db.query(`SELECT rowid AS _rowid,* FROM "${t}" ORDER BY rowid`).all()]),
  );
}
/** One distinct row per table that satisfies every NOT NULL, UNIQUE and CHECK constraint in the baseline. */
function seed(db: Database, tag: string) {
  const tables = (
    db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name: string}[]
  ).map(r => r.name);
  for (const table of tables) {
    const columns = db.query(`PRAGMA table_info("${table}")`).all() as {name: string; type: string}[];
    const values = columns.map(c =>
      table === 'worker_lease' && c.name === 'slot'
        ? 1
        : c.type === 'INTEGER'
          ? tag.length * 1000 + c.name.length
          : c.type === 'REAL'
            ? 1.5
            : `${tag}:${table}.${c.name}`,
    );
    db.query(
      `INSERT INTO "${table}"(${columns.map(c => `"${c.name}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
    ).run(...values);
  }
}
function legacyDatabase(dir: string, {altered}: {altered: boolean}) {
  const db = new Database(join(dir, 'studio.sqlite'), {create: true});
  db.exec('PRAGMA journal_mode=WAL');
  for (const sql of legacyStore) db.exec(sql);
  if (altered) for (const sql of legacyAlter) db.exec(sql);
  for (const [name, {sql}] of moduleTables()) if (!legacyStore.some(s => s.includes(` ${name}(`))) db.exec(sql);
  return db;
}

test('baseline v1 is exactly the union of module CREATE TABLE statements with the jobs ALTER folded in', () => {
  const modules = moduleTables(),
    baseline = new Map(baselineTables.map(sql => [/EXISTS\s+(\w+)/.exec(sql)![1], sql]));
  expect(baseline.size).toBe(baselineTables.length);
  // A module table missing here needs a new migration, not a silent module-level CREATE.
  for (const [name, {sql, file}] of modules) {
    expect(baseline.has(name), `${name} (${file}) is not in the v1 baseline`).toBe(true);
    expect(squash(baseline.get(name)!), `${name} (${file}) drifted from the baseline`).toBe(squash(sql));
  }
  for (const name of baseline.keys())
    if (!legacyStore.some(s => s.includes(` ${name}(`)))
      expect(modules.has(name), `${name} is in the baseline but no module declares it`).toBe(true);
  // A fresh migrated database has the same tables as today's start-up path produced.
  const legacy = new Database(':memory:'),
    fresh = new Database(':memory:');
  try {
    for (const sql of legacyStore) legacy.exec(sql);
    for (const sql of legacyAlter) legacy.exec(sql);
    for (const [name, {sql}] of modules) if (!legacyStore.some(s => s.includes(` ${name}(`))) legacy.exec(sql);
    expect(migrate(fresh, migrations.slice(0, 1))).toBe(1);
    expect(schemaOf(fresh)).toEqual(schemaOf(legacy));
    for (const table of baseline.keys())
      expect(fresh.query(`PRAGMA table_xinfo("${table}")`).all()).toEqual(
        legacy.query(`PRAGMA table_xinfo("${table}")`).all(),
      );
  } finally {
    legacy.close();
    fresh.close();
  }
});

for (const altered of [true, false])
  test(`an unversioned database (${altered ? 'current' : 'pre-ALTER jobs'}) with data upgrades to v1 losslessly`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'studio-migrate-'));
    try {
      const legacy = legacyDatabase(dir, {altered});
      seed(legacy, 'legacy');
      legacy.query("INSERT INTO settings VALUES ('job.provider-receipt:x','{\"a\":1}')").run();
      expect(schemaVersion(legacy)).toBe(0);
      const before = dump(legacy);
      legacy.close();

      const store = new Store(dir);
      try {
        expect(schemaVersion(store.db)).toBe(migrations.length);
        const after = dump(store.db),
          // v3 adds the (empty) device pairing tables; v4 the per-show Fish limits; v5 the render table;
          // v6 the W11 editing tables; v7 the line-check and audio-audit tables; v8 the loudness table;
          // v9 show tombstones; v10 the quote cache, job holds and Fish limit changes; v11 agent edit states;
          // v12 the pronunciation choice history.
          // v13 marker anchors; v14 archived episodes; v16 the review queue; v17 hidden music tracks.
          added = [
            ...pairingTables,
            ...fishBillingTables,
            ...renderTables,
            ...editingTables,
            ...qaTables,
            ...loudnessTables,
            ...showDeletionTables,
            ...creditTables,
            ...agentEditTables,
            ...pronunciationChoiceTables.filter(sql => sql.startsWith('CREATE TABLE')),
            ...markerAnchorTables,
            ...episodeArchiveTables,
            ...noteReviewTables.filter(sql => sql.startsWith('CREATE TABLE')),
            ...musicHiddenTables,
          ].map(sql => /EXISTS\s+(\w+)/.exec(sql)![1]);
        expect(Object.keys(after)).toEqual([...Object.keys(before), ...added].sort());
        for (const table of added) expect(after[table], table).toEqual([]);
        for (const table of Object.keys(before)) {
          // Older jobs rows gain the folded-in columns at their declared default.
          // v2 adds agent_connections.resources (NULL = every show, the pre-SEC-7 behaviour).
          // v4 adds jobs.quoted/charged as NULL: historical jobs keep counting at their reservation.
          const expected =
            table === 'jobs'
              ? before.jobs.map(r => ({
                  ...(r as object),
                  ...(altered ? {} : {retry_count: 0, next_attempt: 0, poll_started: 0}),
                  quoted: null,
                  charged: null,
                }))
              : table === 'agent_connections'
                ? before[table].map(r => ({...(r as object), resources: null, auto_apply: 1}))
                : table === 'take_adoptions'
                  ? // v15 stamps each older adoption with its episode's audio revision (0 when none).
                    before[table].map(r => ({...(r as object), revision: 0}))
                  : before[table];
          expect(after[table], table).toEqual(expected);
        }
        expect(store.get('job.provider-receipt:x')).toEqual({a: 1});
        const fresh = new Database(':memory:');
        try {
          migrate(fresh);
          expect(schemaOf(store.db)).toEqual(schemaOf(fresh));
        } finally {
          fresh.close();
        }
      } finally {
        store.db.close();
      }

      // Reopening is a no-op: same version, same rows.
      const again = new Store(dir);
      try {
        const rows = dump(again.db);
        expect(schemaVersion(again.db)).toBe(migrations.length);
        expect(rows.settings).toHaveLength(before.settings.length);
        expect(rows.jobs).toHaveLength(1);
      } finally {
        again.db.close();
      }
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

test('the runner is idempotent, atomic, ordered and refuses a newer database', () => {
  const db = new Database(':memory:');
  try {
    const latest = migrations.length;
    expect(migrate(db)).toBe(latest);
    const schema = schemaOf(db);
    expect(migrate(db)).toBe(latest);
    expect(schemaOf(db)).toEqual(schema);
    let ran = 0;
    const extra: Migration[] = [
      ...migrations,
      {
        version: latest + 1,
        description: 'test',
        up: d => {
          ran++;
          d.exec('CREATE TABLE probe(x INTEGER)');
        },
      },
    ];
    expect(migrate(db, extra)).toBe(latest + 1);
    expect(migrate(db, extra)).toBe(latest + 1);
    expect(ran).toBe(1);
    expect(schemaVersion(db)).toBe(latest + 1);
    // A failing step leaves neither its partial DDL nor a version bump behind.
    const failing: Migration[] = [
      ...extra,
      {
        version: latest + 2,
        description: 'fails',
        up: d => {
          d.exec('CREATE TABLE half(x)');
          throw new Error('boom');
        },
      },
    ];
    expect(() => migrate(db, failing)).toThrow('boom');
    expect(schemaVersion(db)).toBe(latest + 1);
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name='half'").get()).toBeNull();
    expect(() => migrate(db)).toThrow('newer than this service');
    expect(schemaVersion(db)).toBe(latest + 1);
    expect(() => migrate(db, [{...migrations[0], version: 2}])).toThrow('out of order');
  } finally {
    db.close();
  }
});

test('connection PRAGMAs come from Store, not from constructing a TaskJournal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-pragmas-'));
  try {
    const store = new Store(dir);
    try {
      expect(store.db.query('PRAGMA busy_timeout').get()).toEqual({timeout: 5000});
      expect(store.db.query('PRAGMA journal_mode').get()).toEqual({journal_mode: 'wal'});
      expect(store.db.query('PRAGMA foreign_keys').get()).toEqual({foreign_keys: 1});
    } finally {
      store.db.close();
    }
    const raw = new Database(':memory:');
    try {
      new TaskJournal(raw);
      expect(raw.query('PRAGMA busy_timeout').get()).toEqual({timeout: 0});
    } finally {
      raw.close();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
