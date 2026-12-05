/**
 * DEV-43: archived episodes. Archiving is organizational and reversible: the episode leaves the apps' main
 * lists for an Archived list, and the service keeps everything (script, takes, audio, versions, jobs,
 * receipts, renders, activity). It is not a delete: `episode_tombstones` is never touched here.
 *
 * While archived, nothing new may spend or start provider work (`assertMayStart`, checked early and again
 * inside each enqueue transaction), and agents may not change the episode (the MCP registry's `archived`
 * classification). The owner's own edits (device sync, drafts, adopting takes) stay allowed.
 */
import type {Database} from 'bun:sqlite';
import {Conflict, Forbidden, NotFound} from './errors';
import {addEpisodeArchiveTables} from './migrations';

export type ArchiveState = {archivedAt: number; actor: string; label: string};
export type ArchiveActor = {owner: true} | {owner: false; principal: {id: string; label: string}};
export type ArchiveFilter = 'include' | 'exclude' | 'only';
/** Fish job statuses whose unreconciled reservation is held (as store.ts counts them). */
const HELD_JOBS = "'queued','submitting','waiting','downloading','held','needs_review'";
/** Jobs that advance on their own: archiving waits for them. */
const RUNNING_JOBS = ['queued', 'submitting', 'waiting', 'downloading'];
/** Provider tasks that advance on their own. `needs_review` and unsettled `completed` ones wait for the owner. */
const RUNNING_TASKS = ['queued', 'submitting'];

const tableExists = new WeakMap<Database, Map<string, boolean>>();
function hasTable(db: Database, name: string) {
  let known = tableExists.get(db);
  if (!known) tableExists.set(db, (known = new Map()));
  if (known.get(name)) return true;
  const found = !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (found) known.set(name, true);
  return found;
}

export function archiveState(db: Database, episode: string): ArchiveState | null {
  if (!hasTable(db, 'episode_archives')) return null;
  const row = db.query('SELECT archived,actor,label FROM episode_archives WHERE episode=?').get(episode) as {
    archived: number;
    actor: string;
    label: string;
  } | null;
  return row ? {archivedAt: row.archived, actor: row.actor, label: row.label} : null;
}
/** The archive fields every episode read and list carries. */
export function archiveFields(state: ArchiveState | null) {
  return {archived: !!state, archivedAt: state?.archivedAt ?? null, archivedBy: state?.label ?? null};
}

function titleOf(db: Database, episode: string): string | null {
  const row = db.query("SELECT json_extract(data,'$.title') AS title FROM episodes WHERE id=?").get(episode) as {
    title: string | null;
  } | null;
  return row ? (row.title ?? '') : null;
}

/** The refusal for new work on an archived episode: it names the unarchive step. */
export function archivedError(title: string, action: string) {
  return new Conflict(
    `“${title}” is archived, so ${action} is paused. Unarchive it first (in the web console’s Archived list, in an updated app under Library › its show › Archived, or with unarchive_episode), then try again. Nothing was changed, queued or reserved.`,
    {code: 'episode_archived'},
  );
}

/** The refusal an agent gets for changing, or starting work on, an archived episode. */
export function agentArchivedError(title: string, state: ArchiveState) {
  return new Conflict(
    state.actor === 'owner'
      ? `The owner archived “${title}”. Agents can read an archived episode but not change it or start work on it. Ask the owner to unarchive it (in the app: Library › its show › Archived, or in the web console) if it needs more work. Nothing was changed.`
      : `“${title}” was archived by ${state.label}. Agents can read an archived episode but not change it or start work on it. Call unarchive_episode first if it needs more work. Nothing was changed.`,
    {code: 'episode_archived', details: {archivedAt: state.archivedAt, archivedBy: state.label}},
  );
}

/**
 * DEV-43: refuses an agent's write to an archived episode. The registry checks before a tool runs; a tool that
 * awaits (measuring, registering audio) calls this again right before it writes, in the same synchronous turn as
 * the write, so an archive made meanwhile wins.
 */
export function assertAgentMayChange(db: Database, episode: string) {
  const state = archiveState(db, episode);
  if (state) throw agentArchivedError(titleOf(db, episode) ?? 'This episode', state);
}

