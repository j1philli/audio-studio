/** DEV-44: edits land on the live episode (mergeOntoLive), and the master-gain conflict is no longer skipped. */
import {test, expect} from 'bun:test';
import {makeProject, replaceTake, type Project} from '../model';
import {mergeOntoLive, mergeTimeline} from '../sync-merge';

/** Three spoken lines of 4 s each, 1 s apart, each on its own recording, plus a spare 6 s take for line 1. */
function lines(): Project {
  const p = makeProject(),
    asset = (id: string, duration: number) => ({id, src: `app:/data/${id}.wav`, duration, bins: []});
  return {
    ...p,
    assets: [asset('a', 4), asset('b', 4), asset('c', 4)],
    segments: ['a', 'b', 'c'].map((id, i) => ({
      id: String(i + 1),
      speaker: 'Maya',
      text: 'Line ' + (i + 1),
      start: i * 5,
      end: i * 5 + 4,
      gain: 1,
      assetId: id,
      sourceStart: 0,
      sourceEnd: 4,
    })),
    duration: 14,
    markers: [{id: 'ad-1', kind: 'ad_break', at: 9.5, label: 'Mid-roll'}],
  };
}
const longer = {id: 'a2', src: 'app:/data/a2.wav', duration: 6, bins: []};
const at = (p: Project, id: string) => p.segments.find(c => c.id === id)!;
const trim = (p: Project, id: string, by: number): Project => {
  const clip = at(p, id),
    segments = p.segments.map(c =>
      c.id === id
        ? {...c, sourceEnd: c.sourceEnd - by, end: c.end - by}
        : c.start >= clip.end
          ? {...c, start: c.start - by, end: c.end - by}
          : c,
    );
  return {...p, segments, duration: Math.max(...segments.map(c => c.end))};
};

test('a concurrent master change is a conflict, not a silent revert to the base gain', () => {
  const base = lines(),
    live = {...base, master: {gainDb: -6}},
    tip = {...base, master: {gainDb: -3}},
    merged = mergeTimeline(base, live, tip);
  expect(merged.ready).toBe(false);
  expect(merged.unresolved.map(c => c.group)).toEqual(['master level']);
  expect(mergeTimeline(base, live, tip, {'episode:master': 'remote'}).project.master).toEqual({gainDb: -3});
  expect(mergeOntoLive(base, live, tip).project.master).toEqual({gainDb: -3});
});

test('a retake on live and a stale trim on another line add their shifts: no overlap, the retake stays', () => {
  const base = lines(),
    live = replaceTake(base, '1', longer, 0, 6, 'Line 1', true), // +2 s from line 1 on
    tip = trim(base, '2', 1), // −1 s from line 2 on, built on the old base
    {project, overwrote} = mergeOntoLive(base, live, tip);
  expect(at(project, '1')).toMatchObject({assetId: 'a2', start: 0, end: 6});
  expect(at(project, '2')).toMatchObject({start: 7, end: 10, sourceEnd: 3});
  expect(at(project, '3')).toMatchObject({start: 11, end: 15});
  // Only the ripple and the trim met: nothing either side chose was replaced.
  expect(overwrote).toEqual([]);
  expect(project.duration).toBe(15);
});

test('a stale move of a line never brings back the take live has since adopted', () => {
  const base = lines(),
    live = replaceTake(base, '2', {...longer, id: 'b2'}, 0, 6, 'Line 2', true), // line 2 now 6 s, line 3 +2 s
    tip = {...base, segments: base.segments.map(c => (c.id === '2' ? {...c, start: 5.5, end: 9.5} : c))},
    {project, overwrote} = mergeOntoLive(base, live, tip);
  expect(at(project, '2')).toMatchObject({assetId: 'b2', sourceEnd: 6, start: 5.5, end: 11.5});
  expect(at(project, '3')).toMatchObject({start: 12, end: 16});
  expect(overwrote).toEqual([]);
});

test('a stale trim of line 1 while live retook line 2: both stay, line 3 moves by both', () => {
  const base = lines(),
    live = replaceTake(base, '2', {...longer, id: 'b2'}, 0, 6, 'Line 2', true),
    tip = trim(base, '1', 1),
    {project} = mergeOntoLive(base, live, tip);
  expect(at(project, '1')).toMatchObject({start: 0, end: 3, sourceEnd: 3});
  expect(at(project, '2')).toMatchObject({assetId: 'b2', start: 4, end: 10});
  expect(at(project, '3')).toMatchObject({start: 11, end: 15});
});

test('a retake both sides already hold ripples once', () => {
  const base = lines(),
    live = replaceTake(base, '1', longer, 0, 6, 'Line 1', true),
    tip = {...live, segments: live.segments.map(c => (c.id === '3' ? {...c, gain: 0.5} : c))},
    {project, overwrote} = mergeOntoLive(base, live, tip);
  expect(at(project, '2')).toMatchObject({start: 7, end: 11});
  expect(at(project, '3')).toMatchObject({start: 12, end: 16, gain: 0.5});
  expect(overwrote).toEqual([]);
});

