/** Three-way audio merge. Unresolved choices never silently publish. */
import {type EpisodeMarker, type Project, type Segment, MAX_CLIPS} from './model';
import {GAIN_LIMIT} from './mix-controls';
export type Choice = 'local' | 'remote' | 'both';
export type Conflict = {id: string; clip: string; group: string; local: unknown; remote: unknown; allowBoth: boolean};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const group = (c: Segment, keys: (keyof Segment)[]) => Object.fromEntries(keys.map(k => [k, c[k]]));
export function mergeTimeline(base: Project, local: Project, remote: Project, choices: Record<string, Choice> = {}) {
  if ([local, remote].some(p => p.src !== base.src))
    throw new Error('Only versions of the same show and episode can merge.');
  const conflicts: Conflict[] = [],
    used = new Set<string>();
  function pick(
    id: string,
    clip: string,
    name: string,
    b: unknown,
    l: unknown,
    r: unknown,
    allowBoth = false,
  ): unknown {
    if (same(l, r)) return l;
    if (same(l, b)) return r;
    if (same(r, b)) return l;
    const conflict = {id, clip, group: name, local: l, remote: r, allowBoth};
    conflicts.push(conflict);
    if (!Object.hasOwn(choices, id)) return b;
    used.add(id);
    const choice = choices[id];
    if (choice === 'both' && !allowBoth) throw new Error('This conflict cannot keep both in the same passage.');
    return choice === 'local' ? l : choice === 'remote' ? r : 'both';
  }
  const assets = new Map(local.assets.map(a => [a.id, a]));
  for (const asset of remote.assets) {
    const old = assets.get(asset.id);
    if (old && (old.src !== asset.src || old.duration !== asset.duration || !same(old.credit, asset.credit)))
      throw new Error('Recording identity collision. Keep the two branches separate for review.');
    assets.set(asset.id, asset);
  }
  const b = new Map(base.segments.map(c => [c.id, c])),
    l = new Map(local.segments.map(c => [c.id, c])),
    r = new Map(remote.segments.map(c => [c.id, c])),
    ids = new Set([...b.keys(), ...l.keys(), ...r.keys()]);
  const clips: Segment[] = [];
  const groups: {name: string; keys: (keyof Segment)[]}[] = [
    {name: 'volume', keys: ['gain']},
    {name: 'speaker', keys: ['speaker']},
    {name: 'mix controls', keys: ['role', 'mix']},
    {name: 'performance and timing', keys: ['assetId', 'sourceStart', 'sourceEnd', 'start', 'end', 'text']},
  ];
  for (const id of [...ids]) {
    const before = b.get(id),
      mine = l.get(id),
      theirs = r.get(id);
    if (!before) {
      if (!mine) {
        clips.push(theirs!);
        continue;
      }
      if (!theirs) {
        clips.push(mine);
        continue;
      }
      const selected = pick('clip:' + id + ':new', id, 'new passage', undefined, mine, theirs, true);
      if (selected === 'both') {
        clips.push(mine);
        let renamed = id + '@remote',
          i = 2;
        while (ids.has(renamed)) renamed = id + '@remote' + i++;
        ids.add(renamed);
        clips.push({...theirs, id: renamed});
      } else if (selected) clips.push(selected as Segment);
      continue;
    }
    if (!mine || !theirs) {
      const selected = pick('clip:' + id + ':presence', id, 'removal versus edit', before, mine, theirs);
      if (selected) clips.push(selected as Segment);
      continue;
    }
    let merged = {...before};
    for (const g of groups) {
      const selected = pick(
        'clip:' + id + ':' + g.name,
        id,
        g.name,
        group(before, g.keys),
        group(mine, g.keys),
        group(theirs, g.keys),
      );
      merged = {...merged, ...(selected as object)};
    }
    clips.push(merged);
  }
  const fields: Record<string, unknown> = {};
  for (const key of ['title', 'episode', 'provenance'] as const)
    fields[key] = pick('episode:' + key, '', key, base[key], local[key], remote[key]);
  // Round 6: markers (ad breaks, chapters, gaps) merge three ways by id, like clips: a marker one side moved,
  // added or removed takes that side's; both changing it differently is a conflict on that marker.
  const markerIds = [
      ...new Set([...(base.markers ?? []), ...(local.markers ?? []), ...(remote.markers ?? [])].map(m => m.id)),
    ],
    marker = (p: Project, id: string) => p.markers?.find(m => m.id === id) ?? null,
    markers: EpisodeMarker[] = [];
  for (const id of markerIds) {
    const b = marker(base, id),
      l = marker(local, id),
      r = marker(remote, id),
      kind = (l ?? r ?? b)!.kind === 'ad_break' ? 'ad break' : (l ?? r ?? b)!.kind;
    const selected = pick('marker:' + id, '', `${kind} ${id}`, b, l, r) as EpisodeMarker | null;
    if (selected) markers.push(selected);
  }
  markers.sort((a, b) => a.at - b.at);
  const speakers = new Set([...base.muted, ...local.muted, ...remote.muted]);
  const muted = [...speakers].filter(
    s =>
      pick(
        'mute:' + s,
        '',
        'speaker mute',
        base.muted.includes(s),
        local.muted.includes(s),
        remote.muted.includes(s),
      ) === true,
  );
  // Preserve agreed or unchanged padding without inventing a conflict
  // when independent edits extend different clips.
  const agreedDuration =
    local.duration === remote.duration
      ? local.duration
      : local.duration === base.duration
        ? remote.duration
        : remote.duration === base.duration
          ? local.duration
          : 0;
  const duration = Math.max(0.1, agreedDuration, ...clips.map(c => c.end));
  // R4a: the master gain merges as one episode-level value. DEV-44: picked before conflicts are counted, so a
  // concurrent master change is a conflict (it used to slip past `unresolved` and keep the base gain).
  const master = pick(
    'episode:master',
    '',
    'master level',
    base.master ?? {gainDb: 0},
    local.master ?? {gainDb: 0},
    remote.master ?? {gainDb: 0},
  ) as Project['master'];
  const unknown = Object.keys(choices).filter(id => !used.has(id));
  if (unknown.length) throw new Error('Conflict choices are stale. Compare the current versions again.');
  const unresolved = conflicts.filter(c => !Object.hasOwn(choices, c.id));
  if (clips.length < 1 || clips.length > MAX_CLIPS || !Number.isFinite(duration) || duration > 7200)
    throw new Error('Merged timeline exceeds the episode limits. Both branches are retained.');
  const {master: _localMaster, markers: _localMarkers, ...header} = local;
  const project = {
    ...header,
    ...fields,
    ...(markers.length ? {markers} : {}),
    ...(master?.gainDb ? {master} : {}),
    assets: [...assets.values()],
    segments: clips,
    muted,
    duration,
  } as Project;
  const owned = new Map(project.assets.map(a => [a.id, a]));
  for (const c of clips) {
    const asset = owned.get(c.assetId);
    if (
      !asset ||
      ![c.start, c.end, c.sourceStart, c.sourceEnd, c.gain].every(Number.isFinite) ||
      c.start < 0 ||
      c.end <= c.start ||
      c.sourceStart < 0 ||
      c.sourceEnd > asset.duration + 2 / 44100 ||
      Math.abs(c.end - c.start - (c.sourceEnd - c.sourceStart)) > 3 / 44100 ||
      c.gain < 0 ||
      c.gain > GAIN_LIMIT
    )
      throw new Error('Merged passage is outside its recording. Review both original branches.');
  }
  return {project, conflicts, unresolved, ready: unresolved.length === 0};
}

