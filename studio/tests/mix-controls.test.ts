import {describe, test, expect} from 'bun:test';
import {makeProject, openDocument, renderSpec, currentProject, commit} from '../model';
import {
  DEFAULT_DUCK,
  duckCurve,
  duckGain,
  editClipMix,
  mergedSpeech,
  mixGain,
  sliceRenderPlan,
  type VoiceRegion,
} from '../mix-controls';
import {CUE_DUCK} from '../script';
import {packDocument, unpackDocumentForEditing} from '../document-codec';
import {mergeTimeline} from '../sync-merge';
function project() {
  const p = makeProject(),
    voice = {...p.segments[0], start: 2, end: 4, sourceStart: 0, sourceEnd: 2},
    bed = {...p.segments[1], id: 'bed', speaker: 'Music', start: 0, end: 8, sourceStart: 0, sourceEnd: 8};
  return {...p, duration: 8, segments: [voice, bed]};
}
test('music fades and scheduled voice ducking keep the original clock through contextual auditions', () => {
  const p = editClipMix(project(), 'bed', 'music', {
      fadeIn: 1,
      fadeOut: 1,
      duck: {floor: 0.2, attack: 0.5, release: 0.5},
    }),
    plan = renderSpec(p),
    spec = plan.clips[1].mix!;
  expect(plan.speech).toEqual([{start: 2, end: 4}]);
  expect(mixGain(spec, 0.5, plan.speech!, 0, 0)).toBe(0.5);
  expect(mixGain(spec, 3, plan.speech!, 0, 0)).toBe(0.2);
  expect(mixGain(spec, 5, plan.speech!, 0, 0)).toBe(1);
  expect(mixGain(spec, 7.5, plan.speech!, 0, 0)).toBe(0.5);
  const slice = sliceRenderPlan(plan, 2.5, 3.5),
    bed = slice.clips.find(c => c.id === 'bed')!;
  expect(slice.origin).toBe(2.5);
  expect(bed.mix!.offset).toBe(2.5);
  expect(mixGain(bed.mix!, 0.2, slice.speech!, slice.origin!, bed.start)).toBe(mixGain(spec, 2.7, plan.speech!, 0, 0));
  expect(renderSpec({...p, muted: [p.segments[0].speaker]}).speech).toEqual([]);
  expect(renderSpec(p, 'Music').speech).toEqual([]);
  expect(
    renderSpec({...p, segments: p.segments.map(c => (c.id === p.segments[0].id ? {...c, gain: 0} : c))}).speech,
  ).toEqual([]);
});
test('mix controls are reversible retained history and independent remote mix choices are explicit', () => {
  const p = project(),
    local = editClipMix(p, 'bed', 'music', {fadeIn: 1, fadeOut: 2}),
    remote = editClipMix(p, 'bed', 'music', {fadeIn: 2, fadeOut: 1}),
    merged = mergeTimeline(p, local, remote);
  expect(merged.ready).toBe(false);
  expect(merged.conflicts[0].group).toBe('mix controls');
  const doc = commit(openDocument(p), local, 'Music fades'),
    saved = currentProject(unpackDocumentForEditing(packDocument(doc)));
  expect(saved.segments[1].mix).toEqual(local.segments[1].mix);
  expect(Object.isFrozen(saved.segments[1].mix)).toBe(true);
  expect(() =>
    editClipMix(p, 'bed', 'speech', {fadeIn: 0, fadeOut: 0, duck: {floor: 0.2, attack: 0.1, release: 0.3}}),
  ).toThrow('music bed');
});

// Round 5: the bed must not swell in the short pauses between spoken lines ("growth in music volume during
// short pauses all through out"). The default duck holds through pauses under 2 s; a 3 s gap and a [GAP]
// scene break (an `open` region) still release; attack and release are eased (raised cosine).
describe('round 5: the default duck holds through short pauses', () => {
  // Voice regions with 0.3–1.5 s pauses, then a 3 s gap, then a 1.5 s [GAP] scene break, then a last line.
  const pauses = [0.3, 0.5, 0.75, 1, 1.5];
  const regions: VoiceRegion[] = [];
  let at = 1;
  for (const pause of pauses) {
    regions.push({start: at, end: at + 2});
    at += 2 + pause;
  }
  regions.push({start: at, end: at + 2});
  const long = {from: at + 2, to: at + 5};
  at += 5;
  regions.push({start: at, end: at + 2, open: true});
  const scene = {from: at + 2, to: at + 3.5};
  at += 3.5;
  regions.push({start: at, end: at + 2});
  const db = (gain: number) => 20 * Math.log10(gain / DEFAULT_DUCK.floor);
  const peak = (from: number, to: number) => {
    let top = 0;
    for (let t = from; t <= to; t += 0.005) top = Math.max(top, duckGain(regions, t, DEFAULT_DUCK));
    return top;
  };

  test('defaults: 25% floor, 0.3 s attack, 1.5 s release, 2 s hold', () => {
    expect(DEFAULT_DUCK).toEqual({floor: 0.25, attack: 0.3, release: 1.5, hold: 2});
    expect(CUE_DUCK).toEqual(DEFAULT_DUCK);
  });
  test('every pause of 0.3–1.5 s between lines keeps the bed within 1 dB of its ducked level', () => {
    for (let i = 0; i < pauses.length; i++) expect(db(peak(regions[i].end, regions[i + 1].start))).toBeLessThan(1);
  });
  test('a 3 s gap releases the bed fully; a [GAP] scene break releases even though it is shorter than hold', () => {
    expect(peak(long.from, long.to)).toBeCloseTo(1, 6);
    expect(db(peak(scene.from, scene.to))).toBeGreaterThan(6);
    // The same 1.5 s gap without the scene break is held.
    expect(
      duckGain(
        regions.map(r => ({start: r.start, end: r.end})),
        scene.from + 0.75,
        DEFAULT_DUCK,
      ),
    ).toBe(0.25);
  });
  test('the release eases out of the floor and into full level (no corners)', () => {
    const start = long.from,
      level = (t: number) => duckGain(regions, t, DEFAULT_DUCK);
    // Half-way through the 1.5 s release the bed is half-way up; the first and last 0.1 s move much less
    // than a straight line would (0.05 of the range each).
    expect(level(start + 0.75)).toBeCloseTo(0.25 + 0.75 * 0.5, 9);
    expect(level(start + 0.1) - 0.25).toBeLessThan(0.75 * 0.02);
    expect(1 - level(start + 1.4)).toBeLessThan(0.75 * 0.02);
    expect(duckCurve(0)).toBe(0);
    expect(duckCurve(1)).toBe(1);
  });
  test('voice regions before a [GAP] marker are open', () => {
    const project = {
      ...makeProject(),
      // The sample's first pause runs 4.94–5.44 s.
      markers: [{id: 'gap-1', kind: 'gap' as const, at: 5.2, label: '', gap: 1}],
    };
    const regions = mergedSpeech(project);
    const opened = regions.filter(r => r.open);
    expect(opened.length).toBe(1);
    expect(opened[0].end).toBeLessThanOrEqual(5.2);
    expect(regions[regions.indexOf(opened[0]) + 1].start).toBeGreaterThanOrEqual(5.2);
  });
});
