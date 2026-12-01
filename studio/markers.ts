/**
 * Round 6 #5: episode markers (ad breaks, chapters, [GAP]s) as edits. A marker is a point on the timeline
 * (`EpisodeMarker.at`); these helpers place one after a spoken line, move, add or remove one, and say what
 * changed in plain words. Pure: the service applies them to a cloud branch (propose_sync_edits), and the
 * operations never leave the service, so app builds that do not know them only ever read the result.
 */
import type {EpisodeMarker, Project, Segment} from './model';

const ROUND = (n: number) => Math.round(n * 1e6) / 1e6;
const EPSILON = 1e-3;

/** The spoken lines of a timeline in playing order: speech clips (no role, or role speech). */
export function spokenLines(project: Project): Segment[] {
  return project.segments
    .filter(s => s.role === undefined || s.role === 'speech')
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Where a marker after spoken line `afterLine` (1-based, as ad-spacing seams count) goes, as the layout places
 * it: an ad break in the middle of the pause after the line, a chapter (or gap) where the next line starts.
 */
export function seamTime(project: Project, afterLine: number, kind: EpisodeMarker['kind']): number {
  const lines = spokenLines(project);
  if (!Number.isInteger(afterLine) || afterLine < 1 || afterLine >= lines.length)
    throw new Error(
      `afterLine must be a spoken line from 1 to ${Math.max(1, lines.length - 1)} (a break needs a line after it).`,
    );
  // A clip that overlaps the line (a split piece) never ends the seam before the line itself ends.
  const end = Math.max(...lines.slice(0, afterLine).map(l => l.end)),
    next = lines[afterLine];
  if (kind === 'ad_break') return ROUND(next.start > end ? (end + next.start) / 2 : end);
  return ROUND(Math.max(end, next.start));
}

export type MarkerOperation =
  | {kind: 'marker'; id: string; at?: number; afterLine?: number}
  | {kind: 'add_marker'; type: 'ad_break' | 'chapter'; label: string; id?: string; at?: number; afterLine?: number}
  | {kind: 'remove_marker'; id: string};
export const MARKER_KINDS = ['marker', 'add_marker', 'remove_marker'] as const;
export const isMarkerOperation = (op: unknown): op is MarkerOperation =>
  MARKER_KINDS.includes((op as {kind?: unknown})?.kind as never);

const place = (project: Project, kind: EpisodeMarker['kind'], op: {at?: number; afterLine?: number}) => {
  if ((op.at === undefined) === (op.afterLine === undefined))
    throw new Error('Give a marker at or afterLine, not both.');
  const at = op.at !== undefined ? ROUND(op.at) : seamTime(project, op.afterLine!, kind);
  if (!Number.isFinite(at) || at < 0 || at > project.duration)
    throw new Error(`A marker must be inside the episode (0 to ${ROUND(project.duration)} s).`);
  return at;
};
const sorted = (markers: EpisodeMarker[]) => markers.slice().sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
const withMarkers = (project: Project, markers: EpisodeMarker[]): Project => {
  const {markers: _, ...rest} = project;
  return markers.length ? {...rest, markers: sorted(markers)} : rest;
};

/** Applies one marker operation: move one (at, or after a spoken line), add an ad break or chapter, or remove one. */
export function applyMarkerOperation(project: Project, op: MarkerOperation): Project {
  const markers = project.markers ?? [],
    found = (id: string) => {
      const m = markers.find(x => x.id === id);
      if (!m)
        throw new Error(
          `This version has no marker ${id}${markers.length ? `; its markers are ${markers.map(x => x.id).join(', ')}` : ''}.`,
        );
      return m;
    };
  if (op.kind === 'remove_marker') {
    found(op.id);
    return withMarkers(
      project,
      markers.filter(m => m.id !== op.id),
    );
  }
  if (op.kind === 'marker') {
    const m = found(op.id),
      at = place(project, m.kind, op);
    return withMarkers(
      project,
      markers.map(x => (x.id === op.id ? {...x, at} : x)),
    );
  }
  const prefix = op.type === 'ad_break' ? 'ad' : 'chapter';
  let id = op.id;
  if (id !== undefined && markers.some(m => m.id === id)) throw new Error(`Marker ${id} already exists.`);
  for (let n = markers.filter(m => m.kind === op.type).length + 1; id === undefined; n++)
    if (!markers.some(m => m.id === `${prefix}-${n}`)) id = `${prefix}-${n}`;
  if (markers.length >= 2000) throw new Error('An episode holds at most 2,000 markers.');
  return withMarkers(project, [
    ...markers,
    {id, kind: op.type, at: place(project, op.type, op), label: op.label.slice(0, 160)},
  ]);
}

const name = (m: EpisodeMarker) => (m.kind === 'ad_break' ? 'Ad break' : m.kind === 'chapter' ? 'Chapter' : 'Gap');
const clock = (seconds: number) => {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
/** Plain words for the marker changes between two versions ("Ad break moved to 11:56"), or []. */
export function markerChanges(before: Project, after: Project): string[] {
  const old = new Map((before.markers ?? []).map(m => [m.id, m])),
    now = new Map((after.markers ?? []).map(m => [m.id, m])),
    parts: string[] = [];
  let moved: EpisodeMarker[] = [];
  for (const [id, m] of now) {
    const was = old.get(id);
    if (!was) parts.push(`${name(m)} added at ${clock(m.at)}`);
    else if (Math.abs(was.at - m.at) > EPSILON) moved.push(m);
    else if (was.label !== m.label) parts.push(`${name(m)} renamed`);
  }
  // Many markers moving together is a timing change carrying them along, not one decision each.
  if (moved.length > 2) {
    parts.unshift(`${moved.length} markers moved`);
    moved = [];
  }
  for (const m of moved) parts.unshift(`${name(m)} moved to ${clock(m.at)}`);
  for (const [id, m] of old) if (!now.has(id)) parts.push(`${name(m)} removed`);
  return parts;
}
