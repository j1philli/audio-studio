/**
 * Music swap and hidden library tracks (Pod Bot, Dec 12: Strixhaven 1 L8, "swap Honour Among Thieves for
 * Streetlight Serenade, then take it out of the library").
 *
 * swap_music_clip puts a different library track into a placed music clip (a looping bed is one clip made of
 * loop pieces): the same span on the timeline, the same fades, ducking and volume moves, the new track trimmed
 * or looped to fit. It lands as a normal edit: a new live version on top of the old one, which stays in history
 * byte for byte, so review notes stay with the episode. hide_music_track takes a track out of the library and
 * out of new cues and swaps; versions that already play it keep playing and rendering it.
 *
 * DC test tones make the mix arithmetic exact: the voice is 0.2 and each track its own constant level, so a
 * render of the swapped bed is the old render with the bed's level scaled, sample for sample.
 */
import {test, expect, beforeAll, afterAll} from 'bun:test';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia} from './media';
import {assets} from './env';
import {currentProject, openDocument, type Project, type Segment} from '../studio/model';
import {unpackDocument} from '../studio/document-codec';
import {episodeProject} from '../studio/episode-project';
import {planScript} from '../studio/script';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import type {AgentPrincipal} from './agent-tokens';
import {Database} from 'bun:sqlite';
import {migrate, migrations, schemaVersion} from './migrations';

const RATE = 44100;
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
};
const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
const TOKEN = 'music-swap-owner-token-0123456789abcdef';
const dir = mkdtempSync(join(tmpdir(), 'studio-music-swap-')),
  fixtures = mkdtempSync(join(tmpdir(), 'studio-music-swap-fixtures-'));
const app = createService({
  dir,
  token: TOKEN,
  origin: 'http://127.0.0.1:4319',
  fish: fish as any,
  providerKeys: {},
  providerTransport: offline,
  musicTransport: offline,
  musicDownload: offline,
  voiceUpload: offline,
});
app.worker.tick = async () => {};
app.provider.worker.tick = async () => {};
const ownerContext = {owner: true, principal: null, requestId: 'music-swap'};
const OWNER_DEVICE = '70000000-0000-4000-8000-000000000001';
const call = async (name: string, args: Record<string, unknown>, principal: AgentPrincipal | null = null) =>
  (await app.registry.call(
    name,
    args,
    principal ? {owner: false, principal, requestId: 'music-swap'} : ownerContext,
  )) as any;
const http = async (path: string) => {
  const res = await app.fetch(
    new Request('http://127.0.0.1:4319' + path, {headers: {Authorization: 'Bearer ' + TOKEN}}),
  );
  return {status: res.status, body: (await res.json()) as any};
};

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
async function rendered(versionId: string) {
  const started = await call('render_episode_mix', {versionId, format: 'wav'});
  expect(started.isError).toBeUndefined();
  await app.renders.drain();
  const done = (await call('get_render', {renderId: started.structuredContent.renderId})).structuredContent;
  expect(done.status).toBe('succeeded');
  const response = await app.fetch(new Request(done.downloadUrl)),
    path = join(fixtures, `${done.renderId}.wav`);
  writeFileSync(path, new Uint8Array(await response.arrayBuffer()));
  return wav(path);
}
const value = (samples: Int16Array, t: number) => samples[Math.round(t * RATE) * 2] / 32768;

