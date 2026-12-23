/** Ordered schema migrations tracked by `PRAGMA user_version` (ARCH-4). */
import type {Database} from 'bun:sqlite';

export type Migration = {version: number; description: string; up: (db: Database) => void};

/**
 * The unversioned schema (user_version 0) as of 2026-11-18: the union of every module's
 * `CREATE TABLE IF NOT EXISTS`, with `store.ts`'s `ALTER TABLE jobs` columns folded into `jobs`.
 * Text is copied verbatim from the owning modules so either side may create a table first;
 * `migrations.test.ts` fails if a module's statement drifts from this list.
 * Modules keep their own idempotent statements for now; new tables belong in a new migration.
 */
export const baselineTables: readonly string[] = [
  // store.ts
  'CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,args TEXT NOT NULL,status TEXT NOT NULL,reserved INTEGER NOT NULL,task_id TEXT,result TEXT,error TEXT,created INTEGER NOT NULL,retry_count INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,poll_started INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,job TEXT,action TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS provider_jobs(job TEXT PRIMARY KEY,task TEXT UNIQUE NOT NULL)',
  // providers/journal.ts
  'CREATE TABLE IF NOT EXISTS provider_limits(provider TEXT PRIMARY KEY,cap INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS provider_tasks(id TEXT PRIMARY KEY,provider TEXT NOT NULL,request_key TEXT NOT NULL,payload TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,reserved INTEGER NOT NULL,charged INTEGER,receipt TEXT,result TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,UNIQUE(provider,request_key))',
  'CREATE TABLE IF NOT EXISTS provider_billing(task TEXT PRIMARY KEY,charged INTEGER NOT NULL,reference TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS provider_activity(sequence INTEGER PRIMARY KEY,task TEXT NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL,created INTEGER NOT NULL)',
  // providers/lease.ts
  'CREATE TABLE IF NOT EXISTS worker_lease (slot INTEGER PRIMARY KEY CHECK(slot=1),owner TEXT NOT NULL,generation INTEGER NOT NULL,expires INTEGER NOT NULL)',
  // providers/config.ts
  'CREATE TABLE IF NOT EXISTS provider_configuration_events(sequence INTEGER PRIMARY KEY,provider TEXT NOT NULL,revision INTEGER NOT NULL,cap INTEGER NOT NULL,key_action TEXT NOT NULL,created INTEGER NOT NULL)',
  // production.ts
  'CREATE TABLE IF NOT EXISTS shows(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS episode_lines(episode TEXT NOT NULL,line TEXT NOT NULL,job TEXT NOT NULL UNIQUE,PRIMARY KEY(episode,line))',
  'CREATE TABLE IF NOT EXISTS episode_feedback(episode TEXT NOT NULL,note TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(episode,note))',
  'CREATE TABLE IF NOT EXISTS episode_reviews(episode TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(episode,revision))',
  'CREATE TABLE IF NOT EXISTS episode_feedback_v2(episode TEXT NOT NULL,client TEXT NOT NULL,note TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(episode,client,note))',
  'CREATE TABLE IF NOT EXISTS episode_reviews_v2(episode TEXT NOT NULL,client TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(episode,client,revision))',
  'CREATE TABLE IF NOT EXISTS episode_delivery_receipts(episode TEXT NOT NULL,client TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(episode,client,id))',
  // takes.ts
  'CREATE TABLE IF NOT EXISTS episode_takes(job TEXT PRIMARY KEY,episode TEXT NOT NULL,line TEXT NOT NULL,text TEXT NOT NULL,direction TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS retake_fences(key TEXT PRIMARY KEY,episode TEXT NOT NULL,line TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS retake_controls(job TEXT PRIMARY KEY,settings TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS episode_audio_revisions(episode TEXT PRIMARY KEY,revision INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS take_adoptions(id INTEGER PRIMARY KEY,episode TEXT NOT NULL,line TEXT NOT NULL,previous TEXT NOT NULL,adopted TEXT NOT NULL,created INTEGER NOT NULL)',
  // agents.ts
  'CREATE TABLE IF NOT EXISTS agent_contexts(id TEXT PRIMARY KEY,episode TEXT NOT NULL,client TEXT NOT NULL,request_key TEXT NOT NULL,payload TEXT NOT NULL,identity TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(episode,client,request_key))',
  'CREATE TABLE IF NOT EXISTS agent_proposals(id TEXT PRIMARY KEY,episode TEXT NOT NULL,context TEXT NOT NULL,request_key TEXT NOT NULL,intent TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,decision TEXT,range TEXT NOT NULL,UNIQUE(episode,request_key))',
  'CREATE TABLE IF NOT EXISTS agent_activity(sequence INTEGER PRIMARY KEY,episode TEXT NOT NULL,kind TEXT NOT NULL,target TEXT NOT NULL,data TEXT NOT NULL,created INTEGER NOT NULL)',
  // agent-tokens.ts
  'CREATE TABLE IF NOT EXISTS agent_connections(id TEXT PRIMARY KEY,label TEXT NOT NULL,digest TEXT UNIQUE NOT NULL,scopes TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL)',
  // sync.ts
  'CREATE TABLE IF NOT EXISTS cloud_versions(id TEXT PRIMARY KEY,episode TEXT NOT NULL,device TEXT NOT NULL,base TEXT,parents TEXT NOT NULL,body TEXT NOT NULL,created INTEGER NOT NULL,label TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS cloud_heads(episode TEXT PRIMARY KEY,version TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS cloud_requests(episode TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(episode,device,key))',
  'CREATE TABLE IF NOT EXISTS cloud_retired(episode TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(episode,device,key,kind))',
  'CREATE TABLE IF NOT EXISTS cloud_choices(episode TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(episode,device,key))',
  // sync-audio.ts
  'CREATE TABLE IF NOT EXISTS sync_audio(hash TEXT PRIMARY KEY,bytes INTEGER NOT NULL,duration REAL NOT NULL,ready INTEGER NOT NULL DEFAULT 0,chunks TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 1)',
  'CREATE TABLE IF NOT EXISTS sync_audio_parts(hash TEXT NOT NULL,generation INTEGER NOT NULL,part INTEGER NOT NULL,digest TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(hash,generation,part))',
  // show-resources.ts
  'CREATE TABLE IF NOT EXISTS show_resources(show TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS show_resource_requests(show TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(show,key))',
  // fish-voice.ts
  'CREATE TABLE IF NOT EXISTS fish_voice_tasks(id TEXT PRIMARY KEY,kind TEXT NOT NULL,tool TEXT NOT NULL,key TEXT UNIQUE NOT NULL,payload TEXT NOT NULL,schema TEXT NOT NULL,status TEXT NOT NULL,receipt TEXT,result TEXT,consent TEXT,error TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS fish_voice_references(id TEXT PRIMARY KEY,hash TEXT NOT NULL,url TEXT NOT NULL,duration REAL NOT NULL)',
  'CREATE TABLE IF NOT EXISTS fish_voice_slots(url TEXT PRIMARY KEY,hash TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS fish_voice_completions(sequence INTEGER PRIMARY KEY AUTOINCREMENT,operation TEXT UNIQUE NOT NULL)',
  // music-library.ts
  'CREATE TABLE IF NOT EXISTS music_imports(key TEXT PRIMARY KEY,catalog TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT NOT NULL)',
  // pronunciation-audio.ts
  'CREATE TABLE IF NOT EXISTS pronunciation_audio(key TEXT PRIMARY KEY,payload TEXT NOT NULL,id TEXT NOT NULL,result TEXT)',
  // transcription-groups.ts
  'CREATE TABLE IF NOT EXISTS transcription_groups(id TEXT PRIMARY KEY,episode TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,tasks TEXT NOT NULL,result TEXT,UNIQUE(episode,key))',
  'CREATE TABLE IF NOT EXISTS transcription_retries(group_id TEXT NOT NULL,task TEXT NOT NULL,attempt TEXT NOT NULL,replacement TEXT NOT NULL,PRIMARY KEY(group_id,task,attempt))',
];

