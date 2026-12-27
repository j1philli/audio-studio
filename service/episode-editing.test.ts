/** W11: delete_episode (own episodes, busy refusal, reservations released, tombstone) and add_review_note. */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {encodePcm16} from './splice';
import type {AgentPrincipal} from './agent-tokens';

const owner = 'editing-owner-test-token-0123456789abcdef';
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
        required: ['text', 'voice_id'],
        additionalProperties: false,
      },
    },
  ],
  call: async () => {
    throw new Error('Fish is never called in this test.');
  },
};
function setup() {
  const dir = mkdtempSync(`${tmpdir()}/studio-editing-`),
    app = createService({dir, token: owner, fish: fish as any, providerKeys: {}});
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const show = app.production.saveShow({
      name: 'MTG Lore',
      cast: [{name: 'Maya', voiceId: 'maya', personality: 'Warm'}],
    }),
    other = app.production.saveShow({name: 'Other', cast: [{name: 'Eli', voiceId: 'eli', personality: 'Dry'}]});
  const agent = (label: string, scopes: string[], resources: unknown = null) =>
    app.agentTokens.verify(app.agentTokens.issue({label, scopes, days: 1, resources}).token)!;
  const call = (p: AgentPrincipal | null, name: string, args: Record<string, unknown>) =>
    app.registry.call(name, args, {owner: p === null, principal: p, requestId: 'editing'}) as Promise<any>;
  const http = (path: string, body?: unknown) =>
    app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
  return {
    app,
    show,
    other,
    agent,
    call,
    http,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
const prepare = (t: ReturnType<typeof setup>, p: AgentPrincipal | null, key: string, showId = t.show.id) =>
  t.call(p, 'prepare_episode', {requestKey: key, showId, title: 'ZZ test ' + key, script: 'Maya: One.\nMaya: Two.'});

test('agents delete only episodes their own connection created; running work is refused; reservations are released; a tombstone keeps history', async () => {
  const t = setup();
  try {
    const mine = t.agent('Podbot', ['read', 'propose', 'generate']),
      someone = t.agent('Other bot', ['read', 'propose', 'generate']),
      proposer = t.agent('Proposer', ['read', 'propose']);
    const created = (await prepare(t, mine, 'a')).structuredContent,
      byOwner = (await prepare(t, null, 'b')).structuredContent;
    // The generate scope is required, and only the creating connection may delete.
    expect((await t.call(proposer, 'delete_episode', {episodeId: created.id})).structuredContent.code).toBe(
      'forbidden',
    );
    expect((await t.call(someone, 'delete_episode', {episodeId: created.id})).structuredContent.code).toBe(
      'not_creator',
    );
    expect((await t.call(mine, 'delete_episode', {episodeId: byOwner.id})).structuredContent.code).toBe('not_creator');
    // Generation reserves every line; nothing has been submitted yet.
    await t.call(mine, 'generate_episode', {episodeId: created.id, revision: 1});
    const lines = t.app.production.episode(created.id).lines.map(l => l.jobId);
    expect(t.app.store.fishUsage().reserved).toBeGreaterThan(0);
    // A running line refuses the delete and names it.
    t.app.store.update(lines[0], 'waiting', {task_id: 'fish-task'});
    const busy = await t.call(mine, 'delete_episode', {episodeId: created.id});
    expect([busy.structuredContent.code, busy.structuredContent.jobs]).toEqual(['episode_busy', [lines[0]]]);
    expect(busy.structuredContent.error).toContain('wait');
    // So does an uncertain (reserved, needs_review) submission.
    t.app.store.update(lines[0], 'needs_review');
    expect((await t.call(mine, 'delete_episode', {episodeId: created.id})).structuredContent.code).toBe('episode_busy');
    t.app.store.update(lines[0], 'held');
    expect(
      (await t.call(mine, 'delete_episode', {episodeId: created.id, expectedRevision: 2})).structuredContent.code,
    ).toBe('conflict');
    const deleted = await t.call(mine, 'delete_episode', {episodeId: created.id, expectedRevision: 1});
    expect(deleted.isError).toBeFalsy();
    expect(deleted.structuredContent).toMatchObject({episodeId: created.id, deleted: true, replayed: false});
    expect(deleted.structuredContent.released.sort()).toEqual([...lines].sort());
    // Released: never-submitted lines are cancelled at no charge, so nothing stays reserved.
    for (const job of lines)
      expect([t.app.store.job(job).status, t.app.store.job(job).charged]).toEqual(['cancelled', 0]);
    expect(t.app.store.fishUsage().reserved).toBe(0);
    // Hidden and frozen, but every record is retained for audit.
    const listed = (await t.call(mine, 'list_episodes', {})).structuredContent.items.map((e: any) => e.id);
    expect(listed).not.toContain(created.id);
    expect(listed).toContain(byOwner.id);
    expect((await t.call(mine, 'get_episode', {episodeId: created.id})).structuredContent.code).toBe('episode_deleted');
    expect((await t.call(mine, 'generate_episode', {episodeId: created.id, revision: 1})).structuredContent.code).toBe(
      'episode_deleted',
    );
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_takes WHERE episode=?').get(created.id)).toEqual({
      n: 2,
    });
    expect(
      t.app.store.db
        .query("SELECT kind,data FROM agent_activity WHERE episode=? AND kind='episode_deleted'")
        .all(created.id),
    ).toEqual([{kind: 'episode_deleted', data: JSON.stringify({by: 'Podbot', actor: mine.id, released: 2})}]);
    expect((await t.call(mine, 'delete_episode', {episodeId: created.id})).structuredContent.replayed).toBe(true);
    // Its activity log stays readable for audit.
    const activity = (await t.call(mine, 'get_agent_activity', {episodeId: created.id})).structuredContent;
    expect(activity.events.map((e: any) => e.kind)).toContain('episode_deleted');
    // The owner deletes any episode from the app, and can audit tombstones.
    const response = await t.http(`/v1/episodes/${byOwner.id}/delete`, {});
    expect(response.status).toBe(200);
    const library = (await (await t.http('/v1/library')).json()) as {episodes: {id: string}[]};
    expect(library.episodes.map(e => e.id)).toEqual([]);
    const audit = (await (await t.http('/v1/episodes/deleted')).json()) as {items: any[]};
    expect(audit.items.map(i => [i.id, i.deletedBy])).toEqual([
      [byOwner.id, 'Owner'],
      [created.id, 'Podbot'],
    ]);
  } finally {
    await t.close();
  }
});