const HONOUR = '82ba9b30-0000-4000-8000-000000000001',
  SERENADE = '82204db1-0000-4000-8000-000000000002',
  LONG = '82204db1-0000-4000-8000-000000000003',
  LOUD = '82204db1-0000-4000-8000-000000000004',
  QUIET = '82204db1-0000-4000-8000-000000000005',
  job = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const credit = (id: string, title: string) => ({
  id,
  catalog: 'owner' as const,
  title,
  creator: 'House band',
  source: '',
  license: 'Library blanket',
  licenseVersion: '',
  licenseURL: '',
  attribution: `${title} by the House band`,
  retrieved: 1,
  ownerLicense: {licensor: 'Label', name: 'Library blanket', type: 'library' as const, excerpt: 'Podcast use.'},
});
type Tone = {path: string; duration: number};
const files = new Map<string, Tone>();
/** A retained owner track in the service library, exactly as import_owner_music stores it. */
async function addTrack(id: string, title: string, file: Tone) {
  const registered = await app.sync.audio.registerFile(file.path, file.duration);
  const result = {
    id,
    src: `app:/data/recordings/${id}.wav`,
    duration: registered.duration,
    peaks: [0.1],
    credit: credit(id, title),
    audio: {hash: registered.hash, bytes: registered.bytes, duration: registered.duration, chunks: registered.chunks},
  };
  app.store.db
    .query('INSERT INTO music_imports VALUES(?,?,?,?,?,?)')
    .run('owner-' + id, 'owner:' + id, id, 'ready', JSON.stringify(result), '');
  files.set(id, file);
  return result;
}
const SCRIPT = ['One.', 'Two.', 'Three.', 'Four.', 'Five.', 'Six.', 'Seven.', 'Eight.', 'Nine.'];
/** An episode whose bed (track `bed`) plays from line 2 to after line 8, with Pod Bot's hand-set mix. */
async function episode(title: string, bed: string, bedTitle: string, mix: (m: Segment['mix']) => Segment['mix']) {
  const show = app.production.saveShow({name: title, cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]}),
    ep = app.production.prepare({
      requestKey: 'swap-' + title,
      showId: show.id,
      title,
      script: SCRIPT.map(l => 'Maya: ' + l).join('\n'),
      pause: 0.75,
    });
  const line = files.get('line')!,
    track = files.get(bed)!;
  const plan = planScript(
    [
      'Maya: One.',
      `[MUSIC: ${bedTitle} | bed start]`,
      ...SCRIPT.slice(1, 8).map(l => 'Maya: ' + l),
      `[MUSIC: ${bedTitle} | bed stop]`,
      'Maya: Nine.',
    ].join('\n'),
    [{name: 'Maya', voiceId: 'maya', personality: ''}],
    {library: [{id: bed, title: bedTitle, duration: track.duration}]},
  );
  expect(plan.issues).toEqual([]);
  const laid = episodeProject({
    id: ep.id,
    status: 'ready_for_review',
    title,
    show: {id: show.id, name: show.name},
    pause: 0.75,
    duck: {floor: 0.2, attack: 0.2, release: 0.6},
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: job(10 + i),
      originalJobId: job(10 + i),
      project: {duration: line.duration, peaks: [0.2]},
    })),
    cues: plan.cues,
    music: [
      {id: bed, src: `app:/data/recordings/${bed}.wav`, duration: track.duration, peaks: [0.1], credit: credit(bed, bedTitle)},
    ],
  });
  const project: Project = {
    ...laid,
    segments: laid.segments.map(s => (s.role === 'music' ? {...s, gain: 1, mix: mix(s.mix)} : s)),
  };
  const media: {src: string; hash: string; bytes: number; duration: number}[] = [];
  for (const asset of project.assets) {
    const file = asset.src.includes(bed) ? track : line,
      registered = await app.sync.audio.registerFile(file.path, file.duration);
    media.push({src: asset.src, hash: registered.hash, bytes: registered.bytes, duration: registered.duration});
  }
  const published = app.sync.publish(
    {
      episode: ep.id,
      device: crypto.randomUUID(),
      requestKey: 'swap-live-' + title,
      base: null,
      label: 'Generated',
      snapshot: {format: 1, document: packDocument(openDocument(project)), review: emptyReview(), media},
    },
    true,
  ) as {version: string};
  return {episode: ep.id, show: show.id, project, live: published.version};
}
const projectOf = (version: string) =>
  currentProject(unpackDocument(app.sync.versions.get(version).snapshot.document as any));
const body = (version: string) =>
  (app.store.db.query('SELECT body FROM cloud_versions WHERE id=?').get(version) as {body: string}).body;
const music = (p: Project) => p.segments.filter(s => s.role === 'music').sort((a, b) => a.start - b.start);
const span = (pieces: Segment[]) => ({
  start: Math.min(...pieces.map(s => s.start)),
  end: Math.max(...pieces.map(s => s.end)),
});
/** What a bed's pieces share: the mix minus each piece's own loop splice and clock. */
const shared = (s: Segment) => {
  const {splice: _s, clock: _c, ...rest} = s.mix ?? {fadeIn: 0, fadeOut: 0};
  return rest;
};
const HAND_MIX = (m: Segment['mix']) => ({
  ...m!,
  fadeIn: 1.5,
  fadeOut: 2.5,
  duck: {floor: 0.2, attack: 0.3, release: 0.9, hold: 2},
  automation: [{at: 2, gainDb: 3, ramp: 1}],
});

