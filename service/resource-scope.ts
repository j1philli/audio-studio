/**
 * Resource scope for agent credentials (SEC-7). A credential's verbs (`read`/`propose`/`generate`)
 * say what it may do; an optional resource scope says which shows (and optionally episodes) it may
 * do it to. No scope means every show, which is how every credential behaved before SEC-7.
 *
 * Every id a tool or route names is resolved to its show here, in one place, by reading the tables
 * that own the id: episode → show, context/proposal/version/task/transcription/job/render → episode
 * → show.
 */
import type {Database} from 'bun:sqlite';
import {z} from 'zod';
import {Forbidden, Invalid} from './errors';
import {archiveState, type ArchiveState} from './episode-archive';

/**
 * `shows` are allowed shows. `episodes` narrow their own show: a show that has listed episodes
 * allows only those episodes (and no new ones); other listed shows allow all their episodes,
 * including episodes created later. Each episode records its show when the credential is issued.
 */
export type ResourceScope = {shows: string[]; episodes: {id: string; show: string}[]};
/** The owner-facing form accepted by and returned from the agent connection endpoints. */
export type ResourceScopeView = {shows: string[]; episodes: string[]};

const showId = z.string().min(1).max(128);
/** Owner input: `null`/absent = all shows. */
export const resourceScopeInput = z
  .object({
    shows: z.array(showId).min(1).max(100).describe('Shows this credential may use.'),
    episodes: z
      .array(z.string().uuid())
      .max(500)
      .optional()
      .describe('Optionally narrow listed shows to these episodes.'),
  })
  .strict();
/** The stored form (`agent_connections.resources`, migration v2). */
export const storedResourceScope = z
  .object({shows: z.array(showId), episodes: z.array(z.object({id: z.string(), show: showId}).strict())})
  .strict();

export const viewScope = (scope: ResourceScope): ResourceScopeView => ({
  shows: [...scope.shows],
  episodes: scope.episodes.map(e => e.id),
});
export const allowsShow = (scope: ResourceScope, show: string) => scope.shows.includes(show);
/** True when `show` is listed and has no episode narrowing. */
export const allowsWholeShow = (scope: ResourceScope, show: string) =>
  allowsShow(scope, show) && !scope.episodes.some(e => e.show === show);
export function allowsEpisode(scope: ResourceScope, show: string, episode: string) {
  if (!allowsShow(scope, show)) return false;
  const narrowed = scope.episodes.filter(e => e.show === show);
  return !narrowed.length || narrowed.some(e => e.id === episode);
}
/** The resource scope that applies to a caller: null for the owner and unrestricted credentials. */
export const callerScope = (caller: {
  owner: boolean;
  principal: {resources?: ResourceScope | null} | null;
}): ResourceScope | null => (caller.owner ? null : (caller.principal?.resources ?? null));

/**
 * What one tool call touches, named by a canonical argument. `show` with `whole` requires the show
 * without episode narrowing (creating episodes in it, editing its cast). `newShow` is refused for
 * every resource-scoped credential.
 */
export type ScopeTarget =
  | {show: string; whole?: boolean}
  | {episode: string}
  | {context: string}
  | {proposal: string}
  | {version: string}
  | {task: string}
  | {transcription: string}
  | {job: string}
  | {render: string}
  | {newShow: true};
type Located = {show: string; episode?: string};

export const outOfScope = (message: string, scope: ResourceScope) =>
  new Forbidden(message, {code: 'out_of_scope', details: {scope: viewScope(scope)}});
const kindOf = (target: ScopeTarget) => Object.keys(target).find(k => k !== 'whole')!;
const labels: Record<string, string> = {
  show: 'show',
  episode: 'episode',
  context: 'episode context',
  proposal: 'edit proposal',
  version: 'cloud version',
  task: 'provider task',
  transcription: 'transcription',
  job: 'job',
  render: 'render',
};

