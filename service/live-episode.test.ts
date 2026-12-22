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
import {device} from './autosync-fixture';
import {SyncApi} from './sync-api';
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
    const l0 = (await t.app.sync.ensureLive(t.ep.id, true))!;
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
    // The reply says where live ended up.
    expect(shared.head).toBe(merged);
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
    // History lists the merge once (not the device copy it carried) and never the pinned source archive.
    const listed = (await t.call(null, 'get_episode_history', {episodeId: t.ep.id})).structuredContent;
    expect(listed.items.map((i: any) => i.version)).not.toContain(shared.version);
    expect(listed.aside.map((i: any) => i.version)).not.toContain(retained.version);
    // Another device sends the very change live already has: nothing to change, but it is in live (no Compare).
    const twin = publish('line-3-again', l0, gain('3', 0.3));
    expect(twin).toMatchObject({published: true, conflict: false});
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
    // An agent's operations built on that older version would do the same: refused, live unchanged.
    const stale = await t.call(agent, 'propose_sync_edits', {
      episodeId: t.ep.id,
      baseVersion: l0,
      requestKey: 'later-1-agent',
      label: 'Line 1 later',
      operations: [
        {kind: 'timing', clip: '1', start: a.start + gap * 0.5, sourceStart: a.sourceStart, sourceEnd: a.sourceEnd},
      ],
    });
    expect(stale.structuredContent.code).toBe('overlap_on_live');
    expect(t.head()).toBe(before);
  } finally {
    await t.close();
  }
}, 60000);

test('a render says whether it is of the live episode', async () => {
  const t = await setup();
  try {
    await t.ready();
    const l0 = (await t.app.sync.ensureLive(t.ep.id, true))!;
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
    expect(migrate(db)).toBe(18);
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
    expect(migrate(db)).toBe(18);
    expect(snapshot()).toBe(before);
    // Older adoptions get the episode's revision; ones that have a revision keep it.
    expect(db.query('SELECT line,revision FROM take_adoptions ORDER BY line').all()).toEqual([
      {line: '1', revision: 7},
      {line: '2', revision: 3},
    ]);
    expect(migrate(db)).toBe(18);
  } finally {
    db.close();
  }
});

