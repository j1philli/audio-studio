/**
 * Round 3 item 4: equal-power bed crossfades and loop-seam splices. Golden tone tests run the service kernel
 * (render-mix `mixClip`) against the app's own definition (mix-controls `mixGain`); tools/audio-test checks the
 * native kernel against the same closed-form values.
 */
import {expect, test} from 'bun:test';
import {mixGain, type RenderPlan} from '../studio/mix-controls';
import {episodeProject} from '../studio/episode-project';
import {renderSpec} from '../studio/model';
import {planScript} from '../studio/script';
import {clipWindow, mixClip, RATE, samplePlan} from './render-mix';

/** Renders a plan with the service kernel from in-memory PCM16 stereo sources (one block). */
function render(plan: RenderPlan, sources: Record<string, Int16Array>) {
  const sampled = samplePlan(plan),
    out = new Float32Array(sampled.frames * 2);
  for (const clip of sampled.clips) {
    const window = clipWindow(clip, 0, sampled.frames);
    if (!window) continue;
    const source = sources[clip.src],
      position = clip.sourceStart + window.first - clip.start,
      available = Math.max(0, Math.min(window.end - window.first, source.length / 2 - position));
    mixClip(
      out,
      0,
      clip,
      window.first,
      source.subarray(position * 2, (position + available) * 2),
      available,
      sampled.speech,
      sampled.origin,
    );
  }
  return out;
}
const pcm = (seconds: number, f: (t: number) => number) => {
  const frames = Math.round(seconds * RATE),
    data = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) data[i * 2] = data[i * 2 + 1] = Math.round(f(i / RATE) * 32767);
  return data;
};
const tone =
  (hz: number, amplitude: number, phase = 0) =>
  (t: number) =>
    amplitude * Math.sin(2 * Math.PI * hz * t + phase);
/** RMS of the left channel over `width` frames (100 ms: whole cycles of 220, 440 and 660 Hz) centred on `at`. */
const rms = (out: Float32Array, at: number, width = 4410) => {
  const first = Math.round(at * RATE) - (width >> 1);
  let sum = 0;
  for (let i = first; i < first + width; i++) sum += out[i * 2] ** 2;
  return Math.sqrt(sum / width);
};
const db = (ratio: number) => 20 * Math.log10(ratio);

test('equal-power fade curves follow sin(x·π/2), identically in the app definition and the service kernel', () => {
  const plan: RenderPlan = {
      duration: 2,
      clips: [
        {
          id: 'out',
          src: 'dc',
          start: 0,
          sourceStart: 0,
          sourceEnd: 2,
          gain: 1,
          mix: {fadeIn: 0.5, fadeOut: 1, span: 2, offset: 0, curveIn: 'equal-power', curveOut: 'equal-power'},
        },
      ],
    },
    out = render(plan, {dc: pcm(2, () => 0.5)}),
    clip = plan.clips[0];
  for (const t of [0.125, 0.25, 0.375, 1.25, 1.5, 1.75]) {
    const x = t < 0.5 ? t / 0.5 : (2 - t) / 1,
      expected = 0.5 * Math.sin((x * Math.PI) / 2);
    expect(Math.abs(out[Math.round(t * RATE) * 2] - expected)).toBeLessThan(1e-4);
    expect(Math.abs(0.5 * mixGain(clip.mix!, t, [], 0, 0) - expected)).toBeLessThan(1e-9);
  }
  // A linear fade is unchanged (the shape is opt-in per fade).
  const linear = render(
    {...plan, clips: [{...clip, mix: {fadeIn: 0, fadeOut: 1, span: 2, offset: 0}}]},
    {
      dc: pcm(2, () => 0.5),
    },
  );
  expect(Math.abs(linear[Math.round(1.5 * RATE) * 2] - 0.25)).toBeLessThan(1e-4);
});

test('an equal-power crossfade of two uncorrelated beds keeps RMS constant; a linear one dips 3 dB', () => {
  const crossfade = (curve: boolean): RenderPlan => ({
      duration: 3,
      clips: [
        {
          id: 'a',
          src: 'a',
          start: 0,
          sourceStart: 0,
          sourceEnd: 2,
          gain: 1,
          mix: {fadeIn: 0, fadeOut: 1, span: 2, offset: 0, ...(curve ? {curveOut: 'equal-power' as const} : {})},
        },
        {
          id: 'b',
          src: 'b',
          start: 1,
          sourceStart: 0,
          sourceEnd: 2,
          gain: 1,
          mix: {fadeIn: 1, fadeOut: 0, span: 2, offset: 0, ...(curve ? {curveIn: 'equal-power' as const} : {})},
        },
      ],
    }),
    sources = {a: pcm(2, tone(440, 0.4)), b: pcm(2, tone(660, 0.4))},
    power = render(crossfade(true), sources),
    linear = render(crossfade(false), sources),
    steady = rms(power, 0.5);
  expect(Math.abs(steady - 0.4 / Math.SQRT2)).toBeLessThan(1e-3);
  let worst = 0;
  for (let t = 1.01; t < 1.99; t += 0.02) worst = Math.max(worst, Math.abs(db(rms(power, t) / steady)));
  expect(worst).toBeLessThan(0.25);
  expect(db(rms(linear, 1.5) / steady)).toBeLessThan(-2.8);
  expect(Math.abs(db(rms(power, 2.5) / steady))).toBeLessThan(0.05);
});

