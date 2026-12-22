// Each write the apps show announces its live topic (live-hooks.ts, docs/LIVE-SYNC.md), and reads announce nothing.
import {afterEach, beforeEach, expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {fixture} from './autosync-fixture';

let dir = '',
  app: ReturnType<typeof createService>,
  seen: string[] = [];
const announced = () => {
  app.live.flush();
  const out = [...new Set(seen)].sort();
  seen = [];
  return out;
};
beforeEach(() => {
  dir = mkdtempSync(tmpdir() + '/studio-live-hooks-');
  app = createService({dir, token: 'hooks', providerKeys: {}});
  // No gap: every change in a test is its own poke.
  (app.live as unknown as {gapMs: number}).gapMs = 0;
  seen = [];
  app.live.subscribe(null, '', b => seen.push(...b.changes.map(c => c.topic)));
});
afterEach(async () => {
  app.live.close();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
});

test('shows, drafts and episodes announce the library and their own topics', () => {
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]});
  expect(announced()).toEqual(['library', `show:${show.id}`]);
  app.production.saveShowSettings(show.id, {agentsMaySelectPronunciations: true});
  expect(announced()).toEqual(['library', `show:${show.id}`]);
  const ep = app.production.prepare({requestKey: 'k', showId: show.id, title: 'One', script: 'Maya: Hello.', pause: 0});
  expect(announced()).toEqual([`episode:${ep.id}/status`, 'library']);
  app.production.archives.archive(ep.id, {owner: true});
  expect(announced()).toEqual([`episode:${ep.id}/status`, 'library']);
  app.production.archives.unarchive(ep.id, {owner: true});
  expect(announced()).toEqual([`episode:${ep.id}/status`, 'library']);
  // Reads announce nothing.
  app.production.list();
  app.production.shows();
  app.production.episode(ep.id);
  expect(announced()).toEqual([]);
  // A write that fails announces nothing.
  expect(() => app.production.saveShowSettings('missing', {})).toThrow();
  expect(announced()).toEqual([]);
});

test('notes and the listening place announce their episode topics', () => {
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'k', showId: show.id, title: 'One', script: 'Maya: Hello.', pause: 0});
  announced();
  app.production.feedback(ep.id, {
    clientId: 'mac',
    revision: 0,
    deliveryId: 'd1',
    notes: [{id: '1', at: 0, end: 1, kind: 'fix', comment: 'Louder', version: 1}],
  });
  expect(announced()).toEqual([`episode:${ep.id}/notes`]);
  const request = {episodeId: ep.id, at: 1, kind: 'fix', comment: 'Trim?', requestReview: true, requestKey: 'retry'};
  const author = {owner: false as const, principal: {id: 'a', label: 'Agent'}};
  app.reviewNotes.add(request, author);
  expect(announced()).toEqual([`episode:${ep.id}/notes`]);
  app.reviewNotes.add(request, author);
  const comment = app.reviewNotes.add({...request, requestKey: 'ordinary', requestReview: false}, author);
  const selection = {episodeId: ep.id, noteIds: [comment.id]},
    actor = {kind: 'agent' as const, ...author.principal};
  app.reviewNotes.promote({...selection, dryRun: true}, actor);
  expect(() =>
    app.reviewNotes.promote({...selection, noteIds: [comment.id, crypto.randomUUID()], dryRun: false}, actor),
  ).toThrow();
  expect(announced()).toEqual([]);
  app.reviewNotes.promote({...selection, dryRun: false}, actor);
  expect(announced()).toEqual([`episode:${ep.id}/notes`]);
  app.production.setListening(ep.id, {
    clientId: 'mac',
    at: 12,
    playing: false,
    selected: '',
    mode: 'listen',
    rangeStart: 0,
    rangeEnd: 0,
    reviewRange: false,
  });
  expect(announced()).toEqual([`episode:${ep.id}/listening`]);
  app.production.episodeNotes(ep.id);
  app.production.listening(ep.id);
  expect(announced()).toEqual([]);
});

test("a job announces only real status changes, to its episode and the console's job list", () => {
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'k', showId: show.id, title: 'One', script: 'Maya: Hello.', pause: 0});
  const job = 'job-' + crypto.randomUUID();
  app.store.db
    .query("INSERT INTO jobs(id,request_key,args,status,reserved,created) VALUES (?,?,?,'queued',0,0)")
    .run(job, job, '{}');
  app.store.db.query('INSERT INTO episode_lines VALUES (?,?,?)').run(ep.id, 'line-x', job);
  announced();
  app.store.update(job, 'running');
  expect(announced()).toEqual([`episode:${ep.id}/status`, 'jobs']);
  // The worker rewrites the same status every few seconds: nothing new.
  app.store.update(job, 'running');
  expect(announced()).toEqual([]);
  app.store.update(job, 'succeeded');
  expect(announced()).toEqual([`episode:${ep.id}/status`, 'jobs']);
  // A standalone Fish job (no episode) still reaches the console.
  const lone = 'job-' + crypto.randomUUID();
  app.store.db
    .query("INSERT INTO jobs(id,request_key,args,status,reserved,created) VALUES (?,?,?,'queued',0,0)")
    .run(lone, lone, '{}');
  app.store.update(lone, 'succeeded');
  expect(announced()).toEqual(['jobs']);
});