test('restore and choose replay their first reply; choose leaves a receipt /resolve finds', async () => {
  const t = await setup();
  try {
    await t.ready();
    const agent = t.issue(['read', 'propose']),
      device = crypto.randomUUID();
    const l0 = (await t.app.sync.ensureLive(t.ep.id, true))!;
    await t.call(agent, 'propose_sync_edits', {
      episodeId: t.ep.id,
      requestKey: 'g',
      label: 'Quieter 2',
      operations: [{kind: 'gain', clip: '2', gain: 0.5}],
    });
    const l1 = t.head()!;
    // An agent restores l0 (mode left to its default) and the reply is lost: the same request answers the same.
    const args = {episodeId: t.ep.id, requestKey: 'back', version: l0, expectedLiveVersion: l1};
    const first = (await t.call(agent, 'restore_episode_version', args)).structuredContent;
    expect(first).toMatchObject({changed: true});
    const again = (await t.call(agent, 'restore_episode_version', args)).structuredContent;
    expect(again).toMatchObject({changed: true, liveVersion: first.liveVersion});
    const restored = (await t.call(null, 'get_episode_history', {episodeId: t.ep.id})).structuredContent.items[0];
    expect(restored).toMatchObject({kind: 'restore', author: {kind: 'agent', name: 'Pod Bot'}});
    // A device copy not in live, chosen in Compare: it becomes part of live; a retry and /resolve find it.
    const head = t.head()!,
      v = t.app.sync.versions.get(l1),
      doc = openDocument(v.snapshot.document),
      quiet = commit(
        doc,
        {...currentProject(doc), segments: currentProject(doc).segments.map(c => ({...c, gain: 0.25}))},
        'All quiet',
      );
    const copy = t.app.sync.publish(
      {
        episode: t.ep.id,
        device,
        requestKey: 'copy',
        base: l1,
        snapshot: {...v.snapshot, document: packDocument(quiet)},
      },
      false,
    ) as any;
    const choice = {episode: t.ep.id, device, requestKey: 'pick', wanted: copy.version, expectedHead: head};
    const chosen = t.app.sync.choose(choice) as any;
    expect(chosen).toMatchObject({published: true, head: t.head()});
    expect(t.app.sync.versions.isAncestor(copy.version, t.head()!)).toBe(true);
    expect(t.project(t.head()!).segments.map(c => c.gain)).toEqual([0.25, 0.25, 0.25]);
    expect(t.app.sync.choose(choice)).toMatchObject({version: chosen.version, published: true});
    expect(t.app.sync.versions.resolve({episode: t.ep.id, device, requestKey: 'pick', kind: 'choose'})).toMatchObject({
      arrived: true,
      published: true,
    });
    expect(() => t.app.sync.choose({...choice, wanted: l0})).toThrow('different decision');
    // A copy restored in merge mode brings its notes along with its timeline changes.
    const tip = t.head()!,
      noted = t.app.sync.publish(
        {
          episode: t.ep.id,
          device,
          requestKey: 'noted',
          base: l1,
          snapshot: {
            ...v.snapshot,
            review: {
              ...v.snapshot.review,
              markers: [
                {
                  id: '1',
                  entityId: 'note-1',
                  at: 1,
                  end: 1,
                  kind: 'fix',
                  comment: 'Breath here',
                  version: 1,
                  deleted: false,
                },
              ],
            },
          },
        },
        false,
      ) as any;
    const merged = (
      await t.call(agent, 'restore_episode_version', {
        episodeId: t.ep.id,
        requestKey: 'notes',
        version: noted.version,
        mode: 'merge',
        expectedLiveVersion: tip,
      })
    ).structuredContent;
    expect(merged).toMatchObject({changed: true});
    expect(t.app.sync.versions.get(t.head()!).snapshot.review.markers.map(m => m.comment)).toEqual(['Breath here']);
  } finally {
    await t.close();
  }
}, 60000);

test('live, its stamp and the takes commit together: a failed projection leaves live and the reply unrecorded', async () => {
  const t = await setup();
  try {
    await t.ready();
    const agent = t.issue(['read', 'propose', 'generate']),
      original = t.jobs();
    await t.app.sync.ensureLive(t.ep.id, true);
    const live = t.head()!,
      takes = t.app.production.takes,
      follow = takes.followLive.bind(takes);
    takes.followLive = () => {
      throw new Error('projection failed');
    };
    const edit = {
      episodeId: t.ep.id,
      requestKey: 'g',
      label: 'Quieter 2',
      operations: [{kind: 'gain', clip: '2', gain: 0.5}],
    };
    expect((await t.call(agent, 'propose_sync_edits', edit)).isError).toBe(true);
    expect(t.head()).toBe(live);
    takes.followLive = follow;
    // Nothing was recorded under the key: the retry lands.
    expect((await t.call(agent, 'propose_sync_edits', edit)).structuredContent).toMatchObject({state: 'applied'});
    // A take adopted in production alone (an installed app's /adopt before live existed) is not undone by an
    // unrelated live edit.
    const two = await t.retake(agent, '2', 'r2');
    takes.adopt(t.ep.id, {lineId: '2', takeId: two});
    await t.call(agent, 'propose_sync_edits', {
      episodeId: t.ep.id,
      requestKey: 'g3',
      label: 'Quieter 3',
      operations: [{kind: 'gain', clip: '3', gain: 0.5}],
    });
    expect(t.jobs()).toEqual([original[0], two, original[2]]);
  } finally {
    await t.close();
  }
}, 60000);