/**
 * Refuses new paid or provider work on a deleted or archived episode. Call it before any write or network
 * call, and again inside the transaction that reserves or queues (a concurrent archive or delete then wins).
 * An unknown episode passes: the caller's own lookup reports it.
 */
export function assertMayStart(db: Database, episode: string, action: string) {
  if (hasTable(db, 'episode_tombstones') && db.query('SELECT 1 FROM episode_tombstones WHERE episode=?').get(episode))
    throw new NotFound('This episode was deleted. Its receipts and activity are kept for audit.', {
      code: 'episode_deleted',
    });
  if (archiveState(db, episode)) throw archivedError(titleOf(db, episode) ?? 'This episode', action);
}

/**
 * Fish credits still reserved for episode `e.id` (an SQL expression over an `episodes e` row): unreconciled Fish
 * jobs of its lines and takes. Provider tasks reserve micro-dollars, not credits: `HELD_PROVIDER_SQL`.
 */
export const HELD_CREDITS_SQL = `(SELECT COALESCE(SUM(j.reserved),0) FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=e.id AND j.charged IS NULL AND j.status IN (${HELD_JOBS}))`;
/** Micro-dollars still reserved by unsettled provider tasks (OpenAI, xAI) whose source is episode `e.id`. */
export const HELD_PROVIDER_SQL = `(SELECT COALESCE(SUM(p.reserved),0) FROM provider_tasks p WHERE json_extract(p.payload,'$.source.episode')=e.id AND p.charged IS NULL AND p.status NOT IN ('cancelled','rejected'))`;
/** Fish credits still held for this episode's lines and takes (`HELD_CREDITS_SQL`). */
export function heldCredits(db: Database, episode: string): number {
  return (
    (db.query(`SELECT ${HELD_CREDITS_SQL} AS n FROM episodes e WHERE e.id=?`).get(episode) as {n: number} | null)?.n ??
    0
  );
}
/** Micro-dollars still held by this episode's unsettled provider tasks (`HELD_PROVIDER_SQL`). */
export function heldProviderMicroUSD(db: Database, episode: string): number {
  if (!hasTable(db, 'provider_tasks')) return 0;
  return (
    (db.query(`SELECT ${HELD_PROVIDER_SQL} AS n FROM episodes e WHERE e.id=?`).get(episode) as {n: number} | null)?.n ??
    0
  );
}

export type ArchiveResult = {
  episodeId: string;
  archived: boolean;
  archivedAt: number | null;
  archivedBy: string | null;
  /** False when the episode was already in the asked-for state (the call is idempotent). */
  changed: boolean;
  /** Fish credits still reserved by this episode's lines and takes (awaiting review, or held alternate takes). */
  heldCredits: number;
  /** Micro-dollars still reserved by this episode's unsettled provider tasks (OpenAI, xAI). */
  heldProviderMicroUSD: number;
};