const EPSILON = 2 / 44100;
const speech = (c: Segment) => c.role === undefined || c.role === 'speech';
/** Pairs of spoken clips that overlap in time (by id, ordered), so a merge can tell new overlaps from old. */
function overlaps(p: Project) {
  const spoken = p.segments.filter(speech).sort((a, b) => a.start - b.start),
    pairs = new Set<string>();
  for (let i = 0; i < spoken.length; i++)
    for (let j = i + 1; j < spoken.length && spoken[j].start < spoken[i].end - EPSILON; j++)
      pairs.add([spoken[i].id, spoken[j].id].sort().join('|'));
  return pairs;
}
export type Overwrite = {clip: string; group: string};
/**
 * DEV-44: an edit lands on the live episode without waiting. Three-way merge of `tip` (the arriving edit, built
 * on `base`) over `live`:
 * - changes to different items merge as usual;
 * - where both changed the same item, the arriving edit wins (`overwrote` lists those);
 * - independent new passages (e.g. two splits of one clip) both stay;
 * - a clip's place is base + live's shift + tip's shift (ripples from retakes or trims on other lines, or a hand
 *   move), whichever side's content wins, so neither side's ripple undoes the other's.
 * Refuses (throws) when the result would put two spoken clips over each other that overlapped in neither side:
 * the caller keeps the edit for comparison instead of publishing a broken layout.
 */
export function mergeOntoLive(base: Project, live: Project, tip: Project) {
  const first = mergeTimeline(base, live, tip),
    choices: Record<string, Choice> = {};
  for (const c of first.conflicts) choices[c.id] = c.allowBoth ? 'both' : 'remote';
  const merged = first.ready ? first : mergeTimeline(base, live, tip, choices);
  const b = new Map(base.segments.map(c => [c.id, c])),
    l = new Map(live.segments.map(c => [c.id, c])),
    t = new Map(tip.segments.map(c => [c.id, c]));
  let moved = false;
  const segments = merged.project.segments.map(c => {
    const before = b.get(c.id),
      mine = l.get(c.id),
      theirs = t.get(c.id);
    if (!before || !mine || !theirs) return c;
    const dl = mine.start - before.start,
      dt = theirs.start - before.start;
    // Same place on both sides (or neither moved it): nothing to add. One side's shift alone is that side's place.
    if (Math.abs(mine.start - theirs.start) <= EPSILON || Math.abs(c.start - (before.start + dl + dt)) <= EPSILON)
      return c;
    const start = Math.max(0, Math.round((before.start + dl + dt) * 1e6) / 1e6);
    moved = true;
    return {...c, start, end: Math.round((start + (c.sourceEnd - c.sourceStart)) * 1e6) / 1e6};
  });
  const project = moved
    ? {...merged.project, segments, duration: Math.max(merged.project.duration, ...segments.map(c => c.end))}
    : merged.project;
  const known = new Set([...overlaps(live), ...overlaps(tip)]),
    fresh = [...overlaps(project)].filter(pair => !known.has(pair));
  if (fresh.length)
    throw new Error(
      `Merging these edits would put spoken lines over each other (${fresh.slice(0, 3).join(', ')}). Compare them to choose.`,
    );
  const overwrote: Overwrite[] = first.conflicts.filter(c => !c.allowBoth).map(c => ({clip: c.clip, group: c.group}));
  return {project, overwrote};
}
