/**
 * Carries a new generation's re-recorded lines onto the episode's current version (its head), so the next edit
 * an agent makes builds on what is live, its own earlier edits included.
 *
 * A generation is the episode as production recorded it, laid out afresh: it never holds an edit. Built on the
 * previous generation, an agent's edit on it must merge with the head, and a merge sees the head's edits (an
 * earlier crossfade, a moved clip) and the generation's new layout of the same clips (moved along by a retake
 * that came out longer or shorter) as two competing changes. Rebased, the edit descends from the head and lands
 * as a fast-forward; only edits made on the head meanwhile can overlap it.
 *
 * The rebase is the app's own take adoption (`replaceTake` with ripple) for each re-recorded line: the line takes
 * the new recording, and every clip that starts at or after the line's old end moves by the length it gained.
 * A clip nobody edited takes the generation's layout as it is (a music bed under the line, stretched to the new
 * length); a clip the head edited keeps the edit and only moves. Anything else the generation changed (a line
 * added or removed, a line whose performance the head replaced, trimmed or split) is not a retake: the caller
 * keeps today's path, a merge the owner reviews.
 */
import type {Asset, Project, Segment} from './model';
import {GAIN_LIMIT} from './mix-controls';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const roundTime = (n: number) => Math.round(n * 44100) / 44100;
const PERFORMANCE = ['assetId', 'sourceStart', 'sourceEnd', 'text'] as const;
/** Groups merged three-way: the head's edit wins over the generation's recomputed value. */
const GROUPS: (keyof Segment)[][] = [['gain'], ['speaker'], ['role', 'mix']];
const fields = (s: Segment, keys: readonly (keyof Segment)[]) => Object.fromEntries(keys.map(k => [k, s[k]]));
/** Two sample periods: times are sums of rounded lengths. */
const EPSILON = 2 / 44100;

/**
 * `head` with `generation`'s re-recorded lines carried onto it, `parent` being the generation it was built on
 * (`head` itself when it already holds them all); null when the generation changed anything a retake does not.
 */
