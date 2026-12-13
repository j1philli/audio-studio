/**
 * DEV-44, one live episode (docs/podbot-feedback-2026-11-19/dev-44/PLAN.md): every agent edit lands on the live
 * version at once, replayed on live (the newer edit wins on the same item, and overwrote says so); nothing
 * waits; a connection with automatic apply off is refused; restore and revert move live forward. Legacy
 * waiting edits still apply through the owner's route. Fixtures only: no provider, no network beyond 127.0.0.1.
 */
import {afterEach, expect, test} from 'bun:test';
import {copyFileSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createService} from './server';
import {commit, currentProject, makeProject, openDocument, type Project} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import type {AgentPrincipal} from './agent-tokens';

const TOKEN = 'agent-edits-owner',
  TRIAL = 'studio/assets/trial.wav';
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
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function fixture(script = 'Maya: Hello.') {
  const dir = mkdtempSync(join(tmpdir(), 'agent-edits-')),
    app = createService({
      dir,
      token: TOKEN,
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
  cleanups.push(async () => {
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const show = app.production.saveShow({name: 'Edits', cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'edits', showId: show.id, title: 'Jace', script}),
    ownerDevice = crypto.randomUUID();
  const http = async (method: string, path: string, body?: unknown) => {
    const response = await app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method,
        headers: {Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json'},
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return {status: response.status, body: (await response.json()) as any};
  };
  const agent = (label: string, autoApply = true) => {
    const issued = app.agentTokens.issue({label, scopes: ['propose'], days: 1, autoApply});
    return {token: issued.token, id: issued.connection.id, principal: () => app.agentTokens.verify(issued.token)!};
  };
  const project = (version: string) => currentProject(openDocument(app.sync.versions.get(version).snapshot.document));
  const gains = (version: string) => project(version).segments.map(s => s.gain);
  const head = () => app.sync.versions.head(ep.id)!;
  const propose = (
    who: {principal: () => AgentPrincipal},
    base: string,
    requestKey: string,
    operations: unknown[],
    label = requestKey,
  ) => app.sync.proposeEdits({baseVersion: base, requestKey, label, operations}, who.principal()) as Promise<any>;
  /** The owner's device edits the head (or `base`) and publishes it, like automatic sync does. */
  const ownerEdit = (requestKey: string, change: (p: Project) => Project, base = head()) => {
    const v = app.sync.versions.get(base),
      doc = openDocument(v.snapshot.document),
      next = commit(doc, change(currentProject(doc)), requestKey);
    return app.sync.publish(
      {
        episode: ep.id,
        device: ownerDevice,
        requestKey,
        base,
        snapshot: {...v.snapshot, document: packDocument(next)},
      },
      true,
    );
  };
  const history = async () => (await http('GET', `/v1/sync/episodes/${ep.id}/history`)).body;
  const stateOf = async (version: string) => (await history()).items.find((i: any) => i.version === version);
  /** DEV-44: the live history route (GET /live). */
  const live = async () => (await http('GET', `/v1/sync/episodes/${ep.id}/live`)).body;
  /** The owner restores a version (POST /restore). */
  const restore = (body: Record<string, unknown>) =>
    http('POST', `/v1/sync/episodes/${ep.id}/restore`, {device: ownerDevice, ...body});
  return {
    app,
    dir,
    ep,
    ownerDevice,
    http,
    agent,
    project,
    gains,
    head,
    propose,
    ownerEdit,
    history,
    stateOf,
    live,
    restore,
  };
}

/** A published head from the bundled four-clip project (clips 1–4, gain 1). */
async function seeded() {
  const f = await fixture(),
    p = {...makeProject(), src: 'episode:' + f.ep.id},
    file = join(f.dir, 'input.wav');
  copyFileSync(TRIAL, file);
  const audio = await f.app.sync.audio.registerFile(file, p.assets[0].duration);
  const seed = f.app.sync.publish(
    {
      episode: f.ep.id,
      device: f.ownerDevice,
      requestKey: 'seed',
      base: null,
      snapshot: {
        format: 1,
        document: packDocument(openDocument(p)),
        review: emptyReview(),
        media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
      },
    },
    true,
  );
  return {...f, seed: seed.version};
}
const setGain = (clip: string, gain: number) => (p: Project) => ({
  ...p,
  segments: p.segments.map(s => (s.id === clip ? {...s, gain} : s)),
});

test('an agent edit lands on live at once; one built on an older base is replayed on live, never waits', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot');
  const first = await f.propose(grok, f.seed, 'quieter-1', [{kind: 'gain', clip: '1', gain: 0.5}], 'Quieter Maya');
  expect(first).toMatchObject({
    state: 'applied',
    appliedAs: first.version,
    published: true,
    conflict: false,
    liveVersion: first.version,
    overwrote: [],
  });
  expect(first.message).toContain('Applied');
  expect(f.head()).toBe(first.version);

  // The owner edits clip 3 after the agent read live; the agent's next edit (clip 2) is still on its old base.
  const owner = f.ownerEdit('owner-3', setGain('3', 0.3));
  expect(owner.published).toBe(true);
  const second = await f.propose(
    grok,
    first.version,
    'quieter-2',
    [{kind: 'gain', clip: '2', gain: 0.7}],
    'Quieter Eli',
  );
  // Replayed on live: one new live version on top of the owner's, no side branch and no merge commit.
  expect(second).toMatchObject({
    state: 'applied',
    appliedAs: second.version,
    liveVersion: second.version,
    rebased: true,
  });
  expect(second.overwrote).toEqual([]);
  expect(f.head()).toBe(second.version);
  expect(f.app.sync.versions.get(second.version).parents).toEqual([owner.version]);
  expect(f.gains(f.head())).toEqual([0.5, 0.7, 0.3, 1]);

  // /history keeps the shape installed apps parse; it names the author and state.
  const h = await f.history();
  expect(h.head).toBe(second.version);
  const byVersion = new Map(h.items.map((i: any) => [i.version, i]));
  expect(byVersion.get(second.version)).toMatchObject({
    author: {kind: 'agent', name: 'Grokbot'},
    state: 'applied',
    inHead: true,
  });
  expect(byVersion.get(owner.version)).toMatchObject({author: {kind: 'owner'}, state: 'applied'});
  expect((await f.http('GET', `/v1/sync/episodes/${f.ep.id}/pending`)).body).toEqual({
    head: second.version,
    count: 0,
    groups: [],
  });
  expect(Object.keys((await f.http('GET', `/v1/sync/episodes/${f.ep.id}`)).body.items[0]).sort()).toEqual(
    ['base', 'created', 'device', 'label', 'parents', 'published', 'version'].sort(),
  );
  // DEV-44: /live lists every change that became live, newest first, with how and by whom.
  const live = await f.live();
  expect(live).toMatchObject({episodeId: f.ep.id, liveVersion: second.version, liveEditing: true, aside: []});
  expect(live.items.map((i: any) => [i.version, i.kind, i.author.kind])).toEqual([
    [second.version, 'edit', 'agent'],
    [owner.version, 'edit', 'owner'],
    [first.version, 'edit', 'agent'],
    [f.seed, 'edit', 'owner'],
  ]);
  expect(live.items[0]).toMatchObject({previous: owner.version, isLive: true, label: 'Quieter Eli'});
  expect(f.app.store.used()).toBe(0);
}, 30000);

test('the same item changed on both sides: the arriving edit wins, overwrote says so, and restore brings the other back', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot');
  const owner = f.ownerEdit('owner-1', setGain('1', 0.4));
  const louder = await f.propose(grok, f.seed, 'louder-1', [{kind: 'gain', clip: '1', gain: 0.9}], 'Louder Maya');
  expect(louder).toMatchObject({state: 'applied', conflict: false, liveVersion: louder.version});
  expect(louder.overwrote).toEqual([{clip: '1', group: 'edited since your base'}]);
  expect(f.gains(f.head())).toEqual([0.9, 1, 1, 1]);
  expect((await f.live()).items[0]).toMatchObject({
    version: louder.version,
    overwrote: [{clip: '1', group: 'edited since your base'}],
  });
  // The owner's value is one restore away; the restore is a new live version on top, so nothing is lost.
  const request = {requestKey: 'restore-owner', version: owner.version, expectedLiveVersion: louder.version};
  const stale = await f.restore({...request, requestKey: 'restore-stale', expectedLiveVersion: owner.version});
  expect([stale.status, stale.body.code]).toEqual([409, 'stale_head']);
  const back = await f.restore(request);
  expect(back.status).toBe(200);
  expect(back.body).toMatchObject({changed: true, liveVersion: f.head()});
  expect(f.gains(f.head())).toEqual([0.4, 1, 1, 1]);
  expect(f.app.sync.versions.get(f.head()).base).toBe(louder.version);
  expect((await f.live()).items[0]).toMatchObject({
    kind: 'restore',
    label: 'Restore: ' + f.app.sync.versions.get(owner.version).label,
    previous: louder.version,
  });
  // Retry-safe: the same request returns the first reply; restoring what is already live changes nothing.
  expect((await f.restore(request)).body).toMatchObject({...back.body, replayed: true});
  expect((await f.restore({requestKey: 'again', version: f.head()})).body).toMatchObject({changed: false});
}, 30000);

test('a connection with automatic apply off is refused, never left waiting; turned back on, its edits land', async () => {
  const f = await seeded(),
    careful = f.agent('Careful bot');
  const off = await f.http('POST', `/v1/agent-connections/${careful.id}/settings`, {autoApply: false});
  expect(off.body.connection).toMatchObject({id: careful.id, autoApply: false});
  expect((await f.http('GET', '/v1/agent-connections')).body.connections[0].autoApply).toBe(false);
  await expect(
    f.propose(careful, f.seed, 'master', [{kind: 'master', gainDb: -6}], 'Master −6 dB'),
  ).rejects.toMatchObject({code: 'connection_not_live_writer', status: 403});
  expect(f.head()).toBe(f.seed);
  expect(f.app.sync.versions.list(f.ep.id).items).toHaveLength(1);
  expect((await f.http('GET', `/v1/sync/episodes/${f.ep.id}/pending`)).body.count).toBe(0);
  // Every tool that changes live refuses it the same way, before doing anything.
  const as = {owner: false, principal: careful.principal(), requestId: 'auto-apply-off'};
  for (const [name, args] of [
    [
      'propose_sync_edits',
      {episodeId: f.ep.id, requestKey: 'p', label: 'L', operations: [{kind: 'gain', clip: '1', gain: 0.5}]},
    ],
    ['revert_sync_change', {episodeId: f.ep.id, requestKey: 'r', expectedHead: f.seed, version: f.seed}],
    ['restore_episode_version', {episodeId: f.ep.id, requestKey: 's', version: f.seed, expectedLiveVersion: f.seed}],
    ['swap_music_clip', {episodeId: f.ep.id, clip: '1', track: f.ep.id, requestKey: 'swap'}],
    ['match_music_levels', {episodeId: f.ep.id, requestKey: 'm'}],
  ] as const) {
    const result = (await f.app.registry.call(name, args, as)) as any;
    expect([name, result.isError, result.structuredContent?.code]).toEqual([name, true, 'connection_not_live_writer']);
  }
  expect(f.head()).toBe(f.seed);
  await f.http('POST', `/v1/agent-connections/${careful.id}/settings`, {autoApply: true});
  expect((await f.propose(careful, f.head(), 'next', [{kind: 'gain', clip: '2', gain: 0.8}])).state).toBe('applied');
  expect(f.gains(f.head())).toEqual([1, 0.8, 1, 1]);
}, 30000);

test('an eight-step chain recorded before states existed waits as one change and applies as one', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot');
  // Jace 1: eight branches, each based on the previous, retained and never applied (no state rows yet).
  const chain: string[] = [];
  let base = f.seed;
  for (let i = 0; i < 8; i++) {
    const v = f.app.sync.versions.get(base),
      doc = openDocument(v.snapshot.document),
      p = currentProject(doc),
      next = commit(doc, {...p, master: {gainDb: -(i + 1)}}, 'step ' + i);
    base = f.app.sync.versions.publish(
      {
        episode: f.ep.id,
        device: grok.id,
        requestKey: 'step-' + i,
        base,
        label: `Step ${i + 1}`,
        snapshot: {...v.snapshot, document: packDocument(next)},
      },
      false,
    ).version;
    chain.push(base);
  }
  f.app.store.db.query('DELETE FROM cloud_branch_state WHERE version IN (SELECT id FROM cloud_versions)').run();
  f.app.sync.edits.recordPublication(f.seed, true);
  const pending = (await f.http('GET', `/v1/sync/episodes/${f.ep.id}/pending`)).body;
  expect(pending.count).toBe(1);
  expect(pending.groups).toHaveLength(1);
  expect(pending.groups[0]).toMatchObject({author: {kind: 'agent', name: 'Grokbot'}, earlierAttempts: 7});
  expect(pending.groups[0].items[0]).toMatchObject({
    version: chain[7],
    applies: 'fast-forward',
    summary: 'Master −8 dB',
  });
  for (const step of chain.slice(0, 7)) expect((await f.stateOf(step)).state).toBe('replaced');

  const request = {device: f.ownerDevice, requestKey: 'apply-all', expectedHead: f.seed};
  const stale = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, {...request, expectedHead: chain[0]});
  expect([stale.status, stale.body.code]).toEqual([409, 'stale_head']);
  const applied = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, request);
  expect(applied.body.applied).toEqual([
    expect.objectContaining({version: chain[7], appliedAs: chain[7], how: 'fast-forward'}),
  ]);
  expect(f.head()).toBe(chain[7]);
  expect(f.project(f.head()).master?.gainDb).toBe(-8);
  for (const step of chain) expect(await f.stateOf(step)).toMatchObject({state: 'applied', appliedAs: chain[7]});
  // A lost reply: the same request again returns the first answer, even after live moved on.
  f.ownerEdit('later', setGain('4', 0.5));
  expect((await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, request)).body).toMatchObject({
    ...applied.body,
    replayed: true,
  });
}, 30000);

