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
  const clip = at(p, id);
  return {
    ...p,
    segments: p.segments.map(c =>
      c.id === id
        ? {...c, sourceEnd: c.sourceEnd - by, end: c.end - by}
        : c.start >= clip.end
          ? {...c, start: c.start - by, end: c.end - by}
          : c,
    ),
  };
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
  expect(overwrote.map(o => o.clip)).toEqual(['2', '3']);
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
