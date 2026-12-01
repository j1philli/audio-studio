/**
 * Round 6 #5 phase 2: ad breaks, chapters and gaps held to their lines (studio/markers.ts `MarkerAnchor`).
 *
 * A project stores each marker's time (`at`) and nothing else, because app builds read marker records
 * strictly. The anchors live here, one row per episode and marker id, and the service recomputes `at` from
 * them (`settle`) on every version it makes or takes: an applied edit, a server merge or revert, a rebase, a
 * device publication. So the stored time is always current, and an app that knows nothing of anchors reads
 * correct times.
 *
 * Which markers an edit moved on purpose: a marker whose time differs from the edit's base was placed by that
 * edit (a marker operation, a revert, a device's own layout) and keeps it; every other anchored marker follows
 * its line. Rows follow the head (`track`): a head marker that its anchor no longer explains was moved on purpose
 * and is anchored again where it now is; one whose line is gone keeps its row and last time (`unresolved`).
 */
import type {Database} from 'bun:sqlite';
import {anchorFor, resolveMarkers, type MarkerAnchor} from '../studio/markers';
import {currentProject, openDocument, type Project} from '../studio/model';
import {addMarkerAnchorTables} from './migrations';
import type {CloudVersions} from './sync';

const EPSILON = 1e-3;
export type AnchorRow = MarkerAnchor & {at: number; version: string | null};
type Stored = {marker: string; clip: string; edge: 'start' | 'end'; offset: number; at: number; version: string | null};

export class MarkerAnchors {
  constructor(
    private readonly db: Database,
    private readonly versions: CloudVersions,
    private readonly now: () => number = Date.now,
  ) {
    addMarkerAnchorTables(db);
  }
  private project(version: string) {
    return currentProject(openDocument(this.versions.get(version).snapshot.document));
  }
  /** The stored anchors of an episode, by marker id. */
  rows(episode: string): Map<string, AnchorRow> {
    const rows = this.db
      .query('SELECT marker,clip,edge,offset,at,version FROM sync_marker_anchors WHERE episode=?')
      .all(episode) as Stored[];
    return new Map(
      rows.map(r => [r.marker, {clip: r.clip, edge: r.edge, offset: r.offset, at: r.at, version: r.version}]),
    );
  }
  /** Replaces an episode's anchors with those of `project`'s markers (as `version`, null when not the head). */
  write(episode: string, version: string | null, project: Project, anchors: ReadonlyMap<string, MarkerAnchor>) {
    this.db
      .transaction(() => {
        this.db.query('DELETE FROM sync_marker_anchors WHERE episode=?').run(episode);
        for (const m of project.markers ?? []) {
          const a = anchors.get(m.id);
          if (!a) continue;
          this.db
            .query('INSERT INTO sync_marker_anchors VALUES(?,?,?,?,?,?,?,?)')
            .run(episode, m.id, a.clip, a.edge, a.offset, m.at, version, this.now());
        }
      })
      .immediate();
  }
  /**
   * The anchors as of the current head (or `head`, the version a publication that already moved it built on). An episode the owner laid out (no service generation) is anchored from
   * its head's own times the first time; a generated one only by `prepare_sync_episode`'s backfill, which reads
   * the line before each marker from the generation (a head's times may be stale).
   */
  track(episode: string, head: string | null = this.versions.head(episode)): Map<string, AnchorRow> {
    const rows = this.rows(episode);
    if (!head) return rows;
    if (!rows.size && this.versions.generations(episode).length) return rows;
    if (rows.size && [...rows.values()].every(r => r.version === head)) return rows;
    const project = this.project(head),
      clips = new Set(project.segments.map(s => s.id)),
      resolved = new Map((resolveMarkers(project, rows).project.markers ?? []).map(m => [m.id, m.at])),
      next = new Map<string, MarkerAnchor>();
    for (const m of project.markers ?? []) {
      const row = rows.get(m.id);
      if (row && (!clips.has(row.clip) || Math.abs((resolved.get(m.id) ?? m.at) - m.at) <= EPSILON)) {
        next.set(m.id, {clip: row.clip, edge: row.edge, offset: row.offset});
        continue;
      }
      const anchor = anchorFor(project, m);
      if (anchor) next.set(m.id, anchor);
    }
    if (!next.size && !rows.size) return rows;
    this.write(episode, head, project, next);
    return this.rows(episode);
  }
  /**
   * `project`'s markers at the times their lines give, for a version built on `base` (null: every anchored
   * marker follows its line). Markers the version placed itself keep their time. `head`: track the anchors to
   * this version instead of the current head.
   */
  settle(
    episode: string,
    base: Project | null,
    project: Project,
    head?: string,
  ): {project: Project; unresolved: string[]} {
    const rows = head === undefined ? this.track(episode) : this.track(episode, head);
    if (!rows.size || !project.markers?.length) return {project, unresolved: []};
    const follow = new Map<string, MarkerAnchor>();
    for (const m of project.markers) {
      const row = rows.get(m.id);
      if (!row) continue;
      if (base) {
        const before = base.markers?.find(b => b.id === m.id);
        if (!before || Math.abs(before.at - m.at) > EPSILON) continue;
      }
      follow.set(m.id, row);
    }
    return resolveMarkers(project, follow);
  }
}