const library = [
  {id: '20000000-0000-4000-8000-000000000001', title: 'Loop', duration: 3},
  {id: '20000000-0000-4000-8000-000000000002', title: 'Next', duration: 6},
];
const credit = (id: string, title: string) => ({
  id,
  catalog: 'owner' as const,
  title,
  creator: 'Owner',
  source: '',
  license: 'Owned',
  licenseVersion: '',
  licenseURL: '',
  attribution: '',
  retrieved: 1,
  ownerLicense: {licensor: 'Owner', name: 'Owned', type: 'owned' as const, excerpt: 'Podcast use.'},
});
function project(script: string, durations: number[], extra: Record<string, unknown> = {}) {
  const cast = [{name: 'Maya', voiceId: 'maya', personality: ''}],
    plan = planScript(script, cast, {library});
  expect(plan.issues).toEqual([]);
  return episodeProject({
    id: '10000000-0000-4000-8000-000000000001',
    status: 'ready_for_review',
    title: 'Loops',
    show: {id: '10000000-0000-4000-8000-000000000002', name: 'Show'},
    pause: 0,
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: `10000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      originalJobId: `10000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      project: {duration: durations[i], peaks: [0.2]},
    })),
    cues: plan.cues,
    music: library.map(m => ({
      id: m.id,
      src: `app:/data/recordings/${m.id}.wav`,
      duration: m.duration,
      peaks: [0.4],
      credit: credit(m.id, m.title),
    })),
    ...extra,
  });
}

test('a looping bed splices each loop seam with an equal-power crossfade and no discontinuity', () => {
  // A 440 Hz tone looped over its 0.5–2.3 s region: the seam joins different phases.
  const p = project(
      '[MUSIC: Loop | bed start | gain 1 | fade 0 | no duck | in 0.5 | out 2.3 | loop xfade 0.5]\nMaya: Hi.',
      [5],
    ),
    bed = p.segments.filter(s => s.role === 'music');
  expect(bed.map(s => [s.start, s.end, s.sourceStart, s.sourceEnd])).toEqual([
    [0, 1.8, 0.5, 2.3],
    [1.3, 3.1, 0.5, 2.3],
    [2.6, 4.4, 0.5, 2.3],
    [3.9, 5, 0.5, 1.6],
  ]);
  expect(bed.map(s => s.mix?.splice)).toEqual([
    {from: 0, to: 1.8, in: 0, out: 0.5},
    {from: 1.3, to: 3.1, in: 0.5, out: 0.5},
    {from: 2.6, to: 4.4, in: 0.5, out: 0.5},
    {from: 3.9, to: 5, in: 0.5, out: 0},
  ]);
  const plan = renderSpec(p),
    voice = plan.clips.find(c => !c.src.includes('recordings'))!,
    out = render(
      {...plan, clips: plan.clips.filter(c => c !== voice)},
      {[`app:/data/recordings/${library[0].id}.wav`]: pcm(3, tone(440, 0.4))},
    );
  // Away from the seams the bed is the tone at full level; through each seam no sample-to-sample step exceeds
  // what the tone itself does (its largest step is 0.4·2π·440/44100 ≈ 0.025), so there is no click.
  const steadyStep = 0.4 * 2 * Math.PI * (440 / RATE);
  let worst = 0;
  for (const seam of [1.3, 2.6, 3.9])
    for (let i = Math.round((seam - 0.05) * RATE); i < Math.round((seam + 0.55) * RATE); i++)
      worst = Math.max(worst, Math.abs(out[i * 2] - out[(i - 1) * 2]));
  expect(worst).toBeLessThan(steadyStep * 1.5);
  expect(Math.abs(rms(out, 1) - 0.4 / Math.SQRT2)).toBeLessThan(2e-3);
  // The app definition gives the same envelope on the fading-out piece.
  const first = plan.clips.find(c => c.id === bed[0].id)!;
  expect(mixGain(first.mix!, 1.55, [], 0, 0)).toBeCloseTo(Math.sin(Math.PI / 4), 9);
  // loop xfade 0 butts the loops end to end, as before round 3.
  const butt = project('[MUSIC: Loop | bed start | in 0.5 | out 2.3 | loop xfade 0]\nMaya: Hi.', [4]).segments.filter(
    s => s.role === 'music',
  );
  expect(butt.map(s => [s.start, s.end])).toEqual([
    [0, 1.8],
    [1.8, 3.6],
    [3.6, 4],
  ]);
  expect(butt.every(s => s.mix?.splice === undefined)).toBe(true);
});

