import {expect, test} from 'bun:test';
import type {Asset, Project, Segment} from '../model';
import {rebaseGeneration} from '../sync-rebase';
import {mergeTimeline} from '../sync-merge';

const asset = (id: string, duration: number): Asset => ({id, src: `app:/data/${id}.wav`, duration, bins: []});
const clip = (id: string, assetId: string, start: number, end: number, extra: Partial<Segment> = {}): Segment => ({
  id,
  speaker: extra.role === 'music' ? 'Music' : 'Narrator',
  text: extra.role === 'music' ? '' : 'Line ' + id,
  start,
  end,
  gain: 1,
  assetId,
  sourceStart: 0,
  sourceEnd: end - start,
  ...extra,
});
const project = (segments: Segment[], assets: Asset[], extra: Partial<Project> = {}): Project => ({
  showId: 'show',
  title: 'Jace',
  episode: 'Part 3',
  provenance: '',
  duration: Math.max(...segments.map(s => s.end)),
  src: 'episode:00000000-0000-4000-8000-000000000001',
  revision: 1,
  segments,
  bins: [],
  assets,
  muted: [],
  ...extra,
});
const bed = asset('bed', 30),
  sting = asset('sting', 10);

/** Generation 88: three lines under a music bed, then a music clip. */
const g88 = project(
  [
    clip('1', '1', 0, 2),
    clip('2', '2', 2.5, 4.5),
    clip('3', '3', 5, 7),
    clip('133', 'bed', 0, 7, {role: 'music'}),
    clip('134', 'sting', 7, 10, {role: 'music'}),
  ],
  [asset('1', 2), asset('2', 2), asset('3', 2), bed, sting],
);
/** Generation 89: line 1 re-recorded a second longer; what follows moves, the bed under it stretches. */
const g89 = project(
  [
    clip('1', '1@retake', 0, 3),
    clip('2', '2', 3.5, 5.5),
    clip('3', '3', 6, 8),
    clip('133', 'bed', 0, 8, {role: 'music'}),
    clip('134', 'sting', 8, 11, {role: 'music'}),
  ],
  [asset('1@retake', 3), asset('2', 2), asset('3', 2), bed, sting],
);
/** v5 on the head: the music crossfades (134 starts over the bed's end), line 3 quieter, master −6 dB. */
const v5 = project(
  [
    clip('1', '1', 0, 2),
    clip('2', '2', 2.5, 4.5),
    clip('3', '3', 5, 7, {gain: 0.8}),
    clip('133', 'bed', 0, 7, {role: 'music'}),
    clip('134', 'sting', 6.5, 9.5, {role: 'music', gain: 0.5}),
  ],
  [asset('1', 2), asset('2', 2), asset('3', 2), bed, sting],
  {master: {gainDb: -6}},
);

test('a retake generation lands on the head with its edits, moved as adopting the take moves them', () => {
  const rebased = rebaseGeneration(g88, g89, v5)!;
  expect(rebased).not.toBeNull();
  const at = (id: string) => rebased.segments.find(s => s.id === id)!;
  // The re-recorded line, at its new length.
  expect(at('1')).toMatchObject({assetId: '1@retake', start: 0, end: 3, sourceEnd: 3});
  // Untouched on the head: the generation's layout, the bed stretched under the longer line.
  expect(at('2')).toMatchObject({start: 3.5, end: 5.5});
  expect(at('133')).toMatchObject({start: 0, end: 8, sourceEnd: 8});
  // Edited on the head: the edit kept, moved by the second the line gained.
  expect(at('3')).toMatchObject({start: 6, end: 8, gain: 0.8});
  expect(at('134')).toMatchObject({start: 7.5, end: 10.5, gain: 0.5});
  expect(rebased.master).toEqual({gainDb: -6});
  expect(rebased.assets.map(a => a.id)).toContain('1@retake');
  expect(rebased.duration).toBe(10.5);
});