/** Columns that `store.ts` used to add to a pre-existing `jobs` table with `ALTER TABLE`. */
const jobColumns = ['retry_count', 'next_attempt', 'poll_started'] as const;

// ---- v2 (SEC-7, agent credential resource scope) ---------------------------------------------
/**
 * Adds `agent_connections.resources`: NULL = every show (all credentials issued before v2), else the
 * JSON `{shows,episodes:[{id,show}]}` from `resource-scope.ts`. Idempotent so that `AgentTokens` can
 * also call it on an unmigrated database (unit tests) without breaking a later `migrate`.
 */
export function addAgentConnectionResources(db: Database) {
  const columns = new Set(
    (db.query('PRAGMA table_info(agent_connections)').all() as {name: string}[]).map(c => c.name),
  );
  if (columns.size && !columns.has('resources')) db.exec('ALTER TABLE agent_connections ADD COLUMN resources TEXT');
}
// ---- end v2 ---------------------------------------------------------------------------------------

// ---- v3 (device pairing, docs/pairing/API.md) -------------------------------------------------
/**
 * Paired owner devices and outstanding pairing codes. Only SHA-256 hex digests are stored: a device
 * token (`dev_…`) in `owner_devices.token_hash`, a normalized code in `pairing_codes.code_hash`.
 * `kind` is `setup` (first device, 24 h) or `once` (owner-created, 10 min). Owned by `pairing.ts`.
 */