test('two agents: each edit lands, the later one wins on a clip both changed, and neither replaces the other', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot'),
    claude = f.agent('Claude');
  const a = await f.propose(grok, f.seed, 'grok-1', [{kind: 'gain', clip: '1', gain: 0.5}]),
    b = await f.propose(claude, f.seed, 'claude-2', [{kind: 'gain', clip: '2', gain: 0.6}]);
  expect([a.state, b.state]).toEqual(['applied', 'applied']);
  expect(f.gains(f.head())).toEqual([0.5, 0.6, 1, 1]);
  // Both touch clip 3 from the same old base: both land, the later arrival wins.
  const c = await f.propose(grok, f.seed, 'grok-3', [{kind: 'gain', clip: '3', gain: 0.2}]),
    d = await f.propose(claude, f.seed, 'claude-3', [{kind: 'gain', clip: '3', gain: 0.9}]);
  expect([c.state, d.state]).toEqual(['applied', 'applied']);
  expect(d.overwrote).toEqual([{clip: '3', group: 'edited since your base'}]);
  expect(f.gains(f.head())).toEqual([0.5, 0.6, 0.9, 1]);
  // Every change stays in live history under its author.
  const live = await f.live();
  expect(live.items.slice(0, 4).map((i: any) => i.author.name)).toEqual(['Claude', 'Grokbot', 'Claude', 'Grokbot']);
  for (const v of [a, b, c, d]) expect((await f.stateOf(v.version)).state).toBe('applied');
  // An operation on a clip live no longer has is refused, not parked.
  const gone = f.ownerEdit('remove-4', p => ({...p, segments: p.segments.filter(s => s.id !== '4')}));
  await expect(f.propose(grok, d.version, 'grok-4', [{kind: 'gain', clip: '4', gain: 0.5}])).rejects.toMatchObject({
    code: 'clip_not_in_live',
  });
  expect(f.head()).toBe(gone.version);
}, 30000);

