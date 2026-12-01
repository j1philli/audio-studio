/**
 * R4a (round 4, lane A): clip-relative automation on moved loop pieces (gap 7), the master gain (gap 10) and the
 * crossfade edit after generation (carried from Jace 2). Each is project data, so the app kernel (`mixGain`), the
 * service kernel (`service/render-mix.ts`, checked here and in `service/r4a-mix.test.ts`) and the native kernel
 * (`tools/audio-test`, fed the plan fixture written here) render it the same way.
 */
import {test, expect} from 'bun:test';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {planScript} from '../script';
import {episodeProject} from '../episode-project';
import {commit, currentProject, openDocument, renderSpec, type Project} from '../model';
import {
  dbToGain,
  editAutomation,
  mixGain,
  rebaseSplice,
  segmentMix,
  sliceRenderPlan,
  type RenderClip,
  type RenderPlan,
} from '../mix-controls';
import {crossfadeClips, editClipAutomation, editMaster} from '../mix-edits';
import {projectIdentity, proposalPlan, proposalAudition} from '../proposals';
import {packDocument, unpackDocument} from '../document-codec';
import {mergeTimeline} from '../sync-merge';
import {validatePlan} from '../audition';
import {heardPlan} from '../review-audio';
import {mailboxView} from '../proposal-mailbox';
import {applyMaster, mixClip, samplePlan, toPcm16} from '../../service/render-mix';

const BED = '30000000-0000-4000-8000-000000000001',
  OTHER = '30000000-0000-4000-8000-000000000002',
  LONG = '30000000-0000-4000-8000-000000000003',
  uuid = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const credit = (id: string, title: string) => ({
  id,
  catalog: 'owner' as const,
  title,
  creator: 'House band',
  source: '',
  license: 'Library blanket',
  licenseVersion: '',
  licenseURL: '',
  attribution: 'Music by the House band',
  retrieved: 1,
  ownerLicense: {licensor: 'Label', name: 'Library blanket', type: 'library' as const, excerpt: 'Podcast use.'},
});
/** A generated episode from script lines: 1 s lines, 0.75 s pauses; Bed is 4 s long (so it loops), Other and Long 20 s. */
function episode(lines: string[]): Project {
  const plan = planScript(lines.join('\n'), [{name: 'Maya', voiceId: 'v-maya', personality: ''}], {
    library: [
      {id: BED, title: 'Bed', duration: 4},
      {id: OTHER, title: 'Other', duration: 20},
      {id: LONG, title: 'Long', duration: 20},
    ],
  });
  expect(plan.issues).toEqual([]);
  return episodeProject({
    id: uuid(1),
    status: 'ready_for_review',
    title: 'Jace 3',
    show: {id: uuid(2), name: 'Show'},
    pause: 0.75,
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: uuid(10 + i),
      originalJobId: uuid(10 + i),
      project: {duration: 1, peaks: [0.2]},
    })),
    cues: plan.cues,
    music: [
      {id: BED, src: `app:/data/recordings/${BED}.wav`, duration: 4, peaks: [0.1], credit: credit(BED, 'Bed')},
      {id: OTHER, src: `app:/data/recordings/${OTHER}.wav`, duration: 20, peaks: [0.1], credit: credit(OTHER, 'Other')},
      {id: LONG, src: `app:/data/recordings/${LONG}.wav`, duration: 20, peaks: [0.1], credit: credit(LONG, 'Long')},
    ],
  });
}
const propose = (p: Project, operations: unknown[]) =>
  proposalPlan(p, {
    id: crypto.randomUUID(),
    source: p.src,
    revision: p.revision,
    base: projectIdentity(p),
    label: 'R4a',
    explanation: '',
    operations,
  }).after;
/** A clip's mix level (fades × seam × automation; no ducking here) at episode second `t`, from the app kernel. */
function level(p: Project, id: string, t: number) {
  const plan = renderSpec(p),
    clip = plan.clips.find(c => c.id === id)!;
  return clip.mix ? mixGain(clip.mix, t - clip.start, plan.speech ?? [], plan.origin ?? 0, clip.start) : 1;
}
/** The service kernel's multiplier for one clip at episode second `t` (a 0.5 DC source, away from clip edges). */
function serviceLevel(plan: RenderPlan, id: string, t: number) {
  const sampled = samplePlan(plan),
    clip = sampled.clips.find(c => c.id === id)!,
    frame = Math.round(t * 44100),
    out = new Float32Array(2);
  mixClip(out, frame, clip, frame, new Int16Array([16384, 16384]), 1, sampled.speech, sampled.origin);
  return out[0] / 0.5 / clip.gain;
}

