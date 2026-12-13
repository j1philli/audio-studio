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
async function liveEpisode(showId: string, title: string, src = SRC) {
  const id = (await call('prepare_episode', {requestKey: 'p-' + title, showId, title, script: 'Maya: One.'}))
    .structuredContent.id as string;
  const file = join(dir, 'trial.wav');
  await Bun.write(file, Bun.file('studio/assets/trial.wav'));
  const project = makeProject(undefined, src),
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
        media: [{src, hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
      },
    },
    true,
  );
  return id;
}

test('only unrestricted agents can change shared visibility; hidden tracks keep their record and license', async () => {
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
  const agent = app.agentTokens.verify(app.agentTokens.issue({label: 'Library', scopes: ['generate'], days: 1}).token)!;
  expect((await call('hide_music_track', {trackId: TRACK}, scoped)).structuredContent.code).toBe('out_of_scope');
  expect(app.creative.music.isHidden(TRACK)).toBe(false);
  const hidden = await call('hide_music_track', {trackId: TRACK, reason: 'Replaced'}, agent);
  expect(hidden.isError).toBeUndefined();
  expect(hidden.structuredContent).toMatchObject({trackId: TRACK, source: 'owner', hidden: true, changed: true});
  expect(typeof hidden.structuredContent.hiddenAt).toBe('number');
  expect(hidden.structuredContent.liveEpisodes.map((e: {episodeId: string}) => e.episodeId).sort()).toEqual(
    [a, b].sort(),
  );
  const limited = app.agentTokens.verify(
    app.agentTokens.issue({
      label: 'Limited',
      scopes: ['generate'],
      days: 1,
      resources: {shows: [mine.id], episodes: [a]},
    }).token,
  )!;
  const restore = {trackId: TRACK, hidden: false};
  expect((await call('hide_music_track', restore, limited)).structuredContent.code).toBe('out_of_scope');
  expect((await call('hide_music_track', restore, agent)).structuredContent.changed).toBe(true);
  await call('hide_music_track', {trackId: TRACK, reason: 'Expired'});
  expect((await call('hide_music_track', restore, agent)).structuredContent.code).toBe('owner_hidden');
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

test('an owner can take responsibility for an agent hide without resetting the timestamp', async () => {
  const id = crypto.randomUUID();
  app.store.db
    .query('INSERT INTO music_imports VALUES(?,?,?,?,?,?)')
    .run(
      'owner-' + id,
      'owner:' + id,
      id,
      'ready',
      JSON.stringify({id, src: 'recording/' + id, credit: {catalog: 'owner', title: 'Old track'}}),
      '',
    );
  const agent = app.agentTokens.verify(app.agentTokens.issue({label: 'Bot', scopes: ['generate'], days: 1}).token)!;
  const first = (await call('hide_music_track', {trackId: id, reason: 'Old'}, agent)).structuredContent;
  const claim = {trackId: id, reason: 'Expired'};
  const owner = (await call('hide_music_track', claim)).structuredContent;
  expect(owner).toMatchObject({hidden: true, changed: true, hiddenAt: first.hiddenAt});
  expect((await call('hide_music_track', claim)).structuredContent.changed).toBe(false);
  expect((await call('hide_music_track', {trackId: id, hidden: false}, agent)).structuredContent.code).toBe(
    'owner_hidden',
  );
  expect(app.store.db.query('SELECT reason,by_kind FROM music_hidden WHERE track=?').get(id)).toEqual({
    reason: 'Expired',
    by_kind: 'owner',
  });
});

test('hiding any import of an Openverse recording reports live uses of every sibling', async () => {
  const catalog = crypto.randomUUID(),
    first = crypto.randomUUID(),
    other = crypto.randomUUID();
  const src = (id: string) => 'app:/data/recordings/' + id + '.wav';
  const show = app.production.saveShow({name: 'Openverse', cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]});
  for (const id of [first, other]) {
    const result = {id, src: src(id), credit: {id: catalog, catalog: 'openverse', title: 'Shared song'}};
    app.store.db
      .query('INSERT INTO music_imports VALUES(?,?,?,?,?,?)')
      .run('key-' + id, catalog, id, 'ready', JSON.stringify(result), '');
  }
  const a = await liveEpisode(show.id, 'Recording A', src(first)),
    b = await liveEpisode(show.id, 'Recording B', src(other));
  const reply = (await call('hide_music_track', {trackId: other})).structuredContent;
  expect(reply.trackId).toBe(first);
  expect(reply.liveEpisodes.map((e: {episodeId: string}) => e.episodeId).sort()).toEqual([a, b].sort());
});
