/** W11: span (sentence) retakes splice only the new span into the adopted take, at the same onset. */
import {test, expect} from 'bun:test';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {processMedia} from './media';
import {createService} from './server';
import {encodePcm16, JOIN_FADE, JOIN_SEARCH, parsePcm16, quietPoint, spliceFiles, spliceSpan} from './splice';
import {sentenceRanges} from './takes';
import {VOICE_RATE} from './voice-format';

const schema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  additionalProperties: false,
};
const LINE = 'Welcome back. We have news today. Stay tuned.',
  SPAN = 'We have big news.',
  RATE = 24000,
  /** The fixture Fish's span recording: 0.5 s at a constant, recognizable level. */
  spanAudio = encodePcm16({rate: RATE, channels: 1, samples: new Int16Array(RATE / 2).fill(1000)});

/** `audio` as the worker stores a provider's recording (processMedia). */
async function stored(audio: Uint8Array) {
  const dir = mkdtempSync(join(tmpdir(), 'span-stored-'));
  try {
    writeFileSync(join(dir, 'raw.wav'), audio);
    await processMedia(join(dir, 'raw.wav'), join(dir, 'out.wav'), 'tools/audio_metadata.py');
    return parsePcm16(new Uint8Array(readFileSync(join(dir, 'out.wav'))));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}
async function setup(line = LINE) {
  const dir = mkdtempSync(`${tmpdir()}/studio-span-`),
    base = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    sent: Record<string, unknown>[] = [];
  const fish = {
    tools: async () => [{name: 'text_to_speech', inputSchema: schema}],
    call: async (_name: string, args: Record<string, unknown>) => {
      sent.push(args);
      return {structuredContent: {audio_url: `https://audio.test/${args.text === SPAN ? 'span' : 'take'}.wav`}};
    },
  } as any;
  const app = createService({dir, token: 'span-test', fish});
  app.worker.download = async (url: URL) =>
    new Response(url.pathname === '/span.wav' ? new Blob([spanAudio as Uint8Array<ArrayBuffer>]) : base);
  const show = app.production.saveShow({
      name: 'Span show',
      cast: [{name: 'Maya', voiceId: 'maya', personality: 'Warm'}],
    }),
    episode = app.production.prepare({requestKey: 'span', showId: show.id, title: 'Span', script: `Maya: ${line}`});
  await app.production.generate(episode.id, 1);
  await app.worker.tick();
  return {
    app,
    id: episode.id,
    sent,
    wav: (job: string) => parsePcm16(new Uint8Array(readFileSync(join(dir, `${job}.wav`)))),
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('sentence ranges follow terminal punctuation', () => {
  expect(sentenceRanges(LINE).map(s => s.text)).toEqual(['Welcome back.', 'We have news today.', 'Stay tuned.']);
  expect(sentenceRanges('“Go!” she said… then left').map(s => s.text)).toEqual(['“Go!”', 'she said…', 'then left']);
});

test('a span retake bills only the span, splices it at the same onset and fills the rest with true silence', async () => {
  const t = await setup();
  try {
    const original = t.app.production.episode(t.id).lines[0].jobId,
      before = t.wav(original),
      // Lines are stored at VOICE_RATE (voice-format.ts), whatever rate the provider sent.
      rate = before.rate,
      request = {lineId: '1', requestKey: 'patch-1', text: SPAN, sentence: 1, sourceStart: 2, sourceEnd: 4};
    expect(rate).toBe(VOICE_RATE);
    // The replaced region really holds audio, so silence there cannot be a copy.
    expect(before.samples.subarray(2 * rate, 4 * rate).some(v => v !== 0)).toBe(true);
    const queued = await t.app.production.takes.request(t.id, request),
      take = queued.takes.find(k => k.id !== original)!;
    expect(take.text).toBe('Welcome back. We have big news. Stay tuned.');
    expect(take.splice).toEqual({
      baseTakeId: original,
      startChar: 14,
      endChar: 33,
      sourceStart: 2,
      sourceEnd: 4,
      spanText: SPAN,
      timing: 'agent',
    });
    // Cost is proportional to the span: only its bytes are reserved and sent to Fish.
    expect(t.app.store.job(take.id).reserved).toBe(Buffer.byteLength(SPAN) + 16);
    // Same key, same content: no second job; different content: refused.
    await t.app.production.takes.request(t.id, request);
    await expect(t.app.production.takes.request(t.id, {...request, sourceEnd: 5})).rejects.toThrow('different content');
    expect(t.app.store.list()).toHaveLength(2);
    await t.app.worker.tick();
    expect(t.sent.map(a => a.text)).toEqual([LINE, SPAN]);
    const job = t.app.store.job(take.id);
    expect(job.status).toBe('succeeded');
    const after = t.wav(take.id),
      start = 2 * rate,
      end = 4 * rate,
      search = Math.round(JOIN_SEARCH * rate),
      fade = Math.round(JOIN_FADE * rate),
      // The span's own edges: 2 ms for the resampler's settling, beside each fade.
      settle = Math.ceil(0.002 * rate),
      {audio, layout} = spliceSpan(before, await stored(spanAudio), 2, 4),
      tail = layout.start + layout.spanFrames + layout.silence;
    // The worker's take is exactly the splice of the stored span.
    expect(after.samples).toEqual(audio.samples);
    // DEV-48: each join moves outward only, at most JOIN_SEARCH, to a quiet point.
    expect(start - layout.start).toBeGreaterThanOrEqual(0);
    expect(start - layout.start).toBeLessThanOrEqual(search);
    expect(layout.end - end).toBeGreaterThanOrEqual(0);
    expect(layout.end - end).toBeLessThanOrEqual(search);
    expect(layout.spanFrames).toBe(rate / 2);
    // Untouched head to the join, the span at the onset (faded in and out), digital silence, then the
    // untouched tail in place, faded in over its first JOIN_FADE.
    expect(after.samples.length).toBe(before.samples.length);
    expect(Array.from(after.samples.subarray(0, layout.start))).toEqual(
      Array.from(before.samples.subarray(0, layout.start)),
    );
    const spanEnd = layout.start + layout.spanFrames;
    expect(after.samples.subarray(layout.start + fade + settle, spanEnd - fade - settle).every(v => v === 1000)).toBe(
      true,
    );
    expect(layout.silence).toBeGreaterThan(0);
    expect(after.samples.subarray(spanEnd, tail).every(v => v === 0)).toBe(true);
    expect(Array.from(after.samples.subarray(tail + fade))).toEqual(
      Array.from(before.samples.subarray(layout.end + fade)),
    );
    const project = JSON.parse(job.result!).project;
    expect(project.duration).toBeCloseTo(before.samples.length / rate, 6);
    expect(project.segments[0].text).toBe('Welcome back. We have big news. Stay tuned.');
    // An ordinary take: listed with its duration, adopted for free like any other.
    const listed = t.app.production.takes.list(t.id, '1', 0).takes.find(k => k.id === take.id)!;
    expect([listed.status, listed.duration]).toEqual(['succeeded', project.duration]);
    t.app.production.takes.adopt(t.id, {lineId: '1', takeId: take.id, expectedAudioRevision: 0});
    expect(t.app.production.episode(t.id).lines[0].text).toBe('Welcome back. We have big news. Stay tuned.');
    expect(t.sent).toHaveLength(2);
  } finally {
    await t.close();
  }
}, 30000);

test('span timing comes from word timings of the adopted take, else the agent must supply it', async () => {
  const t = await setup();
  try {
    t.app.worker.tick = async () => {};
    const owner = {owner: true, principal: null, requestId: 'span'},
      args = {
        episodeId: t.id,
        lineId: '1',
        requestKey: 'words',
        text: 'Stay put.',
        range: {startChar: 34, endChar: 45},
      };
    const missing = (await t.app.registry.call('request_line_retake', args, owner)) as any;
    expect([missing.isError, missing.structuredContent.code]).toEqual([true, 'timing_required']);
    // A provider transcription of the take with word intervals: one per word of the take text.
    const words = LINE.split(' ').map((text, i) => ({text, start: i * 0.5, end: i * 0.5 + 0.4}));
    t.app.production.takes.words = (episode, job) =>
      episode === t.id && job === t.app.production.episode(t.id).lines[0].jobId ? words : null;
    const queued = (await t.app.registry.call('request_line_retake', args, owner)) as any;
    expect(queued.isError).toBeFalsy();
    const take = queued.structuredContent.takes.find((k: any) => k.splice);
    // "Stay tuned." is words 6–7: onset 3.0 s, offset 3.9 s.
    expect(take.splice).toMatchObject({startChar: 34, endChar: 45, sourceStart: 3, sourceEnd: 3.9, timing: 'words'});
    expect(take.text).toBe('Welcome back. We have news today. Stay put.');
    const bad = (await t.app.registry.call(
      'request_line_retake',
      {...args, requestKey: 'both', sentence: 2},
      owner,
    )) as any;
    expect(bad.structuredContent.code).toBe('conflicting_arguments');
  } finally {
    await t.close();
  }
}, 30000);

test('word timings align past delivery tags, which are not spoken', async () => {
  const tagged = '[calm] Welcome back. <slow>We have news today.</slow> Stay tuned.',
    t = await setup(tagged);
  try {
    t.app.worker.tick = async () => {};
    const words = LINE.split(' ').map((text, i) => ({text, start: i * 0.5, end: i * 0.5 + 0.4}));
    t.app.production.takes.words = () => words;
    const start = tagged.indexOf('Stay'),
      panel = await t.app.production.takes.request(t.id, {
        lineId: '1',
        requestKey: 'tagged',
        text: 'Stay put.',
        range: {startChar: start, endChar: tagged.length},
      });
    expect(panel.takes.find(k => k.splice)?.splice).toMatchObject({sourceStart: 3, sourceEnd: 3.9, timing: 'words'});
  } finally {
    await t.close();
  }
}, 30000);

test('a longer span pushes the tail later without overlapping it', () => {
  const base = {rate: 10, channels: 1, samples: Int16Array.from([1, 2, 3, 4, 5, 6, 7, 8])},
    span = {rate: 10, channels: 1, samples: Int16Array.from([9, 9, 9, 9])};
  expect([...spliceSpan(base, span, 0.2, 0.4).audio.samples]).toEqual([1, 2, 9, 9, 9, 9, 5, 6, 7, 8]);
  expect([...spliceSpan(base, {...span, samples: Int16Array.from([9])}, 0.2, 0.5).audio.samples]).toEqual([
    1, 2, 9, 0, 0, 6, 7, 8,
  ]);
});

test('DEV-48: a 44.1 kHz span patches an older 24 kHz take in the take’s own format', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'span-rate-')),
    base = join(dir, 'base.wav'),
    span = join(dir, 'span.wav');
  try {
    // A 2 s, 24 kHz take and a 0.5 s, 44.1 kHz span at a constant level.
    writeFileSync(base, encodePcm16({rate: 24000, channels: 1, samples: new Int16Array(48000).fill(-500)}));
    writeFileSync(span, encodePcm16({rate: 44100, channels: 1, samples: new Int16Array(22050).fill(1000)}));
    const {metadata, layout} = await spliceFiles(base, span, 0.5, 1);
    const out = parsePcm16(new Uint8Array(readFileSync(span)));
    expect(out.rate).toBe(24000);
    expect(out.channels).toBe(1);
    expect(layout.rate).toBe(24000);
    expect(layout.spanFrames).toBe(12000);
    expect(metadata.duration).toBeCloseTo(2, 3);
    // The span's level survives the conversion (away from the joins).
    expect(out.samples[18000]).toBe(1000);
    expect(out.samples[6000]).toBe(-500);
    expect(out.samples[42000]).toBe(-500);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

/** The largest sample-to-sample step in frames [from, to) of mono PCM. */
function maxStep(samples: Int16Array, from = 1, to = samples.length) {
  let step = 0;
  for (let i = Math.max(1, from); i < Math.min(samples.length, to); i++)
    step = Math.max(step, Math.abs(samples[i] - samples[i - 1]));
  return step;
}
const tone = (frames: number, hz: number, phase: number, rate = 24000, level = 16000) =>
  Int16Array.from({length: frames}, (_, i) => Math.round(level * Math.sin((2 * Math.PI * hz * i) / rate + phase)));

test('DEV-48: retake joins crossfade, so a join steps no more than the audio itself does', () => {
  const rate = 24000,
    base = {rate, channels: 1, samples: tone(3 * rate, 440, 0)},
    // The span starts at its peak and ends mid-cycle: a hard join steps by up to the full level.
    span = {rate, channels: 1, samples: tone(rate, 300, Math.PI / 2)},
    {audio, layout} = spliceSpan(base, span, 1, 2),
    natural = Math.max(maxStep(base.samples), maxStep(span.samples)),
    around = Math.round(0.03 * rate);
  for (const join of [layout.start, layout.start + layout.spanFrames + layout.silence])
    expect(maxStep(audio.samples, join - around, join + around)).toBeLessThanOrEqual(natural * 1.5);
  // Joins move at most JOIN_SEARCH, and away from them every sample is copied exactly.
  expect(Math.abs(layout.start - rate)).toBeLessThanOrEqual(Math.round(JOIN_SEARCH * rate));
  expect(Math.abs(layout.end - 2 * rate)).toBeLessThanOrEqual(Math.round(JOIN_SEARCH * rate));
  expect(audio.samples.subarray(0, layout.start)).toEqual(base.samples.subarray(0, layout.start));
  const fade = Math.round(JOIN_FADE * rate);
  expect(audio.samples.subarray(layout.start + fade, layout.start + layout.spanFrames - fade)).toEqual(
    span.samples.subarray(fade, layout.spanFrames - fade),
  );
  // Joins move outward only; the tail is copied exactly once its fade-in is over.
  expect(layout.start).toBeLessThanOrEqual(rate);
  expect(layout.end).toBeGreaterThanOrEqual(2 * rate);
  const tail = layout.start + layout.spanFrames + layout.silence;
  expect(Array.from(audio.samples.subarray(tail + fade))).toEqual(Array.from(base.samples.subarray(layout.end + fade)));
});

test('DEV-48: a retake join moves into a quiet stretch of the take nearby', () => {
  const rate = 24000,
    samples = tone(3 * rate, 440, 0);
  // 12 ms of silence ending 6 ms before the planned onset at 1 s.
  samples.fill(0, rate - Math.round(0.018 * rate), rate - Math.round(0.006 * rate));
  const {layout} = spliceSpan({rate, channels: 1, samples}, {rate, channels: 1, samples: tone(rate / 2, 300, 0)}, 1, 2);
  expect(layout.start).toBeGreaterThanOrEqual(rate - Math.round(0.018 * rate));
  expect(layout.start).toBeLessThan(rate - Math.round(0.006 * rate));
});

// Review cases (DEV-48): a constant take (+10000) patched with a constant span (−10000 unless noted), so any
// positive sample after the onset fade is replaced audio heard where it should not be.
const HI_RATE = 44100,
  dc = (seconds: number, level: number) => new Int16Array(Math.round(seconds * HI_RATE)).fill(level),
  mono = (samples: Int16Array) => ({rate: HI_RATE, channels: 1, samples});
const peak = (s: Int16Array, from = 0, to = s.length) => {
  let p = 0;
  for (let i = from; i < to; i++) p = Math.max(p, Math.abs(s[i]));
  return p;
};
const positive = (s: Int16Array, from: number, to: number) => s.subarray(from, to).some(v => v > 0);

test('DEV-48: a retake at the take’s start or end stays at the edge and never sounds the replaced audio', () => {
  const base = mono(dc(3, 10000));
  // First sentence: the span starts the file; nothing of the replaced audio precedes or underlies it.
  const first = spliceSpan(base, mono(dc(0.5, -10000)), 0, 1);
  expect(first.layout.start).toBe(0);
  expect(first.audio.samples[0]).toBe(-10000);
  const firstTail = first.layout.spanFrames + first.layout.silence;
  expect(positive(first.audio.samples, 0, firstTail)).toBe(false);
  expect(maxStep(first.audio.samples)).toBeLessThan(200);
  // Last sentence, shorter span: the file ends in true silence, with no burst of the replaced audio before EOF.
  const last = spliceSpan(base, mono(dc(0.5, -10000)), 2, 3);
  expect(last.layout.end).toBe(base.samples.length);
  expect(
    positive(last.audio.samples, last.layout.start + Math.round(JOIN_FADE * HI_RATE), last.audio.samples.length),
  ).toBe(false);
  expect(peak(last.audio.samples, last.layout.start + last.layout.spanFrames)).toBe(0);
  // Last sentence, longer span: the span ends the file as generated.
  const long = spliceSpan(base, mono(dc(1.5, -10000)), 2, 3);
  expect(long.audio.samples.at(-1)).toBe(-10000);
});

test('DEV-48: short spans keep their fades apart: no click, no level bump, the take before the join untouched', () => {
  const fade = Math.round(JOIN_FADE * HI_RATE);
  for (const ms of [1, 4, 8, 12, 16, 30])
    for (const level of [-10000, 10000])
      for (const replaced of [ms / 1000, 0.5]) {
        const base = mono(dc(3, 10000)),
          span = mono(dc(ms / 1000, level)),
          {audio, layout} = spliceSpan(base, span, 1, 1 + replaced),
          s = audio.samples,
          tail = layout.start + layout.spanFrames + layout.silence;
        // Only the last fade of the kept head may change; everything earlier is copied exactly.
        expect(Array.from(s.subarray(0, layout.start - fade))).toEqual(
          Array.from(base.samples.subarray(0, layout.start - fade)),
        );
        // No level above an equal-power crossfade of the two (√2 × 10000), and no step a fade would not make.
        expect([ms, level, replaced, peak(s) <= Math.ceil(10000 * Math.SQRT2)]).toEqual([ms, level, replaced, true]);
        expect([ms, level, replaced, maxStep(s) < 4000]).toEqual([ms, level, replaced, true]);
        // After the onset fade, the replaced (positive) audio is never heard before the tail's pre-roll.
        if (level < 0)
          expect(positive(s, layout.start + Math.min(fade, Math.floor(layout.spanFrames / 2)), tail - fade)).toBe(
            false,
          );
        // The tail is copied exactly once its fade-in is over.
        expect(Array.from(s.subarray(tail + fade))).toEqual(Array.from(base.samples.subarray(layout.end + fade)));
      }
});

test('DEV-48: a span shorter than what it replaces leaves true silence, with no replaced audio in the gap', () => {
  const {audio, layout} = spliceSpan(mono(dc(3, 10000)), mono(dc(0.3, -10000)), 1, 2),
    gap = layout.start + layout.spanFrames,
    tail = gap + layout.silence;
  expect(layout.silence).toBeGreaterThan(0);
  expect(peak(audio.samples, gap, tail)).toBe(0);
  // The tail rises from silence on its own frames.
  expect(Math.abs(audio.samples[tail])).toBeLessThan(200);
  expect(audio.samples[tail + Math.round(JOIN_FADE * HI_RATE)]).toBe(10000);
});

test('DEV-48: stereo quiet points weigh each channel, so opposite-phase audio is not taken for quiet', () => {
  const frames = 2 * HI_RATE,
    samples = new Int16Array(2 * frames);
  for (let f = 0; f < frames; f++) {
    const v = Math.round(20000 * Math.sin((2 * Math.PI * 440 * f) / HI_RATE));
    samples[2 * f] = v;
    samples[2 * f + 1] = v;
  }
  const loud = Math.round(0.99 * HI_RATE),
    quiet = Math.round(1.012 * HI_RATE);
  // Full-scale opposite-phase channels just before 1 s, a near-silent stretch just after.
  for (let f = loud; f < loud + Math.round(0.008 * HI_RATE); f++) {
    samples[2 * f] = 30000;
    samples[2 * f + 1] = -30000;
  }
  for (let f = quiet; f < quiet + Math.round(0.008 * HI_RATE); f++) {
    samples[2 * f] = f % 2 ? 50 : -50;
    samples[2 * f + 1] = f % 2 ? -50 : 50;
  }
  const at = quietPoint({rate: HI_RATE, channels: 2, samples}, HI_RATE, 0, frames);
  expect(at).toBeGreaterThanOrEqual(quiet);
  expect(at).toBeLessThan(quiet + Math.round(0.008 * HI_RATE));
});

test('DEV-48: hard joins (repairing a retake made before DEV-48) splice exactly as before', () => {
  const rate = 24000,
    base = {rate, channels: 1, samples: tone(3 * rate, 440, 0)},
    span = {rate, channels: 1, samples: tone(rate / 2, 300, Math.PI / 2)},
    {audio, layout} = spliceSpan(base, span, 1, 2, 'hard');
  expect([layout.start, layout.end, layout.silence]).toEqual([rate, 2 * rate, rate / 2]);
  const expected = new Int16Array(3 * rate);
  expected.set(base.samples.subarray(0, rate));
  expected.set(span.samples, rate);
  expected.set(base.samples.subarray(2 * rate), 2 * rate);
  expect(Array.from(audio.samples)).toEqual(Array.from(expected));
});