/** Read-only id → show lookups over the service database. */
export class ResourceIndex {
  /** Audio hashes already proven in scope, per credential (scopes and versions are immutable). */
  private readonly audioSeen = new Set<string>();
  constructor(private readonly db: Database) {}
  private one<T>(sql: string, ...args: string[]): T | null {
    return this.db.query(sql).get(...args) as T | null;
  }
  showExists(id: string) {
    return !!this.one('SELECT 1 AS x FROM shows WHERE id=?', id);
  }
  episodeShow(id: string) {
    return (
      this.one<{show: string | null}>("SELECT json_extract(data,'$.show.id') AS show FROM episodes WHERE id=?", id)
        ?.show ?? null
    );
  }
  private episodeOf(target: ScopeTarget): string | null {
    if ('episode' in target) return target.episode;
    if ('context' in target)
      return this.one<{e: string}>('SELECT episode AS e FROM agent_contexts WHERE id=?', target.context)?.e ?? null;
    if ('proposal' in target)
      return this.one<{e: string}>('SELECT episode AS e FROM agent_proposals WHERE id=?', target.proposal)?.e ?? null;
    if ('version' in target)
      return this.one<{e: string}>('SELECT episode AS e FROM cloud_versions WHERE id=?', target.version)?.e ?? null;
    if ('task' in target)
      return (
        this.one<{e: string | null}>(
          "SELECT json_extract(payload,'$.source.episode') AS e FROM provider_tasks WHERE id=?",
          target.task,
        )?.e ?? null
      );
    if ('transcription' in target)
      return (
        this.one<{e: string}>('SELECT episode AS e FROM transcription_groups WHERE id=?', target.transcription)?.e ??
        null
      );
    if ('render' in target)
      return this.one<{e: string}>('SELECT episode AS e FROM renders WHERE id=?', target.render)?.e ?? null;
    if ('job' in target)
      return (
        this.one<{e: string}>(
          'SELECT episode AS e FROM episode_takes WHERE job=? UNION ALL SELECT episode FROM episode_lines WHERE job=? LIMIT 1',
          target.job,
          target.job,
        )?.e ?? null
      );
    return null;
  }
  /** DEV-43: the archived episode a target belongs to (with its title), or null. */
  archivedTarget(target: ScopeTarget): {episode: string; title: string; state: ArchiveState} | null {
    if ('newShow' in target || 'show' in target) return null;
    const episode = this.episodeOf(target);
    if (!episode) return null;
    const state = archiveState(this.db, episode);
    if (!state) return null;
    const title =
      this.one<{t: string | null}>("SELECT json_extract(data,'$.title') AS t FROM episodes WHERE id=?", episode)?.t ??
      'This episode';
    return {episode, title, state};
  }
  /** The show (and episode) a target belongs to, or null when it does not exist. */
  locate(target: ScopeTarget): Located | null {
    if ('newShow' in target) return null;
    if ('show' in target) return this.showExists(target.show) ? {show: target.show} : null;
    const episode = this.episodeOf(target);
    if (!episode) return null;
    const show = this.episodeShow(episode);
    return show ? {show, episode} : null;
  }
  /** Throws `out_of_scope` unless `target` exists inside `scope`. Missing ids are refused the same way, so ids from other shows are not revealed. */
  assert(scope: ResourceScope, target: ScopeTarget) {
    if ('newShow' in target)
      throw outOfScope(
        'This agent credential is limited to specific shows, so it cannot create a new show. Update one of your shows by passing showId (see list_shows), or ask the owner for a credential without a show restriction.',
        scope,
      );
    const at = this.locate(target),
      kind = kindOf(target),
      label = labels[kind] ?? kind;
    const allowed =
      at &&
      (at.episode !== undefined
        ? allowsEpisode(scope, at.show, at.episode)
        : 'whole' in target && target.whole
          ? allowsWholeShow(scope, at.show)
          : allowsShow(scope, at.show));
    if (allowed) return;
    if (at && 'whole' in target && target.whole && allowsShow(scope, at.show))
      throw outOfScope(
        'This agent credential is limited to specific episodes of this show, so it cannot create episodes in it or change the show. Ask the owner to grant the whole show.',
        scope,
      );
    throw outOfScope(
      `This ${label} was not found among the shows this agent credential may use. Call list_shows or list_episodes to see what you can work on, or ask the owner to extend the credential.`,
      scope,
    );
  }
  /**
   * Whether a resource-scoped credential may download cloud audio `hash`: audio it uploaded itself,
   * audio in a cloud version of an episode in scope, retained pronunciation evidence of a show in
   * scope, or imported music (the owner's shared, show-independent library).
   */
  allowsAudio(scope: ResourceScope, hash: string, principal: string): boolean {
    const key = principal + ':' + hash;
    if (this.audioSeen.has(key)) return true;
    const ok =
      !!this.one(
        "SELECT 1 AS x FROM settings WHERE key=? AND json_extract(value,'$.principal')=?",
        'sync.audio.claim:' + hash,
        principal,
      ) ||
      (
        this.db.query('SELECT DISTINCT episode FROM cloud_versions WHERE instr(body,?)>0').all(hash) as {
          episode: string;
        }[]
      ).some(r => {
        const show = this.episodeShow(r.episode);
        return !!show && allowsEpisode(scope, show, r.episode);
      }) ||
      (
        this.db
          .query(
            "SELECT json_extract(payload,'$.request.show') AS show FROM pronunciation_audio WHERE json_extract(result,'$.audio.hash')=?",
          )
          .all(hash) as {show: string}[]
      ).some(r => allowsShow(scope, r.show)) ||
      !!this.one("SELECT 1 AS x FROM music_imports WHERE json_extract(result,'$.audio.hash')=?", hash);
    if (ok) {
      if (this.audioSeen.size >= 5000) this.audioSeen.clear();
      this.audioSeen.add(key);
    }
    return ok;
  }
  /** Validates owner input and records each episode's show. */
  normalize(value: z.input<typeof resourceScopeInput>): ResourceScope {
    const v = resourceScopeInput.parse(value),
      shows = [...new Set(v.shows)],
      issues: {path: string; message: string; code: string}[] = [];
    shows.forEach((id, i) => {
      if (!this.showExists(id))
        issues.push({path: `resources.shows.${i}`, message: 'Show not found.', code: 'unknown_show'});
    });
    const episodes: {id: string; show: string}[] = [];
    [...new Set(v.episodes ?? [])].forEach((id, i) => {
      const show = this.episodeShow(id);
      if (!show) issues.push({path: `resources.episodes.${i}`, message: 'Episode not found.', code: 'unknown_episode'});
      else if (!shows.includes(show))
        issues.push({
          path: `resources.episodes.${i}`,
          message: `This episode belongs to show ${show}, which is not in resources.shows.`,
          code: 'episode_outside_shows',
        });
      else episodes.push({id, show});
    });
    if (issues.length)
      throw new Invalid(
        `Invalid resources: ${issues
          .slice(0, 3)
          .map(i => `${i.path}: ${i.message}`)
          .join('; ')}`,
        {code: 'invalid_resources', issues},
      );
    return {shows, episodes};
  }
}