let main: Awaited<ReturnType<typeof episode>>;
/** The owner's L8 note on the main episode (Pod Bot's review note 8587c1c4). */
const NOTE = '8587c1c4-0000-4000-8000-000000000008';
beforeAll(async () => {
  files.set('line', await tone('line', '0.2', 1));
  await addTrack(HONOUR, 'Honour Among Thieves', await tone('honour', '0.1', 5));
  await addTrack(SERENADE, 'Streetlight Serenade', await tone('serenade', '0.05', 3.5));
  await addTrack(LONG, 'Long Night', await tone('long', '0.05', 40));
  await addTrack(LOUD, 'Loud sine', await tone('loud', '0.4*sin(2*PI*440*t)', 6));
  await addTrack(QUIET, 'Quiet sine', await tone('quiet', '0.2*sin(2*PI*440*t)', 6));
  main = await episode('Strixhaven 1', HONOUR, 'Honour Among Thieves', HAND_MIX);
  app.production.feedback(main.episode, {
    clientId: 'phone',
    deliveryId: 'l8',
    revision: 0,
    notes: [
      {
        id: NOTE.slice(0, 8),
        entityId: NOTE,
        at: 14,
        end: 15,
        kind: 'fix',
        comment: 'Swap Honour Among Thieves for Streetlight Serenade here.',
        version: 1,
        anchor: {
          revision: 0,
          references: [
            {
              clipId: '8',
              assetId: '8',
              src: 'app:/data/8.wav',
              sourceStart: 0,
              sourceEnd: 1,
              speaker: 'Maya',
              text: 'Eight.',
              jobId: '',
            },
          ],
        },
      },
    ],
  });
});
afterAll(async () => {
  await app.renders.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(fixtures, {recursive: true, force: true});
});

test('the fixture bed loops Honour Among Thieves in pieces with the hand-set fades, ducking and swell', () => {
  const bed = music(main.project);
  expect(bed.length).toBeGreaterThan(1);
  expect(bed.every(s => s.assetId === HONOUR && s.mix?.clock && s.mix.splice)).toBe(true);
  expect(new Set(bed.map(s => JSON.stringify(shared(s)))).size).toBe(1);
});

test('a dry run previews the swap and changes nothing', async () => {
  const before = app.sync.versions.head(main.episode);
  const preview = await call('swap_music_clip', {
    episodeId: main.episode,
    clip: music(main.project)[1].id,
    track: SERENADE,
    gain: 'keep',
    requestKey: 'swap-preview',
    dryRun: true,
  });
  expect(preview.isError).toBeUndefined();
  const r = preview.structuredContent;
  expect(r.dryRun).toBe(true);
  expect(r.version).toBeNull();
  expect(r.from).toMatchObject({track: HONOUR, title: 'Honour Among Thieves'});
  expect(r.to).toMatchObject({track: SERENADE, title: 'Streetlight Serenade'});
  expect(r.span.start).toBeCloseTo(span(music(main.project)).start, 6);
  expect(r.span.end).toBeCloseTo(span(music(main.project)).end, 6);
  expect(r.looped).toBe(true);
  expect(r.pieces.length).toBeGreaterThan(music(main.project).length);
  expect(app.sync.versions.head(main.episode)).toBe(before);
});

