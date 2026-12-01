/**
 * Round 4 lane B through the service: a track's loudness envelope is measured at import (and backfilled), a bed
 * loops before the track's silent tail, a [GAP] music-up is moved to the music-up level measured on the part heard,
 * the peak check warns, and the service render honours the same layout. Fixture tones only; Fish is never called.
 */
import {afterAll, expect, test} from 'bun:test';
import {copyFileSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia} from './media';
import {assets} from './env';
import {measureEnvelope, measureLoudness} from './loudness';
import type {MusicLibrary} from './music-library';
import {episodeProject} from '../studio/episode-project';
import {audibleEnd, spansLoudness, spansPeak} from '../studio/music-loops';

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
const dir = mkdtempSync(join(tmpdir(), 'studio-loops-')),
  fixtures = mkdtempSync(join(tmpdir(), 'studio-loops-fixtures-'));
const app = createService({
  dir,
  token: 'loops-owner',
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
const owner = {owner: true, principal: null, requestId: 'loops'};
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
async function segmentLoudness(path: string, start: number, seconds: number) {
  const cut = join(fixtures, `cut-${start}.wav`);
  await runMedia(['ffmpeg', '-v', 'error', '-y', '-ss', String(start), '-t', String(seconds), '-i', path, cut]);
  return (await measureLoudness(cut, 30_000)).integrated!;
}

test('loop ends, music-ups and the peak check from measured envelopes, through layout and render', async () => {
  // A 14 s track: a quiet 3 s opening (−18 dBFS), 6 s of the track proper (−6 dBFS), then 5 s of near-silent
  // decay (−90 dBFS), like the Last and First Light tail that a bed looped through in Jace 3.
  const music = await tone('music', 'if(lt(t\\,3)\\,0.125\\,if(lt(t\\,9)\\,0.5\\,0.00003))*sin(2*PI*1500*t)', 14);
  // The envelope agrees with ffmpeg's own integrated loudness and true peak, and finds the tail.
  const direct = await measureLoudness(music.path, 30_000),
    measured = await measureEnvelope(music.path, 30_000);
  expect(Math.abs(spansLoudness(measured, [[0, 14]])! - direct.integrated!)).toBeLessThan(0.2);
  expect(spansPeak(measured, [[0, 14]])!.peak).toBeCloseTo(direct.truePeak!, 0);
  expect(spansLoudness(measured, [[0, 3]])! - direct.integrated!).toBeCloseTo(-12, 0);
  const tail = audibleEnd({duration: music.duration, loudness: direct, envelope: measured})!;
  expect(tail).toBeGreaterThan(8.9);
  expect(tail).toBeLessThan(9.3);

  const registered = await app.sync.audio.registerFile(music.path, music.duration),
    library = app.production.music as unknown as MusicLibrary,
    track = await library.importOwner({
      requestKey: 'loop-music',
      audioHash: registered.hash,
      title: 'Loop Bed',
      license: {licensor: 'Owner', name: 'Owned', type: 'owned', excerpt: 'Podcast use.'},
    });
  expect(track.envelope).toEqual(measured);
  // Imports made before round 4 have no envelope: reading an episode that cues the track measures it.
  app.store.db.query("UPDATE music_imports SET result=json_remove(result,'$.envelope')").run();
  expect(library.record(track.id)!.envelope).toBeUndefined();

  const show = await call('save_show', {
    name: 'Loops',
    cast: [{name: 'Maya', voiceId: 'maya', personality: ''}],
    musicLevel: {belowSpeechLU: 12, musicUpLU: -3},
  });
  expect(show.musicLevel).toEqual({belowSpeechLU: 12, musicUpLU: -3});
  const ep = await call('prepare_episode', {
    requestKey: 'loops',
    showId: show.id,
    title: 'Loops',
    script: [
      '[MUSIC: Loop Bed | bed start | fade 0]',
      '[GAP 3]',
      'Maya: One.',
      'Maya: Two.',
      'Maya: Three.',
      'Maya: Four.',
      '[MUSIC: Loop Bed | bed stop | fade 0]',
      '[MUSIC: Loop Bed | sting | gain +12dB | in 4 | length 1 | fade 0]',
    ].join('\n'),
    pause: 0,
  });
  expect(ep.issues).toEqual([]);
  const before = await call('get_episode', {episodeId: ep.id});
  expect(library.record(track.id)!.envelope).toEqual(measured);
  // Before audio: the loop choice is known (from the cue and the track); music-ups and peaks need the layout.
  const loop = before.musicLevels[0].loop;
  expect(loop).toMatchObject({inPoint: 0, endSource: 'audible', mode: 'auto'});
  expect(loop.end).toBeGreaterThan(8.4);
  expect(loop.end).toBeLessThanOrEqual(tail);
  expect(loop.trailingQuiet).toBeGreaterThan(4.5);
  expect(before.musicLevels[0].musicUps).toEqual([]);
  expect(before.musicWarnings).toEqual([]);

  await app.production.generate(ep.id, ep.revision);
  const line = await tone('line', '0.25*sin(2*PI*1000*t)', 3, 24000, 1);
  for (const l of app.production.episode(ep.id).lines) {
    copyFileSync(line.path, join(dir, l.jobId + '.wav'));
    app.store.update(l.jobId!, 'succeeded', {result: {project: {duration: line.duration, peaks: [0.25]}}});
  }
  const read = await call('get_episode', {episodeId: ep.id}),
    [bed, sting] = read.musicLevels,
    speech = read.speechLoudness;
  expect(read.status).toBe('ready_for_review');
  // Level auto matches the heard loop region, where the quiet opening is gated out: the track proper.
  expect(bed).toMatchObject({status: 'auto', loop});
  expect(Math.abs(bed.heardLoudness - direct.integrated!)).toBeLessThan(0.3);
  // The [GAP 3] plays the quiet opening un-ducked; it is moved to 3 LU under speech.
  expect(bed.musicUps).toHaveLength(1);
  const [up] = bed.musicUps;
  expect(up).toMatchObject({at: 0, afterLine: 0, seconds: 3, targetLU: -3, status: 'applied'});
  expect(up.gainDb).toBeCloseTo(-3 - up.beforeLU, 1);
  expect(up.gainDb).toBeGreaterThan(6);
  // The +12 dB sting of the track proper peaks over the ceiling: a warning with the cue and its time.
  expect(sting.peak).toMatchObject({over: true, estimated: false, ceiling: -1});
  expect(sting.peak.at).toBeGreaterThanOrEqual(15);
  expect(sting.peak.at).toBeLessThan(16);
  expect(bed.peak.over).toBe(false);
  expect(read.musicWarnings).toEqual([
    expect.objectContaining({kind: 'music_peak_over_ceiling', afterLine: 4, ref: 'Loop Bed', at: sting.peak.at}),
  ]);

  // The generated layout loops at the reported end: no piece reaches the silent tail.
  const project = episodeProject(app.production.episode(ep.id)),
    pieces = project.segments.filter(s => s.role === 'music' && s.end <= 15.001);
  expect(pieces.length).toBe(2);
  expect(Math.max(...pieces.map(p => p.sourceEnd))).toBeCloseTo(loop.end, 6);

  // The service render plays the music-up at its level: the middle of the gap sits 3 LU under the voices.
  const started = await call('render_episode_mix', {episodeId: ep.id, format: 'wav'});
  await app.renders.drain();
  const done = await call('get_render', {renderId: started.renderId}),
    path = join(fixtures, 'loops.wav');
  writeFileSync(path, new Uint8Array(await (await app.fetch(new Request(done.downloadUrl))).arrayBuffer()));
  const gap = await segmentLoudness(path, 1, 1);
  expect(Math.abs(gap - (speech - 3))).toBeLessThan(0.5);
}, 60_000);
