import {test, expect} from 'bun:test';
import {makeProject, editGain, editTiming, removeClip} from '../model';
import {mergeTimeline} from '../sync-merge';
test('independent volume and trim edits commute while contradictory edits require explicit choices', () => {
  const p = makeProject(),
    a = editGain(p, '1', 0.4),
    b = editTiming(p, '1', 0, 0, 4),
    merged = mergeTimeline(p, a, b);
  expect(merged.ready).toBe(true);
  expect(merged.project.segments[0].gain).toBe(0.4);
  expect(merged.project.segments[0].end).toBe(4);
  const conflict = mergeTimeline(p, a, editGain(p, '1', 0.8));
  expect(conflict.ready).toBe(false);
  expect(conflict.conflicts[0].group).toBe('volume');
  const choice = mergeTimeline(p, a, editGain(p, '1', 0.8), {[conflict.conflicts[0].id]: 'remote'});
  expect(choice.project.segments[0].gain).toBe(0.8);
  expect(p.segments[0].gain).toBe(1);
  expect(() => mergeTimeline(p, a, b, {'clip:1:volume': 'local'})).toThrow('stale');
});
test('delete against an edit retains a reviewable conflict; unchanged opposite side permits deletion', () => {
  const p = makeProject(),
    removed = removeClip(p, '1');
  expect(mergeTimeline(p, removed, p).project.segments.some(c => c.id === '1')).toBe(false);
  const conflict = mergeTimeline(p, removed, editGain(p, '1', 0.4));
  expect(conflict.ready).toBe(false);
  expect(conflict.project.segments[0].id).toBe('1');
  expect(
    mergeTimeline(p, removed, editGain(p, '1', 0.4), {'clip:1:presence': 'local'}).project.segments.some(
      c => c.id === '1',
    ),
  ).toBe(false);
});
test('colliding new clip allocation can explicitly keep both with separate stable identities', () => {
  const p = makeProject(),
    a = {...p, segments: [...p.segments, {...p.segments[0], id: '5', gain: 0.2}]},
    b = {...p, segments: [...p.segments, {...p.segments[0], id: '5', gain: 0.8}]};
  const waiting = mergeTimeline(p, a, b);
  expect(waiting.ready).toBe(false);
  const merged = mergeTimeline(p, a, b, {'clip:5:new': 'both'});
  expect(merged.ready).toBe(true);
  expect(merged.project.segments.length).toBe(6);
  expect(new Set(merged.project.segments.map(c => c.id)).size).toBe(6);
});
test('foreign episodes and ambiguous recording identities remain separate branches', () => {
  const p = makeProject();
  expect(() => mergeTimeline(p, p, {...p, src: 'episode:other'})).toThrow('same show');
  expect(() => mergeTimeline(p, p, {...p, assets: p.assets.map(a => ({...a, src: 'other.wav'}))})).toThrow(
    'identity collision',
  );
});
test('independent gain changes do not remove deliberate trailing silence and native show aliases do not invent a foreign episode', () => {
  const p = makeProject(),
    local = {...editGain(p, '1', 0.5), showId: 'local-alias'},
    remote = {...editGain(p, '2', 0.6), showId: 'another-device-alias'},
    merged = mergeTimeline(p, local, remote);
  expect(merged.ready).toBe(true);
  expect(merged.project.duration).toBe(p.duration);
  expect(merged.project.showId).toBe(local.showId);
});