test('swap keeps the bed’s position, length, fades, ducking and swell, loops the shorter track, and lands as a new live version', async () => {
  const oldBody = body(main.live),
    oldBed = music(main.project),
    used = app.store.used(),
    before = await rendered(main.live);
  const swapped = await call('swap_music_clip', {
    episodeId: main.episode,
    clip: oldBed[0].id,
    fromTrack: HONOUR,
    track: SERENADE,
    gain: 'keep',
    expectedLiveVersion: main.live,
    requestKey: 'swap-serenade',
    device: OWNER_DEVICE,
  });
  expect(swapped.isError).toBeUndefined();
  const r = swapped.structuredContent;
  expect(r.dryRun).toBe(false);
  expect(r.liveVersion).toBe(r.version);
  expect(r.previousLiveVersion).toBe(main.live);
  expect(r.gain).toMatchObject({mode: 'keep', from: 1, to: 1});

  // Never in place: the old live version is unchanged, it is the new version's parent, and both are in history.
  expect(body(main.live)).toBe(oldBody);
  const meta = app.sync.versions.get(r.version);
  expect(meta.base).toBe(main.live);
  expect(meta.episode).toBe(main.episode);
  const history = (await call('get_episode_history', {episodeId: main.episode})).structuredContent;
  expect(history.liveVersion).toBe(r.version);
  expect(history.items.map((i: any) => i.version)).toEqual([r.version, main.live]);
  expect(history.items[0].kind).toBe('edit');

  const p = projectOf(r.version),
    bed = music(p);
  // Only the bed changed: every spoken clip is identical.
  expect(p.segments.filter(s => s.role !== 'music')).toEqual(main.project.segments.filter(s => s.role !== 'music'));
  // Position and length: the same span on the timeline.
  expect(bed.every(s => s.assetId === SERENADE && s.text === 'Streetlight Serenade' && s.speaker === 'Music')).toBe(
    true,
  );
  expect(span(bed).start).toBeCloseTo(span(oldBed).start, 6);
  expect(span(bed).end).toBeCloseTo(span(oldBed).end, 6);
  // Looped: more pieces than before (the new track is shorter), each inside the track, chained by its seam.
  expect(bed.length).toBeGreaterThan(oldBed.length);
  const track = files.get(SERENADE)!;
  for (const [i, s] of bed.entries()) {
    expect(s.sourceStart).toBe(0);
    expect(s.sourceEnd).toBeLessThanOrEqual(track.duration + 1e-6);
    expect(s.end - s.start).toBeCloseTo(s.sourceEnd - s.sourceStart, 5);
    expect(s.mix!.clock).toEqual({offset: expect.any(Number), span: expect.any(Number)});
    expect(s.mix!.clock!.offset).toBeCloseTo(s.start - span(bed).start, 6);
    expect(s.mix!.clock!.span).toBeCloseTo(span(oldBed).end - span(oldBed).start, 6);
    expect(s.mix!.splice!.in).toBe(i === 0 ? 0 : s.mix!.splice!.in);
    if (i > 0) expect(bed[i - 1].end).toBeGreaterThan(s.start);
  }
  // Fades, ducking and the swell: exactly the old bed's.
  for (const s of bed) expect(shared(s)).toEqual(shared(oldBed[0]));
  expect(shared(bed[0])).toMatchObject({
    fadeIn: 1.5,
    fadeOut: 2.5,
    duck: {floor: 0.2, attack: 0.3, release: 0.9, hold: 2},
    automation: [{at: 2, gainDb: 3, ramp: 1}],
  });
  // The named clip keeps its id; the swapped-in track's audio and credit travel with the version.
  expect(bed[0].id).toBe(oldBed[0].id);
  expect(p.assets.find(a => a.id === SERENADE)?.credit?.title).toBe('Streetlight Serenade');
  expect(p.assets.some(a => a.id === HONOUR)).toBe(false);
  expect(meta.snapshot.media.some((m: any) => m.src === `app:/data/recordings/${SERENADE}.wav`)).toBe(true);
  expect(r.pieces.map((x: any) => x.clip)).toEqual(bed.map(s => s.id));

  // The render: the voice is untouched and the bed plays at the new track's level (0.05 against 0.1) under the
  // same fade, duck and swell envelope, sample for sample, away from either version's loop seams.
  const after = await rendered(r.version),
    seams = [...oldBed, ...bed].flatMap(s => [s.start, s.end]),
    voice = (t: number) => (main.project.segments.some(s => s.role !== 'music' && t >= s.start && t < s.end) ? 0.2 : 0);
  let checked = 0;
  for (let t = 0.025; t < p.duration - 0.05; t += 0.05) {
    if (seams.some(x => Math.abs(t - x) < 0.3)) continue;
    expect(Math.abs(2 * (value(after, t) - voice(t)) - (value(before, t) - voice(t)))).toBeLessThan(2e-3);
    checked++;
  }
  expect(checked).toBeGreaterThan(100);
  expect(value(after, span(bed).start + 4)).toBeGreaterThan(0.001);
  expect(fishCalls).toBe(0);
  expect(app.store.used()).toBe(used);
});

