/**
 * Round 3 item 3: automatic music-to-voice level matching through the service. Music loudness is measured at
 * import (and backfilled lazily), line loudness when lines finish (here: lazily on get_episode), get_episode
 * exposes the applied gains, the generated render honours them, and match_music_levels proposes gain edits on a
 * cloud branch. Fixture tones only; Fish is never called.
 */
import {afterAll, expect, test} from 'bun:test';
import {copyFileSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia} from './media';
import {assets} from './env';
import {measureLoudness} from './loudness';
import type {MusicLibrary} from './music-library';
import {currentProject, openDocument} from '../studio/model';
import {episodeProject} from '../studio/episode-project';

const fish = {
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
    throw new Error('These tests must never call Fish.');
  },
  begin: async () => {
    throw new Error('offline');
  },
  finish: async () => {
    throw new Error('offline');
  },
};
const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
const dir = mkdtempSync(join(tmpdir(), 'studio-levels-')),
  fixtures = mkdtempSync(join(tmpdir(), 'studio-levels-fixtures-'));
const app = createService({
  dir,
  token: 'levels-owner',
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
const owner = {owner: true, principal: null, requestId: 'levels'};
const call = async (name: string, args: Record<string, unknown>) => {
  const result = (await app.registry.call(name, args, owner)) as any;
  if (result.isError) throw new Error(JSON.stringify(result.content));
  return result.structuredContent;
};
afterAll(async () => {
  await app.renders.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(fixtures, {recursive: true, force: true});
});
async function tone(name: string, expr: string, seconds: number, rate = 44100, channels = 2) {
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
    path,
  ]);
  const {duration} = JSON.parse(await runMedia(['python3', assets.audioMetadata, path]));
  return {path, duration: duration as number};
}
/** Integrated loudness of `seconds` of a file from `start`. */
async function segmentLoudness(path: string, start: number, seconds: number) {
  const cut = join(fixtures, `cut-${start}.wav`);
  await runMedia(['ffmpeg', '-v', 'error', '-y', '-ss', String(start), '-t', String(seconds), '-i', path, cut]);
  return (await measureLoudness(cut, 30_000)).integrated!;
}

