/** W11: span (sentence) retakes splice only the new span into the adopted take, at the same onset. */
import {test, expect} from 'bun:test';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {encodePcm16, parsePcm16, spliceFiles, spliceSpan} from './splice';
import {sentenceRanges} from './takes';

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
      request = {lineId: '1', requestKey: 'patch-1', text: SPAN, sentence: 1, sourceStart: 2, sourceEnd: 4};
    // The replaced region really holds audio, so silence there cannot be a copy.
    expect(before.samples.subarray(2 * RATE, 4 * RATE).some(v => v !== 0)).toBe(true);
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
      start = 2 * RATE,
      end = 4 * RATE,
      span = RATE / 2;
    // Untouched head, the span at the same onset, digital silence, then the untouched tail in place.
    expect(after.samples.length).toBe(before.samples.length);
    expect(after.samples.subarray(0, start)).toEqual(before.samples.subarray(0, start));
    expect(after.samples.subarray(start, start + span).every(v => v === 1000)).toBe(true);
    expect(after.samples.subarray(start + span, end).every(v => v === 0)).toBe(true);
    expect(after.samples.subarray(end)).toEqual(before.samples.subarray(end));
    const project = JSON.parse(job.result!).project;
    expect(project.duration).toBeCloseTo(before.samples.length / RATE, 6);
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
