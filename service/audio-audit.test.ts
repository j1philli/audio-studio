// W12 item 11.3: duplicate and crackle audit of the rendered mix (local only; never a provider).
import {test, expect, afterAll} from 'bun:test';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {AudioAuditor} from './audio-audit';
import {wavHeader} from './render-mix';

const RATE = 44100;
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}
/** Speech-like babble: 60–160 ms syllables of three random partials and noise under a sine envelope. */
function babble(seconds: number, seed: number) {
  const r = rng(seed),
    out = new Float64Array(Math.round(seconds * RATE));
  for (let at = 0; at < out.length; ) {
    const len = Math.round((0.06 + r() * 0.1) * RATE),
      f = [r(), r(), r()].map(v => 100 + v * 3000),
      a = [r(), r(), r()],
      amp = 0.05 + r() * 0.2,
      noise = r() * 0.3;
    for (let i = 0; i < len && at + i < out.length; i++) {
      const t = i / RATE;
      out[at + i] =
        amp *
        Math.sin((Math.PI * i) / len) *
        (a[0] * Math.sin(2 * Math.PI * f[0] * t) +
          a[1] * Math.sin(2 * Math.PI * f[1] * t) +
          a[2] * Math.sin(2 * Math.PI * f[2] * t) +
          noise * (r() * 2 - 1));
    }
    at += len;
  }
  return out;
}
function stereo(x: Float64Array) {
  const s = new Int16Array(x.length * 2);
  for (let i = 0; i < x.length; i++)
    s[2 * i] = s[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767)));
  return s;
}
function audit(x: Float64Array, plan: ConstructorParameters<typeof AudioAuditor>[0] = null) {
  const auditor = new AudioAuditor(plan),
    s = stereo(x);
  // Odd block sizes exercise the carried click context and the feature window.
  for (let i = 0; i < s.length; i += 2 * 30011) auditor.push(s.subarray(i, Math.min(s.length, i + 2 * 30011)));
  return auditor.finish();
}

test('clean speech-like audio has no findings; a copied 0.8 s stretch is a back-to-back duplicate', () => {
  const clean = babble(20, 7);
  expect(audit(clean).findings).toEqual([]);
  const cut = Math.round(4.8 * RATE),
    copy = clean.subarray(Math.round(4 * RATE), cut),
    doubled = new Float64Array(clean.length + copy.length);
  doubled.set(clean.subarray(0, cut));
  doubled.set(copy, cut);
  doubled.set(clean.subarray(cut), cut + copy.length);
  const result = audit(doubled);
  expect(result.counts.duplicate).toBe(1);
  const [dup] = result.findings;
  expect(dup).toMatchObject({kind: 'duplicate', severity: 'high'});
  expect(Math.abs(dup.start - 4)).toBeLessThan(0.05);
  expect(Math.abs(dup.repeatAt! - 4.8)).toBeLessThan(0.05);
  expect(dup.label).toContain('back to back');
  // The same copy outside the scheduled speech regions is not reported (music loops repeat by design).
  expect(audit(doubled, {duration: 21, speech: [{start: 10, end: 21}], clips: []}).counts.duplicate).toBe(0);
});

test('clicks, crackle, hard clipping and a dropout inside a clip are located with severity', () => {
  const x = babble(20, 11);
  for (const t of [2, 7.3, 12.1]) x[Math.round(t * RATE)] += 0.6;
  for (let k = 0; k < 12; k++) x[Math.round((15 + k * 0.05) * RATE)] -= 0.4;
  for (let i = Math.round(9 * RATE); i < Math.round(9.002 * RATE); i++) x[i] = 1.2;
  x.fill(0, Math.round(10 * RATE), Math.round(10.15 * RATE));
  // A 4 s exact-silence gap between clips.
  const gap = new Float64Array(x.length + 4 * RATE);
  gap.set(x);
  const result = audit(gap, {
    duration: 24,
    speech: [{start: 0, end: 20}],
    clips: [{id: '1', src: 'a', start: 0, sourceStart: 0, sourceEnd: 20, gain: 1}],
  });
  const brief = result.findings.map(f => [f.kind, f.severity, Math.round(f.start * 100) / 100]);
  expect(brief).toEqual([
    ['click', 'medium', 2],
    ['click', 'medium', 7.3],
    ['clipping', 'high', 9],
    ['dropout', 'high', 10],
    ['click', 'medium', 12.1],
    ['crackle', 'medium', 15],
    ['edge_silence', 'low', 20],
  ]);
  expect(result.findings.find(f => f.kind === 'crackle')!.count).toBe(12);
  expect(result.findings.find(f => f.kind === 'clipping')!.count).toBe(88);
  expect(result.duration).toBe(24);
});

