/**
 * Agent edits land like a collaborator's (docs/implementation-reviews/agent-edits/resolution.md): MCP edits
 * apply as they arrive (fast-forward or a clean server merge), overlaps wait for the owner, restarts replace,
 * and every change can be reverted. Fixtures only: no provider, no network beyond 127.0.0.1.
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
  ) => app.sync.proposeEdits({baseVersion: base, requestKey, label, operations}, who.principal()) as any;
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
  return {app, dir, ep, ownerDevice, http, agent, project, gains, head, propose, ownerEdit, history, stateOf};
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

test('an agent edit built on the head applies at once; one built before an owner edit merges over it', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot');
  const first = f.propose(grok, f.seed, 'quieter-1', [{kind: 'gain', clip: '1', gain: 0.5}], 'Quieter Maya');
  expect(first).toMatchObject({state: 'applied', appliedAs: first.version, published: true, conflict: false});
  expect(first.message).toContain('Applied');
  expect(f.head()).toBe(first.version);

  // The owner edits clip 3 after the agent read the head; the agent's next edit (clip 2) is still on its old base.
  const owner = f.ownerEdit('owner-3', setGain('3', 0.3));
  expect(owner.published).toBe(true);
  const second = f.propose(grok, first.version, 'quieter-2', [{kind: 'gain', clip: '2', gain: 0.7}], 'Quieter Eli');
  expect(second.state).toBe('applied');
  expect(second.appliedAs).not.toBe(second.version);
  expect(f.head()).toBe(second.appliedAs);
  const merged = f.app.sync.versions.get(second.appliedAs);
  expect(merged.parents.sort()).toEqual([owner.version, second.version].sort());
  expect(merged.label).toBe('Quieter Eli');
  expect(f.gains(f.head())).toEqual([0.5, 0.7, 0.3, 1]);

  // History names the author and state; no client needs a device id to say who did what.
  const h = await f.history();
  expect(h.head).toBe(second.appliedAs);
  const byVersion = new Map(h.items.map((i: any) => [i.version, i]));
  expect(byVersion.get(second.appliedAs)).toMatchObject({
    author: {kind: 'agent', name: 'Grokbot'},
    state: 'applied',
    applies: second.version,
    inHead: true,
  });
  expect(byVersion.get(second.version)).toMatchObject({state: 'applied', appliedAs: second.appliedAs, inHead: true});
  expect(byVersion.get(owner.version)).toMatchObject({author: {kind: 'owner'}, state: 'applied'});
  expect((await f.http('GET', `/v1/sync/episodes/${f.ep.id}/pending`)).body).toEqual({
    head: second.appliedAs,
    count: 0,
    groups: [],
  });
  // The plain list keeps the shape installed apps parse.
  expect(Object.keys((await f.http('GET', `/v1/sync/episodes/${f.ep.id}`)).body.items[0]).sort()).toEqual(
    ['base', 'created', 'device', 'label', 'parents', 'published', 'version'].sort(),
  );
  expect(f.app.store.used()).toBe(0);
}, 30000);

test('an overlap stays waiting with the head unchanged; the owner applies it once it is clean', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot');
  const owner = f.ownerEdit('owner-1', setGain('1', 0.4));
  const overlap = f.propose(grok, f.seed, 'louder-1', [{kind: 'gain', clip: '1', gain: 0.9}], 'Louder Maya');
  expect(overlap.state).toBe('waiting');
  expect(overlap.conflict).toBe(true);
  expect(overlap.overlaps).toEqual([{clip: '1', what: 'volume', label: 'Maya · 0:00 · Volume'}]);
  expect(overlap.message).toContain('overlaps');
  expect(f.head()).toBe(owner.version);
  const pending = (await f.http('GET', `/v1/sync/episodes/${f.ep.id}/pending`)).body;
  expect(pending).toMatchObject({head: owner.version, count: 1});
  expect(pending.groups).toEqual([
    {
      author: {kind: 'agent', name: 'Grokbot'},
      earlierAttempts: 0,
      items: [
        {
          version: overlap.version,
          label: 'Louder Maya',
          created: expect.any(Number),
          summary: '1 clip quieter',
          applies: 'conflict',
          reason: 'overlap',
          conflicts: [{clip: '1', what: 'volume', label: 'Maya · 0:00 · Volume'}],
        },
      ],
    },
  ]);
  // Apply all stops at the overlap and changes nothing.
  const stopped = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, {
    device: f.ownerDevice,
    requestKey: 'apply-1',
    expectedHead: owner.version,
  });
  expect(stopped.status).toBe(200);
  expect(stopped.body).toMatchObject({
    head: owner.version,
    applied: [],
    stopped: {version: overlap.version, reason: 'overlap', author: {kind: 'agent', name: 'Grokbot'}},
    remaining: [],
  });
  expect(f.head()).toBe(owner.version);
  expect((await f.stateOf(overlap.version)).state).toBe('waiting');
  // Dismissing it records the owner's decision; the agent sees it.
  const dismissed = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/dismiss`, {
    device: f.ownerDevice,
    requestKey: 'dismiss-1',
    versions: [overlap.version],
  });
  expect(dismissed.body).toMatchObject({dismissed: [overlap.version], replayed: false});
  expect((await f.stateOf(overlap.version)).state).toBe('dismissed');
}, 30000);

test('a connection that does not apply automatically waits; apply is retry-safe and refuses a stale head', async () => {
  const f = await seeded(),
    careful = f.agent('Careful bot');
  // Turned off through the owner route (on by default).
  const off = await f.http('POST', `/v1/agent-connections/${careful.id}/settings`, {autoApply: false});
  expect(off.body.connection).toMatchObject({id: careful.id, autoApply: false});
  expect((await f.http('GET', '/v1/agent-connections')).body.connections[0].autoApply).toBe(false);
  const edit = f.propose(careful, f.seed, 'master', [{kind: 'master', gainDb: -6}], 'Master −6 dB');
  expect(edit).toMatchObject({state: 'waiting', published: false, appliedAs: null});
  expect(edit.message).toContain('does not apply edits automatically');
  expect(f.head()).toBe(f.seed);
  const pending = (await f.http('GET', `/v1/sync/episodes/${f.ep.id}/pending`)).body;
  expect(pending.groups[0].items[0]).toMatchObject({applies: 'fast-forward', summary: 'Master −6 dB'});

  const request = {device: f.ownerDevice, requestKey: 'apply-master', expectedHead: f.seed};
  const stale = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, {...request, expectedHead: edit.version});
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('stale_head');
  const applied = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, request);
  expect(applied.body).toMatchObject({
    head: edit.version,
    applied: [{version: edit.version, appliedAs: edit.version, how: 'fast-forward', label: 'Master −6 dB'}],
    stopped: null,
    replayed: false,
  });
  expect(f.project(f.head()).master?.gainDb).toBe(-6);
  // A lost reply: the same request again returns the first answer, even after the head moved on.
  f.ownerEdit('later', setGain('4', 0.5));
  const replay = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, request);
  expect(replay.status).toBe(200);
  expect(replay.body).toMatchObject({...applied.body, replayed: true});
  const reused = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, {...request, versions: [edit.version]});
  expect(reused.status).toBe(409);
  expect(reused.body.code).toBe('request_key_reused');
  expect((await f.stateOf(edit.version)).state).toBe('applied');
  // Turning it back on applies the next edit at once.
  await f.http('POST', `/v1/agent-connections/${careful.id}/settings`, {autoApply: true});
  expect(f.propose(careful, f.head(), 'next', [{kind: 'gain', clip: '2', gain: 0.8}]).state).toBe('applied');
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

  const applied = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, {
    device: f.ownerDevice,
    requestKey: 'apply-all',
    expectedHead: f.seed,
  });
  expect(applied.body.applied).toEqual([
    expect.objectContaining({version: chain[7], appliedAs: chain[7], how: 'fast-forward'}),
  ]);
  expect(f.head()).toBe(chain[7]);
  expect(f.project(f.head()).master?.gainDb).toBe(-8);
  for (const step of chain) expect(await f.stateOf(step)).toMatchObject({state: 'applied', appliedAs: chain[7]});
}, 30000);

test('two agents: each edit lands, an overlap between them waits, and one agent never replaces the other', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot'),
    claude = f.agent('Claude');
  const a = f.propose(grok, f.seed, 'grok-1', [{kind: 'gain', clip: '1', gain: 0.5}]),
    b = f.propose(claude, f.seed, 'claude-2', [{kind: 'gain', clip: '2', gain: 0.6}]);
  expect([a.state, b.state]).toEqual(['applied', 'applied']);
  expect(f.gains(f.head())).toEqual([0.5, 0.6, 1, 1]);
  // Both touch clip 3 from the same old base: the first lands, the second waits.
  const c = f.propose(grok, f.seed, 'grok-3', [{kind: 'gain', clip: '3', gain: 0.2}]),
    d = f.propose(claude, f.seed, 'claude-3', [{kind: 'gain', clip: '3', gain: 0.9}]);
  expect([c.state, d.state]).toEqual(['applied', 'waiting']);
  expect(f.gains(f.head())).toEqual([0.5, 0.6, 0.2, 1]);
  // Grokbot's newer waiting attempt replaces only Grokbot's own.
  const e = f.propose(grok, f.seed, 'grok-4', [
    {kind: 'gain', clip: '4', gain: 0.9},
    {kind: 'gain', clip: '3', gain: 1.5},
  ]);
  expect(e.state).toBe('waiting');
  expect((await f.stateOf(d.version)).state).toBe('waiting');
  const pending = (await f.http('GET', `/v1/sync/episodes/${f.ep.id}/pending`)).body;
  expect(pending.groups.map((g: any) => g.author.name).sort()).toEqual(['Claude', 'Grokbot']);
}, 30000);

test('revert undoes one change in the middle and keeps later ones; an overlap with later edits is returned', async () => {
  const f = await seeded(),
    grok = f.agent('Grokbot');
  const a = f.propose(grok, f.seed, 'a', [{kind: 'gain', clip: '1', gain: 0.5}], 'Quieter Maya'),
    b = f.propose(grok, a.version, 'b', [{kind: 'gain', clip: '2', gain: 0.6}], 'Quieter Eli'),
    c = f.propose(grok, b.version, 'c', [{kind: 'master', gainDb: -3}], 'Master −3 dB');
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
  expect((await f.http('POST', `/v1/sync/episodes/${f.ep.id}/revert`, request)).body).toMatchObject({
    ...reverted.body,
    replayed: true,
  });
  // The owner changes clip 1 again; reverting A now overlaps that and changes nothing.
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

test('MCP: a lost reply is replayed without applying twice, and agents see state in list_sync_versions', async () => {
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
  const tools = (await client.listTools()).tools;
  const propose = tools.find(t => t.name === 'propose_sync_edits')!;
  expect(propose.description).toContain('takes effect at once');
  expect(propose.description).not.toContain('native apps are closed');
  for (const name of ['apply_sync_edits', 'revert_sync_change', 'dismiss_sync_edits', 'list_pending_sync_edits'])
    expect(tools.map(t => t.name)).not.toContain(name);
  const args = {
    baseVersion: f.seed,
    requestKey: 'mcp-master',
    label: 'Master −6 dB',
    operations: [{kind: 'master', gainDb: -6}],
  };
  const first = (await client.callTool({name: 'propose_sync_edits', arguments: args})) as any;
  expect(first.isError).not.toBe(true);
  expect(first.structuredContent).toMatchObject({state: 'applied', appliedAs: first.structuredContent.version});
  const headAfter = f.head(),
    count = f.app.sync.versions.list(f.ep.id).items.length;
  const again = (await client.callTool({name: 'propose_sync_edits', arguments: args})) as any;
  expect(again.structuredContent).toMatchObject({
    version: first.structuredContent.version,
    state: 'applied',
    appliedAs: first.structuredContent.appliedAs,
  });
  expect(f.head()).toBe(headAfter);
  expect(f.app.sync.versions.list(f.ep.id).items.length).toBe(count);
  expect(f.project(f.head()).master?.gainDb).toBe(-6);
  const listed = (await client.callTool({name: 'list_sync_versions', arguments: {episodeId: f.ep.id}})) as any;
  expect(listed.isError).not.toBe(true);
  expect(listed.structuredContent.items[0]).toMatchObject({
    version: first.structuredContent.version,
    author: {kind: 'agent', name: 'Grokbot'},
    state: 'applied',
    inHead: true,
  });
  // The owner's tools: revert over MCP.
  const owner = {owner: true, principal: null, requestId: 'agent-edits'};
  const undone = (await f.app.registry.call(
    'revert_sync_change',
    {
      episodeId: f.ep.id,
      device: f.ownerDevice,
      requestKey: 'undo-master',
      expectedHead: f.head(),
      version: first.structuredContent.version,
    },
    owner,
  )) as any;
  expect(undone.structuredContent).toMatchObject({reverted: true});
  expect(f.project(f.head()).master?.gainDb ?? 0).toBe(0);
  const seen = (await client.callTool({name: 'list_sync_versions', arguments: {episodeId: f.ep.id}})) as any;
  expect(seen.structuredContent.items.find((i: any) => i.version === first.structuredContent.version).state).toBe(
    'reverted',
  );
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
    return prepared;
  };
  return {...f, ep, retake, head, generation};
}

test('generations build on the newest earlier one, so v8a/b/c restarts on retakes leave only v8c applied', async () => {
  const f = await generated(),
    grok = f.agent('Grokbot', false);
  const g1 = await f.generation(true);
  expect(g1.published).toBe(true);
  expect(f.head()).toBe(g1.version);
  const v8a = f.propose(grok, g1.version, 'v8a', [{kind: 'master', gainDb: -6}], 'J2 v8a: master −6 dB');
  f.retake(0, 13);
  const g14 = await f.generation(false);
  // Linked to generation 1 although revisions 1–12 never existed.
  expect(f.app.sync.versions.get(g14.version)).toMatchObject({base: g1.version, label: 'Generated performances 14'});
  expect(g14.published).toBe(false);
  const v8b = f.propose(grok, g14.version, 'v8b', [{kind: 'master', gainDb: -6}], 'J2 v8b: names');
  f.retake(1, 20);
  const g21 = await f.generation(false);
  f.retake(1, 26);
  const g27 = await f.generation(false);
  expect(f.app.sync.versions.get(g27.version).base).toBe(g21.version);
  // The owner moved to generation 14 earlier and edited on it.
  f.app.sync.choose({
    episode: f.ep.id,
    device: f.ownerDevice,
    requestKey: 'take-14',
    wanted: g14.version,
    expectedHead: g1.version,
  });
  const owner = f.ownerEdit('owner-gain', setGain(f.project(g14.version).segments[0].id, 0.5), g14.version);
  expect(owner.published).toBe(true);
  const v8c = f.propose(
    grok,
    g27.version,
    'v8c',
    [{kind: 'master', gainDb: -6}],
    'J2 v8c names: master −6 dB, name retakes',
  );
  expect(v8c.state).toBe('waiting');
  expect((await f.stateOf(v8b.version)).state).toBe('replaced');
  expect(await f.stateOf(v8a.version)).toMatchObject({state: 'replaced', replacedBy: v8b.version});

  const pending = (await f.http('GET', `/v1/sync/episodes/${f.ep.id}/pending`)).body;
  expect(pending.groups).toHaveLength(1);
  expect(pending.groups[0]).toMatchObject({earlierAttempts: 2});
  expect(pending.groups[0].items).toEqual([
    expect.objectContaining({version: v8c.version, applies: 'clean', summary: 'Master −6 dB · 1 line re-recorded'}),
  ]);
  const applied = await f.http('POST', `/v1/sync/episodes/${f.ep.id}/apply`, {
    device: f.ownerDevice,
    requestKey: 'apply-all',
    expectedHead: owner.version,
  });
  expect(applied.body.applied).toEqual([expect.objectContaining({version: v8c.version, how: 'merged'})]);
  const result = f.project(f.head()!),
    retaken = f.project(g27.version);
  // v8c's values once (−6, not −18), its retakes, and the owner's gain.
  expect(result.master?.gainDb).toBe(-6);
  expect(result.segments.map(s => s.assetId)).toEqual(retaken.segments.map(s => s.assetId));
  expect(result.segments[0].gain).toBe(0.5);
  expect(f.app.sync.versions.get(f.head()!).parents.sort()).toEqual([owner.version, v8c.version].sort());
  expect((await f.stateOf(v8a.version)).state).toBe('replaced');
  expect((await f.stateOf(v8b.version)).state).toBe('replaced');
  expect((await f.stateOf(v8c.version)).state).toBe('applied');
  expect((await f.stateOf(g27.version)).author).toEqual({kind: 'server', name: 'Audio Studio'});
}, 60000);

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

test('an agent revising its own applied edit after a retake builds on the head, so it applies without asking', async () => {
  // Jace 3, 2026-11-30: Grokbot's v5 moved a clip; a retake of an earlier line came out longer; Grokbot's v5b,
  // built on that generation, moved the same clip again and waited as an overlap with v5.
  const f = await generated(),
    grok = f.agent('Grokbot', true);
  const g1 = await f.generation(true);
  expect(f.head()).toBe(g1.version);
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
  const v5 = f.propose(grok, g1.version, 'v5', [{kind: 'master', gainDb: -6}, move(g1.version, 0.5)], 'J3 v5');
  expect(v5.state).toBe('applied');
  const afterV5 = second().start;

  // Line 1 re-recorded one second longer, adopted as audio revision 13.
  const line = f.app.production.episode(f.ep.id).lines[0],
    longer = f.project(g1.version).segments[0].end - f.project(g1.version).segments[0].start + 1,
    job = f.app.store.enqueue({text: 'Retake', voice_id: 'synthetic'}, 'retake-longer');
  silentWav(join(f.dir, job.id + '.wav'), longer);
  f.app.store.update(job.id, 'succeeded', {result: {project: {duration: longer, peaks: [0.25]}}});
  f.app.store.db.query('UPDATE episode_lines SET job=? WHERE episode=? AND line=?').run(job.id, f.ep.id, line.id);
  f.app.store.db.query('INSERT OR REPLACE INTO episode_audio_revisions VALUES (?,?)').run(f.ep.id, 13);

  const prepared = (await f.generation(false)) as any;
  // The generation is still recorded on the previous one; the version to build on is the head with the retake.
  expect(f.app.sync.versions.get(prepared.generation).base).toBe(g1.version);
  expect(f.app.sync.versions.get(prepared.version).base).toBe(f.head());
  const rebased = f.project(prepared.version);
  expect(rebased.master?.gainDb).toBe(-6);
  expect(rebased.segments[0].assetId).toContain(job.id);
  // v5's move kept, carried a second later by the longer line.
  expect(rebased.segments[1].start).toBeCloseTo(afterV5 + 1, 3);
  expect(f.head()).toBe(v5.appliedAs ?? v5.version);

  // On the bare generation the same revision overlaps v5 (the card the owner saw)…
  const onGeneration = f.propose(
    grok,
    prepared.generation,
    'v5b-old-path',
    [move(prepared.generation, 0.25)],
    'J3 v5b',
  );
  expect(onGeneration.state).toBe('waiting');
  // …and on the version prepare now gives, it applies at once: Grokbot's newer intent wins over its own older one.
  const v5b = f.propose(grok, prepared.version, 'v5b', [move(prepared.version, -0.25)], 'J3 v5b');
  expect(v5b.state).toBe('applied');
  expect(second().start).toBeCloseTo(afterV5 + 1 - 0.25, 3);
  expect(f.project(f.head()!).segments[0].assetId).toContain(job.id);
  // Asked again, prepare gives the same version for the same head (a lost reply is safe to retry).
  const again = (await f.generation(false)) as any;
  expect(again.generation).toBe(prepared.generation);
  // The head holds the retake now: the next edit builds on the head itself.
  expect(again.version).toBe(f.head());
}, 60000);
