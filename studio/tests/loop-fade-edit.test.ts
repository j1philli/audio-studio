/**
 * DEV-48: changing a loop piece's fades must not silence it. A fade edit drops the piece's clock (its fades
 * then apply to the piece alone); its loop seam and gain automation, which sit on that clock, move with it.
 * Before the fix the seam stayed on the old clock, lay before the piece's own time 0, and the equal-power
 * seam gain was 0 for every frame of the piece.
 */
import {expect, test} from 'bun:test';
import {mixClip, samplePlan} from '../../service/render-mix';
import {episodeProject} from '../episode-project';
import {
  automationDb,
  editClipMix,
  MAX_AUTOMATION_POINTS,
  shiftAutomation,
  shiftSplice,
  type AutomationPoint,
} from '../mix-controls';
import {renderSpec, type Project} from '../model';
import {planScript} from '../script';

const LOOP = '20000000-0000-4000-8000-000000000001',
  LINE = '10000000-0000-4000-8000-000000000001',
  track = {id: LOOP, title: 'Loop', duration: 3};

/** A 12 s line over a 3 s track looped with 0.25 s seams: four pieces, three of them past the bed's start. */
function looped(): Project {
  const plan = planScript(
    '[MUSIC: Loop | bed start | loop xfade 0.25]\nMaya: Hi.',
    [{name: 'Maya', voiceId: 'maya', personality: ''}],
    {library: [track]},
  );
  expect(plan.issues).toEqual([]);
  return episodeProject({
    id: LINE,
    status: 'ready_for_review',
    title: 'Fixture',
    show: {id: LINE, name: 'Fixture'},
    pause: 0,
    lines: [{...plan.lines[0], jobId: LINE, originalJobId: LINE, project: {duration: 12, peaks: [0.2]}}],
    cues: plan.cues,
    music: [
      {
        ...track,
        src: `app:/data/recordings/${LOOP}.wav`,
        peaks: [0.4],
        credit: {
          id: LOOP,
          catalog: 'owner',
          title: 'Loop',
          creator: 'Owner',
          source: '',
          license: 'Owned',
          licenseVersion: '',
          licenseURL: '',
          attribution: '',
          retrieved: 1,
          ownerLicense: {licensor: 'Owner', name: 'Owned', type: 'owned', excerpt: 'Use.'},
        },
      },
    ],
  } as any) as Project;
}
/** The service kernel's output for one clip over a constant source: frames, and frames that are not silent. */
function rendered(project: Project, id: string) {
  const plan = samplePlan(renderSpec(project)),
    clip = plan.clips.find(c => c.id === id)!,
    source = new Int16Array(2 * clip.length).fill(16384),
    out = new Float32Array(2 * clip.length);
  mixClip(out, clip.start, clip, clip.start, source, clip.length, plan.speech, plan.origin);
  let audible = 0;
  for (let i = 0; i < out.length; i += 2) if (out[i] !== 0) audible++;
  return {frames: clip.length, audible, out};
}

test('a fade edit on a later loop piece keeps it audible, with its seams at its own edges', () => {
  const project = looped(),
    pieces = project.segments.filter(s => s.role === 'music');
  expect(pieces.length).toBeGreaterThanOrEqual(3);
  for (const piece of pieces.slice(1)) {
    expect(piece.mix?.clock?.offset).toBeGreaterThan(0);
    const before = rendered(project, piece.id),
      edited = editClipMix(project, piece.id, 'music', {
        fadeIn: 0.5,
        fadeOut: piece.mix!.fadeOut,
        ...(piece.mix!.duck ? {duck: piece.mix!.duck} : {}),
      }),
      after = rendered(edited, piece.id),
      mix = edited.segments.find(s => s.id === piece.id)!.mix!;
    expect(before.audible).toBeGreaterThan(before.frames * 0.95);
    expect(after.audible).toBeGreaterThan(after.frames * 0.95);
    // Fades now apply to this piece alone; its seam moved onto its own time.
    expect(mix.clock).toBeUndefined();
    expect(mix.splice?.from).toBeCloseTo(piece.mix!.splice!.from - piece.mix!.clock!.offset, 6);
    expect(mix.splice?.to).toBeCloseTo(piece.mix!.splice!.to - piece.mix!.clock!.offset, 6);
    // Away from its new 0.5 s fade-in the piece sounds as before.
    const settled = Math.round(0.75 * 44100);
    for (let i = 2 * settled; i < before.out.length - 2 * 44100; i += 2 * 997)
      expect(after.out[i]).toBeCloseTo(before.out[i], 5);
  }
});

test('unchanged fades keep a piece’s clock, seam and automation as they are', () => {
  const project = looped(),
    piece = project.segments.filter(s => s.role === 'music')[2],
    edited = editClipMix(project, piece.id, 'music', {fadeIn: piece.mix!.fadeIn, fadeOut: piece.mix!.fadeOut});
  const mix = edited.segments.find(s => s.id === piece.id)!.mix!;
  expect(mix.clock).toEqual(piece.mix!.clock!);
  expect(mix.splice).toEqual(piece.mix!.splice!);
});

