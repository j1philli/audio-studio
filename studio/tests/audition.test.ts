import {test, expect} from 'bun:test';
import {makeProject, duplicateClip, removeClip, openDocument, commit} from '../model';
import {capture} from '../review';
import {windowPlan, performancePlan, referencePlan, validatePlan} from '../audition';

test('contextual A/B retains the lead-in, swaps actual samples and follows the adoption ripple setting', () => {
  const p = makeProject(),
    clip = p.segments[1],
    asset = {...p.assets[0], id: 'candidate', src: 'assets/maya-alternate.wav', duration: 2};
  const candidate = {asset, sourceStart: 0, sourceEnd: 2, text: 'A shorter performance.'};
  const a = performancePlan(p, clip.id, undefined, true, false),
    b = performancePlan(p, clip.id, candidate, true, false),
    ripple = performancePlan(p, clip.id, candidate, true, true);
  expect(a.windowStart).toBe(b.windowStart);
  expect(a.focusStart).toBe(b.focusStart);
  expect(b.plan.clips.find(c => c.id === clip.id)?.src).toBe(asset.src);
  expect(b.plan.clips.find(c => c.id === clip.id)?.sourceEnd).toBe(2);
  expect(b.plan.clips.find(c => c.id === p.segments[2].id)).toBeUndefined();
  expect(ripple.plan.clips.find(c => c.id === p.segments[2].id)!.start).toBeCloseTo(
    p.segments[2].start + 2 - (clip.end - clip.start) - ripple.windowStart,
    4,
  );
  expect(p.segments[1]).toEqual(clip);
  const dry = performancePlan({...p, muted: [clip.speaker]}, clip.id, candidate, false, false);
  expect(dry.plan.clips).toEqual([{id: clip.id, src: asset.src, start: 0, sourceStart: 0, sourceEnd: 2, gain: 1}]);
  expect(
    performancePlan({...p, muted: [clip.speaker]}, clip.id, candidate, true, false).plan.clips.find(
      c => c.id === clip.id,
    )?.gain,
  ).toBe(0);
});

test('clipped plans preserve sample offsets and silence without manufacturing clips', () => {
  const p = makeProject(),
    c = p.segments[1],
    plan = windowPlan(p, c.start + 0.5, c.end - 0.5, c.speaker);
  expect(plan.clips.find(x => x.id === c.id)?.sourceStart).toBeCloseTo(c.sourceStart + 0.5, 8);
  expect(plan.clips.find(x => x.id === c.id)?.start).toBe(0);
  expect(plan.duration).toBeCloseTo(c.end - c.start - 1, 8);
  expect(() => windowPlan(p, NaN, 1)).toThrow();
  expect(() => windowPlan(p, 2, 1)).toThrow();
});

test('a heard overlapping mix remains auditable after edits and validates every captured reference', () => {
  const p = duplicateClip(makeProject(), '1');
  p.segments[0].gain = 0.4;
  const note = {...capture(p, 1, 0, 0, 'fix', true, false), id: '1'};
  expect(note.anchor?.references).toHaveLength(2);
  const doc = commit(openDocument(p), removeClip(p, '1'), 'Remove heard clip');
  const audition = referencePlan(doc, note);
  expect(audition.plan.clips.filter(c => ['1', '5'].includes(c.id))).toHaveLength(2);
  expect(audition.plan.clips.find(c => c.id === '1')?.gain).toBe(0.4);
  expect(audition.focusStart).toBe(0.75);
  const broken = structuredClone(note);
  broken.anchor!.references[0].src = 'assets/missing.wav';
  expect(() => referencePlan(doc, broken)).toThrow('does not match');
  const silence = {...capture({...p, muted: p.segments.map(c => c.speaker)}, 1, 0, 0, 'fix', true, false), id: '2'};
  expect(
    referencePlan(openDocument({...p, muted: p.segments.map(c => c.speaker)}), silence).plan.clips.every(
      c => c.gain === 0,
    ),
  ).toBe(true);
});

test('audition plans accept only known immutable assets within the renderer bounds', () => {
  const p = makeProject(),
    plan = windowPlan(p, 0, 1),
    allowed = new Map(p.assets.map(a => [a.src, a.duration]));
  expect(validatePlan(JSON.stringify(plan), allowed)).toEqual(plan);
  expect(() =>
    validatePlan(JSON.stringify({...plan, clips: [{...plan.clips[0], src: 'app:/data/../../../secret'}]}), allowed),
  ).toThrow();
  expect(() => validatePlan(JSON.stringify({...plan, clips: [{...plan.clips[0], sourceEnd: 100}]}), allowed)).toThrow();
  expect(() =>
    validatePlan(JSON.stringify({...plan, clips: [{...plan.clips[0], sourceStart: 100, sourceEnd: 101}]}), allowed),
  ).toThrow();
  expect(() => validatePlan(JSON.stringify({...plan, clips: [plan.clips[0], plan.clips[0]]}), allowed)).toThrow();
  expect(() =>
    validatePlan(JSON.stringify({...plan, clips: Array.from({length: 2001}, () => plan.clips[0])}), allowed),
  ).toThrow();
});
