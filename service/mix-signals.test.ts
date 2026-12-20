import {expect, test} from 'bun:test';
import {MixSignals, type SignalCue} from './mix-signals';
import {RATE} from './render-mix';
import {review} from './mix-review';
import type {Analysis} from './mix-analysis';

function scan(damaged: boolean, chunk: number) {
  const signals = new MixSignals();
  const sine = (hz: number, time: number) => Math.sin(2 * Math.PI * hz * time);
  for (let from = 0; from < RATE * 44; from += chunk) {
    const size = Math.min(chunk, RATE * 44 - from);
    const voice = new Float32Array(size * 2),
      master = new Int16Array(size * 2);
    for (let i = 0; i < size; i++) {
      const t = (from + i) / RATE;
      const normal = 0.04 * sine(240, t);
      let v = normal;
      if (t >= 32 && t < 36) v = 0;
      if (damaged) {
        if (t >= 2 && t < 7) v += 0.022 * sine(50, t);
        if (t >= 9 && t < 9.12) v += 0.35 * sine(73, t);
        if (t >= 18 && t < 29) v *= 0.1;
        if (t >= 37 && t < 42) v += 0.022 * sine(60, t);
      }
      voice[2 * i] = v;
      voice[2 * i + 1] = damaged && t >= 11 && t < 13 ? 0 : damaged && t >= 14 && t < 16 ? -v : v;
      master[2 * i] = Math.round(voice[2 * i] * 32768);
      master[2 * i + 1] = Math.round(voice[2 * i + 1] * 32768);
    }
    signals.push(master, voice);
  }
  const results: SignalCue[] = [];
  signals.finish(7.25, f => results.push(f));
  return results;
}

test('signal cues survive arbitrary stream boundaries and preserve absolute time', () => {
  const results = scan(true, 1303);
  expect(results).toEqual(scan(true, RATE));
  expect(results.filter(f => f.kind === 'hum').map(f => f.label)).toEqual([
    expect.stringContaining('50 Hz'),
    expect.stringContaining('60 Hz'),
  ]);
  expect(results).toContainEqual(
    expect.objectContaining({kind: 'channel_loss', start: 18.25, end: 20.25, label: expect.stringContaining('Right')}),
  );
  expect(results).toContainEqual(expect.objectContaining({kind: 'inverted_channel', start: 21.25, end: 23.25}));
  expect(results.find(f => f.kind === 'pop')?.start).toBeCloseTo(16.25, 1);
  expect(results.find(f => f.kind === 'level_dip')?.start).toBeCloseTo(27.25, 1);
  expect(results).toHaveLength(6);
});
test('digital silence surrounded by normal stereo speech is not a sustained dip or missing channel', () => {
  expect(scan(false, 1777)).toEqual([]);
});

test('pushPcm matches push across mixed mid-hop transitions and broadband bass does not trigger hum', () => {
  const sine = (hz: number, time: number) => Math.sin(2 * Math.PI * hz * time);
  const total = RATE * 44;
  const master = new Int16Array(total * 2);
  const voice = new Float32Array(total * 2);
  for (let i = 0; i < total; i++) {
    const t = i / RATE;
    let v = 0.04 * sine(240, t);
    if (t >= 2 && t < 7) v += 0.022 * sine(50, t);
    if (t >= 9 && t < 9.12) v += 0.35 * sine(73, t);
    if (t >= 18 && t < 29) v *= 0.1;
    // Broadband bass across 40..72 Hz (must NOT trigger narrow mains hum).
    if (t >= 31 && t < 36) {
      for (const f of [40, 43, 46, 50, 54, 57, 60, 63, 66, 69, 72]) v += 0.015 * sine(f, t);
    }
    const r = t >= 11 && t < 13 ? 0 : t >= 14 && t < 16 ? -v : v;
    const ql = Math.round(v * 32768),
      qr = Math.round(r * 32768);
    master[2 * i] = ql;
    master[2 * i + 1] = qr;
    voice[2 * i] = ql / 32768;
    voice[2 * i + 1] = qr / 32768;
  }
  const ref = new MixSignals();
  ref.push(master, voice);
  const refCues: SignalCue[] = [];
  ref.finish(0, c => refCues.push(c));
  expect(refCues.filter(c => c.kind === 'hum')).toHaveLength(1);

  // Alternate pushPcm and push on prime chunk sizes that split hops and 18-frame steps.
  const mixed = new MixSignals();
  let toggle = 0;
  for (let from = 0; from < total; from += 521) {
    const end = Math.min(total, from + 521);
    const pcmChunk = master.subarray(from * 2, end * 2);
    const voiceChunk = voice.subarray(from * 2, end * 2);
    if (toggle++ % 2 === 0) mixed.pushPcm(pcmChunk, true);
    else mixed.push(pcmChunk, voiceChunk);
  }
  const mixedCues: SignalCue[] = [];
  mixed.finish(0, c => mixedCues.push(c));
  expect(mixedCues).toEqual(refCues);

  // Silent dialogue via pushPcm(pcm, false) matches zero Float32Array dialogue.
  const zeroVoice = new Float32Array(total * 2);
  const refZero = new MixSignals();
  refZero.push(master, zeroVoice);
  const refZeroCues: SignalCue[] = [];
  refZero.finish(0, c => refZeroCues.push(c));
  const fastZero = new MixSignals();
  for (let from = 0; from < total; from += 1303) {
    const end = Math.min(total, from + 1303);
    fastZero.pushPcm(master.subarray(from * 2, end * 2), false);
  }
  const fastZeroCues: SignalCue[] = [];
  fastZero.finish(0, c => fastZeroCues.push(c));
  expect(fastZeroCues).toEqual(refZeroCues);
});

type Cue = Analysis['findings'][number];
function cue(kind: string, start: number, end: number, clipId = 'speech'): Cue {
  return {
    kind,
    start,
    end,
    check: 'clipping',
    label: kind,
    severity: 'medium',
    clips: [{clipId, role: 'speech', speaker: 'Ada', sourceSeconds: start}],
    recommendation: {action: 'Listen'},
  };
}
test('grouping preserves other clips, counts related alerts and does not change a cached result', () => {
  const cues = [
    cue('guard_active', 1, 1.5),
    cue('possible_clipping', 1.1, 3),
    cue('guard_active', 1.7, 2.1),
    cue('pop', 2, 2.1),
    cue('pop', 2, 2.1, 'other'),
    cue('internal_pause', 5, 6),
  ];
  const result = review(cues);
  expect(result.map(f => f.kind)).toEqual(['possible_clipping', 'pop', 'internal_pause']);
  expect(result[0].related).toEqual({guard_active: 2, pop: 1});
  expect(result[1].clips[0].clipId).toBe('other');
  expect(cues[0].end).toBe(1.5);
  expect(review(cues.filter(c => c.kind === 'pop'))).toHaveLength(2);
});
