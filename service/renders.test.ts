/** W5 service-side mix renders: golden-ish mix semantics, MP3 tags/chapters, scope, cache, no provider spend. */
import {test, expect, beforeAll, afterAll} from 'bun:test';
import {mkdtempSync, rmSync, readFileSync, writeFileSync, copyFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia, runProcess} from './media';
import {assets} from './env';
import {openDocument, renderSpec, type Project} from '../studio/model';
import {mixGain} from '../studio/mix-controls';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {readChapters, readMarkers, samplePlan} from './render-mix';
import {mp3Step} from './renders';

const RATE = 44100;
let fishCalls = 0;
const speechSchema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  additionalProperties: false,
};
const fish = {
  tools: async () => [{name: 'text_to_speech', inputSchema: speechSchema}],
  call: async () => {
    fishCalls++;
    throw new Error('Rendering must never call Fish.');
  },
  begin: async () => {
    fishCalls++;
    throw new Error('offline');
  },
  finish: async () => {
    throw new Error('offline');
  },
};
const offline = async () => {
  throw new Error('Network is disabled in this test.');
};

const dir = mkdtempSync(join(tmpdir(), 'studio-renders-')),
  fixtures = mkdtempSync(join(tmpdir(), 'studio-render-fixtures-'));
const app = createService({
  dir,
  token: 'render-owner-test',
  origin: 'http://127.0.0.1:4318',
  fish: fish as any,
  providerKeys: {},
  providerTransport: offline,
  musicTransport: offline,
  musicDownload: offline,
  voiceUpload: offline,
});
app.worker.tick = async () => {};
app.provider.worker.tick = async () => {};
const owner = {owner: true, principal: null, requestId: 'render-test'};
const call = async (name: string, args: Record<string, unknown>, context: any = owner) =>
  (await app.registry.call(name, args, context)) as any;

