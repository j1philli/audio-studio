/**
 * R4a golden renders through the MCP tools (Pod Bot's Jace 3 gaps 7 and 10, and the crossfade edit carried from
 * Jace 2). Cloud branches are proposed with propose_sync_edits and rendered with render_episode_mix; the service
 * kernel's samples must match the app kernel (`mixGain`) for the same project. DC sources (voice 0.2, music 0.1)
 * make every level readable. Nothing is regenerated: Fish is never called and no credits are used.
 */
import {test, expect, beforeAll, afterAll} from 'bun:test';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia} from './media';
import {assets} from './env';
import {currentProject, openDocument, renderSpec, type Project} from '../studio/model';
import {dbToGain, mixGain} from '../studio/mix-controls';
import {episodeProject} from '../studio/episode-project';
import {planScript} from '../studio/script';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';

const RATE = 44100;
// Setup makes four tones and each test renders several mixes through ffmpeg (gap 10 renders seven). Under
// heavy load from other work these took 7–9 s, past bun’s 5 s default. The limit is about load, not
// correctness: every sample check still applies.
const RENDER_TIMEOUT = 30_000;
let fishCalls = 0;
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {type: 'object', required: ['text', 'voice_id'], properties: {text: {}, voice_id: {}}},
    },
  ],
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
const dir = mkdtempSync(join(tmpdir(), 'studio-r4a-mix-')),
  fixtures = mkdtempSync(join(tmpdir(), 'studio-r4a-mix-fixtures-'));
const app = createService({
  dir,
  token: 'r4a-mix-owner',
  origin: 'http://127.0.0.1:4320',
  fish: fish as any,
  providerKeys: {},
  providerTransport: offline,
  musicTransport: offline,
  musicDownload: offline,
  voiceUpload: offline,
});
app.worker.tick = async () => {};
app.provider.worker.tick = async () => {};
const owner = {owner: true, principal: null, requestId: 'r4a-mix'};
const call = async (name: string, args: Record<string, unknown>) => (await app.registry.call(name, args, owner)) as any;