test('the same agent revising its crossfade overlaps itself through a merge, and not once rebased', () => {
  // v5b: the agent's second attempt at the same crossfade, on generation 89.
  const crossfade = (p: Project, start: number) => ({
    ...p,
    segments: p.segments.map(s => (s.id === '134' ? {...s, start, end: start + 3, gain: 0.5} : s)),
  });
  const v5bOnGeneration = crossfade(g89, 7.25),
    merged = mergeTimeline(g88, v5, v5bOnGeneration);
  expect(merged.ready).toBe(false);
  expect(merged.unresolved.map(c => c.clip)).toEqual(['134']);
  // Built on the rebased head instead, it descends from the head: nothing to merge.
  const rebased = rebaseGeneration(g88, g89, v5)!,
    v5b = crossfade(rebased, 7.25);
  expect(mergeTimeline(rebased, rebased, v5b).ready).toBe(true);
});

test('a head that never edited takes the generation as it is', () => {
  const rebased = rebaseGeneration(g88, g89, g88)!;
  expect(rebased.segments).toEqual(g89.segments);
});

test('a line the head removed stays removed, and moves nothing', () => {
  const head = {...v5, segments: v5.segments.filter(s => s.id !== '1')};
  // Only line 1 was re-recorded, and the head has none of it: nothing to carry.
  expect(rebaseGeneration(g88, g89, head)).toBe(head);
});

test('a head that already holds the retake is the version to build on', () => {
  const rebased = rebaseGeneration(g88, g89, v5)!,
    later = {...rebased, segments: rebased.segments.map(s => (s.id === '134' ? {...s, gain: 0.4} : s))};
  expect(rebaseGeneration(g88, g89, later)).toBe(later);
});

test('anything a retake does not do is left to a merge', () => {
  // The head chose another take of the retaken line.
  const otherTake = {
    ...v5,
    segments: v5.segments.map(s => (s.id === '1' ? {...s, assetId: '1@chosen'} : s)),
    assets: [...v5.assets, asset('1@chosen', 2)],
  };
  expect(rebaseGeneration(g88, g89, otherTake)).toBeNull();
  // The head trimmed it.
  const trimmed = {...v5, segments: v5.segments.map(s => (s.id === '1' ? {...s, sourceStart: 0.5, end: 1.5} : s))};
  expect(rebaseGeneration(g88, g89, trimmed)).toBeNull();
  // The head split it (two clips on its recording).
  const split = {
    ...v5,
    segments: [
      ...v5.segments.map(s => (s.id === '1' ? {...s, end: 1, sourceEnd: 1} : s)),
      clip('1a', '1', 1, 2, {sourceStart: 1, sourceEnd: 2}),
    ],
  };
  expect(rebaseGeneration(g88, g89, split)).toBeNull();
  // The generation added a line.
  const added = {...g89, segments: [...g89.segments, clip('4', '4', 9, 10)], assets: [...g89.assets, asset('4', 1)]};
  expect(rebaseGeneration(g88, added, v5)).toBeNull();
  // Nothing was re-recorded.
  expect(rebaseGeneration(g88, g88, v5)).toBeNull();
});

test('clips added on the head move with what precedes them', () => {
  const head = {
    ...v5,
    segments: [...v5.segments, clip('900', 'sting', 9.5, 10, {role: 'sound', sourceStart: 0, sourceEnd: 0.5})],
  };
  const rebased = rebaseGeneration(g88, g89, head)!;
  expect(rebased.segments.find(s => s.id === '900')).toMatchObject({start: 10.5, end: 11});
});

// Round 6 #5: markers move with the lines. g88's break sits in the pause after line 2, its chapter where line 3
// starts; g89's layout moved both by the second line 1 gained.
const marked = (p: Project, at: [number, number]): Project => ({
  ...p,
  markers: [
    {id: 'ad-1', kind: 'ad_break', at: at[0], label: 'Mid-roll', gap: 0.5},
    {id: 'chapter-1', kind: 'chapter', at: at[1], label: 'Part two'},
  ],
});
const m88 = marked(g88, [4.75, 5]),
  m89 = marked(g89, [5.75, 6]);

