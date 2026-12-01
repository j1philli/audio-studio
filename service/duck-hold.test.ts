/**
 * Round 5: the service renders the default duck the way the app does. A constant bed under voice regions with
 * 0.3–1.5 s pauses stays within 1 dB of its ducked level in every pause; a 3 s gap and a [GAP] scene break (an
 * `open` region) release it. The native kernel renders the same plan (tools/audio-test reads
 * tools/audio-test/duck-r5-plan.json, written by studio/tests/duck-edit.test.ts).
 */
import {test, expect} from 'bun:test';
import {clipWindow, mixClip, RATE, samplePlan} from './render-mix';
import {DEFAULT_DUCK, mixGain, type RenderPlan, type VoiceRegion} from '../studio/mix-controls';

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
const duration = at + 3;

function render(speech: VoiceRegion[]) {
  const plan: RenderPlan = {
    duration,
    origin: 0,
    speech,
    clips: [
      {
        id: 'bed',
        src: 'app:/data/bed.wav',
        start: 0,
        sourceStart: 0,
        sourceEnd: duration,
        gain: 1,
        mix: {fadeIn: 0, fadeOut: 0, span: duration, offset: 0, duck: DEFAULT_DUCK},
      },
    ],
  } as unknown as RenderPlan;
  const sampled = samplePlan(plan),
    out = new Float32Array(sampled.frames * 2),
    clip = sampled.clips[0],
    window = clipWindow(clip, 0, sampled.frames)!,
    source = new Int16Array(sampled.frames * 2).fill(16384); // a constant 0.5
  mixClip(out, 0, clip, window.first, source.subarray(window.first * 2), window.end - window.first, sampled.speech, 0);
  return {plan, level: (t: number) => out[Math.round(t * RATE) * 2]};
}

const ducked = 0.5 * DEFAULT_DUCK.floor,
  db = (value: number) => 20 * Math.log10(value / ducked),
  peak = (level: (t: number) => number, from: number, to: number) => {
    let top = 0;
    for (let t = from; t <= to; t += 0.005) top = Math.max(top, level(t));
    return top;
  };

test('the service holds the default duck through 0.3–1.5 s pauses (within 1 dB of the ducked level)', () => {
  const {level} = render(regions);
  for (let i = 0; i < pauses.length; i++) expect(db(peak(level, regions[i].end, regions[i + 1].start))).toBeLessThan(1);
});

test('the service releases the bed in a 3 s gap and in a [GAP] scene break', () => {
  const {level} = render(regions);
  expect(peak(level, long.from, long.to)).toBeCloseTo(0.5, 3);
  expect(db(peak(level, scene.from, scene.to))).toBeGreaterThan(6);
  // Without the scene break the same 1.5 s gap is held.
  const held = render(regions.map(r => ({start: r.start, end: r.end})));
  expect(db(peak(held.level, scene.from, scene.to))).toBeLessThan(1);
});

test('the service kernel matches the app kernel sample for sample (eased release included)', () => {
  const {plan, level} = render(regions);
  const clip = plan.clips[0];
  let worst = 0;
  for (let t = 0.05; t < duration - 0.1; t += 0.05)
    worst = Math.max(worst, Math.abs(level(t) - 0.5 * mixGain(clip.mix!, t, regions, 0, 0)));
  expect(worst).toBeLessThan(0.001);
});