async function tone(name: string, expr: string, seconds: number) {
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
    `aevalsrc=exprs=${expr}:c=mono:s=${RATE}:d=${seconds}`,
    '-af',
    'pan=stereo|c0=c0|c1=c0',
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
async function rendered(args: Record<string, unknown>) {
  const started = await call('render_episode_mix', {format: 'wav', ...args});
  expect(started.isError).toBeUndefined();
  await app.renders.drain();
  const done = (await call('get_render', {renderId: started.structuredContent.renderId})).structuredContent;
  expect(done.status).toBe('succeeded');
  const response = await app.fetch(new Request(done.downloadUrl)),
    path = join(fixtures, `${done.renderId}.wav`);
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  return {samples: wav(path), renderId: done.renderId as string, limited: done.limited as number};
}
const value = (samples: Int16Array, t: number) => samples[Math.round(t * RATE) * 2] / 32768;
async function branch(baseVersion: string, requestKey: string, operations: unknown[]) {
  // DEV-44: an edit lands on live, so each branch starts by restoring its base as live (a no-op when it is).
  const episodeId = app.sync.versions.episodeOf(baseVersion),
    device = crypto.randomUUID(),
    restored = await call('restore_episode_version', {
      episodeId,
      device,
      requestKey: 'base-' + requestKey,
      version: baseVersion,
      expectedLiveVersion: app.sync.versions.head(episodeId),
    });
  expect(restored.structuredContent?.error).toBeUndefined();
  const made = await call('propose_sync_edits', {
    baseVersion,
    requestKey,
    device,
    label: requestKey,
    operations,
  });
  expect(made.structuredContent?.error).toBeUndefined();
  const version = made.structuredContent.version as string;
  return {version, project: currentProject(unpackDocument(app.sync.versions.get(version).snapshot.document))};
}
/** The app kernel's level at episode second `t`: voices at 0.2 while they speak, every music clip at 0.1. */
function appLevel(project: Project, t: number) {
  const plan = renderSpec(project);
  let sum = 0;
  for (const c of plan.clips) {
    if (t < c.start + 0.01 || t >= c.start + c.sourceEnd - c.sourceStart - 0.01) continue;
    const source = project.segments.find(s => s.id === c.id)!.role === 'music' ? 0.1 : 0.2;
    sum += source * c.gain * (c.mix ? mixGain(c.mix, t - c.start, plan.speech ?? [], plan.origin ?? 0, c.start) : 1);
  }
  return sum * (plan.master ?? 1);
}

const BED = '70000000-0000-4000-8000-000000000001',
  OTHER = '70000000-0000-4000-8000-000000000002',
  LONG = '70000000-0000-4000-8000-000000000003',
  uuid = (n: number) => `80000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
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
let files: Record<string, {path: string; duration: number}>;
let loop: {episode: string; version: string; project: Project};
let plain: {episode: string; version: string; project: Project};
let scripted: Project;
function layout(episode: string, show: {id: string; name: string}, lines: string[]) {
  const library = [
      {id: BED, title: 'Bed', duration: files.bed.duration},
      {id: OTHER, title: 'Other', duration: files.other.duration},
      {id: LONG, title: 'Long', duration: files.long.duration},
    ],
    plan = planScript(lines.join('\n'), [{name: 'Maya', voiceId: 'maya', personality: ''}], {library});
  expect(plan.issues).toEqual([]);
  return episodeProject({
    id: episode,
    status: 'ready_for_review',
    title: 'Jace 3',
    show,
    pause: 0.75,
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: uuid(10 + i),
      originalJobId: uuid(10 + i),
      project: {duration: files.line.duration, peaks: [0.2]},
    })),
    cues: plan.cues,
    music: library.map(m => ({
      id: m.id,
      src: `app:/data/recordings/${m.id}.wav`,
      duration: m.duration,
      peaks: [0.1],
      credit: credit(m.id, m.title),
    })),
  });
}
async function publish(episode: string, project: Project, requestKey: string) {
  const media: {src: string; hash: string; bytes: number; duration: number}[] = [];
  for (const asset of project.assets) {
    const file = asset.src.includes(BED)
        ? files.bed
        : asset.src.includes(OTHER)
          ? files.other
          : asset.src.includes(LONG)
            ? files.long
            : files.line,
      registered = await app.sync.audio.registerFile(file.path, file.duration);
    media.push({src: asset.src, hash: registered.hash, bytes: registered.bytes, duration: registered.duration});
  }
  return (
    app.sync.publish(
      {
        episode,
        device: crypto.randomUUID(),
        requestKey,
        base: null,
        label: requestKey,
        snapshot: {format: 1, document: packDocument(openDocument(project)), review: emptyReview(), media},
      },
      true,
    ) as {version: string}
  ).version;
}
beforeAll(async () => {
  files = {
    line: await tone('line', '0.2', 1),
    bed: await tone('bed', '0.1', 4),
    other: await tone('other', '0.1', 20),
    long: await tone('long', '0.1', 20),
  };
  const show = app.production.saveShow({name: 'Jace', cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]}),
    a = app.production.prepare({requestKey: 'r4a-loop', showId: show.id, title: 'Jace 3', script: 'Maya: Hi.'}),
    b = app.production.prepare({requestKey: 'r4a-xfade', showId: show.id, title: 'Jace 3b', script: 'Maya: Hi.'}),
    loopProject = layout(a.id, {id: show.id, name: show.name}, loopLines),
    plainProject = layout(b.id, {id: show.id, name: show.name}, xfadeLines(''));
  scripted = layout(b.id, {id: show.id, name: show.name}, xfadeLines(' | crossfade 2'));
  loop = {episode: a.id, project: loopProject, version: await publish(a.id, loopProject, 'r4a-loop')};
  plain = {episode: b.id, project: plainProject, version: await publish(b.id, plainProject, 'r4a-plain')};
}, RENDER_TIMEOUT);
afterAll(async () => {
  await app.renders.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(fixtures, {recursive: true, force: true});
});

test(
  'gap 7: Pod Bot’s loop fix, then dips on the moved and split pieces, render where the clip-relative times say',
  async () => {
    const used = app.store.used(),
      fix = [
        {kind: 'timing', clip: '10', start: 3.75, sourceStart: 0, sourceEnd: 3},
        {kind: 'timing', clip: '11', start: 6.5, sourceStart: 0, sourceEnd: 4},
        {kind: 'split', clip: '11', at: 8.5},
      ],
      fixed = await branch(loop.version, 'loop-fix', fix),
      dipped = await branch(fixed.version, 'loop-dips', [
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
      ]),
      before = (await rendered({versionId: fixed.version})).samples,
      after = (await rendered({versionId: dipped.version})).samples;
    // The service render equals the app kernel every 50 ms (away from clip edges).
    for (let t = 0.025; t < dipped.project.duration - 0.05; t += 0.05)
      expect(Math.abs(value(after, t) - appLevel(dipped.project, t))).toBeLessThan(2e-3);
    // Clip 11 (moved to 6.5 s) dips 7.0–7.5 s, under line 5 (0.2); clip 13 (split at 8.5 s) ramps back from −8 dB
    // over 10–10.5 s, in a pause.
    expect((value(after, 7.25) - 0.2) / (value(before, 7.25) - 0.2)).toBeCloseTo(dbToGain(-6), 2);
    expect(value(after, 6.9)).toBe(value(before, 6.9));
    expect(value(after, 10.25) / value(before, 10.25)).toBeCloseTo(dbToGain(-4), 2);
    // Read back: the stored points are on the clip's clock (the offset added), as get_sync_version says.
    const read = (await call('get_sync_version', {version: dipped.version})).structuredContent,
      eleven = read.clips.find((c: {id: string}) => c.id === '11');
    expect(eleven.mix.clock.offset).toBe(7.5);
    expect(eleven.mix.automation[0].at).toBe(8);
    expect(fishCalls).toBe(0);
    expect(app.store.used()).toBe(used);
  },
  RENDER_TIMEOUT,
);

test(
  'gap 10: one master operation (or masterGainDb on the render) equals cutting every clip, before the guard',
  async () => {
    const used = app.store.used(),
      mastered = await branch(loop.version, 'headroom-master', [{kind: 'master', gainDb: -6}]),
      perClip = await branch(
        loop.version,
        'headroom-clips',
        loop.project.segments.map(s => ({kind: 'gain', clip: s.id, gain: s.gain * dbToGain(-6)})),
      ),
      unity = await rendered({versionId: loop.version}),
      master = await rendered({versionId: mastered.version}),
      clips = await rendered({versionId: perClip.version}),
      option = await rendered({versionId: loop.version, masterGainDb: -6});
    expect(mastered.project.master).toEqual({gainDb: -6});
    let worst = 0;
    for (let i = 0; i < master.samples.length; i += 97)
      worst = Math.max(worst, Math.abs(master.samples[i] - clips.samples[i]));
    expect(worst).toBeLessThanOrEqual(1);
    // The render option and the master operation make the same plan, so the same cached render.
    expect(option.renderId).toBe(master.renderId);
    expect(value(master.samples, 0.5)).toBeCloseTo(value(unity.samples, 0.5) * dbToGain(-6), 3);
    const read = (await call('get_sync_version', {version: mastered.version})).structuredContent;
    expect(read.project.masterGainDb).toBe(-6);
    // The render option adds to the branch's master; the total must stay within −24…+12 dB.
    const louder = await rendered({versionId: mastered.version, masterGainDb: 6});
    expect(louder.samples).toEqual(unity.samples);
    const tooQuiet = await call('render_episode_mix', {versionId: mastered.version, format: 'wav', masterGainDb: -20});
    expect(tooQuiet.isError).toBe(true);
    expect(tooQuiet.structuredContent.code).toBe('invalid_master_gain');
    // +12 dB on the master pushes the sum past full scale: the guard softens it (limited), it never wraps.
    const hot = await rendered({versionId: loop.version, masterGainDb: 12});
    expect(hot.limited).toBeGreaterThan(0);
    const bad = await call('propose_sync_edits', {
      baseVersion: loop.version,
      requestKey: 'bad-master',
      device: crypto.randomUUID(),
      label: 'Too loud',
      operations: [{kind: 'master', gainDb: 13}],
    });
    expect(bad.isError).toBe(true);
    expect(fishCalls).toBe(0);
    expect(app.store.used()).toBe(used);
  },
  RENDER_TIMEOUT,
);

test(
  'a crossfade edit after generation renders exactly as the script’s crossfade 2',
  async () => {
    const bed = plain.project.segments.find(s => s.assetId === LONG)!.id,
      other = plain.project.segments.find(s => s.assetId === OTHER)!.id,
      edited = await branch(plain.version, 'crossfade', [{kind: 'crossfade', from: bed, to: other, seconds: 2}]),
      after = (await rendered({versionId: edited.version})).samples;
    expect(edited.project.segments).toEqual(scripted.segments);
    for (let t = 0.025; t < scripted.duration - 0.05; t += 0.05)
      expect(Math.abs(value(after, t) - appLevel(scripted, t))).toBeLessThan(2e-3);
    // In the 3.5–5.5 s crossfade, in a pause (4.6 s): both beds on equal-power sines.
    const fade = (x: number) => Math.sin((x * Math.PI) / 2);
    expect(value(after, 4.6)).toBeCloseTo(0.1 * (fade(0.9 / 2) + fade(1.1 / 2)), 3);
    const refused = await call('propose_sync_edits', {
      baseVersion: plain.version,
      requestKey: 'bad-crossfade',
      device: crypto.randomUUID(),
      label: 'Bad',
      operations: [{kind: 'crossfade', from: other, to: bed, seconds: 2}],
    });
    expect(refused.structuredContent.error).toContain('must start before');
    expect(fishCalls).toBe(0);
  },
  RENDER_TIMEOUT,
);