test('a retake that grows before a break shifts the break and chapter after it', () => {
  // The head never changed its markers: the generation's, laid out after the longer line.
  const untouched = rebaseGeneration(m88, m89, marked(v5, [4.75, 5]))!;
  expect(untouched.markers?.map(m => m.at)).toEqual([5.75, 6]);
  // The head moved the break (an edit) and added a chapter: kept, and moved by what line 1 gained.
  const head = {
    ...v5,
    markers: [
      {id: 'ad-1', kind: 'ad_break' as const, at: 2.25, label: 'Mid-roll', gap: 0.5},
      {id: 'chapter-1', kind: 'chapter' as const, at: 5, label: 'Part two'},
      {id: 'chapter-9', kind: 'chapter' as const, at: 0, label: 'Cold open'},
    ],
  };
  const rebased = rebaseGeneration(m88, m89, head)!;
  expect(rebased.markers).toEqual([
    {id: 'chapter-9', kind: 'chapter', at: 0, label: 'Cold open'},
    {id: 'ad-1', kind: 'ad_break', at: 3.25, label: 'Mid-roll', gap: 0.5},
    {id: 'chapter-1', kind: 'chapter', at: 6, label: 'Part two'},
  ]);
  // A marker edit on the head survives the rebase: its place relative to the lines is unchanged.
  const line2 = rebased.segments.find(s => s.id === '2')!;
  expect(rebased.markers![1].at).toBeLessThan(line2.start);
});

test('markers merge three ways by id, with conflicts like other episode fields', () => {
  const base = m88,
    moved = (p: Project, id: string, at: number): Project => ({
      ...p,
      markers: p.markers!.map(m => (m.id === id ? {...m, at} : m)),
    });
  // One side moved the break, the other changed a clip: both land.
  const local = moved(base, 'ad-1', 2.25),
    remote = {...base, segments: base.segments.map(s => (s.id === '3' ? {...s, gain: 0.5} : s))},
    clean = mergeTimeline(base, local, remote);
  expect(clean.ready).toBe(true);
  expect(clean.project.markers!.find(m => m.id === 'ad-1')!.at).toBe(2.25);
  expect(clean.project.segments.find(s => s.id === '3')!.gain).toBe(0.5);
  // The remote's own marker move lands under the local header too.
  expect(mergeTimeline(base, remote, local).project.markers!.find(m => m.id === 'ad-1')!.at).toBe(2.25);
  // Added on one side, removed on the other.
  const added = {
      ...base,
      markers: [...base.markers!, {id: 'ad-2', kind: 'ad_break' as const, at: 7, label: 'Late'}],
    },
    removed = {...base, markers: base.markers!.filter(m => m.id !== 'chapter-1')},
    both = mergeTimeline(base, added, removed);
  expect(both.ready).toBe(true);
  expect(both.project.markers!.map(m => m.id)).toEqual(['ad-1', 'ad-2']);
  // Both moved the same break differently: a conflict on that marker, resolved by choice.
  const conflict = mergeTimeline(base, moved(base, 'ad-1', 2.25), moved(base, 'ad-1', 7));
  expect(conflict.ready).toBe(false);
  expect(conflict.unresolved.map(c => [c.id, c.group])).toEqual([['marker:ad-1', 'ad break ad-1']]);
  expect(conflict.project.markers!.find(m => m.id === 'ad-1')!.at).toBe(4.75);
  const chosen = mergeTimeline(base, moved(base, 'ad-1', 2.25), moved(base, 'ad-1', 7), {'marker:ad-1': 'remote'});
  expect(chosen.ready).toBe(true);
  expect(chosen.project.markers!.find(m => m.id === 'ad-1')!.at).toBe(7);
  // Projects without markers keep none.
  expect('markers' in mergeTimeline(g88, v5, g88).project).toBe(false);
});
