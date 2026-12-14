/**
 * Round 6: recently used music. Usage is derived on read from each episode's stored script and structured cues;
 * nothing is stored, so every existing episode is covered and the history can never drift from the scripts.
 * Parsed cues are cached per episode row, keyed by a hash of its script and cues.
 *
 * Track identity: a cue's `<id or title>` resolves as prepare resolves it (the episode's frozen musicRefs once
 * generation started, else the live library: id, catalog id, then a unique case-insensitive title). A cue that
 * does not resolve is kept under its raw name with `resolved: false`.
 *
 * Episodes: only live ones (no episode or show tombstone), in show order (created, then insertion). Re-prepares of
 * the same episode share a version group (see `versionGroup`); a group counts once, as its latest record.
 */
import type {Database} from 'bun:sqlite';
import {MOVE_ACTIONS, parseScript, planCues, resolveMusicReference, type MusicReference} from '../studio/script';

/** Default and maximum of a show's musicReuseWindow (its last N other episodes); 0 turns the warnings off. */
export const MUSIC_REUSE_DEFAULT = 1;
export const MUSIC_REUSE_MAX = 20;
export type MusicRole = 'bed' | 'sting' | 'intro' | 'outro';
/** One music use in a script: a bed start, sting, intro or outro (stops, swells and dips are the same bed). */
export type ScriptMusicUse = {ref: string; role: MusicRole; afterLine: number; cueIndex: number; origin: string};

const VERSION_TAIL =
  /(?:^|[\s\-–—:·,|])(?:\(\s*v(?:ersion)?\s*\.?\s*\d+(?:\.\d+)*\b[^)]*\)|\[\s*v(?:ersion)?\s*\.?\s*\d+(?:\.\d+)*\b[^\]]*\]|v(?:ersion)?\s*\.?\s*\d+(?:\.\d+)*)\s*$/i;
/**
 * The version group of an episode title: trimmed, whitespace collapsed, lower-cased, with trailing version markers
 * removed ("v5", "V12", "version 2", "v4.1", "(v5)", "[v4]", "(v6 Headroom)", optionally after " - ", " — ", ":"
 * or ","). The marker must stand apart from the title ("Rev5" stays), and a title that is only a marker is kept.
 * "Jace 3 v4" and "Jace 3 (v5)" are one group; "Jace 2" and "Jace 3" are not.
 */
export function versionGroup(title: string): string {
  let value = title.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  for (;;) {
    const match = VERSION_TAIL.exec(value);
    if (!match) break;
    const rest = value
      .slice(0, match.index)
      .replace(/[\s\-–—:·,|]+$/, '')
      .trim();
    if (!rest) break;
    value = rest;
  }
  return value;
}

const ROLES: Record<string, MusicRole | undefined> = {bed_start: 'bed', sting: 'sting', intro: 'intro', outro: 'outro'};
/** The music uses of a script and its structured cues, in timeline order (as planCues orders them). */
export function scriptMusicUses(script: string, cues?: unknown[]): ScriptMusicUse[] {
  const plan = planCues(parseScript(script), {cues: cues ?? []}),
    uses: ScriptMusicUse[] = [];
  for (const cue of plan.cues) {
    const role = cue.music && !MOVE_ACTIONS.includes(cue.music.action) ? ROLES[cue.music.action] : undefined;
    if (!cue.music || !role) continue;
    uses.push({ref: cue.music.ref.trim(), role, afterLine: cue.afterLine, cueIndex: uses.length, origin: cue.origin});
  }
  return uses;
}

type Row = {
  id: string;
  show: string;
  showName: string;
  title: string;
  created: number;
  script: string;
  cues: string | null;
  refs: string | null;
};
/** A live episode with its resolved music uses. */
export type EpisodeMusic = {
  id: string;
  showId: string;
  showName: string;
  title: string;
  created: number;
  group: string;
  uses: (ScriptMusicUse & {trackId: string | null; title: string; key: string})[];
};
export type MusicReuseWarning = {
  trackId: string | null;
  title: string;
  resolved: boolean;
  role: MusicRole;
  afterLine: number;
  cueIndex: number;
  origin: string;
  usedIn: {episodeId: string; title: string; created: number; role: MusicRole}[];
  message: string;
};
export type MusicReuse = {
  window: number;
  warnings: MusicReuseWarning[];
  /** The previous episodes checked (each version group's latest record), oldest first. */
  previous: {episodeId: string; title: string; created: number}[];
  /** Set when the guard could not be computed (it never blocks). */
  unavailable?: string;
};
export type MusicUse = {
  showId: string;
  showTitle: string;
  episodeId: string;
  episodeTitle: string;
  created: number;
  role: MusicRole;
  /** A later record of the same episode (a re-prepare with the same title) exists. */
  superseded: boolean;
};
export type MusicUsageItem = {trackId: string | null; title: string; resolved: boolean; uses: MusicUse[]};

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const roleWord = (role: MusicRole) => (role === 'bed' ? 'a bed' : `the ${role}`);