test('moved automation keeps the envelope from the piece’s start on, mid-ramp included', () => {
  const points: AutomationPoint[] = [
    {at: 1, gainDb: -6, ramp: 2},
    {at: 4, gainDb: 3, ramp: 4},
    {at: 9, gainDb: -12, ramp: 0},
  ];
  for (const shift of [0.5, 2, 4, 6.5, 9, 10]) {
    const moved = shiftAutomation(points, shift)!;
    for (let t = 0; t <= 12; t += 0.125)
      expect([shift, t, automationDb(moved, t)]).toEqual([
        shift,
        t,
        expect.closeTo(automationDb(points, t + shift), 5),
      ]);
  }
});

test('a moved seam fades at the piece’s own edges; a seam entirely before the piece is dropped', () => {
  expect(shiftSplice({from: 5.5, to: 8.75, in: 0.25, out: 0.25}, 5.5)).toEqual({
    from: 0,
    to: 3.25,
    in: 0.25,
    out: 0.25,
  });
  // A fade-in that began before the piece keeps only its remaining part.
  expect(shiftSplice({from: 5.5, to: 8.75, in: 0.25, out: 0.25}, 5.6)).toEqual({
    from: 0,
    to: 3.15,
    in: 0.15,
    out: 0.25,
  });
  expect(shiftSplice({from: 0, to: 3, in: 0.25, out: 0.25}, 3.5)).toBeUndefined();
});

test('moving automation adds no point a crossfade would not: a ramp starting at the cut moves as it is', () => {
  expect(shiftAutomation([{at: 2, gainDb: -6, ramp: 1}], 2)).toEqual([{at: 0, gainDb: -6, ramp: 1}]);
  expect(shiftAutomation([{at: 1, gainDb: 0, ramp: 0}], 2)).toEqual([]);
  // A ramp running at the cut needs two points; with a full list that is one too many, and the edit says so.
  const full: AutomationPoint[] = Array.from({length: MAX_AUTOMATION_POINTS}, (_, i) => ({
    at: i * 0.01,
    gainDb: -(i % 7),
    ramp: 0.5,
  }));
  expect(shiftAutomation(full, 0.005)).toBeUndefined();
  const project = looped(),
    piece = project.segments.filter(s => s.role === 'music')[1],
    offset = piece.mix!.clock!.offset,
    crowded = {
      ...project,
      segments: project.segments.map(s =>
        s.id === piece.id
          ? {...s, mix: {...s.mix!, automation: full.map(p => ({...p, at: p.at + offset - 0.005}))}}
          : s,
      ),
    };
  expect(() => editClipMix(crowded, piece.id, 'music', {fadeIn: 0.5, fadeOut: piece.mix!.fadeOut})).toThrow(
    'too many volume moves',
  );
});

test('a loop piece an earlier build silenced (clock dropped, seam left behind) is healed by its next fade edit', () => {
  const project = looped();
  for (const piece of project.segments.filter(s => s.role === 'music').slice(1)) {
    // What the old editClipMix stored: the new fades, the clock dropped, the seam left on the old clock.
    const {clock: _clock, ...rest} = piece.mix!,
      broken = {
        ...project,
        segments: project.segments.map(s => (s.id === piece.id ? {...s, mix: {...rest, fadeIn: 0.5}} : s)),
      };
    const silenced = rendered(broken, piece.id);
    expect(silenced.audible).toBeLessThan(silenced.frames / 2);
    const healed = editClipMix(broken, piece.id, 'music', {fadeIn: 0.4, fadeOut: piece.mix!.fadeOut}),
      after = rendered(healed, piece.id);
    expect(after.audible).toBeGreaterThan(after.frames * 0.95);
    expect(healed.segments.find(s => s.id === piece.id)!.mix!.splice?.from).toBe(0);
  }
  // A clip with no clock whose seam lies inside it is left as it is.
  const piece = project.segments.filter(s => s.role === 'music')[0],
    own = {from: 0.5, to: 2, in: 0.25, out: 0.25},
    plain = {
      ...project,
      segments: project.segments.map(s => (s.id === piece.id ? {...s, mix: {fadeIn: 0, fadeOut: 0, splice: own}} : s)),
    };
  expect(
    editClipMix(plain, piece.id, 'music', {fadeIn: 0.1, fadeOut: 0}).segments.find(s => s.id === piece.id)!.mix!.splice,
  ).toEqual(own);
});

test('a fade edit moves a piece’s automation with its seam; unchanged fades keep both', () => {
  const project = looped(),
    piece = project.segments.filter(s => s.role === 'music')[2],
    offset = piece.mix!.clock!.offset,
    automation: AutomationPoint[] = [
      {at: offset - 1, gainDb: -6, ramp: 2},
      {at: offset + 1.5, gainDb: 0, ramp: 0},
    ],
    withMoves = {
      ...project,
      segments: project.segments.map(s => (s.id === piece.id ? {...s, mix: {...s.mix!, automation}} : s)),
    },
    same = editClipMix(withMoves, piece.id, 'music', {fadeIn: piece.mix!.fadeIn, fadeOut: piece.mix!.fadeOut}),
    moved = editClipMix(withMoves, piece.id, 'music', {fadeIn: 0.5, fadeOut: piece.mix!.fadeOut}),
    mix = (p: Project) => p.segments.find(s => s.id === piece.id)!.mix!;
  expect(mix(same).automation).toEqual(automation);
  expect(mix(same).clock).toEqual(piece.mix!.clock!);
  for (let t = 0; t <= 3; t += 0.25)
    expect(automationDb(mix(moved).automation!, t)).toBeCloseTo(automationDb(automation, t + offset), 6);
});