test('equal moves made apart from each other add up', () => {
  const base = lines(),
    nudge = (p: Project) => ({
      ...p,
      segments: p.segments.map(c => (c.id === '3' ? {...c, start: 10.5, end: 14.5} : c)),
    }),
    {project} = mergeOntoLive(base, nudge(base), nudge(base));
  expect(at(project, '3')).toMatchObject({start: 11, end: 15});
});

test('a stale split is carried by the ripple live made before it', () => {
  const base = lines(),
    live = replaceTake(base, '1', longer, 0, 6, 'Line 1', true), // +2 s from line 1 on
    tip = {
      ...base,
      segments: [
        ...base.segments.map(c => (c.id === '3' ? {...c, end: 12, sourceEnd: 2} : c)),
        {...at(base, '3'), id: '4', start: 12.5, end: 14.5, sourceStart: 2},
      ],
    },
    {project} = mergeOntoLive(base, live, tip);
  expect(at(project, '3')).toMatchObject({start: 12, end: 14, sourceEnd: 2});
  expect(at(project, '4')).toMatchObject({start: 14.5, end: 16.5});
});

test('two music splits that would stack the same bed are refused', () => {
  const base = lines(),
    bed = {
      id: 'm',
      speaker: 'Music',
      text: '',
      start: 0,
      end: 14,
      gain: 1,
      assetId: 'c',
      sourceStart: 0,
      sourceEnd: 14,
    },
    withBed: Project = {
      ...base,
      assets: [...base.assets, {id: 'bed', src: 'app:/data/bed.wav', duration: 14, bins: []}],
      segments: [...base.segments, {...bed, assetId: 'bed', role: 'music' as const}],
    },
    split = (p: Project, cut: number) => ({
      ...p,
      segments: [
        ...p.segments.map(c => (c.id === 'm' ? {...c, end: cut, sourceEnd: cut} : c)),
        {...at(p, 'm'), id: '5', start: cut + 0.5, end: 14, sourceStart: cut + 0.5},
      ],
    });
  expect(() => mergeOntoLive(withBed, split(withBed, 4), split(withBed, 8))).toThrow('over each other');
});

test('a merge longer than two hours is refused', () => {
  const base = lines(),
    far = (p: Project, id: string, at: number) => ({
      ...p,
      segments: p.segments.map(c => (c.id === id ? {...c, start: at, end: at + 4} : c)),
    });
  expect(() => mergeOntoLive(base, far(base, '3', 4000), far(base, '3', 3900))).toThrow('two hours');
});

test('the same item changed on both sides: the arriving edit wins and is reported', () => {
  const base = lines(),
    live = {...base, segments: base.segments.map(c => (c.id === '2' ? {...c, gain: 0.5} : c))},
    tip = {...base, segments: base.segments.map(c => (c.id === '2' ? {...c, gain: 1.5} : c))},
    {project, overwrote} = mergeOntoLive(base, live, tip);
  expect(at(project, '2').gain).toBe(1.5);
  expect(overwrote).toEqual([{clip: '2', group: 'volume'}]);
});

test('independent splits that allocate the same new clip id both stay', () => {
  const base = lines(),
    piece = (p: Project, from: number) => ({
      ...p,
      segments: [...p.segments, {...at(p, '3'), id: '4', start: 20 + from, end: 21 + from, sourceEnd: 1}],
    }),
    {project, overwrote} = mergeOntoLive(base, piece(base, 0), piece(base, 3));
  expect(project.segments.filter(c => c.id.startsWith('4')).length).toBe(2);
  expect(overwrote).toEqual([]);
});

test('a merge that would put two spoken lines over each other is refused', () => {
  const base = lines(),
    longerNoRipple = {id: 'a3', src: 'app:/data/a3.wav', duration: 4.5, bins: []},
    live = {...base, segments: base.segments.map(c => (c.id === '2' ? {...c, start: 4.2, end: 8.2} : c))},
    tip = replaceTake(base, '1', longerNoRipple, 0, 4.5, 'Line 1', false);
  expect(() => mergeOntoLive(base, live, tip)).toThrow('over each other');
});

test('overlaps either side already had are kept, not refused', () => {
  const base = lines(),
    crosstalk = {...base, segments: base.segments.map(c => (c.id === '2' ? {...c, start: 3, end: 7} : c))},
    tip = {...base, segments: base.segments.map(c => (c.id === '3' ? {...c, gain: 0.7} : c))};
  expect(at(mergeOntoLive(base, crosstalk, tip).project, '2').start).toBe(3);
});
