/**
 * hide_music_track beyond music-swap.test.ts: a resource-scoped agent learns no episode outside its shows,
 * hidden tracks keep their license document and record, and MusicLibrary.isHidden reflects the table.
 */
import {test, expect, afterAll} from 'bun:test';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createService} from './server';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import type {AgentPrincipal} from './agent-tokens';

const TOKEN = 'music-hidden-owner-token-0123456789abcdef';
const dir = mkdtempSync(join(tmpdir(), 'studio-music-hidden-'));
const app = createService({
  dir,
  token: TOKEN,
  fish: {tools: async () => [], call: async () => {}} as any,
  providerKeys: {},
});
app.worker.tick = async () => {};
app.provider.worker.tick = async () => {};
afterAll(async () => {
  await app.renders.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
});
const call = async (name: string, args: Record<string, unknown>, principal: AgentPrincipal | null = null) =>
  (await app.registry.call(name, args, {owner: principal === null, principal, requestId: 'hidden'})) as any;
const http = async (path: string) =>
  app.fetch(new Request('http://127.0.0.1:4319' + path, {headers: {Authorization: 'Bearer ' + TOKEN}}));

const TRACK = '82ba9b30-0000-4000-8000-0000000000a1';
const SRC = `app:/data/recordings/${TRACK}.wav`;
const licenseText = 'Podcast use, worldwide.';
const licenseHash = createHash('sha256').update(licenseText).digest('hex');
function addTrack() {
  const result = {
    id: TRACK,
    src: SRC,
    duration: 5,
    peaks: [0.1],
    credit: {
      id: TRACK,
      catalog: 'owner',
      title: 'Honour Among Thieves',
      creator: 'House band',
      source: '',
      license: 'Library blanket',
      licenseVersion: '',
      licenseURL: '',
      attribution: 'Honour Among Thieves by the House band',
      retrieved: 1,
      ownerLicense: {
        licensor: 'Label',
        name: 'Library blanket',
        type: 'library',
        excerpt: 'Podcast use.',
        document: {hash: licenseHash, bytes: licenseText.length, name: 'licence.txt', contentType: 'text/plain'},
      },
    },
    audio: {hash: 'a'.repeat(64), bytes: 10, duration: 5, chunks: []},
  };
  app.store.db
    .query('INSERT INTO music_imports VALUES(?,?,?,?,?,?)')
    .run('owner-' + TRACK, 'owner:' + TRACK, TRACK, 'ready', JSON.stringify(result), '');
  mkdirSync(join(app.store.dir, 'music-licenses'), {recursive: true});
  writeFileSync(app.creative.music.licensePath(licenseHash), licenseText);
}
async function liveEpisode(showId: string, title: string) {
  const id = (await call('prepare_episode', {requestKey: 'p-' + title, showId, title, script: 'Maya: One.'}))
    .structuredContent.id as string;
  const file = join(dir, 'trial.wav');
  await Bun.write(file, Bun.file('studio/assets/trial.wav'));
  const project = makeProject(undefined, SRC),
    audio = await app.sync.audio.registerFile(file, project.assets[0].duration);
  app.sync.publish(
    {
      episode: id,
      device: crypto.randomUUID(),
      requestKey: 'live-' + title,
      base: null,
      snapshot: {
        format: 1,
        document: packDocument(openDocument({...project, src: 'episode:' + id})),
        review: emptyReview(),
        media: [{src: SRC, hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
      },
    },
    true,
  );
  return id;
}

test('a scoped agent sees only its own shows’ live episodes; hidden tracks keep their record and license', async () => {
  addTrack();
  const cast = [{name: 'Maya', voiceId: 'maya', personality: ''}];
  const mine = app.production.saveShow({name: 'Mine', cast}),
    theirs = app.production.saveShow({name: 'Theirs', cast});
  const a = await liveEpisode(mine.id, 'Mine 1'),
    b = await liveEpisode(theirs.id, 'Theirs 1');
  const scoped = app.agentTokens.verify(
    app.agentTokens.issue({label: 'Scoped', scopes: ['generate'], days: 1, resources: {shows: [mine.id]}}).token,
  )!;
  expect(app.creative.music.isHidden(TRACK)).toBe(false);
  const hidden = await call('hide_music_track', {trackId: TRACK, reason: 'Replaced'}, scoped);
  expect(hidden.isError).toBeUndefined();
  expect(hidden.structuredContent).toMatchObject({trackId: TRACK, source: 'owner', hidden: true, changed: true});
  expect(typeof hidden.structuredContent.hiddenAt).toBe('number');
  expect(hidden.structuredContent.liveEpisodes).toEqual([{episodeId: a, title: 'Mine 1'}]);
  // The owner sees every live episode that plays it.
  const again = (await call('hide_music_track', {trackId: TRACK})).structuredContent;
  expect(again.changed).toBe(false);
  expect(again.hiddenAt).toBe(hidden.structuredContent.hiddenAt);
  expect(again.liveEpisodes.map((e: any) => e.episodeId).sort()).toEqual([a, b].sort());
  expect(app.store.db.query('SELECT reason,by_kind FROM music_hidden WHERE track=?').get(TRACK)).toEqual({
    reason: 'Replaced',
    by_kind: 'agent',
  });

  expect(app.creative.music.isHidden(TRACK)).toBe(true);
  expect(app.creative.music.record(TRACK)?.id).toBe(TRACK);
  expect(app.creative.music.library().map(i => i.id)).not.toContain(TRACK);
  expect(app.creative.music.library(true).map(i => i.id)).toContain(TRACK);
  const list = await http('/v1/music/library');
  expect(((await list.json()) as any).items).toEqual([]);
  const license = await http('/v1/music/licenses/' + licenseHash);
  expect([license.status, await license.text()]).toEqual([200, licenseText]);
  // A stale search result cannot import it for a new placement. Playback uses retained media.
  await expect(app.creative.music.import({id: TRACK, requestKey: 'new-placement'})).rejects.toMatchObject({
    code: 'track_hidden',
  });

  const shown = (await call('hide_music_track', {trackId: TRACK, hidden: false})).structuredContent;
  expect(shown).toMatchObject({hidden: false, changed: true, hiddenAt: null});
  expect(app.creative.music.isHidden(TRACK)).toBe(false);
  expect((await call('hide_music_track', {trackId: TRACK, hidden: false})).structuredContent.changed).toBe(false);
  expect((await call('hide_music_track', {trackId: 'not-a-uuid'})).isError).toBe(true);
});
