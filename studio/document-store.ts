// The open episode's document in the app database (db.ts), as document-codec.ts packs it: a header row, a row per
// history state, and a row per content-pool entry (clips, layouts, asset lists, assets, waveform bins). A save
// writes only the rows that changed: the codec reuses unchanged pool entries and states as the same objects from one
// save to the next, so an edit to a long episode writes a few rows, not the whole document
// (docs/STATE-ARCHITECTURE.md).
import type {SQLCommand, Storage} from './app.contract.d.ts';
import {database, rows, sql} from './db';
import {packDocument, type PackedDocument} from './document-codec';
import {openDocument} from './model';

/** The document as builds before the database kept it; imported once, then renamed `.migrated`. */
const LEGACY = 'app:/data/project.json';
const POOLS = ['clips', 'layouts', 'assetLists', 'assets', 'bins'] as const;
const reimport = new WeakSet<object>();
/** The packed document as last persisted or loaded, per storage: what the next save is compared with. */
const persisted = new WeakMap<object, PackedDocument>();

const headerOf = (p: PackedDocument) =>
  JSON.stringify({
    version: p.version,
    cursor: p.cursor,
    nextId: p.nextId,
    nextClipId: p.nextClipId,
    undo: p.undo,
    redo: p.redo,
  });

/** The statements that turn `before` (as persisted) into `after`. */
export function documentRows(before: PackedDocument | undefined, after: PackedDocument): SQLCommand[] {
  const commands: SQLCommand[] = [];
  if (!before || headerOf(before) !== headerOf(after))
    commands.push(
      sql(
        "INSERT INTO doc_meta(k, body) VALUES ('document', ?) ON CONFLICT(k) DO UPDATE SET body = excluded.body",
        headerOf(after),
      ),
    );
  after.states.forEach((state, seq) => {
    if (before?.states[seq] !== state)
      commands.push(
        sql(
          'INSERT INTO doc_states(seq, body) VALUES (?, ?) ON CONFLICT(seq) DO UPDATE SET body = excluded.body',
          seq,
          JSON.stringify(state),
        ),
      );
  });
  if (!before || before.states.length > after.states.length)
    commands.push(sql('DELETE FROM doc_states WHERE seq >= ?', after.states.length));
  for (const kind of POOLS) {
    const old = (before?.[kind] ?? {}) as Record<string, unknown>,
      next = after[kind] as Record<string, unknown>;
    for (const ref of Object.keys(next))
      if (old[ref] !== next[ref])
        commands.push(
          sql(
            'INSERT INTO doc_pool(kind, ref, body) VALUES (?, ?, ?) ON CONFLICT(kind, ref) DO UPDATE SET body = excluded.body',
            kind,
            ref,
            JSON.stringify(next[ref]),
          ),
        );
    if (!before) continue;
    for (const ref of Object.keys(old))
      if (!Object.hasOwn(next, ref)) commands.push(sql('DELETE FROM doc_pool WHERE kind = ? AND ref = ?', kind, ref));
  }
  // With nothing persisted to compare, the rows are written whole: clear what an earlier document left.
  if (!before) commands.unshift(sql('DELETE FROM doc_pool'), sql('DELETE FROM doc_states'));
  return commands;
}

async function importLegacy(storage: Storage) {
  const db = await database(storage),
    done = (await rows(db, 'SELECT done FROM imports WHERE name = ?', 'project.json')).length > 0;
  if (done && !reimport.has(storage)) return renameLegacy(storage);
  reimport.delete(storage);
  let text: string;
  try {
    text = new TextDecoder().decode(await storage.fs.readFile(LEGACY));
  } catch (e) {
    if ((e as {code?: string}).code !== 'ENOENT') throw e;
    if (!done) await db.transaction([sql('INSERT OR REPLACE INTO imports(name, done) VALUES (?, 1)', 'project.json')]);
    return;
  }
  const value = JSON.parse(text),
    packed: PackedDocument = value?.version === 4 ? value : packDocument(openDocument(value));
  await db.transaction([
    ...documentRows(undefined, packed),
    sql('INSERT OR REPLACE INTO imports(name, done) VALUES (?, 1)', 'project.json'),
  ]);
  await renameLegacy(storage);
}
async function renameLegacy(storage: Storage) {
  // Kept beside the database as a backup; a host without rename leaves it, and the import marker ignores it.
  if (typeof storage.fs.rename !== 'function') return;
  await storage.fs.rename(LEGACY, LEGACY + '.migrated').catch(() => {});
}

/** The packed document from the database (importing the legacy file on first use), or null when there is none. */
export async function loadPacked(storage: Storage): Promise<PackedDocument | null> {
  await importLegacy(storage);
  const db = await database(storage),
    header = (await rows(db, "SELECT body FROM doc_meta WHERE k = 'document'"))[0];
  if (!header) return null;
  const packed = {...JSON.parse(String(header.body)), states: []} as unknown as PackedDocument;
  for (const kind of POOLS) (packed as Record<string, unknown>)[kind] = {};
  for (const row of await rows(db, 'SELECT body FROM doc_states ORDER BY seq'))
    packed.states.push(JSON.parse(String(row.body)));
  for (const row of await rows(db, 'SELECT kind, ref, body FROM doc_pool'))
    (packed[String(row.kind) as (typeof POOLS)[number]] as Record<string, unknown>)[String(row.ref)] = JSON.parse(
      String(row.body),
    );
  persisted.set(storage, packed);
  return packed;
}

/** Writes the rows that changed since the last save, in one transaction. */
export async function persistPacked(storage: Storage, packed: PackedDocument) {
  const commands = documentRows(persisted.get(storage), packed);
  try {
    if (commands.length) await (await database(storage)).transaction(commands);
  } catch (e) {
    // Whether the rows changed is unknown: compare the next save with nothing, writing it whole.
    persisted.delete(storage);
    throw e;
  }
  persisted.set(storage, packed);
}
/** The rows to write `packed` within a larger transaction; `committed` records it once that transaction lands. */
export function documentChanges(storage: object, packed: PackedDocument) {
  return {commands: documentRows(persisted.get(storage), packed), committed: () => persisted.set(storage, packed)};
}
/** The persisted rows are unknown (a failed transaction): the next save writes the document whole. */
export function forgetPersisted(storage: object) {
  persisted.delete(storage);
}
/** Tests only: the legacy file was written behind the app, so the next load imports it again. */
export function reimportLegacyDocument(storage: object) {
  reimport.add(storage);
  persisted.delete(storage);
}