test('music and speech loudness are measured, levels are applied and exposed, and placed music can be matched', async () => {
  // A 1.5 kHz stereo tone at −6 dBFS as the owner's music track (about −4.7 LUFS at unity: K-weighting lifts it).
  // Its pitch differs from the voice tone's so the two sum by power, as uncorrelated music and speech do.
  const music = await tone('music', '0.5*sin(2*PI*1500*t)', 12),
    registered = await app.sync.audio.registerFile(music.path, music.duration),
    library = app.production.music as unknown as MusicLibrary,
    track = await library.importOwner({
      requestKey: 'level-music',
      audioHash: registered.hash,
      title: 'Level Bed',
      license: {licensor: 'Owner', name: 'Owned', type: 'owned', excerpt: 'Podcast use.'},
    });
  const direct = await measureLoudness(music.path, 30_000);
  expect(track.loudness.integrated).toBe(direct.integrated);
  expect(Math.abs(track.loudness.integrated - -4.7)).toBeLessThan(0.3);
  // Lazy backfill: an import stored before round 3 has no loudness; listing the library measures it once.
  app.store.db.query("UPDATE music_imports SET result=json_remove(result,'$.loudness')").run();
  expect(library.record(track.id)!.loudness).toBeUndefined();
  const listed = await call('list_music_library', {});
  expect(listed.items[0].loudness).toEqual({integrated: direct.integrated, truePeak: direct.truePeak});
  expect(library.record(track.id)!.loudness).toEqual({integrated: direct.integrated, truePeak: direct.truePeak});

  // The show sets beds 20 LU under the voices; a sting asks for 6 LU under.
  const show = await call('save_show', {
    name: 'Levels',
    cast: [{name: 'Maya', voiceId: 'maya', personality: ''}],
    musicLevel: {belowSpeechLU: 20},
  });
  expect(show.musicLevel).toEqual({belowSpeechLU: 20});
  const kept = await call('save_show', {
    showId: show.id,
    expectedRevision: show.revision,
    name: 'Levels',
    cast: [{name: 'Maya', voiceId: 'maya', personality: 'Warm'}],
  });
  expect(kept.musicLevel).toEqual({belowSpeechLU: 20});
  const ep = await call('prepare_episode', {
    requestKey: 'levels',
    showId: show.id,
    title: 'Levels',
    script: [
      '[MUSIC: Level Bed | bed start | fade 0]',
      'Maya: One.',
      'Maya: Two.',
      '[MUSIC: Level Bed | bed stop | fade 0]',
      '[GAP 1]',
      '[MUSIC: Level Bed | sting | level -6LU | length 2 | fade 0]',
    ].join('\n'),
    pause: 0,
  });
  expect(ep.issues).toEqual([]);
  // Before any line has audio the speech average is unknown: both cues keep their default gains, unmeasured.
  const before = await call('get_episode', {episodeId: ep.id});
  expect(before.speechLoudness).toBeNull();
  expect(before.musicLevels.map((l: any) => [l.action, l.status, l.gain, l.relativeLU])).toEqual([
    ['bed_start', 'unmeasured', 0.3, -20],
    ['sting', 'unmeasured', 0.8, -6],
  ]);

  await app.production.generate(ep.id, ep.revision);
  // A mono 24 kHz voice line, as generated lines are stored: −12 dBFS 1 kHz, about −15 LUFS mono and −12 LUFS
  // as the mixers play it (duplicated into both channels).
  const line = await tone('line', '0.25*sin(2*PI*1000*t)', 2, 24000, 1);
  for (const l of app.production.episode(ep.id).lines) {
    copyFileSync(line.path, join(dir, l.jobId + '.wav'));
    app.store.update(l.jobId!, 'succeeded', {result: {project: {duration: line.duration, peaks: [0.25]}}});
  }
  const read = await call('get_episode', {episodeId: ep.id}),
    speech = (await measureLoudness(line.path, 30_000, {asMixed: true})).integrated!;
  expect(read.status).toBe('ready_for_review');
  expect(read.speechLoudness).toBe(speech);
  expect(Math.abs(speech - -12)).toBeLessThan(0.2);
  const [bedLevel, stingLevel] = read.musicLevels;
  // The bed sits 20 LU under speech as heard under its 0.25 duck floor (−12.04 dB).
  expect(bedLevel).toMatchObject({status: 'auto', relativeLU: -20, clamped: false, trackLoudness: direct.integrated});
  expect(bedLevel.gainDb).toBeCloseTo(speech - 20 - direct.integrated! - 20 * Math.log10(0.25), 1);
  expect(stingLevel).toMatchObject({status: 'auto', relativeLU: -6, target: speech - 6});
  expect(stingLevel.gainDb).toBeCloseTo(speech - 6 - direct.integrated!, 1);
  // The generated layout uses exactly these gains.
  const project = episodeProject(app.production.episode(ep.id)),
    placed = project.segments.filter(s => s.role === 'music');
  expect(placed.map(s => s.gain)).toEqual([bedLevel.gain, stingLevel.gain]);

  // In the rendered mix the sting (alone, after the gap) is 6 LU under the voice (over its −20 LU bed).
  const started = await call('render_episode_mix', {episodeId: ep.id, format: 'wav'});
  await app.renders.drain();
  const done = await call('get_render', {renderId: started.renderId}),
    path = join(fixtures, 'levels.wav');
  writeFileSync(path, new Uint8Array(await (await app.fetch(new Request(done.downloadUrl))).arrayBuffer()));
  const voice = await segmentLoudness(path, 0.5, 3),
    sting = await segmentLoudness(path, 5.2, 1.6);
  expect(Math.abs(voice - sting - 6)).toBeLessThan(0.3);

  // Already-placed music: match live 12 LU under speech with gain operations.
  const seeded = await call('prepare_sync_episode', {episodeId: ep.id}),
    device = crypto.randomUUID(),
    matched = await call('match_music_levels', {
      versionId: seeded.version,
      requestKey: 'match-12',
      belowSpeechLU: 12,
      device,
    });
  expect(matched.speechLoudness).toBe(speech);
  expect(matched.belowSpeechLU).toBe(12);
  expect(matched.clips.map((c: any) => c.status)).toEqual(['auto', 'auto']);
  const bedClip = matched.clips[0];
  expect(bedClip.from).toBe(bedLevel.gain);
  expect(bedClip.gainDb).toBeCloseTo(bedLevel.gainDb + 8, 1);
  expect(matched.operations).toEqual(matched.clips.map((c: any) => ({kind: 'gain', clip: c.clip, gain: c.gain})));
  // DEV-44: the match lands on live, like every edit.
  expect(matched.proposal).toMatchObject({published: true, liveVersion: matched.proposal.version});
  expect(app.sync.versions.head(ep.id)).toBe(matched.proposal.version);
  const branch = app.sync.versions.get(matched.proposal.version),
    after = currentProject(openDocument(branch.snapshot.document));
  expect(after.segments.filter(s => s.role === 'music').map(s => s.gain)).toEqual(
    matched.clips.map((c: any) => c.gain),
  );
  // Idempotent by requestKey; matching the matched branch again changes nothing.
  const again = await call('match_music_levels', {
    versionId: seeded.version,
    requestKey: 'match-12',
    belowSpeechLU: 12,
    device,
  });
  expect(again.proposal.version).toBe(matched.proposal.version);
  const settled = await call('match_music_levels', {
    versionId: matched.proposal.version,
    requestKey: 'match-12-again',
    belowSpeechLU: 12,
    device,
  });
  expect([settled.operations, settled.proposal]).toEqual([[], null]);
}, 60_000);