test('revert undoes one change in the middle and keeps later ones; an overlap with later edits is returned', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot');
  const a = await f.propose(grok, f.seed, 'a', [{kind: 'gain', clip: '1', gain: 0.5}], 'Quieter Maya'),
    b = await f.propose(grok, a.version, 'b', [{kind: 'gain', clip: '2', gain: 0.6}], 'Quieter Eli'),
    c = await f.propose(grok, b.version, 'c', [{kind: 'master', gainDb: -3}], 'Master −3 dB');
  expect([a.state, b.state, c.state]).toEqual(['applied', 'applied', 'applied']);
  expect(f.head()).toBe(c.version);
  const request = {device: f.ownerDevice, requestKey: 'revert-b', expectedHead: c.version, version: b.version};
  const reverted = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/revert`, request);
  expect(reverted.status).toBe(200);
  expect(reverted.body).toMatchObject({reverted: true, conflicts: [], replayed: false});
  expect(f.head()).toBe(reverted.body.version);
  expect(f.gains(f.head())).toEqual([0.5, 1, 1, 1]);
  expect(f.project(f.head()).master?.gainDb).toBe(-3);
  expect(await f.stateOf(b.version)).toMatchObject({state: 'reverted', revertedBy: reverted.body.version});
  expect(await f.stateOf(reverted.body.version)).toMatchObject({
    author: {kind: 'owner'},
    state: 'applied',
    applies: b.version,
    label: 'Revert: Quieter Eli',
  });
  expect((await f.live()).items[0]).toMatchObject({version: reverted.body.version, kind: 'revert'});
  expect((await f.http('POST', `/v1/sync/episodes/${f.ep.id}/revert`, request)).body).toMatchObject({
    ...reverted.body,
    replayed: true,
  });
  // The owner changes clip 1 again; reverting A now overlaps that and changes nothing (restore is the forced path).
  const owner = f.ownerEdit('owner-1', setGain('1', 0.3));
  const blocked = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/revert`, {
    device: f.ownerDevice,
    requestKey: 'revert-a',
    expectedHead: owner.version,
    version: a.version,
  });
  expect(blocked.body).toMatchObject({
    reverted: false,
    reason: 'overlap',
    conflicts: [{clip: '1', what: 'volume', label: 'Maya · 0:00 · Volume'}],
  });
  expect(f.head()).toBe(owner.version);
  expect((await f.stateOf(a.version)).state).toBe('applied');
}, 30000);