export class EpisodeArchives {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    addEpisodeArchiveTables(db);
  }
  state(episode: string) {
    return archiveState(this.db, episode);
  }
  /** A live (not deleted) episode's title; NotFound otherwise. */
  private live(episode: string): string {
    const title = titleOf(this.db, episode);
    if (title === null) throw new NotFound('Episode not found.', {code: 'not_found'});
    if (
      hasTable(this.db, 'episode_tombstones') &&
      this.db.query('SELECT 1 FROM episode_tombstones WHERE episode=?').get(episode)
    )
      throw new NotFound('This episode was deleted. Deleted episodes cannot be archived or unarchived.', {
        code: 'episode_deleted',
      });
    return title;
  }
  private result(episode: string, changed: boolean): ArchiveResult {
    return {
      episodeId: episode,
      ...archiveFields(this.state(episode)),
      changed,
      heldCredits: heldCredits(this.db, episode),
      heldProviderMicroUSD: heldProviderMicroUSD(this.db, episode),
    };
  }
  private log(episode: string, kind: string, actor: ArchiveActor, at: number) {
    const who = actor.owner ? 'owner' : actor.principal.id,
      label = actor.owner ? 'Owner' : actor.principal.label;
    this.db.query('INSERT INTO events(job,action,created) VALUES (?,?,?)').run(episode, kind, at);
    this.db
      .query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)')
      .run(episode, kind, episode, JSON.stringify({by: label, actor: who}), at);
  }
  /**
   * Archives an episode. Refused while lines are queued or generating (wait for them), while a line's current
   * take is held (resume first: archiving would freeze its only exit), and while provider tasks are queued or
   * submitting. Lines awaiting review are allowed: their exits (repair, settle) stay open, and their held
   * credits are reported. So are held alternate takes, which resume never sends (archiving changes nothing
   * about them). Never cancels, releases or deletes anything. The owner archiving an episode an agent archived
   * makes the archive the owner's, so agents can no longer undo it.
   */
  archive(episode: string, actor: ArchiveActor): ArchiveResult {
    return this.db
      .transaction(() => {
        const title = this.live(episode),
          existing = this.state(episode);
        if (existing) {
          if (!actor.owner || existing.actor === 'owner') return this.result(episode, false);
          this.db.query("UPDATE episode_archives SET actor='owner',label='Owner' WHERE episode=?").run(episode);
          this.log(episode, 'episode_archive_claimed', actor, this.now());
          return this.result(episode, true);
        }
        const jobs = this.db
            .query('SELECT j.id,j.status FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=?')
            .all(episode) as {id: string; status: string}[],
          current = new Set(
            (this.db.query('SELECT job FROM episode_lines WHERE episode=?').all(episode) as {job: string}[]).map(
              r => r.job,
            ),
          );
        const running = jobs.filter(j => RUNNING_JOBS.includes(j.status)),
          held = jobs.filter(j => j.status === 'held' && current.has(j.id)),
          tasks = hasTable(this.db, 'provider_tasks')
            ? (
                this.db
                  .query(
                    `SELECT id FROM provider_tasks WHERE json_extract(payload,'$.source.episode')=? AND status IN (${RUNNING_TASKS.map(s => `'${s}'`).join(',')})`,
                  )
                  .all(episode) as {id: string}[]
              ).map(t => t.id)
            : [];
        if (running.length || tasks.length) {
          const n = running.length + tasks.length;
          throw new Conflict(
            `“${title}” has ${n} ${n === 1 ? 'line or task' : 'lines or tasks'} still generating or queued. Wait for ${n === 1 ? 'it' : 'them'} to finish (or cancel queued provider tasks), then archive again. Nothing was changed.`,
            {code: 'episode_busy', details: {jobs: running.map(j => j.id), tasks}},
          );
        }
        if (held.length)
          throw new Conflict(
            `“${title}” has ${held.length} ${held.length === 1 ? 'line' : 'lines'} held with credits reserved. Resume the episode to send ${held.length === 1 ? 'it' : 'them'} (raise the credit cap first if that is why ${held.length === 1 ? 'it is' : 'they are'} held), then archive. Archiving now would leave the reservation stuck. Nothing was changed.`,
            {code: 'episode_held', details: {jobs: held.map(j => j.id), heldCredits: heldCredits(this.db, episode)}},
          );
        const at = this.now(),
          label = actor.owner ? 'Owner' : actor.principal.label;
        this.db
          .query('INSERT INTO episode_archives VALUES (?,?,?,?)')
          .run(episode, at, actor.owner ? 'owner' : actor.principal.id, label);
        this.log(episode, 'episode_archived', actor, at);
        return this.result(episode, true);
      })
      .immediate();
  }
  /** Unarchives an episode. An agent may unarchive only what an agent archived; the owner, anything. */
  unarchive(episode: string, actor: ArchiveActor): ArchiveResult {
    return this.db
      .transaction(() => {
        const title = this.live(episode),
          state = this.state(episode);
        if (!state) return this.result(episode, false);
        if (!actor.owner && state.actor === 'owner')
          throw new Forbidden(
            `The owner archived “${title}”. Ask the owner to unarchive it (in the app: Library › its show › Archived, or in the web console). Agents may unarchive only episodes an agent archived.`,
            {code: 'owner_archived'},
          );
        this.db.query('DELETE FROM episode_archives WHERE episode=?').run(episode);
        this.log(episode, 'episode_unarchived', actor, this.now());
        return this.result(episode, true);
      })
      .immediate();
  }
}