/** A PCM16 WAV made by ffmpeg from an aevalsrc expression. */
async function tone(name: string, expr: string, seconds: number, rate = RATE, channels = 2) {
  const path = join(fixtures, name + '.wav');
  await runMedia([
    'ffmpeg',
    '-v',
    'error',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc=exprs=${expr}:c=mono:s=${rate}:d=${seconds}`,
    ...(channels === 2 ? ['-af', 'pan=stereo|c0=c0|c1=c0'] : ['-ac', '1']),
    '-c:a',
    'pcm_s16le',
    '-fflags',
    '+bitexact',
    path,
  ]);
  const {duration} = JSON.parse(await runMedia(['python3', assets.audioMetadata, path]));
  return {path, duration: duration as number};
}
/** The PCM16 frames of a WAV (any chunk layout). */
function wav(path: string) {
  const bytes = readFileSync(path),
    view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12,
    rate = 0,
    channels = 0;
  while (at < bytes.length) {
    const id = bytes.toString('latin1', at, at + 4),
      size = view.getUint32(at + 4, true);
    if (id === 'fmt ') {
      channels = view.getUint16(at + 10, true);
      rate = view.getUint32(at + 12, true);
    }
    if (id === 'data') {
      const samples = new Int16Array(bytes.buffer.slice(bytes.byteOffset + at + 8, bytes.byteOffset + at + 8 + size));
      return {rate, channels, samples, frames: samples.length / channels};
    }
    at += 8 + size + (size % 2);
  }
  throw new Error('No data chunk.');
}

type Fixture = Awaited<ReturnType<typeof setup>>;
let f: Fixture;
async function setup() {
  const showA = app.production.saveShow({
      name: 'Signal & Sound',
      cast: [
        {name: 'Maya', voiceId: 'maya', personality: ''},
        {name: 'Eli', voiceId: 'eli', personality: ''},
      ],
    }),
    showB = app.production.saveShow({name: 'Other', cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]});
  const ep = app.production.prepare({
      requestKey: 'render-a',
      showId: showA.id,
      title: 'Pilot',
      script: 'Maya: Hello.\nEli: Welcome.',
    }),
    other = app.production.prepare({requestKey: 'render-b', showId: showB.id, title: 'Other', script: 'Maya: Hi.'});
  // Staircase speech source (0.1, 0.2, 0.3 per second), a DC sting and a DC music bed.
  const stairs = await tone('stairs', '0.1*floor(t)+0.1', 3),
    sting = await tone('sting', '0.5', 1),
    bed = await tone('bed', '0.4', 6),
    sources = [stairs, sting, bed].map(s => ({...s, src: `app:/data/${crypto.randomUUID()}.wav`}));
  const media = [];
  for (const s of sources) {
    const file = await app.sync.audio.registerFile(s.path, s.duration);
    media.push({src: s.src, hash: file.hash, bytes: file.bytes, duration: file.duration});
  }
  const [a, b, c] = sources,
    project: Project = {
      showId: showA.id,
      title: 'Signal & Sound',
      episode: 'Pilot',
      provenance: 'Voices by Fish Audio',
      duration: 6,
      src: 'episode:' + ep.id,
      revision: 0,
      bins: [],
      muted: ['Eli'],
      assets: sources.map((s, i) => ({id: 'a' + i, src: s.src, duration: s.duration, bins: []})),
      segments: [
        // Placement + trim + gain: source 1.5–2.5 s at 1.0 s, half volume.
        {
          id: '1',
          speaker: 'Maya',
          text: 'Hello',
          start: 1,
          end: 2,
          gain: 0.5,
          assetId: 'a0',
          sourceStart: 1.5,
          sourceEnd: 2.5,
        },
        // Muted speaker: silent, and excluded from the ducking voice regions.
        {
          id: '2',
          speaker: 'Eli',
          text: 'Welcome',
          start: 3,
          end: 4,
          gain: 1,
          assetId: 'a0',
          sourceStart: 0,
          sourceEnd: 1,
        },
        // A sting with a 0.5 s fade in.
        {
          id: '3',
          speaker: 'Sting',
          text: 'Sting',
          start: 5,
          end: 6,
          gain: 1,
          assetId: 'a1',
          sourceStart: 0,
          sourceEnd: 1,
          role: 'sound',
          mix: {fadeIn: 0.5, fadeOut: 0},
        },
        // A music bed ducked under speech.
        {
          id: '4',
          speaker: 'Bed',
          text: 'Bed',
          start: 0,
          end: 4.5,
          gain: 1,
          assetId: 'a2',
          sourceStart: 0,
          sourceEnd: 4.5,
          role: 'music',
          mix: {fadeIn: 0, fadeOut: 0, duck: {floor: 0.25, attack: 0.5, release: 0.5}},
        },
      ],
    };
  const published = app.sync.publish(
    {
      episode: ep.id,
      device: crypto.randomUUID(),
      requestKey: 'render-fixture',
      base: null,
      snapshot: {format: 1, document: packDocument(openDocument(project)), review: emptyReview(), media},
    },
    true,
  );
  expect(published.published).toBe(true);
  // Markers as the in-progress chapter model may store them (read tolerantly).
  app.store.db.query("UPDATE episodes SET data=json_set(data,'$.markers',json(?)) WHERE id=?").run(
    JSON.stringify([
      {at: 0, title: 'Cold open', kind: 'chapter'},
      {at: 3, kind: 'ad-break'},
      {at: 4, end: 6, title: 'Outro'},
      {at: 2, end: 2.5, kind: 'fix', comment: 'review note, not a chapter'},
    ]),
    ep.id,
  );
  return {ep, other, showA, showB, project, version: published.version, a, b, c};
}
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  await app.renders.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(fixtures, {recursive: true, force: true});
});
async function finished(renderId: string) {
  await app.renders.drain();
  const result = await call('get_render', {renderId});
  expect(result.isError).toBeUndefined();
  return result.structuredContent;
}
async function fetchFile(url: string, headers: Record<string, string> = {}) {
  return app.fetch(new Request(url, {headers}));
}

test('a WAV render reproduces placement, trim, gain, mute, fade and ducking sample by sample', async () => {
  const used = app.store.used();
  const started = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav'});
  expect(started.isError).toBeUndefined();
  expect(['queued', 'running']).toContain(started.structuredContent.status);
  expect(started.structuredContent).toMatchObject({
    cached: false,
    source: 'published-head',
    versionId: f.version,
  });
  const done = await finished(started.structuredContent.renderId);
  expect(done.status).toBe('succeeded');
  expect(done.error).toBeNull();
  const file = await fetchFile(done.fileURL, {Authorization: 'Bearer render-owner-test'});
  expect(file.status).toBe(200);
  expect(file.headers.get('content-type')).toBe('audio/wav');
  const path = join(fixtures, 'out.wav');
  writeFileSync(path, new Uint8Array(await file.arrayBuffer()));
  const out = wav(path);
  expect(out.rate).toBe(44100);
  expect(out.channels).toBe(2);
  expect(out.frames).toBe(6 * RATE);
  const at = (frame: number) => [out.samples[frame * 2] / 32768, out.samples[frame * 2 + 1] / 32768];
  const near = (frame: number, value: number) => {
    const [l, r] = at(frame);
    expect(Math.abs(l - value)).toBeLessThan(1e-3);
    expect(Math.abs(r - value)).toBeLessThan(1e-3);
  };
  // The app's own envelope (mix-controls mixGain) for the bed at a given time.
  const plan = renderSpec(f.project),
    bedClip = plan.clips.find(c => c.id === '4')!,
    bed = (t: number) => 0.4 * mixGain(bedClip.mix!, t - bedClip.start, plan.speech!, 0, bedClip.start);
  expect(plan.speech).toEqual([{start: 1, end: 2}]);
  // Before speech: full bed, then the attack ramp toward the floor.
  near(Math.round(0.25 * RATE), 0.4);
  near(Math.round(0.75 * RATE), bed(0.75));
  expect(bed(0.75)).toBeCloseTo(0.25, 6);
  near(Math.round(0.9 * RATE), bed(0.9));
  // Placement: the speech clip starts exactly at 1.0 s; the 132-frame edge guard starts at zero.
  near(RATE, 0.4 * 0.25);
  near(RATE + 66, 0.1 + 0.5 * 0.2 * 0.5);
  // Trim + gain: source 1.5–2.0 s is 0.2, 2.0–2.5 s is 0.3, at half volume, over the ducked bed.
  near(Math.round(1.25 * RATE), 0.5 * 0.2 + 0.1);
  near(Math.round(1.75 * RATE), 0.5 * 0.3 + 0.1);
  // Release after speech, then the full bed under the muted speaker (no audio, no ducking).
  near(Math.round(2.25 * RATE), bed(2.25));
  expect(bed(2.25)).toBeCloseTo(0.25, 6);
  near(Math.round(3.5 * RATE), 0.4);
  // Silence after the bed, then the sting's linear 0.5 s fade in.
  near(Math.round(4.75 * RATE), 0);
  for (const t of [5.1, 5.2, 5.25, 5.4]) near(Math.round(t * RATE), 0.5 * ((t - 5) / 0.5));
  near(Math.round(5.75 * RATE), 0.5);
  // Rendering spent nothing and never reached the provider.
  expect(fishCalls).toBe(0);
  expect(app.store.used()).toBe(used);
});

test('an MP3 render is CBR with ID3 tags, CHAP chapters from chapter markers and ad breaks as points', async () => {
  const started = await call('render_episode_mix', {versionId: f.version, format: 'mp3', bitrate: 128});
  expect(started.structuredContent.source).toBe('cloud-version');
  const done = await finished(started.structuredContent.renderId);
  expect(done.status).toBe('succeeded');
  expect(done.mimeType).toBe('audio/mpeg');
  expect(done.filename).toBe('signal-sound-pilot.mp3');
  // The ad break is a point marker, not a chapter that runs until the next one.
  expect(done.chapters.map((c: any) => [c.start, c.end, c.title])).toEqual([
    [0, 4, 'Cold open'],
    [4, 6, 'Outro'],
  ]);
  expect(done.adBreaks).toEqual([{at: 3, label: ''}]);
  expect(done.adBreakChapters).toBe(false);
  // The signed link needs no credential.
  const response = await fetchFile(done.downloadUrl);
  expect(response.status).toBe(200);
  const path = join(fixtures, 'out.mp3');
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  expect(readFileSync(path).toString('latin1', 0, 3)).toBe('ID3');
  const probe = JSON.parse(
    await runMedia(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', path]),
  );
  expect(probe.streams[0].codec_name).toBe('mp3');
  expect(Number(probe.streams[0].bit_rate)).toBe(128000);
  expect(probe.format.tags).toMatchObject({
    title: 'Pilot',
    album: 'Signal & Sound',
    artist: 'Signal & Sound',
    genre: 'Podcast',
    episode_id: f.ep.id,
  });
  expect(probe.chapters.map((c: any) => [Number(c.start_time), c.tags.title])).toEqual([
    [0, 'Cold open'],
    [4, 'Outro'],
  ]);
  const raw = readFileSync(path).toString('latin1', 0, 2000);
  expect(raw).toContain('CHAP');
  expect(raw).toContain('CTOC');
  expect(Math.abs(Number(probe.format.duration) - 6)).toBeLessThan(0.1);
  // Opting in writes ad breaks as chapters too (a separate render).
  const withBreaks = await finished(
    (await call('render_episode_mix', {versionId: f.version, format: 'mp3', bitrate: 128, adBreakChapters: true}))
      .structuredContent.renderId,
  );
  expect(withBreaks.renderId).not.toBe(done.renderId);
  expect(withBreaks.chapters.map((c: any) => [c.start, c.end, c.title])).toEqual([
    [0, 3, 'Cold open'],
    [3, 4, 'Ad break'],
    [4, 6, 'Outro'],
  ]);
  expect(withBreaks.adBreaks).toEqual([{at: 3, label: ''}]);
});

test('identical requests hit the cache; different options are separate renders', async () => {
  const first = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav'});
  expect(first.structuredContent).toMatchObject({status: 'succeeded', cached: true});
  const again = await call('render_episode_mix', {versionId: f.version, episodeId: f.ep.id, format: 'wav'});
  expect(again.structuredContent.renderId).toBe(first.structuredContent.renderId);
  expect(again.structuredContent.cached).toBe(true);
  const viaHttp = await app.fetch(
    new Request('http://127.0.0.1:4318/v1/renders', {
      method: 'POST',
      headers: {Authorization: 'Bearer render-owner-test', 'Content-Type': 'application/json'},
      body: JSON.stringify({episodeId: f.ep.id, format: 'wav'}),
    }),
  );
  expect(viaHttp.status).toBe(200);
  expect(await viaHttp.json()).toMatchObject({renderId: first.structuredContent.renderId, cached: true});
  const rate = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav', sampleRate: 48000});
  expect(rate.structuredContent.cached).toBe(false);
  expect(rate.structuredContent.renderId).not.toBe(first.structuredContent.renderId);
  const done = await finished(rate.structuredContent.renderId);
  expect(done.sampleRate).toBe(48000);
  const response = await fetchFile(done.downloadUrl);
  writeFileSync(join(fixtures, 'out48.wav'), new Uint8Array(await response.arrayBuffer()));
  const out = wav(join(fixtures, 'out48.wav'));
  expect(out.rate).toBe(48000);
  expect(Math.abs(out.frames - 6 * 48000)).toBeLessThan(64);
});

test('normalize applies two-pass −16 LUFS loudness to a retained branch', async () => {
  const sine = await tone('sine', '0.05*sin(2*PI*440*t)', 4),
    src = `app:/data/${crypto.randomUUID()}.wav`,
    file = await app.sync.audio.registerFile(sine.path, sine.duration),
    project: Project = {
      ...f.project,
      duration: 4,
      muted: [],
      assets: [{id: 's', src, duration: sine.duration, bins: []}],
      segments: [
        {id: '1', speaker: 'Maya', text: 'Tone', start: 0, end: 4, gain: 1, assetId: 's', sourceStart: 0, sourceEnd: 4},
      ],
    };
  const branch = app.sync.publish(
    {
      episode: f.ep.id,
      device: crypto.randomUUID(),
      requestKey: 'render-loudness',
      base: f.version,
      snapshot: {
        format: 1,
        document: packDocument(openDocument(project)),
        review: emptyReview(),
        media: [{src, hash: file.hash, bytes: file.bytes, duration: file.duration}],
      },
    },
    false,
  );
  expect(branch.published).toBe(false);
  const loudness = async (path: string) => {
    const {stderr} = await runProcess([
      'ffmpeg',
      '-hide_banner',
      '-nostats',
      '-i',
      path,
      '-af',
      'ebur128',
      '-f',
      'null',
      '-',
    ]);
    return Number(/I:\s+(-?[\d.]+) LUFS/.exec(stderr.split('Summary:').at(-1)!)![1]);
  };
  const plain = await finished(
      (await call('render_episode_mix', {versionId: branch.version, format: 'wav'})).structuredContent.renderId,
    ),
    loud = await finished(
      (await call('render_episode_mix', {versionId: branch.version, format: 'wav', normalize: true})).structuredContent
        .renderId,
    );
  expect(plain.loudness).toBeNull();
  expect(loud.loudness).toMatchObject({target: -16, truePeakTarget: -1.5, applied: true, limiter: false});
  expect(Math.abs(loud.loudness.output.integrated - -16)).toBeLessThan(0.5);
  expect(loud.loudness.output.truePeak).toBeLessThanOrEqual(-1.5);
  const paths = [join(fixtures, 'plain.wav'), join(fixtures, 'loud.wav')];
  for (const [i, r] of [plain, loud].entries())
    writeFileSync(paths[i], new Uint8Array(await (await fetchFile(r.downloadUrl)).arrayBuffer()));
  const before = await loudness(paths[0]),
    after = await loudness(paths[1]);
  expect(before).toBeLessThan(-25);
  expect(Math.abs(after - -16)).toBeLessThan(0.5);
}, 30_000); // ffmpeg/heavy work: allow for a loaded machine

test('normalize holds a true-peak ceiling and reports LUFS, true peak and LRA measured after MP3 encoding', async () => {
  /** A retained branch whose only clip is an aevalsrc tone. */
  const branchOf = async (name: string, expr: string) => {
    const audio = await tone(name, expr, 6),
      src = `app:/data/${crypto.randomUUID()}.wav`,
      file = await app.sync.audio.registerFile(audio.path, audio.duration),
      project: Project = {
        ...f.project,
        duration: 6,
        muted: [],
        assets: [{id: 's', src, duration: audio.duration, bins: []}],
        segments: [
          {
            id: '1',
            speaker: 'Maya',
            text: 'Tone',
            start: 0,
            end: 6,
            gain: 1,
            assetId: 's',
            sourceStart: 0,
            sourceEnd: 6,
          },
        ],
      };
    return app.sync.publish(
      {
        episode: f.ep.id,
        device: crypto.randomUUID(),
        requestKey: 'render-true-peak-' + name,
        base: f.version,
        snapshot: {
          format: 1,
          document: packDocument(openDocument(project)),
          review: emptyReview(),
          media: [{src, hash: file.hash, bytes: file.bytes, duration: file.duration}],
        },
      },
      false,
    ).version;
  };
  const measure = async (path: string) => {
    const {stderr} = await runProcess([
      'ffmpeg',
      '-hide_banner',
      '-nostats',
      '-i',
      path,
      '-af',
      'ebur128=peak=true',
      '-f',
      'null',
      '-',
    ]);
    const summary = stderr.split('Summary:').at(-1)!;
    return {
      integrated: Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)![1]),
      truePeak: Number(/Peak:\s+(-?[\d.]+) dBFS/.exec(summary)![1]),
    };
  };
  // A quiet tone with short loud bursts: reaching a loud target needs gain the peaks cannot take.
  const bursts = await branchOf('bursts', '0.05*sin(2*PI*440*t)+0.6*sin(2*PI*3000*t)*lt(mod(t\\,1)\\,0.02)'),
    // A plain tone: plenty of true-peak headroom, so the MP3 lands within 0.1 LU of target.
    plainTone = await branchOf('plain', '0.05*sin(2*PI*440*t)'),
    // Bursts near the MP3 low-pass: encoding raises their true peak, so the MP3 is lowered and re-encoded.
    bright = await branchOf('bright', '0.05*sin(2*PI*440*t)+0.6*sin(2*PI*16500*t)*lt(mod(t\\,0.25)\\,0.003)');
  const cases = [
    {version: bursts, format: 'mp3', normalize: true, ceiling: -1.5, lufs: -16},
    {
      version: plainTone,
      format: 'mp3',
      normalize: {lufs: -18, truePeak: -1.5},
      ceiling: -1.5,
      lufs: -18,
      onTarget: true,
    },
    {version: bursts, format: 'wav', normalize: {lufs: -19, truePeak: -3}, ceiling: -3, lufs: -19},
    {version: bursts, format: 'mp3', normalize: {lufs: -10, truePeak: -0.5}, ceiling: -0.5, limiter: true},
    {version: bright, format: 'mp3', normalize: {lufs: -10, truePeak: -0.5}, ceiling: -0.5, compensated: true},
  ] as const;
  for (const c of cases) {
    const done = await finished(
      (await call('render_episode_mix', {versionId: c.version, format: c.format, normalize: c.normalize, bitrate: 128}))
        .structuredContent.renderId,
    );
    expect(done.status).toBe('succeeded');
    const loudness = done.loudness;
    expect(loudness).toMatchObject({applied: true, truePeakTarget: c.ceiling});
    for (const key of ['integrated', 'truePeak', 'lra']) expect(typeof loudness.output[key]).toBe('number');
    if ('limiter' in c) expect(loudness.limiter).toBe(true);
    if ('compensated' in c) expect(loudness.mp3Compensation).toBeGreaterThan(0);
    if (c.format === 'mp3') {
      // Round 3: the first encode is reported, and the delivered MP3 is within 0.1 LU of target unless the
      // true-peak ceiling stopped the raise (limitedBy).
      const comp = loudness.compensation;
      expect(comp.after).toEqual(loudness.output);
      expect(typeof comp.before.integrated).toBe('number');
      expect(loudness.mp3Compensation).toBe(comp.gainDb ? -comp.gainDb : 0);
      if ('onTarget' in c) expect(comp.limitedBy).toBeNull();
      if (comp.limitedBy === null && 'lufs' in c)
        expect(Math.abs(loudness.output.integrated - c.lufs)).toBeLessThanOrEqual(0.1);
    } else expect(loudness.compensation).toBeUndefined();
    // The delivered file (an MP3 decoded again) is at or under the ceiling, as reported.
    const path = join(fixtures, `true-peak.${c.format}`);
    writeFileSync(path, new Uint8Array(await (await fetchFile(done.downloadUrl)).arrayBuffer()));
    const heard = await measure(path);
    expect(heard.truePeak).toBeLessThanOrEqual(c.ceiling + 0.05);
    expect(Math.abs(heard.truePeak - loudness.output.truePeak)).toBeLessThan(0.15);
    expect(Math.abs(heard.integrated - loudness.output.integrated)).toBeLessThan(0.15);
    // Never louder than asked; on target unless the ceiling forbids it.
    expect(loudness.output.integrated).toBeLessThanOrEqual(loudness.target + 0.5);
    if ('lufs' in c) expect(Math.abs(loudness.output.integrated - c.lufs)).toBeLessThan(1);
  }
}, 90_000);

test('MP3 compensation steps: up or down toward the target, never past the true-peak ceiling', () => {
  const target = {lufs: -16, truePeak: -1.5};
  // About 0.2 LU quiet with headroom: raised by the error.
  expect(mp3Step({integrated: -16.2, truePeak: -6, lra: 1}, target)?.step).toBeCloseTo(0.2, 9);
  expect(mp3Step({integrated: -16.2, truePeak: -6, lra: 1}, target)?.limited).toBe(false);
  // Too loud: lowered. Within 0.1 LU: left alone.
  expect(mp3Step({integrated: -15.7, truePeak: -6, lra: 1}, target)?.step).toBeCloseTo(-0.3, 9);
  expect(mp3Step({integrated: -16.08, truePeak: -6, lra: 1}, target)).toBeNull();
  // Over the ceiling: lowered by the excess plus a 0.1 dB margin, whatever the loudness.
  expect(mp3Step({integrated: -17, truePeak: -1.2, lra: 1}, target)?.step).toBeCloseTo(-0.4, 9);
  // Quiet but near the ceiling: raised only up to the ceiling less 0.1 dB, and reported as limited.
  expect(mp3Step({integrated: -16.5, truePeak: -1.8, lra: 1}, target)).toEqual({
    step: expect.closeTo(0.2, 9),
    limited: true,
  });
  expect(mp3Step({integrated: -16.5, truePeak: -1.62, lra: 1}, target)).toEqual({step: 0, limited: true});
});

test('signed links expire and refuse tampering; Range requests are honoured', async () => {
  const started = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav'}),
    link = (await call('get_render', {renderId: started.structuredContent.renderId, ttlSeconds: 60})).structuredContent;
  const url = new URL(link.downloadUrl);
  expect(Date.parse(link.expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);
  const ranged = await fetchFile(url.href, {Range: 'bytes=0-11'});
  expect(ranged.status).toBe(206);
  expect(new TextDecoder().decode(await ranged.arrayBuffer())).toStartWith('RIFF');
  url.searchParams.set(
    'sig',
    url.searchParams.get('sig')!.replace(/^./, c => (c === 'A' ? 'B' : 'A')),
  );
  expect((await fetchFile(url.href)).status).toBe(403);
  const expired = new URL(link.downloadUrl);
  expired.searchParams.set('expires', String(Date.now() - 1000));
  expect((await fetchFile(expired.href)).status).toBe(403);
  // The bearer file route refuses callers without a credential.
  expect((await fetchFile(link.fileURL)).status).toBe(401);
});

test('resource-scoped agents can render and read only their own episodes', async () => {
  const scoped = app.agentTokens.issue({
      label: 'Other show only',
      scopes: ['read'],
      days: 1,
      resources: {shows: [f.showB.id]},
    }),
    principal = app.agentTokens.verify(scoped.token)!,
    agent = {owner: false, principal, requestId: 'scoped'};
  const refused = await call('render_episode_mix', {episodeId: f.ep.id, format: 'mp3'}, agent);
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent.code).toBe('out_of_scope');
  const byVersion = await call('render_episode_mix', {versionId: f.version, format: 'mp3'}, agent);
  expect(byVersion.structuredContent.code).toBe('out_of_scope');
  const owned = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav'});
  const read = await call('get_render', {renderId: owned.structuredContent.renderId}, agent);
  expect(read.structuredContent.code).toBe('out_of_scope');
  const auth = {Authorization: 'Bearer ' + scoped.token};
  expect(
    (
      await fetchFile(
        owned.structuredContent.fileURL ?? `http://127.0.0.1:4318/v1/renders/${owned.structuredContent.renderId}/file`,
        auth,
      )
    ).status,
  ).toBe(403);
  expect((await fetchFile(`http://127.0.0.1:4318/v1/renders/${owned.structuredContent.renderId}`, auth)).status).toBe(
    403,
  );
  // An in-scope episode without audio is refused as not ready, not out of scope.
  const notReady = await call('render_episode_mix', {episodeId: f.other.id, format: 'mp3'}, agent);
  expect(notReady.structuredContent.code).toBe('not_ready');
  // Unrestricted agents may render and download through the bearer route.
  const open = app.agentTokens.issue({label: 'All shows', scopes: ['read'], days: 1}),
    reader = {owner: false, principal: app.agentTokens.verify(open.token)!, requestId: 'open'},
    mine = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav'}, reader);
  expect(mine.structuredContent).toMatchObject({status: 'succeeded', cached: true});
  const download = await fetchFile(mine.structuredContent.fileURL, {Authorization: 'Bearer ' + open.token});
  expect(download.status).toBe(200);
});