test('a retry returns the first reply; a reused key, a stale live version and bad clips are refused', async () => {
  const live = app.sync.versions.head(main.episode)!,
    first = await call('swap_music_clip', {
      episodeId: main.episode,
      clip: music(main.project)[0].id,
      fromTrack: HONOUR,
      track: SERENADE,
      gain: 'keep',
      expectedLiveVersion: main.live,
      requestKey: 'swap-serenade',
      device: OWNER_DEVICE,
    });
  expect(first.isError).toBeUndefined();
  expect(first.structuredContent.version).toBe(live);
  expect(first.structuredContent.replayed).toBe(true);
  const reused = await call('swap_music_clip', {
    episodeId: main.episode,
    clip: music(main.project)[0].id,
    track: LONG,
    requestKey: 'swap-serenade',
    device: OWNER_DEVICE,
  });
  expect(reused.structuredContent.code).toBe('request_key_reused');
  const stale = await call('swap_music_clip', {
    episodeId: main.episode,
    clip: music(main.project)[0].id,
    track: LONG,
    expectedLiveVersion: main.live,
    requestKey: 'swap-stale',
    device: OWNER_DEVICE,
  });
  expect(stale.structuredContent.code).toBe('live_moved');
  expect(stale.structuredContent.liveVersion).toBe(live);
  const base = {episodeId: main.episode, requestKey: 'swap-bad', device: OWNER_DEVICE, dryRun: true};
  expect((await call('swap_music_clip', {...base, clip: '1', track: LONG})).structuredContent.code).toBe('not_music');
  expect((await call('swap_music_clip', {...base, clip: '999', track: LONG})).structuredContent.code).toBe(
    'clip_not_in_live',
  );
  expect(
    (await call('swap_music_clip', {...base, clip: music(main.project)[0].id, fromTrack: HONOUR, track: LONG}))
      .structuredContent.code,
  ).toBe('wrong_track');
  expect(
    (await call('swap_music_clip', {...base, clip: music(main.project)[0].id, track: SERENADE})).structuredContent
      .code,
  ).toBe('same_track');
  expect(
    (
      await call('swap_music_clip', {
        ...base,
        clip: music(main.project)[0].id,
        track: '82204db1-0000-4000-8000-0000000000ff',
      })
    ).structuredContent.code,
  ).toBe('track_not_found');
  // `at` finds the bed playing at a timeline second; a second with no music is refused.
  const at = await call('swap_music_clip', {...base, at: span(music(main.project)).start + 3, track: LONG});
  expect(at.isError).toBeUndefined();
  expect(at.structuredContent.from.track).toBe(SERENADE);
  expect((await call('swap_music_clip', {...base, at: 0.5, track: LONG})).structuredContent.code).toBe('no_music_at');
  expect(app.sync.versions.head(main.episode)).toBe(live);
});

test('a longer track is trimmed to the same span in one clip with the same fades and ducking', async () => {
  const live = app.sync.versions.head(main.episode)!,
    oldBed = music(projectOf(live));
  const swapped = await call('swap_music_clip', {
    episodeId: main.episode,
    clip: oldBed[2].id,
    track: LONG,
    gain: 'keep',
    requestKey: 'swap-long',
    device: OWNER_DEVICE,
  });
  expect(swapped.isError).toBeUndefined();
  expect(swapped.structuredContent.trimmed).toBe(true);
  expect(swapped.structuredContent.looped).toBe(false);
  const bed = music(projectOf(swapped.structuredContent.version));
  expect(bed).toHaveLength(1);
  expect(bed[0].id).toBe(oldBed[0].id);
  expect(bed[0].start).toBeCloseTo(span(oldBed).start, 6);
  expect(bed[0].end).toBeCloseTo(span(oldBed).end, 6);
  expect(bed[0].sourceEnd - bed[0].sourceStart).toBeCloseTo(span(oldBed).end - span(oldBed).start, 5);
  expect(bed[0].mix!.splice).toBeUndefined();
  expect(shared(bed[0])).toEqual(shared(oldBed[0]));
});