// ---- Gap 7: automation on moved loop pieces ----------------------------------------------------------------------

/** Jace 3's Last and First Light bed: an un-ducked looping bed with a dip cued while it plays. */
const loopLines = [
  '[MUSIC: Bed | bed start | gain 1 | fade 0 | no duck]',
  'Maya: One.',
  'Maya: Two.',
  '[MUSIC: Bed | dip -6dB over 0.5 | hold 1 | back over 0.5]',
  'Maya: Three.',
  'Maya: Four.',
  'Maya: Five.',
  'Maya: Six.',
  'Maya: Seven.',
  'Maya: Eight.',
  '[MUSIC: Bed | bed stop]',
];

test('gap 7: dips written on a moved and split loop piece’s own clock land where the docs say', () => {
  const p = episode(loopLines),
    pieces = p.segments.filter(s => s.assetId === BED);
  // 13.25 s of bed from a 4 s track: four loop pieces 0.25 s apart on one bed clock.
  expect(pieces.map(s => [s.id, s.start, s.mix!.clock!.offset])).toEqual([
    ['9', 0, 0],
    ['10', 3.75, 3.75],
    ['11', 7.5, 7.5],
    ['12', 11.25, 11.25],
  ]);
  // Pod Bot's loop fix, then dips added afterwards on the moved and split pieces (times from each clip's start).
  const fixed = propose(p, [
      {kind: 'timing', clip: '10', start: 3.75, sourceStart: 0, sourceEnd: 3}, // stop before the silent tail
      {kind: 'timing', clip: '11', start: 6.5, sourceStart: 0, sourceEnd: 4}, // loop 0.25 s before it ends
      {kind: 'split', clip: '11', at: 8.5}, // right piece: clip 13
    ]),
    dipped = propose(fixed, [
      {
        kind: 'automation',
        clip: '11',
        automation: [
          {at: 0.5, gainDb: -6, ramp: 0},
          {at: 1, gainDb: 0, ramp: 0},
        ],
      },
      {
        kind: 'automation',
        clip: '13',
        automation: [
          {at: 0.5, gainDb: -8, ramp: 0.5},
          {at: 1.5, gainDb: 0, ramp: 0.5},
        ],
      },
    ]);
  // The moved piece keeps its bed clock (so its seam and the cued envelope stay continuous with the audio)…
  expect(fixed.segments.find(s => s.id === '11')!.mix!.clock).toEqual({offset: 7.5, span: 13.25});
  expect(fixed.segments.find(s => s.id === '13')!.mix!.clock).toEqual({offset: 9.5, span: 13.25});
  // …and the operation adds that offset, so the stored points are exactly Pod Bot's hand workaround.
  expect(dipped.segments.find(s => s.id === '11')!.mix!.automation).toEqual([
    {at: 8, gainDb: -6, ramp: 0},
    {at: 8.5, gainDb: 0, ramp: 0},
  ]);
  expect(dipped).toEqual(
    editAutomation(
      editAutomation(fixed, '11', [
        {at: 8, gainDb: -6, ramp: 0},
        {at: 8.5, gainDb: 0, ramp: 0},
      ]),
      '13',
      [
        {at: 10, gainDb: -8, ramp: 0.5},
        {at: 11, gainDb: 0, ramp: 0.5},
      ],
    ),
  );
  // Heard: clip 11 starts at 6.5 s, so its dip is 7.0–7.5 s; clip 13 starts at 8.5 s, so it ramps to −8 dB from 9 s.
  const ratio = (t: number, id: string) => level(dipped, id, t) / level(fixed, id, t);
  expect(ratio(6.9, '11')).toBeCloseTo(1, 9);
  expect(ratio(7.25, '11')).toBeCloseTo(dbToGain(-6), 9);
  expect(ratio(7.6, '11')).toBeCloseTo(1, 9);
  expect(ratio(8.9, '13')).toBeCloseTo(1, 9);
  expect(ratio(9.25, '13')).toBeCloseTo(dbToGain(-4), 9);
  expect(ratio(9.75, '13')).toBeCloseTo(dbToGain(-8), 9);
  expect(ratio(10.25, '13')).toBeCloseTo(dbToGain(-4), 9);
  expect(ratio(10.4, '13')).toBeCloseTo(dbToGain(-1.6), 9);
  // The service kernel agrees with the app kernel at every point.
  const plan = renderSpec(dipped);
  for (const [id, t] of [
    ['11', 7.25],
    ['11', 7.6],
    ['13', 9.25],
    ['13', 9.75],
    ['13', 10.25],
  ] as const)
    expect(serviceLevel(plan, id, t)).toBeCloseTo(level(dipped, id, t), 5);
  // Clock-relative times (the old docs' reading) still mean the clip's own time on a clip that starts at clock 0.
  expect(editClipAutomation(p, '9', [{at: 1, gainDb: -3, ramp: 0}])).toEqual(
    editAutomation(p, '9', [{at: 1, gainDb: -3, ramp: 0}]),
  );
});