test('agent quotas bound in-flight renders', async () => {
  const token = app.agentTokens.issue({label: 'Busy', scopes: ['read'], days: 1}),
    agent = {owner: false, principal: app.agentTokens.verify(token.token)!, requestId: 'busy'};
  await app.renders.stop();
  try {
    const accepted = [];
    for (const bitrate of [160, 256]) {
      const r = await call('render_episode_mix', {episodeId: f.ep.id, format: 'mp3', bitrate}, agent);
      expect(r.isError).toBeUndefined();
      accepted.push(r);
    }
    const third = await call('render_episode_mix', {episodeId: f.ep.id, format: 'mp3', bitrate: 320}, agent);
    expect(third.isError).toBe(true);
    expect(third.structuredContent.code).toBe('quota_exceeded');
    // A repeat of an in-flight request joins it instead of counting again.
    const join = await call('render_episode_mix', {episodeId: f.ep.id, format: 'mp3', bitrate: 160}, agent);
    expect(join.structuredContent.renderId).toBe(accepted[0].structuredContent.renderId);
  } finally {
    app.renders.resume();
    await app.renders.drain();
  }
});

test('a generated episode renders from its line recordings (24 kHz mono, upmixed at unity)', async () => {
  const show = app.production.saveShow({name: 'Gen', cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]}),
    ep = app.production.prepare({
      requestKey: 'render-gen',
      showId: show.id,
      title: 'Generated',
      script: 'Maya: One.\nMaya: Two.',
    });
  await app.production.generate(ep.id, ep.revision);
  const line = await tone('line', '0.25', 0.5, 24000, 1);
  for (const l of app.production.episode(ep.id).lines) {
    copyFileSync(line.path, join(dir, l.jobId + '.wav'));
    app.store.update(l.jobId!, 'succeeded', {result: {project: {duration: line.duration, peaks: [0.25]}}});
  }
  const used = app.store.used(),
    started = await call('render_episode_mix', {episodeId: ep.id, format: 'wav'});
  expect(started.structuredContent.source).toBe('generated-audio');
  const done = await finished(started.structuredContent.renderId);
  expect(done.status).toBe('succeeded');
  const response = await fetchFile(done.downloadUrl),
    path = join(fixtures, 'gen.wav');
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  const out = wav(path),
    pause = app.production.episode(ep.id).pause;
  expect(Math.abs(out.frames - Math.round((1 + pause) * RATE))).toBeLessThan(2);
  const value = (t: number) => out.samples[Math.round(t * RATE) * 2] / 32768;
  expect(Math.abs(value(0.25) - 0.25)).toBeLessThan(2e-3);
  expect(Math.abs(out.samples[Math.round(0.25 * RATE) * 2 + 1] / 32768 - 0.25)).toBeLessThan(2e-3);
  expect(Math.abs(value(0.5 + pause / 2))).toBeLessThan(1e-4);
  expect(Math.abs(value(0.75 + pause) - 0.25)).toBeLessThan(2e-3);
  expect(app.store.used()).toBe(used);
  expect(fishCalls).toBe(0);
});