test('review notes stay with the episode: the L8 note is listed and addressed with the swap’s version', async () => {
  const podbot = app.agentTokens.verify(
    app.agentTokens.issue({label: 'Pod Bot', scopes: ['read', 'propose', 'generate'], days: 1}).token,
  )!;
  const live = app.sync.versions.head(main.episode)!,
    notesBefore = (await call('list_review_notes', {episodeId: main.episode}, podbot)).structuredContent;
  expect(notesBefore.notes.map((n: any) => [n.entityId, n.lineLabel, n.state])).toEqual([[NOTE, 'L8', 'open']]);
  const swapped = await call(
    'swap_music_clip',
    {
      episodeId: main.episode,
      clip: music(projectOf(live))[0].id,
      track: SERENADE,
      gain: 'keep',
      expectedLiveVersion: live,
      requestKey: 'podbot-swap',
    },
    podbot,
  );
  expect(swapped.isError).toBeUndefined();
  const version = swapped.structuredContent.version;
  expect(app.sync.versions.get(version).episode).toBe(main.episode);
  // The review carried over with the version, and the note is still the episode's, still open.
  expect(app.sync.versions.get(version).snapshot.review).toEqual(app.sync.versions.get(live).snapshot.review);
  const after = (await call('list_review_notes', {episodeId: main.episode}, podbot)).structuredContent;
  expect(after.notes.map((n: any) => [n.entityId, n.lineLabel, n.state])).toEqual([[NOTE, 'L8', 'open']]);
  const addressed = await call(
    'address_review_note',
    {
      episodeId: main.episode,
      entityIds: [NOTE],
      summary: 'Swapped Honour Among Thieves for Streetlight Serenade over the same span.',
      links: [{kind: 'edit', versionId: version}],
      requestKey: 'podbot-address',
    },
    podbot,
  );
  expect(addressed.isError).toBeUndefined();
  const listed = (await call('list_review_notes', {episodeId: main.episode}, podbot)).structuredContent.notes[0];
  expect(listed.state).toBe('addressed');
  expect(listed.links.map((l: any) => l.versionId ?? l.target)).toContain(version);
  // Pod Bot's swap is an agent edit in history, and every earlier version can still be restored.
  const history = (await call('get_episode_history', {episodeId: main.episode})).structuredContent;
  expect(history.items[0]).toMatchObject({version, kind: 'edit', author: {kind: 'agent', name: 'Pod Bot'}});
  const restored = await call('restore_episode_version', {
    episodeId: main.episode,
    version: main.live,
    requestKey: 'restore-honour',
    expectedLiveVersion: version,
    device: OWNER_DEVICE,
  });
  expect(restored.isError).toBeUndefined();
  expect(music(projectOf(app.sync.versions.head(main.episode)!)).every(s => s.assetId === HONOUR)).toBe(true);
  // A read-only connection cannot swap.
  const reader = app.agentTokens.verify(app.agentTokens.issue({label: 'Reader', scopes: ['read'], days: 1}).token)!;
  const refused = await call(
    'swap_music_clip',
    {episodeId: main.episode, clip: '10', track: SERENADE, requestKey: 'reader-swap'},
    reader,
  );
  expect(refused.isError).toBe(true);
});

test('gain match keeps the heard level: a track 6 dB louder plays 6 dB lower', async () => {
  const loud = await episode('Match', LOUD, 'Loud sine', m => ({...m!, fadeIn: 1, fadeOut: 1}));
  const swapped = await call('swap_music_clip', {
    episodeId: loud.episode,
    clip: music(loud.project)[0].id,
    track: QUIET,
    requestKey: 'swap-match',
    device: OWNER_DEVICE,
  });
  expect(swapped.isError).toBeUndefined();
  const gain = swapped.structuredContent.gain;
  expect(gain.mode).toBe('match');
  expect(gain.from).toBe(1);
  expect(gain.to).toBeCloseTo(2, 1);
  expect(gain.fromLoudness - gain.toLoudness).toBeCloseTo(6.02, 1);
  expect(music(projectOf(swapped.structuredContent.version)).every(s => Math.abs(s.gain - gain.to) < 1e-9)).toBe(
    true,
  );
});