export class MusicUsage {
  /** Parsed uses per episode id, valid while the script-and-cues hash matches. */
  private cache = new Map<string, {hash: string; uses: ScriptMusicUse[]}>();
  constructor(
    private db: Database,
    private references: () => (MusicReference & {hidden?: boolean})[],
    /** The show's live window (musicReuseWindow, else the default). */
    private windowOf: (show: string) => number,
    /** The show's live name, when it still exists. */
    private showName: (show: string) => string | undefined = () => undefined,
  ) {}
  /** Live episodes (no episode or show tombstone), optionally of one show, in show order, with resolved uses. */
  episodes(showId?: string, live: MusicReference[] = this.references()): EpisodeMusic[] {
    const rows = this.db
      .query(
        `SELECT e.id,json_extract(e.data,'$.show.id') AS show,json_extract(e.data,'$.show.name') AS showName,json_extract(e.data,'$.title') AS title,json_extract(e.data,'$.created') AS created,json_extract(e.data,'$.script') AS script,json_extract(e.data,'$.cues') AS cues,json_extract(e.data,'$.musicRefs') AS refs FROM episodes e WHERE NOT EXISTS (SELECT 1 FROM episode_tombstones t WHERE t.episode=e.id) AND NOT EXISTS (SELECT 1 FROM show_tombstones s WHERE s.show=json_extract(e.data,'$.show.id'))${showId === undefined ? '' : " AND json_extract(e.data,'$.show.id')=?"} ORDER BY json_extract(e.data,'$.created'),e.rowid`,
      )
      .all(...(showId === undefined ? [] : [showId])) as Row[];
    const titles = new Map(live.map(r => [r.id, r.title])),
      seen = new Set<string>();
    const out = rows.map(row => {
      seen.add(row.id);
      const refs = row.refs ? (JSON.parse(row.refs) as Record<string, string>) : null,
        library = refs ? Object.entries(refs).map(([ref, id]) => ({id, title: ref})) : live;
      return {
        id: row.id,
        showId: row.show,
        showName: row.showName,
        title: row.title,
        created: row.created,
        group: versionGroup(row.title),
        uses: this.parsed(row).map(use => ({...use, ...resolve(use.ref, library, titles)})),
      };
    });
    if (showId === undefined) for (const id of this.cache.keys()) if (!seen.has(id)) this.cache.delete(id);
    return out;
  }
  private parsed(row: Row): ScriptMusicUse[] {
    const hash = Bun.hash(row.script).toString(36) + ':' + (row.cues ? Bun.hash(row.cues).toString(36) : ''),
      cached = this.cache.get(row.id);
    if (cached?.hash === hash) return cached.uses;
    let uses: ScriptMusicUse[];
    try {
      uses = scriptMusicUses(row.script, row.cues ? JSON.parse(row.cues) : undefined);
    } catch {
      uses = [];
    }
    this.cache.set(row.id, {hash, uses});
    return uses;
  }
  /**
   * Warnings for a script against the show's last N other version groups. An existing episode (`episodeId`) looks
   * back from its own place in show order and skips its own group; a new script looks at every episode, skipping
   * the group of `title` when one is given. Never throws for music it cannot resolve.
   */
  /**
   * Never throws: the guard only ever warns, so a failure to compute it (an unreadable row, a library error)
   * reports `unavailable` instead of failing the prepare, lint or read that asked.
   */
  reuse(input: {showId: string; script?: string; cues?: unknown[]; episodeId?: string; title?: string}): MusicReuse {
    try {
      return this.reuseUnchecked(input);
    } catch (error) {
      return {window: 0, warnings: [], previous: [], unavailable: (error as Error)?.message ?? 'unavailable'};
    }
  }
  private reuseUnchecked(input: {
    showId: string;
    script?: string;
    cues?: unknown[];
    episodeId?: string;
    title?: string;
  }): MusicReuse {
    const window = this.windowOf(input.showId);
    if (window <= 0) return {window: 0, warnings: [], previous: []};
    // The library is read once per call (its rows carry peaks and envelopes).
    const retained = this.references(),
      live = retained.filter(r => !r.hidden),
      all = this.episodes(input.showId, retained),
      self = input.episodeId === undefined ? -1 : all.findIndex(e => e.id === input.episodeId),
      before = self < 0 ? all : all.slice(0, self),
      own = self >= 0 ? all[self] : undefined,
      group = input.title !== undefined ? versionGroup(input.title) : own?.group;
    // Each group's latest record (before the cut), ordered by that record; the last N are the window.
    const latest = new Map<string, EpisodeMusic>();
    for (const e of before) if (e.group !== group) latest.set(e.group, e);
    const previous = [...latest.values()].sort((a, b) => before.indexOf(a) - before.indexOf(b)).slice(-window);
    const titles = new Map(live.map(r => [r.id, r.title])),
      current =
        input.script === undefined && own
          ? own.uses
          : scriptMusicUses(input.script ?? '', input.cues).map(use => ({
              ...use,
              ...resolve(use.ref, live, titles),
            }));
    const index = new Map<string, MusicReuseWarning['usedIn']>();
    for (const e of [...previous].reverse())
      for (const use of e.uses) {
        const list = index.get(use.key) ?? [];
        if (!list.some(u => u.episodeId === e.id && u.role === use.role))
          list.push({episodeId: e.id, title: e.title, created: e.created, role: use.role});
        index.set(use.key, list);
      }
    const warnings = current.flatMap(use => {
      const usedIn = index.get(use.key);
      if (!usedIn) return [];
      const last = usedIn[0];
      return [
        {
          trackId: use.trackId,
          title: use.title,
          resolved: use.trackId !== null,
          role: use.role,
          afterLine: use.afterLine,
          cueIndex: use.cueIndex,
          origin: use.origin,
          usedIn,
          message: `“${use.title}” (${use.role}, ${use.origin}) was used as ${roleWord(last.role)} in “${last.title}” (${day(last.created)}), within this show’s last ${window} ${window === 1 ? 'episode' : 'episodes'}. Consider another track; this never blocks.`,
        },
      ];
    });
    return {
      window,
      warnings,
      previous: previous.map(e => ({episodeId: e.id, title: e.title, created: e.created})),
    };
  }
  /**
   * Each track's uses, oldest first, most recently used track first. `allow` filters episodes (resource scope);
   * `trackId` matches the library id, `query` the title or raw name (case-insensitive).
   */
  history(filter: {
    showId?: string;
    trackId?: string;
    query?: string;
    allow?: (e: {showId: string; id: string}) => boolean;
  }): {items: MusicUsageItem[]; summary: {episodes: number; tracks: number}} {
    const episodes = this.episodes(filter.showId).filter(e => !filter.allow || filter.allow(e)),
      latestOfGroup = new Map<string, string>();
    for (const e of episodes) latestOfGroup.set(e.showId + '\n' + e.group, e.id);
    const items = new Map<string, MusicUsageItem & {last: number}>();
    episodes.forEach((e, order) => {
      const superseded = latestOfGroup.get(e.showId + '\n' + e.group) !== e.id,
        showTitle = this.showName(e.showId) ?? e.showName;
      for (const use of e.uses) {
        const item = items.get(use.key) ?? {
          trackId: use.trackId,
          title: use.title,
          resolved: use.trackId !== null,
          uses: [],
          last: order,
        };
        if (!item.uses.some(u => u.episodeId === e.id && u.role === use.role))
          item.uses.push({
            showId: e.showId,
            showTitle,
            episodeId: e.id,
            episodeTitle: e.title,
            created: e.created,
            role: use.role,
            superseded,
          });
        item.last = order;
        items.set(use.key, item);
      }
    });
    const q = filter.query?.trim().toLocaleLowerCase();
    const list = [...items.values()]
      .filter(i => filter.trackId === undefined || i.trackId === filter.trackId)
      .filter(i => !q || i.title.toLocaleLowerCase().includes(q) || (i.trackId ?? '').toLocaleLowerCase() === q)
      .sort((a, b) => b.last - a.last)
      .map(({last: _last, ...item}) => item);
    return {items: list, summary: {episodes: episodes.length, tracks: items.size}};
  }
}

/** A use's track identity: the library item when the ref resolves, else its raw name. */
function resolve(ref: string, library: MusicReference[], titles: Map<string, string>) {
  const found = resolveMusicReference(ref, library);
  if (typeof found !== 'string')
    return {trackId: found.id, title: titles.get(found.id) ?? found.title, key: 'id:' + found.id};
  return {trackId: null, title: ref, key: 'ref:' + ref.toLocaleLowerCase()};
}