const dir = mkdtempSync(join(tmpdir(), 'studio-audit-'));
let fishCalls = 0;
const app = createService({
  dir,
  token: 'audit-owner',
  fish: {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text', 'voice_id'],
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
          additionalProperties: false,
        },
      },
    ],
    call: async () => {
      fishCalls++;
      throw new Error('Audits must never call Fish.');
    },
  } as any,
  providerKeys: {},
  recognizer: null,
});
app.worker.tick = async () => {};
afterAll(async () => {
  await app.audits.stop();
  await app.renders.stop();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
});

test('audit_episode_audio renders the mix, finds a duplicated stretch with its time, and feeds Review', async () => {
  const owner = {owner: true, principal: null, requestId: 'audit'};
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, owner)) as any;
  const show = app.production.saveShow({name: 'Audit', cast: [{name: 'N', voiceId: 'v', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'audit', showId: show.id, title: 'T', script: 'N: One.\nN: Two.'});
  await app.production.generate(ep.id, ep.revision);
  // Line 1 is clean babble; line 2 carries a back-to-back copy of 0.8 s.
  const one = babble(3, 5),
    two = babble(3, 9),
    copy = two.subarray(Math.round(1 * RATE), Math.round(1.8 * RATE)),
    doubled = new Float64Array(two.length + copy.length);
  doubled.set(two.subarray(0, Math.round(1.8 * RATE)));
  doubled.set(copy, Math.round(1.8 * RATE));
  doubled.set(two.subarray(Math.round(1.8 * RATE)), Math.round(1.8 * RATE) + copy.length);
  for (const [i, l] of app.production.episode(ep.id).lines.entries()) {
    const pcm = stereo(i ? doubled : one),
      frames = pcm.length / 2;
    writeFileSync(join(dir, l.jobId + '.wav'), Buffer.concat([wavHeader(frames), Buffer.from(pcm.buffer)]));
    app.store.update(l.jobId!, 'succeeded', {result: {project: {duration: frames / RATE, peaks: [0.25]}}});
  }
  const used = app.store.used();
  let view = (await call('audit_episode_audio', {episodeId: ep.id})).structuredContent;
  expect(['rendering', 'queued']).toContain(view.status);
  for (let i = 0; i < 5 && view.status !== 'checked'; i++) {
    await app.renders.drain();
    await app.audits.drain();
    view = (await call('audit_episode_audio', {episodeId: ep.id})).structuredContent;
  }
  expect(view.status).toBe('checked');
  expect(view.counts.duplicate).toBe(1);
  const dup = view.findings.find((f: any) => f.kind === 'duplicate'),
    second = 3 + app.production.episode(ep.id).pause;
  expect(Math.abs(dup.start - (second + 1))).toBeLessThan(0.05);
  expect(Math.abs(dup.repeatAt - (second + 1.8))).toBeLessThan(0.05);
  // The same request is answered from the stored audit (one render, one audit).
  const again = (await call('audit_episode_audio', {episodeId: ep.id})).structuredContent;
  expect(again.renderId).toBe(view.renderId);
  expect((app.store.db.query('SELECT COUNT(*) AS n FROM audio_audits').get() as {n: number}).n).toBe(1);
  const review = await app.fetch(
    new Request(`http://127.0.0.1:4318/v1/episodes/${ep.id}/checks`, {headers: {Authorization: 'Bearer audit-owner'}}),
  );
  const body = (await review.json()) as any;
  expect(body.audit.counts.duplicate).toBe(1);
  expect(body.lines.recognizer.available).toBe(false);
  expect(app.store.used()).toBe(used);
  expect(fishCalls).toBe(0);
}, 30000);