test('gap 7: a timing trim moves the loop seam with the piece’s edge, so the shortened piece fades instead of cutting', () => {
  const p = episode(loopLines),
    piece = p.segments.find(s => s.id === '10')!;
  expect(piece.mix!.splice).toEqual({from: 3.75, to: 7.75, in: 0.25, out: 0.25});
  const trimmed = propose(p, [{kind: 'timing', clip: '10', start: 3.75, sourceStart: 0, sourceEnd: 3}]),
    moved = propose(p, [{kind: 'timing', clip: '10', start: 4, sourceStart: 0, sourceEnd: 4}]),
    headTrimmed = propose(p, [{kind: 'timing', clip: '10', start: 4.75, sourceStart: 1, sourceEnd: 4}]);
  expect(trimmed.segments.find(s => s.id === '10')!.mix!.splice).toEqual({from: 3.75, to: 6.75, in: 0.25, out: 0.25});
  // The trimmed piece's last 0.25 s is the seam's equal-power fade-out (it used to stop at full level).
  expect(level(trimmed, '10', 6.625)).toBeCloseTo(Math.sin(Math.PI / 4), 6);
  expect(level(trimmed, '10', 6.5)).toBeCloseTo(1, 9);
  // A move alone keeps the seam byte for byte; a head trim moves the seam's fade-in to the new head.
  expect(moved.segments.find(s => s.id === '10')!.mix).toEqual(piece.mix);
  expect(headTrimmed.segments.find(s => s.id === '10')!.mix!.splice).toEqual({
    from: 4.75,
    to: 7.75,
    in: 0.25,
    out: 0.25,
  });
  expect(rebaseSplice({from: 0, to: 4, in: 0.25, out: 0.25}, {from: 0, to: 4}, {from: 0, to: 0.3})).toEqual({
    from: 0,
    to: 0.3,
    in: 0.25,
    out: 0.05,
  });
  expect(rebaseSplice({from: 0, to: 4, in: 0.25, out: 0}, {from: 0, to: 4}, {from: 0, to: 0.01})).toBeUndefined();
});

// ---- Gap 10: master gain --------------------------------------------------------------------------------------------

