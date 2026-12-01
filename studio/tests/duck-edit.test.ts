/**
 * R3a: duck edits on placed music. A `duck` operation (one clip, or every ducked music clip on a lane)
 * changes floor/attack/release/hold on music that is already placed, without regenerating anything. It is
 * project data, so the app kernel (`mixGain`), the native kernel (`tools/audio-test`, fed the plan fixture
 * checked here) and the service kernel (`service/duck-edit.test.ts`) all render it the same way.
 */
import {test, expect} from 'bun:test';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {planScript} from '../script';
import {episodeProject} from '../episode-project';
import {makeProject, renderSpec, type Project} from '../model';
import {DEFAULT_DUCK, duckedLaneClips, editDuck, mixGain, segmentMix} from '../mix-controls';
import {projectIdentity, proposalPlan, resolveLaneOperations} from '../proposals';
import {duckLabel} from '../proposal-mailbox';

const BED = '10000000-0000-4000-8000-000000000002',
  STING = '10000000-0000-4000-8000-000000000003',
  uuid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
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
/** Three 1 s lines with 0.75 s pauses under a bed that pumps (no hold), an un-ducked sting, then [GAP 2]. */
function pumpingEpisode(): Project {
  const plan = planScript(
    [
      '[MUSIC: Bed | bed start | gain 1 | fade 0]',
      'Maya: One.',
      'Maya: Two.',
      'Maya: Three.',
      '[MUSIC: Sting | sting | length 1]',
      '[GAP 2]',
      '[MUSIC: Bed | bed stop]',
    ].join('\n'),
    [{name: 'Maya', voiceId: 'v-maya', personality: ''}],
    {
      library: [
        {id: BED, title: 'Bed', duration: 20},
        {id: STING, title: 'Sting', duration: 5},
      ],
    },
  );
  expect(plan.issues).toEqual([]);
  return episodeProject({
    id: uuid(1),
    status: 'ready_for_review',
    title: 'Headroom',
    show: {id: uuid(2), name: 'Show'},
    pause: 0.75,
    duck: {floor: 0.2, attack: 0.2, release: 0.6},
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: uuid(10 + i),
      originalJobId: uuid(10 + i),
      project: {duration: 1, peaks: [0.2]},
    })),
    cues: plan.cues,
    music: [
      {id: BED, src: `app:/data/recordings/${BED}.wav`, duration: 20, peaks: [0.1], credit: credit(BED, 'Bed')},
      {id: STING, src: `app:/data/recordings/${STING}.wav`, duration: 5, peaks: [0.1], credit: credit(STING, 'Sting')},
    ],
  });
}
const propose = (p: Project, operations: unknown[]) =>
  proposalPlan(p, {
    id: crypto.randomUUID(),
    source: p.src,
    revision: p.revision,
    base: projectIdentity(p),
    label: 'Phrase ducking',
    explanation: '',
    operations: resolveLaneOperations(p, operations),
  }).after;
/** The bed's level (0–1, before its own gain) at episode second `t`, from the app's kernel. */
function bedLevel(p: Project, t: number) {
  const plan = renderSpec(p),
    bed = plan.clips.find(c => c.src.includes(BED))!;
  return mixGain(bed.mix!, t - bed.start, plan.speech!, plan.origin!, bed.start);
}

test('a duck edit merges into a placed music clip, turns ducking on from the default, and keeps its mix', () => {
  const p = pumpingEpisode(),
    bed = p.segments.find(s => s.assetId === BED)!,
    sting = p.segments.find(s => s.assetId === STING)!;
  const held = editDuck(p, bed.id, {hold: 2, attack: 0.3, release: 1});
  expect(held.segments.find(s => s.id === bed.id)!.mix).toEqual({
    fadeIn: 0,
    fadeOut: 0,
    duck: {floor: 0.2, attack: 0.3, release: 1, hold: 2},
  });
  // hold 0 removes hold, so the stored bytes match a clip that never had one.
  expect(editDuck(held, bed.id, {hold: 0}).segments.find(s => s.id === bed.id)!.mix!.duck).toEqual({
    floor: 0.2,
    attack: 0.3,
    release: 1,
  });
  // An un-ducked one-shot starts from the default duck and keeps its fade.
  expect(editDuck(p, sting.id, {floor: 0.1}).segments.find(s => s.id === sting.id)!.mix).toEqual({
    fadeIn: 0,
    fadeOut: 1,
    duck: {...DEFAULT_DUCK, floor: 0.1},
  });
  expect(() => editDuck(p, '1', {hold: 2})).toThrow('not music');
  expect(() => editDuck(p, '99', {hold: 2})).toThrow('was not found');
  expect(() => editDuck(p, bed.id, {})).toThrow();
  expect(() => editDuck(p, bed.id, {hold: 31})).toThrow();
  // Gain automation and a looping bed's clock survive.
  const moved: Project = {
    ...p,
    segments: p.segments.map(s =>
      s.id === bed.id
        ? {...s, mix: {...s.mix!, automation: [{at: 1, gainDb: 3, ramp: 1}], clock: {offset: 2, span: 20}}}
        : s,
    ),
  };
  expect(editDuck(moved, bed.id, {hold: 2}).segments.find(s => s.id === bed.id)!.mix).toEqual({
    fadeIn: 0,
    fadeOut: 0,
    duck: {floor: 0.2, attack: 0.2, release: 0.6, hold: 2},
    automation: [{at: 1, gainDb: 3, ramp: 1}],
    clock: {offset: 2, span: 20},
  });
});

