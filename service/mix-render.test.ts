/**
 * W10 golden renders: a cued episode (pause, true-silence gaps, phrase-hold ducking, a swell, an in-point
 * sting, an ad break and a chapter) built by the app's own `episodeProject`, published as a cloud
 * version and rendered by the service kernel sample by sample. Also: +6 dB boosts, the master soft-clip
 * guard, ad breaks as points in get_episode/get_render, and the default duck on shows and episodes.
 * Fixture tones only; Fish is never called.
 */
import {test, expect, beforeAll, afterAll} from 'bun:test';
import {copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia} from './media';
import {assets} from './env';
import {openDocument, editGain, type Project} from '../studio/model';
import {dbToGain, MAX_GAIN} from '../studio/mix-controls';
import {episodeProject} from '../studio/episode-project';
import {planScript} from '../studio/script';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';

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
    throw new Error('These tests must never call Fish.');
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
const dir = mkdtempSync(join(tmpdir(), 'studio-mix-render-')),
  fixtures = mkdtempSync(join(tmpdir(), 'studio-mix-render-fixtures-'));
const app = createService({
  dir,
  token: 'mix-render-owner',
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
const owner = {owner: true, principal: null, requestId: 'mix-render'};
const call = async (name: string, args: Record<string, unknown>) => (await app.registry.call(name, args, owner)) as any;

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
function wav(path: string) {
  const bytes = readFileSync(path),
    view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 12;
  while (at < bytes.length) {
    const id = bytes.toString('latin1', at, at + 4),
      size = view.getUint32(at + 4, true);
    if (id === 'data')
      return new Int16Array(bytes.buffer.slice(bytes.byteOffset + at + 8, bytes.byteOffset + at + 8 + size));
    at += 8 + size + (size % 2);
  }
  throw new Error('No data chunk.');
}
async function finished(renderId: string) {
  await app.renders.drain();
  const result = await call('get_render', {renderId});
  expect(result.isError).toBeUndefined();
  return result.structuredContent;
}
async function rendered(versionId: string) {
  const started = await call('render_episode_mix', {versionId, format: 'wav'});
  expect(started.isError).toBeUndefined();
  const done = await finished(started.structuredContent.renderId);
  expect(done.status).toBe('succeeded');
  const response = await app.fetch(new Request(done.downloadUrl)),
    path = join(fixtures, `${done.renderId}.wav`);
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  return {done, samples: wav(path)};
}

const BED = '30000000-0000-4000-8000-000000000001',
  STING = '30000000-0000-4000-8000-000000000002',
  uuid = (n: number) => `40000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SCRIPT = [
  '[MUSIC: Bed | bed start | gain 1 | fade 0 | in 13 | out 18]',
  'Maya: One. [PAUSE 0.5]',
  'Maya: Two.',
  '[MUSIC: Bed | swell +6dB over 0.5 | hold 0.5 | back over 0.5]',
  '[GAP 2]',
  'Maya: Three.',
  '[MUSIC: Bed | bed stop]',
  '[MUSIC: Sting | sting | in 3 | out 4 | gain 1]',
  '[GAP 1]',
  '[AD BREAK: Mid-roll 1]',
  '[CHAPTER: Outro]',
  'Maya: Four.',
].join('\n');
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

let fixture: Awaited<ReturnType<typeof setup>>;
async function setup() {
  const show = app.production.saveShow({name: 'Mix Show', cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'mix-render', showId: show.id, title: 'Cued', script: 'Maya: Hi.'});
  // DC sources: the voice at 0.2, the bed at 0.1, and a staircase sting (0.1 + 0.1 per second).
  const line = await tone('line', '0.2', 1),
    bed = await tone('bed', '0.1', 20),
    sting = await tone('sting', '0.1*floor(t)+0.1', 5);
  const plan = planScript(SCRIPT, [{name: 'Maya', voiceId: 'maya', personality: ''}], {
    library: [
      {id: BED, title: 'Bed', duration: bed.duration},
      {id: STING, title: 'Sting', duration: sting.duration},
    ],
  });
  expect(plan.issues).toEqual([]);
  const built = episodeProject({
    id: ep.id,
    status: 'ready_for_review',
    title: 'Cued',
    show: {id: show.id, name: show.name},
    pause: 0.75,
    adBreakGap: 1,
    duck: {floor: 0.2, attack: 0, release: 0.1, hold: 1},
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: uuid(10 + i),
      originalJobId: uuid(10 + i),
      project: {duration: line.duration, peaks: [0.2]},
    })),
    cues: plan.cues,
    music: [
      {
        id: BED,
        src: `app:/data/recordings/${BED}.wav`,
        duration: bed.duration,
        peaks: [0.1],
        credit: credit(BED, 'Bed'),
      },
      {
        id: STING,
        src: `app:/data/recordings/${STING}.wav`,
        duration: sting.duration,
        peaks: [0.5],
        credit: credit(STING, 'Sting'),
      },
    ],
  });
  // The fourth line is boosted +6 dB, as an owner or an agent's gain op would.
  const project = editGain(built, '4', 1.9953),
    files = new Map(project.assets.map(a => [a.src, a.src.includes(BED) ? bed : a.src.includes(STING) ? sting : line])),
    media: {src: string; hash: string; bytes: number; duration: number}[] = [];
  for (const [src, file] of files) {
    const registered = await app.sync.audio.registerFile(file.path, file.duration);
    media.push({src, hash: registered.hash, bytes: registered.bytes, duration: registered.duration});
  }
  const publish = (p: Project, requestKey: string, base: string | null) =>
    app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey,
        base,
        snapshot: {format: 1, document: packDocument(openDocument(p)), review: emptyReview(), media},
      },
      true,
    ) as {version: string};
  const clean = publish(project, 'mix-render-clean', null),
    stingClip = project.segments.find(s => s.assetId === STING)!.id,
    hot = publish(editGain(project, stingClip, MAX_GAIN), 'mix-render-hot', clean.version);
  return {ep, show, project, clean: clean.version, hot: hot.version};
}
beforeAll(async () => {
  fixture = await setup();
});
afterAll(async () => {
  await app.renders.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(fixtures, {recursive: true, force: true});
});

test('the service renders hold, swell, gaps, pauses, in-points and a +6 dB boost sample by sample', async () => {
  const used = app.store.used(),
    {done, samples} = await rendered(fixture.clean),
    value = (t: number) => samples[Math.round(t * RATE) * 2] / 32768,
    near = (t: number, expected: number) => {
      expect(Math.abs(value(t) - expected)).toBeLessThan(2e-3);
      expect(Math.abs(samples[Math.round(t * RATE) * 2 + 1] / 32768 - expected)).toBeLessThan(2e-3);
    };
  expect(samples.length / 2).toBe(Math.round(10.25 * RATE));
  near(0.5, 0.2 + 0.1 * 0.2); // voice over the bed at its 20% floor
  near(1.25, 0.1 * 0.2); // the 0.5 s pause is shorter than hold 1: still ducked (no pumping)
  near(3, 0.1); // the 2.75 s gap is longer: released, the bed plays un-ducked through the [GAP]
  near(3.5, 0.1 * dbToGain(3)); // swell ramp, linear in dB
  near(4, 0.1 * dbToGain(6)); // +6 dB hold
  near(4.5, 0.1 * dbToGain(3)); // back over 0.5 s
  near(4.75, 0.1);
  // The bed's second loop of its 13–18 s region starts 0.25 s early and splices with equal-power fades. A DC
  // bed is fully correlated with itself, so the seam's midpoint sums to √2 (music is rarely correlated).
  near(4.875, 0.1 * 2 * Math.sin(Math.PI / 4));
  near(5.1, 0.1); // after the seam the second loop keeps the clock
  near(5.75, 0.2 + 0.1 * 0.2);
  near(6.75, 0.4); // the sting starts at its 3 s in point (staircase step 0.4)
  // The [GAP 1] and the ad-break gap after the sting are digital silence: every sample is zero.
  const silent = samples.subarray(Math.round(7.26 * RATE) * 2, Math.round(9.24 * RATE) * 2);
  expect(silent.length).toBeGreaterThan(80000);
  expect(silent.every(s => s === 0)).toBe(true);
  near(9.75, 0.2 * 1.9953); // +6 dB boost: twice as loud
  expect(value(9.75) / value(0.75 - 0.25)).toBeGreaterThan(1.8);
  expect(done.clipped).toBe(0);
  expect(done.limited).toBe(0);
  expect(done.peak).toBeLessThan(0.45);
  // Ad breaks are points, separate from the chapter list; gaps are never chapters.
  expect(done.adBreaks).toEqual([{at: 8.75, label: 'Mid-roll 1'}]);
  expect(done.chapters).toEqual([{start: 9.25, end: 10.25, title: 'Outro', kind: 'chapter'}]);
  expect(fishCalls).toBe(0);
  expect(app.store.used()).toBe(used);
});

test('a boost past full scale is softened by the master guard instead of hard-clipping', async () => {
  const {done, samples} = await rendered(fixture.hot),
    sting = samples.subarray(Math.round(6.4 * RATE) * 2, Math.round(7.1 * RATE) * 2);
  expect(done.clipped).toBeGreaterThan(0);
  expect(done.limited).toBeGreaterThan(0);
  expect(done.peak).toBeGreaterThan(1.5);
  expect(Math.max(...sting)).toBeLessThanOrEqual(32767);
  expect(Math.min(...sting)).toBeGreaterThan(0.95 * 32768);
  // Everything at or below −1 dBFS is untouched: the boosted voice is identical to the clean render.
  const clean = (await rendered(fixture.clean)).samples,
    at = Math.round(9.75 * RATE) * 2;
  expect(samples[at]).toBe(clean[at]);
});

test('get_episode lists ad breaks as points; shows and episodes carry a default duck', async () => {
  const saved = await call('save_show', {
    name: 'Ducked',
    cast: [{name: 'Maya', voiceId: 'maya', personality: ''}],
    duck: {floor: 0.12, hold: 2},
  });
  expect(saved.isError).toBeUndefined();
  expect(saved.structuredContent.duck).toEqual({floor: 0.12, attack: 0.3, release: 1.5, hold: 2});
  // Saving the cast again without duck keeps it; null clears it.
  const kept = await call('save_show', {
    showId: saved.structuredContent.id,
    expectedRevision: saved.structuredContent.revision,
    name: 'Ducked',
    cast: [{name: 'Maya', voiceId: 'maya', personality: 'Warm'}],
  });
  expect(kept.structuredContent.duck).toEqual(saved.structuredContent.duck);
  const prepared = await call('prepare_episode', {
    requestKey: 'mix-breaks',
    showId: saved.structuredContent.id,
    title: 'Breaks',
    script: 'Maya: One.\n[AD BREAK: Mid-roll 1]\nMaya: Two. [PAUSE 1]\nMaya: Three.',
    pause: 0.5,
    adBreakGap: 2,
    cues: [{afterLine: 2, kind: 'gap', seconds: 3}],
    duck: {hold: 3},
  });
  expect(prepared.isError).toBeUndefined();
  const ep = prepared.structuredContent;
  expect(ep.issues).toEqual([]);
  expect(ep.duck).toEqual({floor: 0.25, attack: 0.3, release: 1.5, hold: 3});
  expect(ep.show.duck).toEqual({floor: 0.12, attack: 0.3, release: 1.5, hold: 2});
  expect(ep.adBreaks).toEqual([{at: null, label: 'Mid-roll 1', afterLine: 1}]);
  expect(ep.cues.map((c: any) => [c.kind, c.afterLine, c.seconds ?? null])).toEqual([
    ['ad_break', 1, null],
    ['pause', 2, 1],
    ['gap', 2, 3],
  ]);
  await app.production.generate(ep.id, ep.revision);
  const line = await tone('mono-line', '0.25', 0.5, 24000, 1);
  for (const l of app.production.episode(ep.id).lines) {
    copyFileSync(line.path, join(dir, l.jobId + '.wav'));
    app.store.update(l.jobId!, 'succeeded', {result: {project: {duration: line.duration, peaks: [0.25]}}});
  }
  const read = await call('get_episode', {episodeId: ep.id});
  expect(read.structuredContent.status).toBe('ready_for_review');
  expect(read.structuredContent.adBreaks).toEqual([{at: 1.5, label: 'Mid-roll 1', afterLine: 1}]);
  // The generated render: the pause, then the gap's 3 s of true silence before line three.
  const started = await call('render_episode_mix', {episodeId: ep.id, format: 'mp3', bitrate: 128});
  const done = await finished(started.structuredContent.renderId);
  expect(done.adBreaks).toEqual([{at: 1.5, label: 'Mid-roll 1'}]);
  expect(done.chapters).toEqual([]);
  expect(done.duration).toBeCloseTo(0.5 + 2 + 0.5 + 1 + 3 + 0.5, 6);
  expect(fishCalls).toBe(0);
});