test('gap 10: one master operation replaces per-clip headroom cuts, in the plan every renderer reads', () => {
  const p = episode(loopLines),
    mastered = propose(p, [{kind: 'master', gainDb: -6}]);
  expect(mastered.master).toEqual({gainDb: -6});
  expect(mastered.segments).toEqual(p.segments);
  expect(renderSpec(p).master).toBeUndefined();
  expect(renderSpec(mastered).master).toBeCloseTo(dbToGain(-6), 12);
  // The same plan, sliced for auditions and heard windows, keeps it; validators accept it and refuse nonsense.
  const sliced = sliceRenderPlan(renderSpec(mastered), 1, 3);
  expect(sliced.master).toBe(renderSpec(mastered).master);
  expect(heardPlan.safeParse({...sliced, clips: []}).success).toBe(true);
  expect(heardPlan.safeParse({...sliced, clips: [], master: 5}).success).toBe(false);
  const assets = new Map(p.assets.map(a => [a.src, a.duration]));
  expect(validatePlan(JSON.stringify(sliced), assets).master).toBe(sliced.master);
  expect(() => validatePlan(JSON.stringify({...sliced, master: 0}), assets)).toThrow('master');
  expect(() => samplePlan({...sliced, master: -1})).toThrow('Invalid master gain.');
  // 0 dB removes the field, restoring the original bytes and identity; out-of-range values are refused.
  expect(editMaster(mastered, 0)).toEqual(p);
  expect(projectIdentity(editMaster(mastered, 0))).toBe(projectIdentity(p));
  expect(projectIdentity(mastered)).not.toBe(projectIdentity(p));
  expect(() => propose(p, [{kind: 'master', gainDb: -25}])).toThrow();
  expect(() => propose(p, [{kind: 'master', gainDb: 12.5}])).toThrow();
  // A master-only change is a real history entry; it survives the archive codec and three-way merges.
  const doc = commit(openDocument(p), mastered, 'Headroom');
  expect(currentProject(doc).master).toEqual({gainDb: -6});
  expect(currentProject(unpackDocument(packDocument(doc))).master).toEqual({gainDb: -6});
  expect(currentProject(unpackDocument(packDocument(openDocument(p)))).master).toBeUndefined();
  const packed = packDocument(doc);
  packed.states.at(-1)!.header.master = {gainDb: 40};
  expect(() => unpackDocument(packed)).toThrow('incomplete');
  expect(mergeTimeline(p, mastered, p).project.master).toEqual({gainDb: -6});
  expect(mergeTimeline(mastered, mastered, p).project.master).toBeUndefined();
  const both = mergeTimeline(p, mastered, editMaster(p, -3));
  expect(both.conflicts.map(c => c.group)).toEqual(['master level']);
  // The owner reviews it: never automatic, labelled for the whole episode, auditioned over the whole range.
  const proposal = {
    id: crypto.randomUUID(),
    source: p.src,
    revision: p.revision,
    base: projectIdentity(p),
    label: 'Headroom',
    explanation: '',
    operations: [{kind: 'master', gainDb: -6}],
  };
  expect(proposalAudition(openDocument(p), proposal, false).focusIds).toEqual([]);
  const mailbox = mailboxView(openDocument(p), {
    version: 1,
    source: p.src,
    entries: [
      {
        proposal: proposal as never,
        service: 'test',
        remote: 'pending',
        decision: null,
        acknowledged: false,
      },
    ],
  });
  expect(mailbox.items[0].changes).toEqual([{id: '0', clip: '', label: 'Master level -6.0 dB', text: 'Whole episode'}]);
});

test('gap 10: the service kernel applies master gain to the sum before the soft-clip guard (and to stems)', () => {
  // Two clips, each a 0.5 DC source at unity: a 1.0 sum. −6 dB on the master equals −6 dB on every clip.
  const clip = (id: string, gain: number): RenderClip => ({id, src: id, start: 0, sourceStart: 0, sourceEnd: 1, gain}),
    render = (plan: RenderPlan) => {
      const sampled = samplePlan(plan),
        out = new Float32Array(2),
        pcm = new Int16Array(2),
        stats = {peak: 0, clipped: 0, limited: 0};
      for (const c of sampled.clips) mixClip(out, 22050, c, 22050, new Int16Array([16384, 16384]), 1, [], 0);
      applyMaster(out, sampled.master);
      toPcm16(out, pcm, stats);
      return {value: pcm[0], stats};
    },
    cut = dbToGain(-6);
  const perClip = render({duration: 1, clips: [clip('a', cut), clip('b', cut)]}),
    master = render({duration: 1, clips: [clip('a', 1), clip('b', 1)], master: cut}),
    unity = render({duration: 1, clips: [clip('a', 1), clip('b', 1)]}),
    hot = render({duration: 1, clips: [clip('a', 1), clip('b', 1)], master: dbToGain(6)});
  expect(Math.abs(master.value - perClip.value)).toBeLessThanOrEqual(1);
  expect(master.stats.limited).toBe(0);
  // Without the master cut the 1.0 sum is softened by the guard; with +6 dB it is past full scale but never clips.
  expect(unity.stats.limited).toBe(2);
  expect(hot.stats.clipped).toBe(2);
  expect(hot.value).toBeLessThanOrEqual(32767);
  expect(hot.stats.limited).toBe(2);
  expect(hot.stats.peak).toBeCloseTo(2 * dbToGain(6) * 0.5, 5);
});