test('auditor is invariant to push chunking across click seams, dense noise, edge values, and overlapping speech regions', () => {
  const base = babble(8, 29),
    copy = base.subarray(Math.round(5.0 * RATE), Math.round(5.7 * RATE)),
    x = new Float64Array(base.length + copy.length);
  x.set(base);
  // Place a duplicate right at the end of the buffer.
  x.set(copy, base.length);
  // Clicks right on and around small chunk boundaries + dense burst (>64 candidates in one block).
  for (const frame of [4095, 4096, 4097, 8190, 8192]) x[frame] += 0.65;
  for (let k = 0; k < 80; k++) x[Math.round((2 + k * 0.008) * RATE)] += k % 2 ? 0.55 : -0.55;
  const pcm = stereo(x);
  // Exact boundary values: -32768/+32767 clip, -32767/+32766 do not; -1..1 silence, ±2 do not.
  const clipAt = Math.round(3.5 * RATE);
  pcm[2 * clipAt] = -32768;
  pcm[2 * (clipAt + 1)] = 32767;
  pcm[2 * (clipAt + 2)] = -32767;
  const silAt = Math.round(4.0 * RATE);
  for (let i = 0; i < Math.round(0.05 * RATE); i++) {
    pcm[2 * (silAt + i)] = (i % 3) - 1;
    pcm[2 * (silAt + i) + 1] = 1 - (i % 3);
  }
  const plan = {
    duration: x.length / RATE,
    // Unsorted and overlapping speech regions.
    speech: [
      {start: 5.2, end: x.length / RATE},
      {start: 0, end: 3},
      {start: 4.8, end: 6.5},
    ],
    clips: [{id: 'c1', src: 'a', start: 0, sourceStart: 0, sourceEnd: x.length / RATE, gain: 1}],
  };
  const single = new AudioAuditor(plan);
  single.push(pcm);
  const expected = single.finish();

  for (const chunkFrames of [137, 4096, 17389]) {
    const streamed = new AudioAuditor(plan);
    for (let i = 0; i < pcm.length; i += chunkFrames * 2)
      streamed.push(pcm.subarray(i, Math.min(pcm.length, i + chunkFrames * 2)));
    expect(streamed.finish()).toEqual(expected);
  }
  expect(expected.counts.duplicate).toBe(1);
  expect(expected.counts.clipping).toBe(1);
  expect(expected.counts.dropout).toBe(1);
  expect(expected.counts.crackle).toBeGreaterThanOrEqual(1);
});

test('auditor speech-region gating and quiet-frame fast-skip stay exact across mixed silence, loops and speech', () => {
  const intro = babble(3, 41);
  const body = babble(6, 43);
  const copy = body.subarray(Math.round(1.0 * RATE), Math.round(1.9 * RATE));
  // Layout: [0..6s] looped intro (outside speech), [6..8s] digital silence, [8..15s] speech with duplicate at 9s/9.9s.
  const total = Math.round(15 * RATE);
  const x = new Float64Array(total);
  x.set(intro, 0);
  x.set(intro, intro.length);
  x.set(body.subarray(0, Math.round(1.9 * RATE)), Math.round(8 * RATE));
  x.set(copy, Math.round(9.9 * RATE));
  x.set(body.subarray(Math.round(1.9 * RATE)), Math.round(10.8 * RATE));
  const pcm = stereo(x);
  const plan = {
    duration: 15,
    speech: [{start: 8, end: 15}],
    clips: [{id: 'v', src: 'a', start: 8, sourceStart: 0, sourceEnd: 7, gain: 1}],
  };
  const single = new AudioAuditor(plan);
  single.push(pcm);
  const expected = single.finish();
  expect(expected.counts.duplicate).toBe(1);
  expect(expected.findings.find(f => f.kind === 'duplicate')!.start).toBeCloseTo(9, 1);
  // Same result when fed via small prime chunks and Float32Array dialogue bus.
  const dialogue = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) dialogue[i] = pcm[i] / 32768;
  const streamed = new AudioAuditor(plan);
  for (let i = 0; i < pcm.length; i += 2 * 1009) {
    const end = Math.min(pcm.length, i + 2 * 1009);
    streamed.push(pcm.subarray(i, end), dialogue.subarray(i, end));
  }
  expect(streamed.finish()).toEqual(expected);
});