export const pairingTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS owner_devices(id TEXT PRIMARY KEY,name TEXT NOT NULL,token_hash TEXT UNIQUE NOT NULL,created_at INTEGER NOT NULL,last_seen_at INTEGER,revoked_at INTEGER)',
  "CREATE TABLE IF NOT EXISTS pairing_codes(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('setup','once')),code_hash TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,used_at INTEGER)",
];
// ---- end v3 ---------------------------------------------------------------------------------------

// ---- v4 (Fish billing accuracy, docs/podbot-feedback-2026-11-19/run-report.md item 1) -----------
/**
 * `jobs.quoted`: Fish's free dry-run quote for the call (NULL = none). `jobs.charged`: the reconciled
 * charge (NULL = not reconciled, so the job counts at `reserved`, as every pre-v4 row does).
 * `show_fish_limits`: the owner's optional per-show Fish credit limit, applied with the global one.
 */
export const fishBillingTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS show_fish_limits(show TEXT PRIMARY KEY,cap INTEGER NOT NULL)',
];
function addFishBilling(db: Database) {
  for (const sql of fishBillingTables) db.exec(sql);
  const columns = new Set((db.query('PRAGMA table_info(jobs)').all() as {name: string}[]).map(c => c.name));
  for (const name of ['quoted', 'charged'])
    if (!columns.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} INTEGER`);
}

// ---- v5 (W5, service-side mix renders) ------------------------------------------------------------
/**
 * One row per rendered file, keyed by the content identity of its mix, format and tags (`key`).
 * `payload` freezes the render plan, audio sources and tags at request time. Owned by `renders.ts`.
 */
export const renderTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS renders(id TEXT PRIMARY KEY,key TEXT UNIQUE NOT NULL,episode TEXT NOT NULL,version TEXT,source TEXT NOT NULL,format TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,principal TEXT,error TEXT,result TEXT,bytes INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,accessed INTEGER NOT NULL)',
];
// ---- end v4 ---------------------------------------------------------------------------------------

// ---- v6 (W11 editing: span retakes, episode deletion, agent review notes) -------------------------
/**
 * - `episode_creators`: the agent principal that prepared an episode (owner-created episodes have no
 *   row); `delete_episode` lets an agent delete only its own. Owned by `production.ts`.
 * - `episode_tombstones`: soft deletes. Every other row of a deleted episode is kept for audit;
 *   `released` lists the never-submitted jobs whose reservations were released. Owned by `production.ts`.
 * - `take_splices`: a span (sentence) retake: Fish generates only `span`, which is spliced into
 *   `base` (the take adopted when requested) at `source_start`; leftover time is silence. Owned by `takes.ts`.
 * - `agent_review_notes`: review notes written by agent connections (`add_review_note`). Owned by
 *   `review-notes.ts`.
 */
export const editingTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS episode_creators(episode TEXT PRIMARY KEY,principal TEXT NOT NULL,label TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS episode_tombstones(episode TEXT PRIMARY KEY,deleted INTEGER NOT NULL,actor TEXT NOT NULL,label TEXT NOT NULL,revision INTEGER NOT NULL,released TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS take_splices(job TEXT PRIMARY KEY,base TEXT NOT NULL,start_char INTEGER NOT NULL,end_char INTEGER NOT NULL,source_start REAL NOT NULL,source_end REAL NOT NULL,span TEXT NOT NULL,timing TEXT NOT NULL,spec TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS agent_review_notes(id TEXT PRIMARY KEY,episode TEXT NOT NULL,version TEXT,principal TEXT,label TEXT NOT NULL,request_key TEXT,payload TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(episode,principal,request_key))',
];

// ---- v7 (W12, line checks and audio audits) -----------------------------------------------------
/**
 * `line_checks`: one local speech-recognizer check per line take (episode, line, job). Owned by
 * `line-checks.ts`. `audio_audits`: one duplicate/click/clipping/silence audit per rendered mix
 * (keyed by the render's content key). Owned by `audio-audit.ts`.
 */
export const qaTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS line_checks(episode TEXT NOT NULL,line TEXT NOT NULL,job TEXT NOT NULL,status TEXT NOT NULL,origin TEXT NOT NULL,recognizer TEXT NOT NULL,result TEXT,error TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,PRIMARY KEY(episode,line,job))',
  'CREATE TABLE IF NOT EXISTS audio_audits(key TEXT PRIMARY KEY,render TEXT NOT NULL,episode TEXT NOT NULL,version TEXT,status TEXT NOT NULL,result TEXT,error TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL)',
];
// ---- end v6 ---------------------------------------------------------------------------------------

// ---- v8 (round 3, music-to-voice level matching) --------------------------------------------------
/**
 * `audio_loudness`: one EBU R128 measurement (integrated LUFS, true peak dBTP, LRA) per measured thing:
 * `job:<id>` (a generated line), `blob:<sha256>` (verified sync audio, music included). Owned by `loudness.ts`.
 */
export const loudnessTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS audio_loudness(key TEXT PRIMARY KEY,integrated REAL,true_peak REAL,lra REAL,measured INTEGER NOT NULL)',
];
// ---- end v8 ---------------------------------------------------------------------------------------

// ---- v9 (show deletion) ----------------------------------------------------------------------------
/**
 * `show_tombstones`: soft-deleted shows. The show row stays (episode snapshots and audits refer to it);
 * the tombstone hides it from lists and refuses new episodes and cast saves. `episodes` lists the
 * episodes the delete tombstoned. Owned by `production.ts`.
 */
export const showDeletionTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS show_tombstones(show TEXT PRIMARY KEY,deleted INTEGER NOT NULL,actor TEXT NOT NULL,label TEXT NOT NULL,revision INTEGER NOT NULL,episodes TEXT NOT NULL)',
];
// ---- end v9 ---------------------------------------------------------------------------------------

// ---- v10 (round 4 credits: quotes, holds and limit changes) --------------------------------------
/**
 * - `fish_quotes`: Fish's free dry-run quotes, keyed by the SHA-256 of the exact (stable JSON) speech
 *   arguments, so `quote_episode` and `generate_episode` reuse a quote instead of asking again.
 * - `job_holds`: why a job was held (`reason` = `credits`), with `data` {quoted, reserved, needed,
 *   available}; read only while the job's status is `held`.
 * - `fish_limit_changes`: each change of the owner's Fish limit (`scope` = `owner`) or a show's own
 *   limit (`scope` = the show id; `cap` NULL = removed), with who changed it.
 * Owned by `credit-plan.ts` (quotes, holds) and `store.ts` (limit changes).
 */
export const creditTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS fish_quotes(key TEXT PRIMARY KEY,quote INTEGER NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS job_holds(job TEXT PRIMARY KEY,reason TEXT NOT NULL,data TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS fish_limit_changes(sequence INTEGER PRIMARY KEY,scope TEXT NOT NULL,cap INTEGER,actor TEXT NOT NULL,label TEXT NOT NULL,created INTEGER NOT NULL)',
];
// ---- end v10 --------------------------------------------------------------------------------------

// ---- v11 (agent edits land like a collaborator's, docs/implementation-reviews/agent-edits) ---------
/**
 * - `cloud_branch_state`: one row per cloud version: who made it (`author_kind` agent | owner | server,
 *   `author_id` the agent connection or sync device, `author_name` the connection label or paired device
 *   name) and, for edits, where it stands (`state` applied | waiting | replaced | reverted | dismissed, NULL
 *   for a version that is neither, e.g. a generation not in use). `applied_as` is the version that carried it
 *   into the head (itself, or a server merge), `previous` the head it replaced, `applies` the change a server
 *   merge applies, `replaced_by`/`reverted_by` what superseded it. Owned by `sync-edits.ts`.
 * - `cloud_actions`: retry-safe owner apply / revert / dismiss, keyed like `cloud_choices`, with the stored reply.
 * - `agent_connections.auto_apply`: "Apply edits automatically" (1 = on, the default for every connection).
 */
export const agentEditTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS cloud_branch_state(version TEXT PRIMARY KEY,episode TEXT NOT NULL,author_kind TEXT NOT NULL,author_id TEXT,author_name TEXT,state TEXT,applied_as TEXT,previous TEXT,applies TEXT,replaced_by TEXT,reverted_by TEXT,updated INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS cloud_actions(episode TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(episode,device,key,kind))',
];
/** Idempotent, so `CloudVersions` can call it on an unmigrated database (unit tests). */
export function addAgentEditTables(db: Database) {
  for (const sql of agentEditTables) db.exec(sql);
  // DEV-44 (v15): on an unmigrated database (unit tests) the live columns come with the table.
  addLiveColumns(db);
}
/** Idempotent, so `AgentTokens` can call it on an unmigrated database (unit tests). */
export function addAgentConnectionAutoApply(db: Database) {
  const columns = new Set(
    (db.query('PRAGMA table_info(agent_connections)').all() as {name: string}[]).map(c => c.name),
  );
  if (columns.size && !columns.has('auto_apply'))
    db.exec('ALTER TABLE agent_connections ADD COLUMN auto_apply INTEGER NOT NULL DEFAULT 1');
}
// ---- end v11 --------------------------------------------------------------------------------------

// ---- v12 (round 6 #2, pronunciation choice history) -------------------------------------------------
/**
 * `show_pronunciation_choices`: one row per change of a show pronunciation pick, written in the same
 * transaction as the memory save (`show-resources.ts`): the entry and term, the new alternative
 * (`alternative`, `rendering`, `notation`; all NULL when the owner cleared the pick), the one it
 * replaced (`previous_*`, NULL for a first pick), who chose (`chosen_by_kind` owner | agent, the agent
 * connection and label), when, and the memory revision the save produced. Kept service-side: the app
 * parses pronunciation entries strictly, so the history never rides on them. `list_stale_pronunciations`
 * reads it to recognize renderings chosen earlier, even after their alternative was removed.
 */
export const pronunciationChoiceTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS show_pronunciation_choices(sequence INTEGER PRIMARY KEY,show TEXT NOT NULL,entry TEXT NOT NULL,term TEXT NOT NULL,alternative TEXT,rendering TEXT,notation TEXT,previous_alternative TEXT,previous_rendering TEXT,chosen_by_kind TEXT,chosen_by_connection TEXT,chosen_by_label TEXT,created INTEGER NOT NULL,memory_revision INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS show_pronunciation_choices_show ON show_pronunciation_choices(show,entry,sequence)',
];
/** Idempotent, so `ShowResources` can call it on an unmigrated database (unit tests). */
export function addPronunciationChoiceTables(db: Database) {
  for (const sql of pronunciationChoiceTables) db.exec(sql);
}
// ---- end v12 --------------------------------------------------------------------------------------
// ---- v13 (round 6 #5, markers anchored to lines) ---------------------------------------------------
/**
 * `sync_marker_anchors`: the line each ad break, chapter or gap of an episode is held to (`clip`, `edge`
 * start|end, `offset` seconds), keyed by episode and marker id, with the time it resolved to (`at`) on the
 * head it was last checked against (`version`). Service-side only: project documents never carry anchors,
 * because app builds reject unknown marker keys. Owned by `marker-anchors.ts`.
 */
export const markerAnchorTables: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS sync_marker_anchors(episode TEXT NOT NULL,marker TEXT NOT NULL,clip TEXT NOT NULL,edge TEXT NOT NULL,offset REAL NOT NULL,at REAL NOT NULL,version TEXT,updated INTEGER NOT NULL,PRIMARY KEY(episode,marker))',
];
/** Idempotent, so `MarkerAnchors` can call it on an unmigrated database (unit tests). */
export function addMarkerAnchorTables(db: Database) {
  for (const sql of markerAnchorTables) db.exec(sql);
}
// ---- end v13 --------------------------------------------------------------------------------------

// ---- v14 -------------------------------------------------------------------------------------------
/**
 * DEV-43 archived episodes (episode-archive.ts): one row per archived episode (`archived` = when, `actor`
 * owner or an agent connection id, `label` its name). Unarchiving removes the row; events and
 * agent_activity keep both changes. Never a tombstone: archived episodes stay listed and readable.
 */
export const episodeArchiveTables = [
  'CREATE TABLE IF NOT EXISTS episode_archives(episode TEXT PRIMARY KEY,archived INTEGER NOT NULL,actor TEXT NOT NULL,label TEXT NOT NULL)',
];
/** Idempotent, so `EpisodeArchives` can call it on an unmigrated database (unit tests). */
export function addEpisodeArchiveTables(db: Database) {
  for (const sql of episodeArchiveTables) db.exec(sql);
}
// ---- end v14 --------------------------------------------------------------------------------------

// ---- v15 (DEV-44 one live episode, docs/podbot-feedback-2026-11-19/dev-44/PLAN.md) --------------------
/**
 * - `cloud_branch_state.live_*`: each time a version becomes the episode's live version (live never jumps back
 *   to an older id, so that happens once per version): when (`live_at`), the live version it replaced
 *   (`live_previous`), how (`live_kind` edit | merge | adopt | generation | restore | revert | markers | legacy)
 *   and what an arriving edit overwrote (`overwrote`, JSON [{clip, group}]). Versions that were live before v15
 *   have none; their history is derived from ancestry. `retained`: 1 for a source archive a device pinned with
 *   `/retain` (a transcription's recording), never an edit: kept out of History.
 * - `take_adoptions.revision`: the take counter after each adoption, so an installed app's `/adopt` is refused
 *   only when that line changed since it read the counter. Rows from before v15 get the episode's counter at the
 *   upgrade (conservative: an app that read an older counter is asked to refresh).
 * Additive and re-runnable (a rollback to 14 lowers `user_version` but keeps the columns): every ALTER checks
 * first, and the backfill only fills NULLs.
 */
export function addLiveColumns(db: Database) {
  const columns = (table: string) =>
    new Set((db.query(`PRAGMA table_info(${table})`).all() as {name: string}[]).map(c => c.name));
  const branch = columns('cloud_branch_state');
  if (branch.size)
    for (const [name, type] of [
      ['live_at', 'INTEGER'],
      ['live_previous', 'TEXT'],
      ['live_kind', 'TEXT'],
      ['overwrote', 'TEXT'],
      ['retained', 'INTEGER'],
    ])
      if (!branch.has(name)) db.exec(`ALTER TABLE cloud_branch_state ADD COLUMN ${name} ${type}`);
  const adoptions = columns('take_adoptions');
  if (adoptions.size && !adoptions.has('revision')) db.exec('ALTER TABLE take_adoptions ADD COLUMN revision INTEGER');
}
function backfillAdoptionRevisions(db: Database) {
  if (!(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='take_adoptions'").get() as unknown)) return;
  db.exec(
    'UPDATE take_adoptions SET revision=COALESCE((SELECT revision FROM episode_audio_revisions r WHERE r.episode=take_adoptions.episode),0) WHERE revision IS NULL',
  );
}
// ---- end v15 --------------------------------------------------------------------------------------

// ---- v16 (review queue, docs/podbot-feedback-2026-11-19/review-queue/PLAN.md) ----------------------------
/**
 * The review state of the owner's notes, beside the notes (never on them: notes travel in strict schemas). Owned by
 * `note-reviews.ts`.
 * - `note_reviews`: each reviewed note's current state (addressed | fixed | reopened; no row, or an
 *   open row a link made, is open) and `rev`.
 * - `note_review_events`: every change, oldest first; an episode's `reviewSeq` is its largest `seq`.
 * - `note_review_links`: the takes (job ids) and edits (cloud versions) linked to a note.
 * - `note_review_requests`: one reply per (episode, actor, requestKey), so every write is idempotent.
 * Additive: 0.19.1 never reads them. A rollback to schema 15 lowers `user_version`; the tables stay and v16 re-runs
 * as a no-op.
 */
export const noteReviewTables = [
  'CREATE TABLE IF NOT EXISTS note_reviews(episode TEXT NOT NULL,entity TEXT NOT NULL,state TEXT NOT NULL,rev INTEGER NOT NULL,summary TEXT NOT NULL,reply TEXT NOT NULL,updated INTEGER NOT NULL,by_kind TEXT NOT NULL,by_id TEXT NOT NULL,by_label TEXT NOT NULL,PRIMARY KEY(episode,entity))',
  'CREATE TABLE IF NOT EXISTS note_review_events(seq INTEGER PRIMARY KEY,episode TEXT NOT NULL,entity TEXT NOT NULL,rev INTEGER NOT NULL,action TEXT NOT NULL,state TEXT NOT NULL,by_kind TEXT NOT NULL,by_id TEXT NOT NULL,by_label TEXT NOT NULL,detail TEXT NOT NULL,created INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS note_review_events_episode ON note_review_events(episode,seq)',
  'CREATE TABLE IF NOT EXISTS note_review_links(episode TEXT NOT NULL,entity TEXT NOT NULL,kind TEXT NOT NULL,target TEXT NOT NULL,line TEXT NOT NULL,by_label TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(episode,entity,kind,target))',
  'CREATE TABLE IF NOT EXISTS note_review_requests(episode TEXT NOT NULL,actor TEXT NOT NULL,key TEXT NOT NULL,request TEXT NOT NULL,result TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(episode,actor,key))',
];
/** Idempotent, so `NoteReviews` can call it on an unmigrated database (unit tests). */
export function addNoteReviewTables(db: Database) {
  for (const sql of noteReviewTables) db.exec(sql);
}
// ---- end v16 --------------------------------------------------------------------------------------

// ---- v17: hidden music library tracks (music-library.ts) ----------------------------------------
/**
 * A soft hide: the track stays retained (existing versions keep playing and rendering it) but leaves the
 * library list, owner search and new cues. Additive: 0.20.x never reads the table, and unhiding deletes the row.
 */
export const musicHiddenTables = [
  'CREATE TABLE IF NOT EXISTS music_hidden(track TEXT PRIMARY KEY,hidden_at INTEGER NOT NULL,by_kind TEXT NOT NULL,by_id TEXT NOT NULL,by_label TEXT NOT NULL,reason TEXT NOT NULL)',
];
/** Idempotent, so `MusicLibrary` can call it on an unmigrated database (unit tests). */
export function addMusicHiddenTables(db: Database) {
  for (const sql of musicHiddenTables) db.exec(sql);
}
// ---- end v17 --------------------------------------------------------------------------------------

// ---- v18: indexes for the reads the apps repeat ----------------------------------------------------
/**
 * Every episode read looks its lines' takes up by (episode, line), sync reads walk one episode's versions, and the
 * library totals each archived episode's held credits. Without these each one scanned a whole table (every episode's rows;
 * `cloud_versions` also stores multi-megabyte bodies, so its graph reads from a covering index). Only indexes: an
 * older build ignores them, and re-running after a rollback to 17 is a no-op.
 */
const readIndexes: readonly {table: string; sql: string}[] = [
  {
    table: 'episode_takes',
    sql: 'CREATE INDEX IF NOT EXISTS episode_takes_line ON episode_takes(episode,line,created)',
  },
  {
    table: 'cloud_versions',
    sql: 'CREATE INDEX IF NOT EXISTS cloud_versions_graph ON cloud_versions(episode,id,parents)',
  },
  {
    table: 'cloud_branch_state',
    sql: 'CREATE INDEX IF NOT EXISTS cloud_branch_state_episode ON cloud_branch_state(episode,state)',
  },
  {
    table: 'note_review_events',
    sql: 'CREATE INDEX IF NOT EXISTS note_review_events_entity ON note_review_events(episode,entity,seq)',
  },
];
export function addReadIndexes(db: Database) {
  for (const {table, sql} of readIndexes)
    if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) db.exec(sql);
}
// ---- end v18 --------------------------------------------------------------------------------------

export const migrations: readonly Migration[] = [
  {
    version: 1,
    description: 'Baseline: union of the unversioned module schemas.',
    up(db) {
      for (const sql of baselineTables) db.exec(sql);
      const columns = new Set((db.query('PRAGMA table_info(jobs)').all() as {name: string}[]).map(c => c.name));
      for (const name of jobColumns)
        if (!columns.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
    },
  },
  // v2: SEC-7 agent credential resource scope (see addAgentConnectionResources above).
  {
    version: 2,
    description: 'Agent connection resource scope (agent_connections.resources).',
    up: addAgentConnectionResources,
  },
  // v3: device pairing (see pairingTables above).
  {
    version: 3,
    description: 'Device pairing (owner_devices, pairing_codes).',
    up(db) {
      for (const sql of pairingTables) db.exec(sql);
    },
  },
  // v4: Fish billing accuracy (see fishBillingTables above).
  {
    version: 4,
    description: 'Fish dry-run quotes, reconciled charges and per-show Fish limits.',
    up: addFishBilling,
  },
  // v5: service-side mix renders (see renderTables above).
  {
    version: 5,
    description: 'Service-side mix renders (renders).',
    up(db) {
      for (const sql of renderTables) db.exec(sql);
    },
  },
  // v6: W11 editing (see editingTables above).
  {
    version: 6,
    description: 'Span retakes, episode creators and tombstones, agent review notes.',
    up(db) {
      for (const sql of editingTables) db.exec(sql);
    },
  },
  // v7: W12 line checks and audio audits (see qaTables above).
  {
    version: 7,
    description: 'Local line checks (line_checks) and mix audio audits (audio_audits).',
    up(db) {
      for (const sql of qaTables) db.exec(sql);
    },
  },
  // v8: round 3 loudness measurements (see loudnessTables above).
  {
    version: 8,
    description: 'Loudness measurements for music-to-voice level matching (audio_loudness).',
    up(db) {
      for (const sql of loudnessTables) db.exec(sql);
    },
  },
  // v9: show deletion (see showDeletionTables above).
  {
    version: 9,
    description: 'Show soft deletes (show_tombstones).',
    up(db) {
      for (const sql of showDeletionTables) db.exec(sql);
    },
  },
  // v10: round 4 credits (see creditTables above).
  {
    version: 10,
    description: 'Fish quote cache (fish_quotes), job hold reasons (job_holds) and limit changes (fish_limit_changes).',
    up(db) {
      for (const sql of creditTables) db.exec(sql);
    },
  },
  // v11: agent edits (see agentEditTables above).
  {
    version: 11,
    description: 'Cloud version authors and edit states (cloud_branch_state, cloud_actions), agent auto-apply.',
    up(db) {
      addAgentEditTables(db);
      addAgentConnectionAutoApply(db);
    },
  },
  // v12: round 6 pronunciation choice history (see pronunciationChoiceTables above).
  {
    version: 12,
    description: 'Show pronunciation choice history (show_pronunciation_choices).',
    up: addPronunciationChoiceTables,
  },
  // v13: round 6 #5 marker anchors (see markerAnchorTables above).
  {
    version: 13,
    description: 'Ad breaks and chapters anchored to lines (sync_marker_anchors).',
    up: addMarkerAnchorTables,
  },
  // v14: DEV-43 archived episodes (see episode-archive.ts). Additive: an older build ignores the table.
  {
    version: 14,
    description: 'Archived episodes (episode_archives).',
    up: addEpisodeArchiveTables,
  },
  // v15: DEV-44 one live episode (see addLiveColumns above). Additive and re-runnable after a rollback to 14.
  {
    version: 15,
    description: 'Live history columns (cloud_branch_state.live_*, overwrote) and per-line adoption revisions.',
    up(db) {
      addAgentEditTables(db);
      addLiveColumns(db);
      backfillAdoptionRevisions(db);
    },
  },
  // v16: the review queue (see noteReviewTables above). Additive: 0.19.1 never reads the tables.
  {
    version: 16,
    description: 'Review queue: note review states, events, links and request replies (note_reviews…).',
    up: addNoteReviewTables,
  },
  // v17: hidden music library tracks (see musicHiddenTables above). Additive and re-runnable after a rollback to 16.
  {
    version: 17,
    description: 'Hidden music library tracks (music_hidden).',
    up: addMusicHiddenTables,
  },
  // v18: indexes only (see readIndexes above). Re-runnable after a rollback to 17.
  {
    version: 18,
    description: 'Indexes for episode takes, version graphs, branch states and note events.',
    up: addReadIndexes,
  },
];

export const schemaVersion = (db: Database) =>
  (db.query('PRAGMA user_version').get() as {user_version: number}).user_version;

/**
 * Applies every migration newer than `user_version` in one immediate transaction and returns the
 * resulting version. Running it again is a no-op. A database from a newer service is refused untouched.
 */
export function migrate(db: Database, list: readonly Migration[] = migrations): number {
  list.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`Migration ${i + 1} is missing or out of order.`);
  });
  const latest = list.length;
  return db
    .transaction(() => {
      const current = schemaVersion(db);
      if (current > latest)
        throw new Error(
          `This database uses schema v${current}, newer than this service supports (v${latest}). Upgrade the service.`,
        );
      for (const m of list.slice(current)) {
        m.up(db);
        db.exec(`PRAGMA user_version=${m.version}`);
      }
      return latest;
    })
    .immediate();
}