test('a lane duck edit expands to every ducked music clip on the lane, in order, and nothing else', () => {
  const p = pumpingEpisode(),
    bed = p.segments.find(s => s.assetId === BED)!;
  expect(duckedLaneClips(p, 'music').map(s => s.id)).toEqual([bed.id]);
  // Split the bed first: the lane operation sees both pieces; the un-ducked sting is left alone.
  const ops = resolveLaneOperations(p, [
    {kind: 'split', clip: bed.id, at: 3},
    {kind: 'duck', lane: 'Music', hold: 2, attack: 0.3, release: 1},
    {kind: 'gain', clip: '1', gain: 0.9},
  ]);
  expect(ops).toEqual([
    {kind: 'split', clip: bed.id, at: 3},
    {kind: 'duck', clip: bed.id, hold: 2, attack: 0.3, release: 1},
    {kind: 'duck', clip: '6', hold: 2, attack: 0.3, release: 1},
    {kind: 'gain', clip: '1', gain: 0.9},
  ]);
  const after = propose(p, [{kind: 'duck', lane: 'Music', hold: 2, attack: 0.3, release: 1}]);
  expect(after.segments.filter(s => s.mix?.duck).map(s => [s.id, s.mix!.duck])).toEqual([
    [bed.id, {floor: 0.2, attack: 0.3, release: 1, hold: 2}],
  ]);
  expect(after.segments.find(s => s.assetId === STING)!.mix).toEqual(p.segments.find(s => s.assetId === STING)!.mix);
  // Speech and clip timing never move; only the mix changes.
  expect(after.segments.map(s => [s.id, s.start, s.end, s.gain])).toEqual(
    p.segments.map(s => [s.id, s.start, s.end, s.gain]),
  );
  expect(() => resolveLaneOperations(p, [{kind: 'duck', lane: 'Maya', hold: 2}])).toThrow(
    'lanes with ducked music: Music',
  );
  expect(() => resolveLaneOperations(p, [{kind: 'gain', lane: 'Music', gain: 1}])).toThrow('only to a duck');
  expect(() => resolveLaneOperations(p, [{kind: 'duck', lane: 'Music', clip: bed.id, hold: 1}])).toThrow();
  // A clip duck operation is validated by the shared kernel the app accepts proposals with.
  expect(() => propose(p, [{kind: 'duck', clip: '1', hold: 2}])).toThrow('not music');
  expect(duckLabel({hold: 2, attack: 0.3, release: 1})).toBe('Ducking: dip 0.3 s, recover 1 s, hold 2 s');
});