test('crossfade N fades a stopped bed out while the next fades in, both equal-power; plain stop/start stays linear', () => {
  const p = project(
      [
        '[MUSIC: Loop | bed start | fade 0]',
        'Maya: One.',
        '[MUSIC: Loop | bed stop]',
        '[MUSIC: Next | bed start | crossfade 2]',
        'Maya: Two.',
      ].join('\n'),
      [2, 8],
    ),
    [a, b] = p.segments.filter(s => s.role === 'music');
  // Loop plays on 2 s past its stop at 2 s, fading out over those 2 s; Next fades in from 2 s.
  expect([a.start, a.end, a.mix?.fadeOut, a.mix?.curveOut, a.mix?.curveIn]).toEqual([
    0,
    3,
    2,
    'equal-power',
    undefined,
  ]);
  // (The 3 s track is shorter than 4 s, so it loops: the last piece carries the fade.)
  const pieces = p.segments.filter(s => s.assetId === library[0].id);
  expect(pieces.at(-1)!.end).toBe(4);
  expect(pieces.every(s => s.mix?.curveOut === 'equal-power')).toBe(true);
  expect([b.assetId, b.start, b.mix?.fadeIn, b.mix?.curveIn]).toEqual([library[1].id, 2, 2, 'equal-power']);
  // The two beds' gains through the crossfade sum to constant power.
  const plan = renderSpec(p),
    clipA = plan.clips.find(c => c.id === pieces.at(-1)!.id)!,
    clipB = plan.clips.find(c => c.id === b.id)!;
  // (Ducking is left out here: with no voice regions both beds are un-ducked.)
  for (const t of [3, 3.25, 3.5, 3.75]) {
    const ga = mixGain(clipA.mix!, t - clipA.start, [], 0, clipA.start),
      gb = mixGain(clipB.mix!, t - clipB.start, [], 0, clipB.start);
    expect(ga ** 2 + gb ** 2).toBeCloseTo(1, 6);
  }
  // Without crossfade the default bed fades (3 s out ending at the stop, 1 s in from it) do not overlap: linear.
  const plain = project(
    [
      '[MUSIC: Loop | bed start]',
      'Maya: One.',
      '[MUSIC: Loop | bed stop]',
      '[MUSIC: Next | bed start]',
      'Maya: Two.',
    ].join('\n'),
    [2, 4],
  );
  expect(plain.segments.some(s => s.mix?.curveIn || s.mix?.curveOut)).toBe(false);
  // Overlapping fades from a length-limited bed are made equal-power where they overlap.
  const overlap = project(
    [
      '[MUSIC: Next | bed start | fade 0 | fade out 2 | length 3]',
      'Maya: One.',
      '[MUSIC: Loop | bed start | fade in 2]',
      'Maya: Two.',
    ].join('\n'),
    [2, 4],
  );
  const next = overlap.segments.find(s => s.assetId === library[1].id)!,
    loop = overlap.segments.filter(s => s.assetId === library[0].id);
  expect([next.end, next.mix?.curveOut, loop[0].start, loop[0].mix?.curveIn]).toEqual([
    3,
    'equal-power',
    2,
    'equal-power',
  ]);
});

test('crossfade and loop xfade cue settings: structured equivalents and issues', () => {
  const cast = [{name: 'Maya', voiceId: 'maya', personality: ''}],
    inline = planScript(
      '[MUSIC: Loop | bed start]\nMaya: One.\n[MUSIC: Loop | bed stop]\n[MUSIC: Next | bed start | crossfade 2.5 | loop xfade 0.5]\nMaya: Two.',
      cast,
      {library},
    ),
    structured = planScript('Maya: One.\nMaya: Two.', cast, {
      library,
      cues: [
        {afterLine: 0, kind: 'music', music: {ref: 'Loop', action: 'bed_start'}},
        {afterLine: 1, kind: 'music', music: {ref: 'Loop', action: 'bed_stop'}},
        {afterLine: 1, kind: 'music', music: {ref: 'Next', action: 'bed_start', crossfade: 2.5, loopCrossfade: 0.5}},
      ],
    });
  expect(inline.issues).toEqual([]);
  expect(structured.issues).toEqual([]);
  expect(inline.cues.map(c => c.music)).toEqual(structured.cues.map(c => c.music));
  const bad = planScript(
    [
      '[MUSIC: Loop | bed start | crossfade 2]',
      'Maya: One.',
      '[MUSIC: Loop | sting | loop xfade 1]',
      '[MUSIC: Loop | bed stop | crossfade 1]',
      '[MUSIC: Next | bed start | crossfade 20]',
    ].join('\n'),
    cast,
    {library},
  );
  expect(bad.issues).toEqual([
    'Line 3: loop xfade belongs to a bed start.',
    'Line 4: crossfade belongs to a bed start (it fades from a bed stopped at the same point).',
    'Line 5: music setting "crossfade 20" needs seconds above 0 and at most 10.',
    'Line 1: crossfade 2 needs a bed stopped at the same point, for example [MUSIC: Old | bed stop] then [MUSIC: New | bed start | crossfade 2].',
  ]);
});