// ---- Crossfade edit after generation ---------------------------------------------------------------------------

const xfadeLines = (crossfade: string) => [
  '[MUSIC: Long | bed start | gain 1 | no duck]',
  'Maya: One.',
  'Maya: Two.',
  '[MUSIC: Long | bed stop]',
  `[MUSIC: Other | bed start | gain 1 | no duck${crossfade}]`,
  'Maya: Three.',
  'Maya: Four.',
  'Maya: Five.',
  'Maya: Six.',
  '[MUSIC: Other | bed stop]',
];

test('a crossfade operation after generation equals the script’s crossfade N', () => {
  const scripted = episode(xfadeLines(' | crossfade 2')),
    plain = episode(xfadeLines('')),
    bed = plain.segments.find(s => s.assetId === LONG)!,
    other = plain.segments.find(s => s.assetId === OTHER)!;
  // Plain stop/start: the bed fades out (3 s, linear) to the cue at 3.5 s; Other fades in (1 s) from it.
  expect([bed.end, other.start]).toEqual([3.5, 3.5]);
  const edited = propose(plain, [{kind: 'crossfade', from: bed.id, to: other.id, seconds: 2}]);
  expect(edited.segments).toEqual(scripted.segments);
  expect(edited.duration).toBe(scripted.duration);
  const music = edited.segments.filter(s => s.role === 'music');
  expect(music.map(s => [s.start, s.end, s.mix])).toEqual([
    [0, 5.5, {fadeIn: 1, fadeOut: 2, curveOut: 'equal-power'}],
    [3.5, 9.75, {fadeIn: 2, fadeOut: 3, curveIn: 'equal-power'}],
  ]);
  // Equal power: the two gains' squares sum to 1 through the crossfade.
  for (let t = 3.55; t < 5.5; t += 0.1) {
    const a = level(edited, bed.id, t),
      b = level(edited, other.id, t);
    expect(a * a + b * b).toBeCloseTo(1, 9);
  }
  // Idempotent shape: crossfading again with the same length changes nothing.
  expect(propose(edited, [{kind: 'crossfade', from: bed.id, to: other.id, seconds: 2}]).segments).toEqual(
    edited.segments,
  );
});

