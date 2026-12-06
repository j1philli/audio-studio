/**
 * DEV-44, one live episode (docs/podbot-feedback-2026-11-19/dev-44/PLAN.md): take adoption lands on live (seeded
 * on demand right after generate_episode), in one live version per batch, retry-safe; production's line takes
 * follow live through revert and restore; the app's /adopt guard is per line; a device's stale publish merges
 * onto live and reads as published (reply, retry, /resolve) unless it would put speech over speech; /retain never
 * lands; renders say whether they are of live; migration v15 is re-runnable and changes no live version.
 * Mocked Fish (fixture audio is the bundled trial WAV); no network.
 */
import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {migrate, schemaVersion} from './migrations';
import type {AgentPrincipal} from './agent-tokens';
import {commit, currentProject, openDocument, type Project} from '../studio/model';
import {packDocument} from '../studio/document-codec';

const schema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  additionalProperties: false,
};

async function setup() {
  const dir = mkdtempSync(`${tmpdir()}/live-episode-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  const fish = {
    tools: async () => [{name: 'text_to_speech', inputSchema: schema}],
    call: async () => ({structuredContent: {audio_url: 'https://audio.test/take.wav'}}),
  } as any;
  const app = createService({dir, token: 'live-owner', fish});
  app.worker.download = async () => new Response(audio);
  const show = app.production.saveShow({
    name: 'Live',
    cast: [{name: 'Maya', voiceId: 'maya-voice', personality: 'Warm'}],
  });
  const ep = app.production.prepare({
    requestKey: 'live',
    showId: show.id,
    title: 'Live',
    script: 'Maya: First line.\n\nMaya: Second line.\n\nMaya: Third line.',
    pause: 0.5,
  });
  const issue = (scopes: string[]) =>
    app.agentTokens.verify(app.agentTokens.issue({label: 'Pod Bot', scopes, days: 1}).token)!;
  const call = (p: AgentPrincipal | null, name: string, args: Record<string, unknown>) =>
    app.registry.call(name, args, {owner: !p, principal: p, requestId: 'live'}) as Promise<any>;
  const drain = async () => {
    for (let i = 0; i < 20; i++) await app.worker.tick();
  };
  const head = () => app.sync.versions.head(ep.id);
  const project = (version: string) => currentProject(openDocument(app.sync.versions.get(version).snapshot.document));
  /** The recording a line's clip plays in `version`. */
  const playing = (version: string, line: string) => {
    const p = project(version),
      clip = p.segments.find(s => s.id === line)!;
    return p.assets.find(a => a.id === clip.assetId)!.src;
  };
  const jobs = () => app.production.episode(ep.id).lines.map(l => l.jobId);
  /** A succeeded retake of `line`, requested by `agent`. */
  const retake = async (agent: AgentPrincipal, line: string, requestKey: string) => {
    const made = await call(agent, 'request_line_retake', {
      episodeId: ep.id,
      lineId: line,
      requestKey,
      text: `Line ${line}, again.`,
    });
    expect(made.isError).not.toBe(true);
    await drain();
    const listed = (await call(agent, 'list_line_takes', {episodeId: ep.id, lineId: line, limit: 0})).structuredContent;
    const take = listed.takes.find((x: any) => x.requestKey === requestKey);
    expect(take.status).toBe('succeeded');
    return take.id as string;
  };
  const ready = async () => {
    await app.production.generate(ep.id, 1);
    await drain();
    expect(app.production.episode(ep.id).status).toBe('ready_for_review');
  };
  return {
    app,
    ep,
    issue,
    call,
    drain,
    head,
    project,
    playing,
    jobs,
    retake,
    ready,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
type T = Awaited<ReturnType<typeof setup>>;

test('right after generate_episode, a batch adoption seeds live and lands as one live version; retries are safe', async () => {
  const t = await setup();
  try {
    await t.ready();
    const agent = t.issue(['read', 'propose', 'generate']),
      original = t.jobs();
    expect(t.head()).toBeNull();
    const one = await t.retake(agent, '1', 'r1'),
      three = await t.retake(agent, '3', 'r3'),
      before = t.app.production.takes.revision(t.ep.id);
    const args = {
      episodeId: t.ep.id,
      requestKey: 'batch-1',
      adoptions: [
        {lineId: '1', takeId: one},
        {lineId: '3', takeId: three, expectedTakeId: original[2]},
      ],
    };
    const adopted = await t.call(agent, 'adopt_line_take', args);
    expect(adopted.isError).not.toBe(true);
    const live = t.head()!;
    expect(adopted.structuredContent).toMatchObject({liveVersion: live, changed: ['1', '3'], unchanged: []});
    expect([t.playing(live, '1'), t.playing(live, '2'), t.playing(live, '3')]).toEqual([
      `app:/data/${one}.wav`,
      `app:/data/${original[1]}.wav`,
      `app:/data/${three}.wav`,
    ]);
    // Seeded from the generation first, then the adoption, under the agent's name.
    const history = (await t.call(agent, 'get_episode_history', {episodeId: t.ep.id})).structuredContent;
    expect(history.items.map((i: any) => i.kind)).toEqual(['adopt', 'generation']);
    expect(history.items[0]).toMatchObject({author: {kind: 'agent', name: 'Pod Bot'}, isLive: true});
    // Production's line takes follow live, each adoption counted and logged once.
    expect(t.jobs()).toEqual([one, original[1], three]);
    expect(t.app.production.takes.revision(t.ep.id)).toBe(before + 2);
    const events = (await t.call(null, 'get_agent_activity', {episodeId: t.ep.id})).structuredContent.events.filter(
      (e: any) => e.kind === 'take_adopted',
    );
    expect(events.map((e: any) => [e.data.lineId, e.data.adopted, e.data.by.kind]).sort()).toEqual([
      ['1', one, 'agent'],
      ['3', three, 'agent'],
    ]);
    // A lost reply: the same request returns the first answer and makes nothing new.
    const count = t.app.sync.versions.list(t.ep.id).items.length;
    const again = await t.call(agent, 'adopt_line_take', args);
    expect(again.structuredContent).toMatchObject({liveVersion: live, changed: ['1', '3']});
    expect(t.app.sync.versions.list(t.ep.id).items.length).toBe(count);
    expect(t.app.production.takes.revision(t.ep.id)).toBe(before + 2);
    // A key is one request.
    const reused = await t.call(agent, 'adopt_line_take', {...args, adoptions: [{lineId: '1', takeId: one}]});
    expect(reused.structuredContent.code).toBe('request_key_reused');
    // The take already playing: unchanged, nothing new.
    const same = await t.call(agent, 'adopt_line_take', {
      episodeId: t.ep.id,
      lineId: '1',
      takeId: one,
      requestKey: 'same',
    });
    expect(same.structuredContent).toMatchObject({liveVersion: live, changed: [], unchanged: ['1']});
    expect(t.head()).toBe(live);
    // Read before someone changed the line: refused, and nothing in the batch lands.
    const stale = await t.call(agent, 'adopt_line_take', {
      episodeId: t.ep.id,
      requestKey: 'stale',
      adoptions: [
        {lineId: '2', takeId: original[1]},
        {lineId: '1', takeId: original[0], expectedTakeId: original[0]},
      ],
    });
    expect(stale.structuredContent.code).toBe('take_changed');
    expect(t.head()).toBe(live);
    expect(t.jobs()).toEqual([one, original[1], three]);
  } finally {
    await t.close();
  }
}, 60000);

test('an edit right after generate_episode seeds live; the app’s adopt guard refuses only lines changed since', async () => {
  const t = await setup();
  try {
    await t.ready();
    const agent = t.issue(['read', 'propose', 'generate']),
      original = t.jobs();
    const edit = (
      await t.call(agent, 'propose_sync_edits', {
        episodeId: t.ep.id,
        requestKey: 'quieter',
        label: 'Quieter line 2',
        operations: [{kind: 'gain', clip: '2', gain: 0.5}],
      })
    ).structuredContent;
    expect(edit).toMatchObject({state: 'applied', liveVersion: t.head()});
    expect(t.app.sync.versions.get(edit.version).base).toBe(t.app.sync.versions.generations(t.ep.id)[0].version);
    // An installed app read audio revision r0; an agent then adopted a take on line 1.
    const r0 = t.app.production.takes.revision(t.ep.id),
      one = await t.retake(agent, '1', 'r1'),
      two = await t.retake(agent, '2', 'r2');
    await t.call(agent, 'adopt_line_take', {episodeId: t.ep.id, lineId: '1', takeId: one, requestKey: 'a1'});
    expect(t.app.production.takes.revision(t.ep.id)).toBe(r0 + 1);
    const owner = {kind: 'owner'} as const,
      takes = t.app.production.takes;
    // Line 1 changed since r0: refused. Line 2 did not: the app's adoption goes through on its old revision.
    expect(() => takes.adopt(t.ep.id, {lineId: '1', takeId: original[0], expectedAudioRevision: r0}, owner)).toThrow();
    expect(() => takes.adopt(t.ep.id, {lineId: '2', takeId: two, expectedAudioRevision: r0}, owner)).not.toThrow();
    // A revision from the future is always refused.
    expect(() =>
      takes.adopt(
        t.ep.id,
        {lineId: '2', takeId: original[1], expectedAudioRevision: takes.revision(t.ep.id) + 5},
        owner,
      ),
    ).toThrow();
  } finally {
    await t.close();
  }
}, 60000);

test('reverting and restoring an adoption moves the line’s take back and forth; production follows live', async () => {
  const t = await setup();
  try {
    await t.ready();
    const agent = t.issue(['read', 'propose', 'generate']),
      original = t.jobs(),
      device = crypto.randomUUID();
    const one = await t.retake(agent, '1', 'r1');
    const adopted = (
      await t.call(agent, 'adopt_line_take', {episodeId: t.ep.id, lineId: '1', takeId: one, requestKey: 'a1'})
    ).structuredContent;
    const adoption = adopted.liveVersion as string;
    expect(t.jobs()[0]).toBe(one);
    const reverted = (
      await t.call(null, 'revert_sync_change', {
        episodeId: t.ep.id,
        device,
        requestKey: 'undo',
        expectedHead: adoption,
        version: adoption,
      })
    ).structuredContent;
    expect(reverted).toMatchObject({reverted: true});
    expect(t.playing(t.head()!, '1')).toBe(`app:/data/${original[0]}.wav`);
    expect(t.jobs()[0]).toBe(original[0]);
    const restored = (
      await t.call(agent, 'restore_episode_version', {
        episodeId: t.ep.id,
        requestKey: 'redo',
        version: adoption,
        expectedLiveVersion: t.head(),
      })
    ).structuredContent;
    expect(restored).toMatchObject({changed: true, liveVersion: t.head()});
    expect(t.playing(t.head()!, '1')).toBe(`app:/data/${one}.wav`);
    expect(t.jobs()[0]).toBe(one);
    const kinds = (await t.call(null, 'get_episode_history', {episodeId: t.ep.id})).structuredContent.items.map(
      (i: any) => i.kind,
    );
    expect(kinds).toEqual(['restore', 'revert', 'adopt', 'generation']);
  } finally {
    await t.close();
  }
}, 60000);

test('a device publish built on an older live merges onto it and reads as published; /retain never lands; a new speech overlap keeps Compare', async () => {
  const t = await setup();
  try {
    await t.ready();
    const agent = t.issue(['read', 'propose']),
      device = crypto.randomUUID();
    const l0 = (await t.app.sync.ensureLive(t.ep.id))!;
    const publish = (requestKey: string, base: string, change: (p: Project) => Project, owner = true) => {
      const v = t.app.sync.versions.get(base),
        doc = openDocument(v.snapshot.document),
        next = commit(doc, change(currentProject(doc)), requestKey);
      return t.app.sync.publish(
        {episode: t.ep.id, device, requestKey, base, snapshot: {...v.snapshot, document: packDocument(next)}},
        owner,
      ) as any;
    };
    const gain = (clip: string, value: number) => (p: Project) => ({
      ...p,
      segments: p.segments.map(s => (s.id === clip ? {...s, gain: value} : s)),
    });
    await t.call(agent, 'propose_sync_edits', {
      episodeId: t.ep.id,
      requestKey: 'g1',
      label: 'Quieter 1',
      operations: [{kind: 'gain', clip: '1', gain: 0.5}],
    });
    const l1 = t.head()!;
    // The device worked on l0 (offline) and shares a change to line 3.
    const shared = publish('line-3', l0, gain('3', 0.3));
    expect(shared).toMatchObject({published: true, conflict: false});
    const merged = t.head()!;
    expect(merged).not.toBe(l1);
    expect(t.app.sync.versions.isAncestor(shared.version, merged)).toBe(true);
    expect(t.project(merged).segments.map(s => s.gain)).toEqual([0.5, 1, 0.3]);
    // The same request again, and /resolve after a lost reply, say published too (no Compare).
    expect(publish('line-3', l0, gain('3', 0.3))).toMatchObject({version: shared.version, published: true});
    expect(
      t.app.sync.versions.resolve({episode: t.ep.id, device, requestKey: 'line-3', kind: 'publish'}),
    ).toMatchObject({
      arrived: true,
      published: true,
    });
    expect((await t.call(null, 'get_episode_history', {episodeId: t.ep.id})).structuredContent.items[0]).toMatchObject({
      kind: 'merge',
      version: merged,
    });
    // /retain (transcription pins a recording) keeps a copy but never moves live.
    const retained = publish('pin', l0, gain('2', 0.2), false);
    expect(retained.published).toBe(false);
    expect(t.head()).toBe(merged);
    // Live moves line 2 earlier; the device (still on l0) moves line 1 later: each alone is fine, merged they
    // would put speech over speech, so the device's copy is kept for Compare and live is unchanged.
    const p = t.project(merged),
      [a, b] = [p.segments.find(s => s.id === '1')!, p.segments.find(s => s.id === '2')!],
      gap = b.start - a.end;
    expect(gap).toBeGreaterThan(0.3);
    await t.call(agent, 'propose_sync_edits', {
      episodeId: t.ep.id,
      requestKey: 'earlier-2',
      label: 'Line 2 earlier',
      operations: [
        {kind: 'timing', clip: '2', start: b.start - gap * 0.8, sourceStart: b.sourceStart, sourceEnd: b.sourceEnd},
      ],
    });
    const before = t.head();
    const late = publish('later-1', l0, q => ({
      ...q,
      segments: q.segments.map(s => (s.id === '1' ? {...s, start: s.start + gap * 0.5, end: s.end + gap * 0.5} : s)),
    }));
    expect(late).toMatchObject({published: false, conflict: true});
    expect(t.head()).toBe(before);
  } finally {
    await t.close();
  }
}, 60000);

test('a render says whether it is of the live episode', async () => {
  const t = await setup();
  try {
    await t.ready();
    const l0 = (await t.app.sync.ensureLive(t.ep.id))!;
    const agent = t.issue(['read', 'propose']);
    await t.call(agent, 'propose_sync_edits', {
      episodeId: t.ep.id,
      requestKey: 'g',
      label: 'Quieter',
      operations: [{kind: 'gain', clip: '2', gain: 0.5}],
    });
    const old = (await t.call(null, 'render_episode_mix', {versionId: l0, format: 'wav'})).structuredContent,
      live = (await t.call(null, 'render_episode_mix', {versionId: t.head(), format: 'wav'})).structuredContent;
    expect(old).toMatchObject({liveVersion: t.head(), isLive: false});
    expect(live).toMatchObject({liveVersion: t.head(), isLive: true});
    for (const r of [old, live])
      for (let i = 0; i < 200; i++) {
        const s = (await t.call(null, 'get_render', {renderId: r.renderId})).structuredContent.status;
        if (s !== 'queued' && s !== 'running') break;
        await Bun.sleep(50);
      }
  } finally {
    await t.close();
  }
}, 60000);

test('migration v15 is re-runnable after a rollback, changes no live version and deletes nothing', () => {
  const db = new Database(':memory:');
  try {
    expect(migrate(db)).toBe(15);
    const columns = (table: string) =>
      (db.query(`PRAGMA table_info(${table})`).all() as {name: string}[]).map(c => c.name);
    expect(columns('cloud_branch_state')).toEqual(
      expect.arrayContaining(['live_at', 'live_previous', 'live_kind', 'overwrote']),
    );
    expect(columns('take_adoptions')).toContain('revision');
    db.exec(`INSERT INTO cloud_heads VALUES ('e1','v1');
      INSERT INTO episode_audio_revisions VALUES ('e1', 7);
      INSERT INTO take_adoptions(episode,line,previous,adopted,created,revision) VALUES ('e1','1','a','b',1,NULL),('e1','2','c','d',2,3);`);
    const snapshot = () =>
      JSON.stringify({
        heads: db.query('SELECT * FROM cloud_heads').all(),
        adoptions: db.query('SELECT episode,line,previous,adopted,created FROM take_adoptions ORDER BY line').all(),
        state: db.query('SELECT COUNT(*) AS n FROM cloud_branch_state').get(),
      });
    const before = snapshot();
    // rollback.py --schema 14 (the 0.18 image ignores the new columns), then this build again.
    db.exec('PRAGMA user_version=14');
    expect(schemaVersion(db)).toBe(14);
    expect(migrate(db)).toBe(15);
    expect(snapshot()).toBe(before);
    // Older adoptions get the episode's revision; ones that have a revision keep it.
    expect(db.query('SELECT line,revision FROM take_adoptions ORDER BY line').all()).toEqual([
      {line: '1', revision: 7},
      {line: '2', revision: 3},
    ]);
    expect(migrate(db)).toBe(15);
  } finally {
    db.close();
  }
});