test('chapter reading is tolerant and ignores review notes', () => {
  expect(
    readChapters(
      [
        {markers: []},
        {
          breaks: [{start: 600}, {start: 1200, label: 'Mid-roll'}],
        },
      ],
      1800,
    ),
  ).toEqual([]);
  expect(readMarkers([{breaks: [{start: 600}, {start: 1200, label: 'Mid-roll'}]}], 1800).adBreaks).toEqual([
    {at: 600, label: ''},
    {at: 1200, label: 'Mid-roll'},
  ]);
  expect(
    readChapters([{breaks: [{start: 600}, {start: 1200, label: 'Mid-roll'}]}], 1800, {adBreakChapters: true}),
  ).toEqual([
    {start: 600, end: 1200, title: 'Ad break', kind: 'ad-break'},
    {start: 1200, end: 1800, title: 'Mid-roll', kind: 'ad-break'},
  ]);
  // Project markers: chapters run chapter to chapter across the ad break; gaps are never chapters.
  expect(
    readMarkers(
      [
        {
          markers: [
            {id: 'chapter-1', kind: 'chapter', at: 0, label: 'Cold open'},
            {id: 'gap-2', kind: 'gap', at: 10, label: '', gap: 12},
            {id: 'ad-3', kind: 'ad_break', at: 30, label: 'Mid-roll 1', gap: 2},
            {id: 'chapter-4', kind: 'chapter', at: 31, label: 'Part two'},
          ],
        },
      ],
      100,
    ),
  ).toEqual({
    chapters: [
      {start: 0, end: 31, title: 'Cold open', kind: 'chapter'},
      {start: 31, end: 100, title: 'Part two', kind: 'chapter'},
    ],
    adBreaks: [{at: 30, label: 'Mid-roll 1'}],
  });
  expect(readChapters([{markers: [{at: 1, kind: 'keep', comment: 'nice'}]}], 10)).toEqual([]);
  expect(() => samplePlan({duration: 7201, clips: []})).toThrow('Invalid session length');
});