test('MCP: edits by episodeId, a lost reply replayed once, and agents revert and restore under their own name', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot'),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => f.app.fetch(r)}),
    client = new Client({name: 'agent-edits', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  cleanups.push(() => server.stop(true));
  cleanups.push(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', server.url.origin), {
      requestInit: {headers: {Authorization: 'Bearer ' + grok.token}},
    }),
  );
  const tools = (await client.listTools()).tools,
    names = tools.map(t => t.name);
  expect(tools.find(t => t.name === 'propose_sync_edits')!.description).toContain(
    'every edit lands on the version everyone plays',
  );
  for (const name of ['revert_sync_change', 'restore_episode_version', 'get_episode_history'])
    expect(names).toContain(name);
  for (const name of ['apply_sync_edits', 'dismiss_sync_edits', 'list_pending_sync_edits'])
    expect(names).not.toContain(name);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({name, arguments: args})) as any;
  // No baseVersion: the edit lands on live.
  const args = {
    episodeId: f.ep.id,
    requestKey: 'mcp-master',
    label: 'Master −6 dB',
    operations: [{kind: 'master', gainDb: -6}],
  };
  const first = await call('propose_sync_edits', args);
  expect(first.isError).not.toBe(true);
  expect(first.structuredContent).toMatchObject({state: 'applied', liveVersion: first.structuredContent.version});
  const count = f.app.sync.versions.list(f.ep.id).items.length;
  const again = await call('propose_sync_edits', args);
  expect(again.structuredContent).toMatchObject({version: first.structuredContent.version, state: 'applied'});
  expect(f.app.sync.versions.list(f.ep.id).items.length).toBe(count);
  expect(f.project(f.head()).master?.gainDb).toBe(-6);
  // A request key is one request: other arguments under it are refused.
  expect((await call('propose_sync_edits', {...args, label: 'Other'})).structuredContent.code).toBe(
    'request_key_reused',
  );
  const listed = await call('list_sync_versions', {episodeId: f.ep.id});
  expect(listed.structuredContent).toMatchObject({liveVersion: f.head()});
  expect(listed.structuredContent.items[0]).toMatchObject({
    version: first.structuredContent.version,
    author: {kind: 'agent', name: 'Grokbot'},
    state: 'applied',
    inHead: true,
  });
  // The agent reverts its own change; the revert is recorded under the agent, not the owner.
  const undone = await call('revert_sync_change', {
    episodeId: f.ep.id,
    requestKey: 'undo-master',
    expectedHead: f.head(),
    version: first.structuredContent.version,
  });
  expect(undone.structuredContent).toMatchObject({reverted: true});
  expect(f.project(f.head()).master?.gainDb ?? 0).toBe(0);
  const history = (await call('get_episode_history', {episodeId: f.ep.id})).structuredContent;
  expect(history.items[0]).toMatchObject({kind: 'revert', author: {kind: 'agent', name: 'Grokbot'}});
  // Restore needs the live version the agent saw.
  const restoreArgs = {episodeId: f.ep.id, requestKey: 'redo', version: first.structuredContent.version};
  expect((await call('restore_episode_version', restoreArgs)).structuredContent.code).toBe('expected_live_required');
  const redone = await call('restore_episode_version', {
    ...restoreArgs,
    requestKey: 'redo-2',
    expectedLiveVersion: f.head(),
  });
  expect(redone.structuredContent).toMatchObject({changed: true, liveVersion: f.head()});
  expect(f.project(f.head()).master?.gainDb).toBe(-6);
  expect((await call('get_episode_history', {episodeId: f.ep.id})).structuredContent.items[0]).toMatchObject({
    kind: 'restore',
    author: {kind: 'agent', name: 'Grokbot'},
  });
}, 30000);