test('public and agent-route writes the route fallback cannot see announce themselves', async () => {
  // A new device pairing: Settings' paired devices.
  const code = app.pairing.createCode();
  announced();
  app.pairing.redeem({code: code.code, deviceName: 'Phone'}, '127.0.0.1');
  expect(announced()).toEqual(['settings']);
});

test('a new cloud version and a head move announce the episode sync topic', async () => {
  app.live.close();
  app.store.db.close();
  await app.closeMcp();
  const f = await fixture();
  try {
    const live = f.app.live,
      got: string[] = [];
    (live as unknown as {gapMs: number}).gapMs = 0;
    live.subscribe(null, '', b => got.push(...b.changes.map(c => c.topic)));
    const head = f.head()!;
    f.app.sync.versions.moveHead(f.ep.id, head, head);
    live.flush();
    expect(got).toEqual([`episode:${f.ep.id}/sync`]);
    got.length = 0;
    // A move that lost its race announces nothing.
    f.app.sync.versions.moveHead(f.ep.id, 'not-the-head', head);
    live.flush();
    expect(got).toEqual([]);
    f.app.sync.versions.list(f.ep.id);
    f.app.sync.versions.head(f.ep.id);
    live.flush();
    expect(got).toEqual([]);
  } finally {
    f.app.live.close();
    await f.close();
  }
  app = createService({dir: mkdtempSync(tmpdir() + '/studio-live-hooks-'), token: 'hooks', providerKeys: {}});
});

test('agent activity announces proposals, but an uploaded context does not', () => {
  const agents = app.agents as unknown as {event: (e: string, k: string, t: string, d: unknown) => void};
  agents.event('e1', 'context_saved', 'c1', {});
  expect(announced()).toEqual([]);
  agents.event('e1', 'proposal_created', 'p1', {});
  expect(announced()).toEqual(['episode:e1/proposals']);
});

test('provider task transitions announce the task and the task list', () => {
  const journal = app.providerJournal as unknown as {event: (id: string, kind: string, data: unknown) => void};
  journal.event('t1', 'queued', {});
  expect(announced()).toEqual(['provider-task:t1', 'provider-tasks']);
});

test('a renamed hooked method fails at start rather than going quiet', async () => {
  const {liveHooks} = await import('./live-hooks');
  const broken = {
    ...app,
    production: Object.assign(Object.create(Object.getPrototypeOf(app.production)), app.production, {
      setListening: undefined,
    }),
  };
  expect(() =>
    liveHooks({
      store: app.store,
      production: broken.production,
      agents: app.agents,
      sync: app.sync,
      journal: app.providerJournal,
      fish: app.fish,
      pairing: app.pairing,
      noteReviews: app.noteReviews,
      reviewNotes: app.reviewNotes,
    }),
  ).toThrow('setListening is not a method');
});

test("the review queue's link, address and verdict announce the episode's notes; reads announce nothing", () => {
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'k', showId: show.id, title: 'One', script: 'Maya: Hello.', pause: 0}),
    entityId = '11111111-1111-4111-8111-111111111111';
  app.production.feedback(ep.id, {
    clientId: 'phone',
    revision: 0,
    deliveryId: 'd1',
    notes: [{id: '1', entityId, at: 0, end: 1, kind: 'fix', comment: 'Slower', version: 1}],
  });
  const takeId = crypto.randomUUID();
  app.store.db
    .query('INSERT INTO episode_takes VALUES (?,?,?,?,?,?)')
    .run(takeId, ep.id, '1', 'Hello.', '', Date.now());
  announced();
  const podbot = {kind: 'agent', id: 'podbot', label: 'Pod Bot'} as const;
  app.noteReviews.link({episodeId: ep.id, entityId, links: [{kind: 'take', takeId}], requestKey: 'l1'}, podbot);
  expect(announced()).toEqual([`episode:${ep.id}/notes`]);
  app.noteReviews.address({episodeId: ep.id, entityIds: [entityId], summary: 'Slowed it', requestKey: 'a1'}, podbot);
  expect(announced()).toEqual([`episode:${ep.id}/notes`]);
  app.noteReviews.verdict({episodeId: ep.id, entityId, verdict: 'fixed', requestKey: 'v1'}, {kind: 'owner'});
  expect(announced()).toEqual([`episode:${ep.id}/notes`]);
  app.noteReviews.forDevices(ep.id);
  app.noteReviews.list(ep.id, {});
  expect(announced()).toEqual([]);
  // A refused write announces nothing.
  expect(() =>
    app.noteReviews.verdict({episodeId: ep.id, entityId, verdict: 'fixed', requestKey: 'v2'}, podbot),
  ).toThrow();
  expect(announced()).toEqual([]);
});