test('the owner’s app adoption lands on live; adoption with no live version keeps the batch contract', async () => {
  const t = await setup();
  try {
    await t.ready();
    const agent = t.issue(['read', 'propose', 'generate']),
      original = t.jobs();
    const one = await t.retake(agent, '1', 'r1');
    // No live version (as for an episode that is not ready): a stale guard refuses the whole batch.
    const ensure = t.app.sync.ensureLive.bind(t.app.sync);
    t.app.sync.ensureLive = async () => null;
    const refused = await t.call(agent, 'adopt_line_take', {
      episodeId: t.ep.id,
      requestKey: 'headless',
      adoptions: [
        {lineId: '1', takeId: one},
        {lineId: '2', takeId: original[1], expectedTakeId: one},
      ],
    });
    expect(refused.structuredContent.code).toBe('take_changed');
    expect(t.jobs()).toEqual(original);
    const batch = {episodeId: t.ep.id, requestKey: 'headless-2', adoptions: [{lineId: '1', takeId: one}]};
    expect((await t.call(agent, 'adopt_line_take', batch)).structuredContent).toMatchObject({changed: ['1']});
    t.app.production.takes.adopt(t.ep.id, {lineId: '1', takeId: original[0]});
    // The lost reply's retry answers the same and does not adopt again.
    expect((await t.call(agent, 'adopt_line_take', batch)).structuredContent).toMatchObject({changed: ['1']});
    expect(t.jobs()[0]).toBe(original[0]);
    t.app.sync.ensureLive = ensure;
    // With live: the app's /adopt lands on live, so the next live edit keeps it.
    await t.app.sync.ensureLive(t.ep.id, true);
    const res = await t.app.fetch(
      new Request(`http://studio.test/v1/episodes/${t.ep.id}/adopt`, {
        method: 'POST',
        headers: {Authorization: 'Bearer live-owner', 'Content-Type': 'application/json'},
        body: JSON.stringify({
          lineId: '1',
          takeId: one,
          expectedAudioRevision: t.app.production.takes.revision(t.ep.id),
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(t.playing(t.head()!, '1')).toBe(`app:/data/${one}.wav`);
    expect(t.jobs()[0]).toBe(one);
  } finally {
    await t.close();
  }
}, 60000);

test('a connection with auto-apply off may not prepare (seed) live; a legacy request key is bound to its edit', async () => {
  const t = await setup();
  try {
    await t.ready();
    const off = t.app.agentTokens.verify(
      t.app.agentTokens.issue({label: 'Quiet Bot', scopes: ['read', 'propose'], days: 1, autoApply: false}).token,
    )!;
    const prepared = await t.call(off, 'prepare_sync_episode', {episodeId: t.ep.id});
    expect(prepared.structuredContent.code).toBe('connection_not_live_writer');
    expect(t.head()).toBeNull();
    // A request from before DEV-44: a version saved under the key, no stored reply.
    const agent = t.issue(['read', 'propose']),
      live = (await t.app.sync.ensureLive(t.ep.id, true))!,
      v = t.app.sync.versions.get(live),
      doc = openDocument(v.snapshot.document),
      next = commit(doc, {...currentProject(doc), master: {gainDb: -3}}, 'Master −3');
    t.app.sync.versions.publish(
      {
        episode: t.ep.id,
        device: agent.id,
        requestKey: 'old',
        base: live,
        label: 'Master −3',
        snapshot: {...v.snapshot, document: packDocument(next)},
      },
      false,
    );
    const op = {episodeId: t.ep.id, requestKey: 'old', operations: [{kind: 'gain', clip: '1', gain: 0.5}]};
    expect((await t.call(agent, 'propose_sync_edits', {...op, label: 'Something else'})).structuredContent.code).toBe(
      'request_key_reused',
    );
    const same = (await t.call(agent, 'propose_sync_edits', {...op, label: 'Master −3'})).structuredContent;
    expect(same.message).toContain('new requestKey');
  } finally {
    await t.close();
  }
}, 60000);

test('rollback rehearsal: writes by the 0.18 build (schema 14) are stamped legacy at startup and change no take', async () => {
  const t = await setup();
  try {
    await t.ready();
    const agent = t.issue(['read', 'propose', 'generate']);
    const live = (await t.app.sync.ensureLive(t.ep.id, true))!,
      one = await t.retake(agent, '1', 'r1'),
      before = t.jobs();
    // The old build publishes on live and adopts in production without stamping or projecting.
    const v = t.app.sync.versions.get(live),
      doc = openDocument(v.snapshot.document),
      next = commit(doc, {...currentProject(doc), master: {gainDb: -2}}, 'Old build edit');
    const old = t.app.sync.versions.publish(
      {
        episode: t.ep.id,
        device: crypto.randomUUID(),
        requestKey: 'old-build',
        base: live,
        snapshot: {...v.snapshot, document: packDocument(next)},
      },
      true,
    );
    expect(t.head()).toBe(old.version);
    t.app.production.takes.adopt(t.ep.id, {lineId: '1', takeId: one});
    // This build starts again.
    const restarted = new SyncApi(t.app.store, t.app.production, t.app.agents);
    const row = t.app.store.db
      .query('SELECT live_kind FROM cloud_branch_state WHERE version=?')
      .get(old.version) as any;
    expect(row.live_kind).toBe('legacy');
    expect(t.jobs()).toEqual([one, before[1], before[2]]);
    expect(restarted.liveHistory(t.ep.id).items[0]).toMatchObject({version: old.version, kind: 'legacy', isLive: true});
  } finally {
    await t.close();
  }
}, 60000);

test('a returning Mac takes the MCP retake linked to an addressed note without preparing another generation', async () => {
  const t = await setup(),
    requests: string[] = [],
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: req => {
        requests.push(new URL(req.url).pathname);
        return t.app.fetch(req);
      },
    });
  try {
    await t.ready();
    const episodeId = t.ep.id,
      source = 'episode:' + episodeId,
      endpoint = server.url.origin,
      agent = t.issue(['read', 'propose', 'generate']);
    await t.app.sync.prepare(episodeId, true);
    const media = t.app.sync.versions.get(t.head()!).snapshot.media,
      mac = device(t.app.sync.audio.status(media[0].hash)),
      audio = new Uint8Array(await Bun.file('studio/assets/trial.wav').arrayBuffer());
    for (const m of media) mac.files.set(m.src, audio);
    const call = (name: string, ...args: unknown[]) => mac.call(name, [source, endpoint, 'live-owner', ...args]),
      queue = async () => (await mac.call('reviewQueue', [source, 0, 0, ''])).items[0];
    expect(await mac.call('openProduction', [endpoint, 'live-owner', episodeId, '', 0, 1])).toMatchObject({ok: true});
    expect(await call('autoSync', false, false)).toMatchObject({action: 'none'});
    const revision = (await mac.project()).revision;
    await mac.call('captureNote', [source, revision, 1, 1, 1, 'fix', false, false, '', '']);
    expect(await call('deliverNotes', 'mac')).toMatchObject({ok: true});
    const entityId = (await t.call(agent, 'list_review_notes', {episodeId})).structuredContent.notes[0].entityId;
    const takeId = await t.retake(agent, '1', 'retake'),
      adoption = await t.call(agent, 'adopt_line_take', {episodeId, lineId: '1', takeId, requestKey: 'adopt'});
    expect(adoption.isError).not.toBe(true);
    const versionId = adoption.structuredContent.liveVersion;
    const addressed = await t.call(agent, 'address_review_note', {
      episodeId,
      entityIds: [entityId],
      summary: 'New take',
      links: [
        {kind: 'take', takeId},
        {kind: 'edit', versionId},
      ],
      requestKey: 'address',
    });
    expect(addressed.isError).not.toBe(true);

    // On reopen, the independent notes pull can finish before the first (non-probe) auto sync.
    expect(await call('pullNotes', Date.now())).toMatchObject({ok: true});
    expect(await queue()).toMatchObject({state: 'addressed', takeMissing: true});
    requests.length = 0;
    expect(await call('autoSync', false, false)).toMatchObject({ok: true, action: 'updated'});
    expect(await queue()).toMatchObject({state: 'addressed', takeMissing: false, clipId: '1'});
    expect((await mac.project()).segments[0].assetId).toBe('1@' + takeId);
    expect(requests.filter(path => path.endsWith('/prepare'))).toEqual([]);
    expect(requests.filter(path => path.endsWith('/history'))).toHaveLength(1);
  } finally {
    server.stop(true);
    await t.close();
  }
}, 30000);