// ---- generations ---------------------------------------------------------------------------------------
/** A generated episode with two lines whose recordings are the bundled trial file. */
async function generated() {
  const f = await fixture('Maya: Hello.\nMaya: Again.'),
    duration = makeProject().duration,
    ep = f.ep;
  await f.app.production.generate(ep.id, ep.revision);
  for (const line of f.app.production.episode(ep.id).lines) {
    copyFileSync(TRIAL, join(f.dir, line.jobId + '.wav'));
    f.app.store.update(line.jobId!, 'succeeded', {result: {project: {duration, peaks: [0.25]}}});
  }
  /** A retake of line `index` adopted as audio revision `revision` (revisions skip, as they do live). */
  const retake = (index: number, revision: number) => {
    const line = f.app.production.episode(ep.id).lines[index],
      job = f.app.store.enqueue({text: 'Retake ' + revision, voice_id: 'synthetic'}, 'retake-' + revision);
    copyFileSync(TRIAL, join(f.dir, job.id + '.wav'));
    f.app.store.update(job.id, 'succeeded', {result: {project: {duration, peaks: [0.25]}}});
    f.app.store.db.query('UPDATE episode_lines SET job=? WHERE episode=? AND line=?').run(job.id, ep.id, line.id);
    f.app.store.db.query('INSERT OR REPLACE INTO episode_audio_revisions VALUES (?,?)').run(ep.id, revision);
    return job.id;
  };
  const head = () => f.app.sync.versions.head(ep.id);
  /** Registers the current recordings as a generation version (as prepare_sync_episode does). */
  const generation = async (owner: boolean) => {
    const prepared = await f.app.sync.prepare(ep.id, owner);
    if (!('version' in prepared)) throw new Error('The episode is not ready.');
    return prepared as typeof prepared & {generation: string; seed: string; liveVersion: string};
  };
  return {...f, ep, retake, head, generation};
}