export function rebaseGeneration(parent: Project, generation: Project, head: Project): Project | null {
  if (parent.src !== head.src || generation.src !== head.src) return null;
  const p = new Map(parent.segments.map(s => [s.id, s])),
    g = new Map(generation.segments.map(s => [s.id, s])),
    h = new Map(head.segments.map(s => [s.id, s]));
  if (p.size !== g.size || [...p.keys()].some(id => !g.has(id))) return null;
  // Re-recorded lines: a new recording. Any other clip keeps its recording and words.
  const retaken = parent.segments.filter(s => s.assetId !== g.get(s.id)!.assetId);
  if (!retaken.length) return null;
  for (const s of parent.segments) {
    const next = g.get(s.id)!;
    if (s.speaker !== next.speaker || (s.assetId === next.assetId && s.text !== next.text)) return null;
  }
  const generationAssets = new Map(generation.assets.map(a => [a.id, a])),
    assets = new Map(head.assets.map(a => [a.id, a]));
  // Each retake as the head holds its line: where the line ends there, and the length it gains.
  const moves: {at: number; delta: number}[] = [];
  for (const old of retaken) {
    const line = h.get(old.id),
      next = g.get(old.id)!;
    // The head removed the line, or already holds this retake (an edit built on it landed): nothing to carry.
    if (!line || same(fields(line, PERFORMANCE), fields(next, PERFORMANCE))) continue;
    // The head chose another take, trimmed or split this line: that is an edit the retake would undo.
    if (!same(fields(line, PERFORMANCE), fields(old, PERFORMANCE))) return null;
    if (head.segments.some(s => s.id !== line.id && s.assetId === line.assetId)) return null;
    moves.push({at: line.end, delta: next.sourceEnd - next.sourceStart - (line.end - line.start)});
  }
  if (!moves.length) return head;
  const shift = (t: number) => moves.reduce((sum, m) => (t >= m.at - EPSILON ? sum + m.delta : sum), 0);
  const segments: Segment[] = [];
  for (const clip of head.segments) {
    const before = p.get(clip.id),
      next = g.get(clip.id);
    // Added on the head (a split's piece, a placed sound): it moves with what precedes it.
    if (!before || !next) {
      const by = shift(clip.start);
      segments.push(by ? {...clip, start: roundTime(clip.start + by), end: roundTime(clip.end + by)} : clip);
      continue;
    }
    // Never edited on the head: the generation's layout, which already moved and stretched it.
    if (same(clip, before)) {
      segments.push(next);
      continue;
    }
    let merged: Segment = {...clip};
    for (const keys of GROUPS)
      if (same(fields(clip, keys), fields(before, keys))) merged = {...merged, ...fields(next, keys)};
    const start = roundTime(clip.start + shift(clip.start));
    if (before.assetId !== next.assetId) {
      if (!generationAssets.has(next.assetId)) return null;
      merged = {
        ...merged,
        ...fields(next, PERFORMANCE),
        start,
        end: roundTime(start + next.sourceEnd - next.sourceStart),
      };
    } else merged = {...merged, start, end: roundTime(start + clip.end - clip.start)};
    segments.push(merged);
  }
  for (const s of segments) {
    if (assets.has(s.assetId)) continue;
    const asset = generationAssets.get(s.assetId);
    if (!asset) return null;
    assets.set(asset.id, asset);
  }
  for (const [id, asset] of generationAssets) {
    const held = assets.get(id);
    if (held && !same(held, asset) && segments.some(s => s.assetId === id)) return null;
  }
  // Episode fields the head never changed follow the generation (its markers moved with the lines).
  const episode = <K extends keyof Project>(key: K) => (same(head[key], parent[key]) ? generation[key] : head[key]);
  // Markers move with the lines as clips do: one the head never changed takes the generation's time (laid out
  // after the new recordings); one the head moved or added keeps its place and moves by what the retakes before
  // it gained.
  const parentMarkers = new Map((parent.markers ?? []).map(m => [m.id, m])),
    generationMarkers = new Map((generation.markers ?? []).map(m => [m.id, m])),
    markers = same(head.markers, parent.markers)
      ? generation.markers
      : head.markers?.map(m => {
          const next = generationMarkers.get(m.id);
          if (next && same(m, parentMarkers.get(m.id))) return next;
          const by = shift(m.at);
          return by ? {...m, at: roundTime(Math.min(7200, Math.max(0, m.at + by)))} : m;
        });
  const used = new Set(segments.map(s => s.assetId)),
    rebased: Project = {
      ...head,
      title: episode('title'),
      episode: episode('episode'),
      provenance: episode('provenance'),
      muted: episode('muted'),
      ...(markers === undefined ? {} : {markers: markers.slice().sort((a, b) => a.at - b.at)}),
      assets: [...assets.values()].filter(a => used.has(a.id) || head.assets.some(h => h.id === a.id)),
      segments,
      duration: Math.max(
        0.1,
        head.duration === parent.duration ? generation.duration : head.duration + shift(head.duration),
        ...segments.map(s => s.end),
      ),
    };
  if (markers === undefined) delete rebased.markers;
  return valid(rebased) ? rebased : null;
}

/** As a merge checks its result: every clip inside its recording, its length its source's. */
function valid(project: Project) {
  const owned = new Map<string, Asset>(project.assets.map(a => [a.id, a]));
  return project.segments.every(c => {
    const asset = owned.get(c.assetId);
    return (
      !!asset &&
      [c.start, c.end, c.sourceStart, c.sourceEnd, c.gain].every(Number.isFinite) &&
      c.start >= 0 &&
      c.end > c.start &&
      c.sourceStart >= 0 &&
      c.sourceEnd <= asset.duration + 2 / 44100 &&
      Math.abs(c.end - c.start - (c.sourceEnd - c.sourceStart)) <= 3 / 44100 &&
      c.gain >= 0 &&
      c.gain <= GAIN_LIMIT &&
      c.end <= 7200
    );
  });
}