test('hiding a track takes it out of the library, new cues and swaps; versions that play it keep working', async () => {
  const podbot = app.agentTokens.verify(
    app.agentTokens.issue({label: 'Pod Bot', scopes: ['read', 'propose', 'generate'], days: 1}).token,
  )!;
  const live = app.sync.versions.head(main.episode)!;
  expect(music(projectOf(live)).every(s => s.assetId === HONOUR)).toBe(true);
  const hidden = await call('hide_music_track', {trackId: HONOUR, reason: 'Replaced on Strixhaven 1'}, podbot);
  expect(hidden.isError).toBeUndefined();
  expect(hidden.structuredContent).toMatchObject({
    trackId: HONOUR,
    title: 'Honour Among Thieves',
    hidden: true,
    changed: true,
  });
  expect(hidden.structuredContent.liveEpisodes).toEqual([{episodeId: main.episode, title: 'Strixhaven 1'}]);
  // Hiding again changes nothing.
  expect((await call('hide_music_track', {trackId: HONOUR}, podbot)).structuredContent.changed).toBe(false);

  // Out of the library (MCP and the app's HTTP list) and owner search; listed on request with hidden: true.
  const listed = (await call('list_music_library', {})).structuredContent.items.map((i: any) => i.id);
  expect(listed).not.toContain(HONOUR);
  expect(listed).toContain(SERENADE);
  const all = (await call('list_music_library', {includeHidden: true})).structuredContent.items;
  expect(all.find((i: any) => i.id === HONOUR)?.hidden).toBe(true);
  expect(all.find((i: any) => i.id === SERENADE)?.hidden).toBe(false);
  const owner = await http('/v1/music/library?source=owner');
  expect(owner.status).toBe(200);
  expect(owner.body.items.map((i: any) => i.id)).not.toContain(HONOUR);
  const found = (await call('find_music_sources', {query: 'Honour', source: 'owner'})).structuredContent.items;
  expect(found).toEqual([]);
  // Not for new cues: a script citing it no longer resolves.
  expect(app.production.music!.references().map(r => r.id)).not.toContain(HONOUR);
  // Not for new swaps.
  const refused = await call('swap_music_clip', {
    episodeId: main.episode,
    clip: music(projectOf(live))[0].id,
    track: HONOUR,
    requestKey: 'swap-to-hidden',
    device: OWNER_DEVICE,
    dryRun: true,
  });
  expect(refused.structuredContent.code).toBe('track_hidden');

  // The live version that plays it still reads and renders, and swapping away from it still works.
  expect((await call('get_sync_version', {version: live})).isError).toBeUndefined();
  const samples = await rendered(live);
  expect(value(samples, span(music(projectOf(live))).start + 3)).toBeGreaterThan(0.001);
  const away = await call('swap_music_clip', {
    episodeId: main.episode,
    clip: music(projectOf(live))[0].id,
    fromTrack: HONOUR,
    track: SERENADE,
    gain: 'keep',
    requestKey: 'swap-away-from-hidden',
    device: OWNER_DEVICE,
  });
  expect(away.isError).toBeUndefined();
  expect(app.production.music!.record(HONOUR)?.id).toBe(HONOUR);

  // Unhide brings it back.
  const shown = await call('hide_music_track', {trackId: HONOUR, hidden: false});
  expect(shown.structuredContent).toMatchObject({hidden: false, changed: true});
  expect((await call('list_music_library', {})).structuredContent.items.map((i: any) => i.id)).toContain(HONOUR);
  expect((await call('hide_music_track', {trackId: '82204db1-0000-4000-8000-0000000000ff'})).structuredContent.code).toBe(
    'track_not_found',
  );
  // A read-only connection cannot hide tracks.
  const reader = app.agentTokens.verify(app.agentTokens.issue({label: 'Reader', scopes: ['read'], days: 1}).token)!;
  expect((await call('hide_music_track', {trackId: HONOUR}, reader)).isError).toBe(true);
});

test('schema 17 adds music_hidden; rerunning after a rollback to 16 is a no-op', () => {
  const db = new Database(':memory:');
  expect(migrate(db)).toBe(17);
  expect(migrations.at(-1)!.version).toBe(17);
  db.query('INSERT INTO music_hidden VALUES(?,?,?,?,?,?)').run(HONOUR, 1, 'owner', '', '', '');
  db.exec('PRAGMA user_version=16');
  expect(migrate(db)).toBe(17);
  expect(schemaVersion(db)).toBe(17);
  expect((db.query('SELECT COUNT(*) AS n FROM music_hidden').get() as {n: number}).n).toBe(1);
  db.close();
});