test('generations stay aside: prepare gives live to build on, the generation as seed, and restore brings retakes in', async () => {
  const f = await generated(),
    grok = f.agent('Grokbot');
  const g1 = await f.generation(true);
  expect(g1).toMatchObject({published: true, version: g1.generation, seed: g1.generation, liveVersion: g1.generation});
  expect(f.head()).toBe(g1.version);
  const v8a = await f.propose(grok, g1.version, 'v8a', [{kind: 'master', gainDb: -6}], 'J2 v8a: master −6 dB');
  expect(f.head()).toBe(v8a.version);
  // A retake adopted outside live (revision 13): its generation is recorded, linked to generation 1, and never
  // becomes live by itself — even for the owner.
  const job = f.retake(0, 13);
  const g14 = await f.generation(true);
  expect(f.app.sync.versions.get(g14.generation)).toMatchObject({base: g1.version, label: 'Generated performances 14'});
  expect(g14).toMatchObject({version: v8a.version, liveVersion: v8a.version, seed: g14.generation});
  expect(f.head()).toBe(v8a.version);
  // An agent's next edit lands on live: −6 then −3 is −3, never stacked.
  const v8b = await f.propose(grok, g14.version, 'v8b', [{kind: 'master', gainDb: -3}], 'J2 v8b');
  expect(f.head()).toBe(v8b.version);
  expect(f.project(f.head()!).master?.gainDb).toBe(-3);
  // Generations are not listed as set aside.
  expect((await f.live()).aside).toEqual([]);
  // Restore merge brings the retake onto live and keeps the agent's edit.
  const merged = await f.restore({
    requestKey: 'take-14',
    version: g14.generation,
    mode: 'merge',
    expectedLiveVersion: v8b.version,
  });
  expect(merged.body).toMatchObject({changed: true});
  const result = f.project(f.head()!);
  expect(result.master?.gainDb).toBe(-3);
  expect(result.segments.map(s => s.assetId)).toEqual(f.project(g14.generation).segments.map(s => s.assetId));
  expect(result.assets.find(a => a.id === result.segments[0].assetId)?.src).toBe(`app:/data/${job}.wav`);
  expect((await f.live()).items[0]).toMatchObject({kind: 'restore', author: {kind: 'owner'}});
  // The deprecated choose is a restore too: the chosen timeline goes on top of live, never a jump back.
  const before = f.head()!,
    chosen = f.app.sync.choose({
      episode: f.ep.id,
      device: f.ownerDevice,
      requestKey: 'take-1',
      wanted: g1.version,
      expectedHead: before,
    }) as any;
  expect(chosen.version).toBe(f.head());
  expect(f.head()).not.toBe(g1.version);
  expect(f.app.sync.versions.get(f.head()!).base).toBe(before);
  expect(f.project(f.head()!).segments).toEqual(f.project(g1.version).segments);
  expect(f.project(f.head()!).master?.gainDb ?? 0).toBe(0);
  expect((await f.stateOf(newestGeneration(f))).author).toEqual({kind: 'server', name: 'Audio Studio'});
}, 60000);
/** The newest generation recorded for the fixture's episode. */
const newestGeneration = (f: Awaited<ReturnType<typeof generated>>) =>
  f.app.sync.versions.generations(f.ep.id).at(-1)!.version;