test('provider tasks still queued for an episode refuse its deletion', async () => {
  const t = setup();
  try {
    const mine = t.agent('Podbot', ['read', 'propose', 'generate']),
      created = (await prepare(t, mine, 'c')).structuredContent;
    t.app.store.db
      .query(
        "INSERT INTO provider_tasks(id,provider,request_key,payload,digest,status,reserved,created,updated) VALUES(?,?,?,?,?,'queued',0,0,0)",
      )
      .run(
        crypto.randomUUID(),
        'openai',
        'k',
        JSON.stringify({operation: 'assistant', source: {episode: created.id, revision: 1, clips: []}}),
        'd',
      );
    const refused = await t.call(mine, 'delete_episode', {episodeId: created.id});
    expect(refused.structuredContent.code).toBe('episode_busy');
    expect(refused.structuredContent.error).toContain('cancel_provider_task');
  } finally {
    await t.close();
  }
});

test('agent review notes: propose scope, labelled with the connection, resource-scoped, replay-safe, shown to the owner', async () => {
  const t = setup();
  try {
    const writer = t.agent('Podbot', ['read', 'propose']),
      reader = t.agent('Reader', ['read']),
      scoped = t.agent('Scoped', ['read', 'propose'], {shows: [t.other.id]});
    const episode = (await prepare(t, null, 'notes')).structuredContent,
      note = {episodeId: episode.id, at: 12.5, end: 14, kind: 'fix', comment: 'Name stress: Bell-er-in.', lineId: '2'};
    expect((await t.call(reader, 'add_review_note', note)).structuredContent.code).toBe('forbidden');
    expect((await t.call(scoped, 'add_review_note', note)).structuredContent.code).toBe('out_of_scope');
    expect((await t.call(writer, 'add_review_note', note)).structuredContent.code).toBe('not_ready');
    await t.app.production.generate(episode.id, episode.revision);
    for (const line of t.app.production.episode(episode.id).lines) {
      await Bun.write(
        t.app.store.dir + '/' + line.jobId + '.wav',
        encodePcm16({rate: 24000, channels: 1, samples: new Int16Array(24000 * 10)}),
      );
      t.app.store.update(line.jobId!, 'succeeded', {result: {project: {duration: 10, peaks: [0.1]}}});
    }
    const added = await t.call(writer, 'add_review_note', {...note, requestKey: 'n1'});
    expect(added.isError).toBeFalsy();
    expect(added.structuredContent).toMatchObject({
      episodeId: episode.id,
      versionId: null,
      at: 12.5,
      end: 14,
      kind: 'fix',
      lineId: '2',
      from: {connectionId: writer.id, label: 'Podbot'},
      replayed: false,
    });
    const replay = await t.call(writer, 'add_review_note', {...note, requestKey: 'n1'});
    expect([replay.structuredContent.id, replay.structuredContent.replayed]).toEqual([
      added.structuredContent.id,
      true,
    ]);
    expect(
      (await t.call(writer, 'add_review_note', {...note, comment: 'Other', requestKey: 'n1'})).structuredContent.code,
    ).toBe('request_key_reused');
    expect((await t.call(writer, 'add_review_note', {...note, lineId: '9'})).structuredContent.code).toBe(
      'unknown_line',
    );
    expect((await t.call(writer, 'add_review_note', {at: 1, kind: 'note', comment: 'x'})).structuredContent.code).toBe(
      'invalid_target',
    );
    expect((await t.call(writer, 'add_review_note', {...note, at: 20})).structuredContent.code).toBe('invalid_range');
    // A cloud version target resolves to its episode.
    const version = 'a'.repeat(64);
    t.app.store.db
      .query('INSERT INTO cloud_versions VALUES(?,?,?,NULL,?,?,?,?)')
      .run(version, episode.id, 'device', '[]', '{}', Date.now(), 'fixture');
    const onVersion = await t.call(writer, 'add_review_note', {
      versionId: version,
      at: 3,
      kind: 'keep',
      comment: 'Lovely.',
    });
    expect([onVersion.structuredContent.episodeId, onVersion.structuredContent.versionId]).toEqual([
      episode.id,
      version,
    ]);
    expect(
      (await t.call(scoped, 'add_review_note', {versionId: version, at: 3, kind: 'keep', comment: 'x'}))
        .structuredContent.code,
    ).toBe('out_of_scope');
    // The app's Review section reads them, labelled; dismissing only hides one.
    const listed = (await (await t.http(`/v1/episodes/${episode.id}/agent-notes`)).json()) as {items: any[]};
    expect(listed.items.map(n => [n.kind, n.from.label, n.comment])).toEqual([
      ['fix', 'Podbot', 'Name stress: Bell-er-in.'],
      ['keep', 'Podbot', 'Lovely.'],
    ]);
    expect(
      (await t.http(`/v1/episodes/${episode.id}/agent-notes/${added.structuredContent.id}/dismiss`, {})).status,
    ).toBe(200);
    const after = (await (await t.http(`/v1/episodes/${episode.id}/agent-notes`)).json()) as {items: any[]};
    expect(after.items.map(n => n.kind)).toEqual(['keep']);
    expect(
      t.app.store.db
        .query("SELECT COUNT(*) AS n FROM agent_activity WHERE episode=? AND kind='review_note_added'")
        .get(episode.id),
    ).toEqual({n: 2});
  } finally {
    await t.close();
  }
});