test('hold stops the pump in 0.75 s pauses (app kernel), and the native plan fixture matches', () => {
  const before = pumpingEpisode(),
    after = propose(before, [{kind: 'duck', lane: 'Music', hold: 2, attack: 0.3, release: 1}]);
  // Without hold the bed climbs to ~75% halfway through each 0.75 s pause (eased release since round 5): a ~11 dB pump.
  expect(bedLevel(before, 1.375)).toBeCloseTo(0.75307337, 6);
  expect(bedLevel(before, 3.125)).toBeCloseTo(0.75307337, 6);
  // With hold 2 it stays at the 20% floor through both pauses, then releases over 1 s after the last line.
  for (const t of [0.5, 1.1, 1.375, 1.7, 2.2, 3.125, 4.4]) expect(bedLevel(after, t)).toBeCloseTo(0.2, 9);
  expect(bedLevel(after, 5)).toBeCloseTo(0.2 + 0.8 * 0.5, 9);
  expect(bedLevel(after, 6)).toBe(1);

  // The native kernel renders exactly this plan (tools/audio-test reads the fixture): the bed only, its
  // source a constant 0.5, with the voice regions the plan carries.
  const plan = renderSpec(after),
    bed = plan.clips.find(c => c.src.includes(BED))!,
    native = {
      duration: plan.duration,
      origin: plan.origin,
      speech: plan.speech,
      clips: [{...bed, src: 'app:/data/dc-duck.wav'}],
    },
    expected = Array.from({length: 74}, (_, i) => {
      const at = Math.round((0.05 + i * 0.1) * 1000) / 1000;
      return {at, level: 0.5 * bed.gain * mixGain(bed.mix!, at - bed.start, plan.speech!, plan.origin!, bed.start)};
    }),
    fixture = {plan: native, expected},
    path = join(import.meta.dir, '../../tools/audio-test/duck-op-plan.json');
  if (process.env.UPDATE_DUCK_FIXTURE === '1' || !existsSync(path))
    writeFileSync(path, JSON.stringify(fixture, null, 1) + '\n');
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(JSON.parse(JSON.stringify(fixture)));
  expect(segmentMix(after.segments.find(s => s.assetId === BED)!)!.duck).toEqual({
    floor: 0.2,
    attack: 0.3,
    release: 1,
    hold: 2,
  });
});

test('the app applies one clip’s duck to its whole lane in one edit (setLaneDuck semantics)', () => {
  const p = makeProject(),
    // Two ducked music clips on the Eli lane and one un-ducked music clip on Maya's.
    staged: Project = {
      ...p,
      segments: p.segments.map(s =>
        s.speaker === 'Eli'
          ? {...s, role: 'music' as const, mix: {fadeIn: 0, fadeOut: 0, duck: {...DEFAULT_DUCK}}}
          : s.id === '1'
            ? {...s, role: 'music' as const, mix: {fadeIn: 0, fadeOut: 0}}
            : s,
      ),
    };
  expect(duckedLaneClips(staged, 'eli').map(s => s.id)).toEqual(['2', '4']);
  const ids = ['2', ...duckedLaneClips(staged, 'Eli').flatMap(c => (c.id === '2' ? [] : [c.id]))],
    after = ids.reduce(
      (next, id) => editDuck(next, id, {floor: 0.12, attack: 0.3, release: 1, hold: 2}),
      staged as Project,
    );
  expect(after.segments.map(s => s.mix?.duck ?? null)).toEqual([
    null,
    {floor: 0.12, attack: 0.3, release: 1, hold: 2},
    null,
    {floor: 0.12, attack: 0.3, release: 1, hold: 2},
  ]);
});

test('round 5: the native kernel gets a default-duck plan with short pauses, a long gap and a [GAP] scene break', () => {
  // The same scenario as studio/tests/mix-controls.test.ts and service/duck-hold.test.ts: 0.3–1.5 s pauses
  // (held), a 3 s gap (released) and a 1.5 s [GAP] scene break (an open region: released). tools/audio-test
  // renders this plan natively and must match these app-kernel levels.
  const pauses = [0.3, 0.5, 0.75, 1, 1.5],
    speech: {start: number; end: number; open?: boolean}[] = [];
  let at = 1;
  for (const pause of pauses) {
    speech.push({start: at, end: at + 2});
    at += 2 + pause;
  }
  speech.push({start: at, end: at + 2});
  at += 5;
  speech.push({start: at, end: at + 2, open: true});
  at += 3.5;
  speech.push({start: at, end: at + 2});
  const duration = Math.round((at + 3) * 1000) / 1000,
    mix = {fadeIn: 0, fadeOut: 0, span: duration, offset: 0, duck: DEFAULT_DUCK},
    plan = {
      duration,
      origin: 0,
      speech,
      clips: [
        {id: 'bed', src: 'app:/data/dc-duck-r5.wav', start: 0, sourceStart: 0, sourceEnd: duration, gain: 1, mix},
      ],
    },
    expected = Array.from({length: Math.floor((duration - 0.1) / 0.05)}, (_, i) => {
      const t = Math.round((0.05 + i * 0.05) * 1000) / 1000;
      return {at: t, level: 0.5 * mixGain(mix, t, speech, 0, 0)};
    }),
    fixture = {plan, expected},
    path = join(import.meta.dir, '../../tools/audio-test/duck-r5-plan.json');
  if (process.env.UPDATE_DUCK_FIXTURE === '1' || !existsSync(path))
    writeFileSync(path, JSON.stringify(fixture, null, 1) + '\n');
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(JSON.parse(JSON.stringify(fixture)));
});