test('generations recorded before the ancestry fix still share a base with later ones', async () => {
  const f = await seeded(),
    snapshot = f.app.sync.versions.get(f.seed).snapshot,
    gen = (revision: number, label: string) =>
      f.app.sync.versions.publish(
        {
          episode: f.ep.id,
          device: crypto.randomUUID(),
          requestKey: `server-sync:generation:${revision}:proposal`,
          base: null,
          label,
          snapshot,
        },
        false,
        true,
      ).version;
  const g1 = gen(0, 'Generated performances 1'),
    g14 = gen(13, 'Generated performances 14'),
    g27 = gen(26, 'Generated performances 27');
  expect(f.app.sync.versions.commonAncestor(g14, g27)).toBe(g14);
  expect(f.app.sync.versions.commonAncestor(g1, g27)).toBe(g1);
  expect(f.app.sync.versions.isAncestor(g1, g27)).toBe(true);
}, 30000);

/** A silent mono 44.1 kHz WAV of `seconds` (a retake that came out longer than the line it replaces). */
function silentWav(path: string, seconds: number) {
  const frames = Math.round(seconds * 44100),
    data = frames * 2,
    wav = Buffer.alloc(44 + data);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + data, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(44100, 24);
  wav.writeUInt32LE(88200, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(data, 40);
  writeFileSync(path, wav);
}

test('Jace 3: a longer retake merged onto live carries an agent’s move by the retake’s ripple; later edits land as said', async () => {
  // 2026-11-30: Grokbot's v5 moved a clip; a retake of an earlier line came out longer; Grokbot's v5b moved the
  // same clip again. Under DEV-44 nothing waits: the shifts add on the merge, and each edit sets what it says.
  const f = await generated(),
    grok = f.agent('Grokbot', true);
  const g1 = await f.generation(true);
  const second = () => f.project(f.head()!).segments[1];
  const move = (version: string, by: number) => {
    const line = f.project(version).segments[1];
    return {
      kind: 'timing',
      clip: line.id,
      start: line.start + by,
      sourceStart: line.sourceStart,
      sourceEnd: line.sourceEnd,
    };
  };
  const v5 = await f.propose(grok, g1.version, 'v5', [{kind: 'master', gainDb: -6}, move(g1.version, 0.5)], 'J3 v5');
  expect(v5.state).toBe('applied');
  const afterV5 = second().start;

  // Line 1 re-recorded one second longer, adopted as audio revision 13 outside live.
  const line = f.app.production.episode(f.ep.id).lines[0],
    longer = f.project(g1.version).segments[0].end - f.project(g1.version).segments[0].start + 1,
    job = f.app.store.enqueue({text: 'Retake', voice_id: 'synthetic'}, 'retake-longer');
  silentWav(join(f.dir, job.id + '.wav'), longer);
  f.app.store.update(job.id, 'succeeded', {result: {project: {duration: longer, peaks: [0.25]}}});
  f.app.store.db.query('UPDATE episode_lines SET job=? WHERE episode=? AND line=?').run(job.id, f.ep.id, line.id);
  f.app.store.db.query('INSERT OR REPLACE INTO episode_audio_revisions VALUES (?,?)').run(f.ep.id, 13);

  const prepared = (await f.generation(false)) as any;
  expect(f.app.sync.versions.get(prepared.generation).base).toBe(g1.version);
  expect(prepared.version).toBe(f.head());
  expect(f.head()).toBe(v5.version);
  const merged = f.app.sync.restore(
    f.ep.id,
    {
      device: f.ownerDevice,
      requestKey: 'retake-in',
      version: prepared.generation,
      mode: 'merge',
      expectedLiveVersion: v5.version,
    },
    {kind: 'owner', id: f.ownerDevice, name: null},
  ) as any;
  expect(merged).toMatchObject({changed: true, liveVersion: f.head()});
  const onLive = f.project(f.head()!);
  expect(onLive.master?.gainDb).toBe(-6);
  expect(onLive.segments[0].assetId).toContain(job.id);
  // v5's +0.5 s and the retake's +1 s ripple add.
  expect(second().start).toBeCloseTo(afterV5 + 1, 3);

  // v5b built on live: applies as said.
  const v5b = await f.propose(grok, f.head()!, 'v5b', [move(f.head()!, -0.25)], 'J3 v5b');
  expect(v5b).toMatchObject({state: 'applied', overwrote: []});
  expect(second().start).toBeCloseTo(afterV5 + 1 - 0.25, 3);
  expect(f.project(f.head()!).segments[0].assetId).toContain(job.id);
  // Built on the stale generation, it still lands (the newer edit wins on that clip) and says what it replaced.
  const stale = await f.propose(grok, prepared.generation, 'v5c', [move(prepared.generation, 0.6)], 'J3 v5c');
  expect(stale).toMatchObject({state: 'applied', rebased: true});
  expect(stale.overwrote).toEqual([{clip: second().id, group: 'edited since your base'}]);
  expect(second().start).toBeCloseTo(f.project(prepared.generation).segments[1].start + 0.6, 3);
  // Asked again, prepare gives the same generation and live (a lost reply is safe to retry).
  const again = (await f.generation(false)) as any;
  expect(again.generation).toBe(prepared.generation);
  expect(again.version).toBe(f.head());
}, 60000);