test('a crossfade joins loop pieces too (the incoming piece’s clock starts at its own start), and refuses bad pairs', () => {
  const p = episode(loopLines),
    // Pod Bot's loop fix as one crossfade: piece 10 ends early at src 3 (6.75 s) and piece 11 follows it.
    moved = propose(p, [
      {kind: 'timing', clip: '10', start: 3.75, sourceStart: 0, sourceEnd: 3},
      {kind: 'timing', clip: '11', start: 6.75, sourceStart: 0, sourceEnd: 4},
    ]),
    joined = propose(moved, [{kind: 'crossfade', from: '10', to: '11', seconds: 0.5}]),
    a = joined.segments.find(s => s.id === '10')!,
    b = joined.segments.find(s => s.id === '11')!;
  expect([a.end, a.sourceEnd, b.start]).toEqual([7.25, 3.5, 6.75]);
  const {automation: _bedMoves, ...outMix} = a.mix!;
  expect(outMix).toEqual({
    fadeIn: 0,
    fadeOut: 0.5,
    splice: {from: 3.75, to: 7.25, in: 0.25, out: 0},
    clock: {offset: 3.75, span: 7.25},
    curveOut: 'equal-power',
  });
  // The incoming piece's clock is re-based: its fade-in starts at its start, its seam fade-out into the next
  // piece stays at its end, and the bed's fade-out still ends where the bed ends (span − offset unchanged).
  expect(b.mix).toEqual({
    fadeIn: 0.5,
    fadeOut: 0,
    splice: {from: 0, to: 4, in: 0, out: 0.25},
    clock: {offset: 0, span: 5.75},
    curveIn: 'equal-power',
  });
  for (let t = 6.8; t < 7.25; t += 0.05) {
    const x = level(joined, '10', t),
      y = level(joined, '11', t);
    expect(x * x + y * y).toBeCloseTo(1, 9);
  }
  // Re-basing keeps an envelope in progress: a ramp under way at the piece's start continues exactly.
  const ramped = editAutomation(moved, '11', [{at: 7, gainDb: -12, ramp: 2}]),
    rebased = propose(ramped, [{kind: 'crossfade', from: '10', to: '11', seconds: 0.5}]);
  expect(rebased.segments.find(s => s.id === '11')!.mix!.automation).toEqual([
    {at: 0, gainDb: -3, ramp: 0},
    {at: 0, gainDb: -12, ramp: 1.5},
  ]);
  for (const t of [7.5, 8, 8.5, 9, 10])
    expect(level(rebased, '11', t) / level(joined, '11', t)).toBeCloseTo(
      level(ramped, '11', t) / level(moved, '11', t),
      9,
    );
  // Refusals: speech, the wrong order, a gap between the clips, too long, or past the outgoing clip's audio.
  expect(() => propose(p, [{kind: 'crossfade', from: '1', to: '9', seconds: 1}])).toThrow('not music');
  expect(() => propose(p, [{kind: 'crossfade', from: '10', to: '9', seconds: 1}])).toThrow('must start before');
  expect(() => propose(moved, [{kind: 'crossfade', from: '9', to: '11', seconds: 1}])).toThrow('A crossfade joins');
  expect(() => propose(p, [{kind: 'crossfade', from: '9', to: '10', seconds: 11}])).toThrow();
  expect(() => propose(p, [{kind: 'crossfade', from: '9', to: '10', seconds: 1}])).toThrow('only 0.25 s of audio');
  expect(segmentMix(b)!.offset).toBe(0);
});

test('the native kernel renders the crossfade and master plan fixture exactly as the app kernel', () => {
  const p = episode(xfadeLines('')),
    bed = p.segments.find(s => s.assetId === LONG)!,
    other = p.segments.find(s => s.assetId === OTHER)!,
    edited = propose(p, [
      {kind: 'crossfade', from: bed.id, to: other.id, seconds: 2},
      {kind: 'master', gainDb: -6},
    ]),
    plan = renderSpec(edited),
    sources: Record<string, [string, number]> = {
      [`app:/data/recordings/${LONG}.wav`]: ['app:/data/dc-r4a-bed.wav', 0.5],
      [`app:/data/recordings/${OTHER}.wav`]: ['app:/data/dc-r4a-other.wav', 0.25],
    },
    clips = plan.clips.filter(c => sources[c.src]),
    native = {duration: plan.duration, master: plan.master, clips: clips.map(c => ({...c, src: sources[c.src][0]}))},
    expected = Array.from({length: 97}, (_, i) => {
      const at = Math.round((0.05 + i * 0.1) * 1000) / 1000;
      return {
        at,
        level:
          plan.master! *
          clips
            .filter(c => at >= c.start + 0.01 && at < c.start + c.sourceEnd - c.sourceStart - 0.01)
            .reduce((sum, c) => sum + sources[c.src][1] * c.gain * mixGain(c.mix!, at - c.start, [], 0, c.start), 0),
      };
    }),
    fixture = {plan: native, expected},
    path = join(import.meta.dir, '../../tools/audio-test/r4a-mix-plan.json');
  if (process.env.UPDATE_R4A_FIXTURE === '1' || !existsSync(path))
    writeFileSync(path, JSON.stringify(fixture, null, 1) + '\n');
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(JSON.parse(JSON.stringify(fixture)));
  // Inside the 3.5–5.5 s crossfade: equal-power sines, under the −6 dB master.
  const mid = expected.find(e => e.at === 4.45)!.level,
    fade = (x: number) => Math.sin((x * Math.PI) / 2);
  expect(mid).toBeCloseTo(dbToGain(-6) * (0.5 * fade(1.05 / 2) + 0.25 * fade(0.95 / 2)), 9);
});