test('the owner deletes a show with its episodes; generating work refuses it; the show stays deleted', async () => {
  const t = setup();
  try {
    const first = (await prepare(t, null, 'show-a')).structuredContent,
      second = (await prepare(t, null, 'show-b')).structuredContent,
      elsewhere = (await prepare(t, null, 'show-c', t.other.id)).structuredContent;
    await t.call(null, 'generate_episode', {episodeId: first.id, revision: 1});
    const lines = t.app.production.episode(first.id).lines.map(l => l.jobId);
    // A line in flight refuses the whole delete, naming the episode; nothing is deleted.
    t.app.store.update(lines[0], 'waiting', {task_id: 'fish-task'});
    const busy = await t.http(`/v1/shows/${t.show.id}/delete`, {});
    expect(busy.status).toBe(409);
    const refusal = (await busy.json()) as {code: string; error: string};
    expect(refusal.code).toBe('show_busy');
    expect(refusal.error).toContain('ZZ test show-a');
    expect(t.app.production.tombstone(second.id)).toBeNull();
    expect(t.app.production.shows().map(s => s.id)).toContain(t.show.id);
    // Settled, the delete tombstones every episode in the show and releases unsubmitted reservations.
    t.app.store.update(lines[0], 'held');
    const response = await t.http(`/v1/shows/${t.show.id}/delete`, {});
    expect(response.status).toBe(200);
    const deleted = (await response.json()) as any;
    expect([deleted.deleted, deleted.replayed, [...deleted.episodes].sort()]).toEqual([
      true,
      false,
      [first.id, second.id].sort(),
    ]);
    expect(t.app.store.fishUsage().reserved).toBe(0);
    const library = (await (await t.http('/v1/library')).json()) as {shows: {id: string}[]; episodes: {id: string}[]};
    expect(library.shows.map(s => s.id)).toEqual([t.other.id]);
    expect(library.episodes.map(e => e.id)).toEqual([elsewhere.id]);
    const again = (await (await t.http(`/v1/shows/${t.show.id}/delete`, {})).json()) as any;
    expect([again.replayed, again.deletedAt]).toEqual([true, deleted.deletedAt]);
    // A deleted show takes no new episodes or cast saves, from agents or the owner.
    expect((await prepare(t, null, 'show-d')).structuredContent.code).toBe('show_deleted');
    expect(() =>
      t.app.production.saveShow({id: t.show.id, expectedRevision: t.show.revision, name: 'Back', cast: t.show.cast}),
    ).toThrow('This show was deleted');
    expect((await t.call(null, 'list_shows', {})).structuredContent.items.map((s: any) => s.id)).toEqual([t.other.id]);
  } finally {
    await t.close();
  }
});
