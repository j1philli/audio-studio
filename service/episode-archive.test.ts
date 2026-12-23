/**
 * DEV-43: archived episodes. Archive is organizational: nothing is deleted, the episode stays readable,
 * new paid or provider work is refused for everyone (checked early and inside the enqueue transaction),
 * agents may not change it, and the owner's own edits (device sync) stay allowed. Fish is never called.
 */
import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {migrate, schemaVersion} from './migrations';
import {EpisodeArchives} from './episode-archive';
import type {AgentPrincipal} from './agent-tokens';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';

const owner = 'archive-owner-test-token-0123456789abcdef';
function setup() {
  const hooks: {duringTools?: () => void} = {};
  const fish = {
    tools: async () => {
      hooks.duringTools?.();
      return [
        {
          name: 'text_to_speech',
          inputSchema: {
            type: 'object',
            properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
            required: ['text', 'voice_id'],
            additionalProperties: false,
          },
        },
      ];
    },
    call: async () => {
      throw new Error('Fish is never called in this test.');
    },
  };
  const dir = mkdtempSync(`${tmpdir()}/studio-archive-`),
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
    app.registry.call(name, args, {owner: p === null, principal: p, requestId: 'archive'}) as Promise<any>;
  const http = async (path: string, body?: unknown) => {
    const r = await app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
    return {status: r.status, body: (await r.json()) as any};
  };
  const prepare = async (key: string, showId = show.id) =>
    (
      await call(null, 'prepare_episode', {
        requestKey: key,
        showId,
        title: 'Ep ' + key,
        script: 'Maya: One.\nMaya: Two.',
      })
    ).structuredContent.id as string;
  const jobs = (episode: string) => app.production.episode(episode).lines.map(l => l.jobId);
  return {
    app,
    show,
    other,
    hooks,
    agent,
    call,
    http,
    prepare,
    jobs,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('archive and unarchive: idempotent, logged, listed with flags, readable, never a tombstone', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a'),
      b = await t.prepare('b');
    // The owner archives from the app or the web console.
    const first = await t.http(`/v1/episodes/${a}/archive`, {});
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      episodeId: a,
      archived: true,
      archivedBy: 'Owner',
      changed: true,
      heldCredits: 0,
    });
    const again = await t.http(`/v1/episodes/${a}/archive`, {});
    expect(again.body).toMatchObject({archived: true, archivedAt: first.body.archivedAt, changed: false});
    expect((await t.http(`/v1/episodes/${a}/archive`, {extra: 1})).status).toBe(400);
    // Not a delete: no tombstone, still in the library (marked), still readable.
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_tombstones').get()).toEqual({n: 0});
    const library = (await t.http('/v1/library')).body;
    expect(library.archiving).toBe(true);
    expect(library.episodes.map((e: any) => [e.id, e.archived, e.archivedBy])).toEqual([
      [b, false, null],
      [a, true, 'Owner'],
    ]);
    const read = (await t.call(null, 'get_episode', {episodeId: a})).structuredContent;
    expect([read.archived, read.archivedAt, read.archivedBy]).toEqual([true, first.body.archivedAt, 'Owner']);
    expect((await t.http(`/v1/episodes/${a}`)).body.archived).toBe(true);
    // list_episodes includes archived episodes by default (each marked); exclude and only filter them.
    const ids = async (archived?: string) =>
      (await t.call(null, 'list_episodes', archived ? {archived} : {})).structuredContent.items.map((e: any) => [
        e.id,
        e.archived,
      ]);
    expect(await ids()).toEqual([
      [b, false],
      [a, true],
    ]);
    expect(await ids('exclude')).toEqual([[b, false]]);
    expect(await ids('only')).toEqual([[a, true]]);
    // Unarchive is idempotent too, and both changes are in the activity log and events.
    expect((await t.http(`/v1/episodes/${a}/unarchive`, {})).body).toMatchObject({archived: false, changed: true});
    expect((await t.http(`/v1/episodes/${a}/unarchive`, {})).body).toMatchObject({archived: false, changed: false});
    expect(
      (t.app.store.db.query('SELECT kind FROM agent_activity WHERE episode=? ORDER BY sequence').all(a) as any[]).map(
        r => r.kind,
      ),
    ).toEqual(['episode_archived', 'episode_unarchived']);
    expect(
      (
        t.app.store.db
          .query("SELECT action FROM events WHERE job=? AND action LIKE 'episode_%archived'")
          .all(a) as any[]
      ).length,
    ).toBe(2);
    // Deleting an archived episode works (tombstone wins); a deleted one can't be archived or unarchived.
    await t.http(`/v1/episodes/${b}/archive`, {});
    expect((await t.http(`/v1/episodes/${b}/delete`, {})).status).toBe(200);
    expect((await t.http(`/v1/episodes/${b}/unarchive`, {})).body.code).toBe('episode_deleted');
    expect((await t.http(`/v1/episodes/${b}/archive`, {})).body.code).toBe('episode_deleted');
    expect((await ids()).map(([id]: [string]) => id)).toEqual([a]);
    expect((await t.http(`/v1/episodes/${crypto.randomUUID()}/archive`, {})).status).toBe(404);
  } finally {
    await t.close();
  }
});

test('agents: propose scope, SEC-7 scope, labelled; may unarchive only what an agent archived', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a'),
      elsewhere = await t.prepare('x', t.other.id);
    const bot = t.agent('Pod Bot', ['read', 'propose']),
      reader = t.agent('Reader', ['read']),
      scoped = t.agent('Scoped', ['read', 'propose'], {shows: [t.show.id]});
    expect((await t.call(reader, 'archive_episode', {episodeId: a})).structuredContent.code).toBe('forbidden');
    expect((await t.call(scoped, 'archive_episode', {episodeId: elsewhere})).structuredContent.code).toBe(
      'out_of_scope',
    );
    const archived = (await t.call(bot, 'archive_episode', {episodeId: a})).structuredContent;
    expect(archived).toMatchObject({episodeId: a, archived: true, archivedBy: 'Pod Bot', changed: true});
    expect(
      t.app.store.db.query("SELECT data FROM agent_activity WHERE episode=? AND kind='episode_archived'").get(a),
    ).toEqual({data: JSON.stringify({by: 'Pod Bot', actor: bot.id})});
    // An agent-archived episode can be unarchived by an agent (another one too).
    expect((await t.call(scoped, 'unarchive_episode', {episodeId: a})).structuredContent).toMatchObject({
      archived: false,
      changed: true,
    });
    // One the owner archived can't: the refusal points at the owner.
    await t.http(`/v1/episodes/${a}/archive`, {});
    const refused = (await t.call(bot, 'unarchive_episode', {episodeId: a})).structuredContent;
    expect(refused.code).toBe('owner_archived');
    expect(refused.error).toContain('Ask the owner');
    expect(t.app.production.archives.state(a)?.actor).toBe('owner');
    // Archiving again as an agent is idempotent and keeps the owner as the archiver.
    expect((await t.call(bot, 'archive_episode', {episodeId: a})).structuredContent).toMatchObject({
      changed: false,
      archivedBy: 'Owner',
    });
  } finally {
    await t.close();
  }
});

test('archiving waits for running and held lines; lines awaiting review may be archived and their hold is reported', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    await t.call(null, 'generate_episode', {episodeId: a, revision: 1});
    const [one, two] = t.jobs(a),
      reserved = t.app.store.fishUsage().reserved;
    expect(reserved).toBeGreaterThan(0);
    const archive = () => t.http(`/v1/episodes/${a}/archive`, {});
    t.app.store.update(two, 'succeeded');
    t.app.store.settleFish(two, 10);
    // Queued (and every running state) refuses: wait for it.
    for (const status of ['queued', 'submitting', 'waiting', 'downloading']) {
      t.app.store.update(one, status);
      const busy = await archive();
      expect([status, busy.status, busy.body.code, busy.body.jobs]).toEqual([status, 409, 'episode_busy', [one]]);
    }
    // Held lines refuse too: archiving would freeze their exits (resume is refused while archived).
    t.app.store.update(one, 'held');
    const held = await archive();
    expect([held.status, held.body.code, held.body.jobs]).toEqual([409, 'episode_held', [one]]);
    expect(held.body.error).toContain('Resume the episode');
    // Awaiting review: allowed, nothing is cancelled or released, and the hold is reported.
    t.app.store.update(one, 'needs_review');
    const before = t.app.store.fishUsage().reserved;
    const ok = await archive();
    expect(ok.status).toBe(200);
    expect(ok.body.heldCredits).toBe(t.app.store.job(one).reserved);
    expect(t.app.store.job(one).status).toBe('needs_review');
    expect(t.app.store.fishUsage().reserved).toBe(before);
    const listed = (await t.call(null, 'list_episodes', {archived: 'only'})).structuredContent.items[0];
    expect(listed.heldCredits).toBe(t.app.store.job(one).reserved);
    expect((await t.call(null, 'list_episodes', {archived: 'exclude'})).structuredContent.items).toEqual([]);
  } finally {
    await t.close();
  }
});

test('paid and provider work is refused on an archived episode, for the owner too, with the unarchive step named', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    await t.http(`/v1/episodes/${a}/archive`, {});
    const jobsBefore = t.app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get();
    // Owner HTTP generate: refused before anything is written.
    const generate = await t.http(`/v1/episodes/${a}/generate`, {revision: 1});
    expect([generate.status, generate.body.code]).toEqual([409, 'episode_archived']);
    expect(generate.body.error).toContain('Unarchive it first');
    expect(generate.body.error).toContain('Nothing was changed');
    // Owner MCP too.
    expect((await t.call(null, 'generate_episode', {episodeId: a, revision: 1})).structuredContent.code).toBe(
      'episode_archived',
    );
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get()).toEqual(jobsBefore);
    expect(t.app.store.fishUsage().reserved).toBe(0);
    // A quote still works (read-only pricing) and says the episode is archived.
    const quote = (await t.call(null, 'quote_episode', {episodeId: a})).structuredContent;
    expect(quote.code).toBeUndefined();
    expect([quote.archived, typeof quote.archivedNote]).toEqual([true, 'string']);
    // Retake and resume on a generated, then archived episode.
    await t.http(`/v1/episodes/${a}/unarchive`, {});
    await t.call(null, 'generate_episode', {episodeId: a, revision: 1});
    const [one, two] = t.jobs(a);
    t.app.store.update(one, 'failed');
    t.app.store.settleFish(one, 0);
    t.app.store.update(two, 'succeeded');
    t.app.store.settleFish(two, 12);
    expect((await t.http(`/v1/episodes/${a}/archive`, {})).status).toBe(200);
    const takes = t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_takes').get();
    const retake = await t.http(`/v1/episodes/${a}/retake`, {lineId: '1', requestKey: 'r1', text: 'One.'});
    expect([retake.status, retake.body.code]).toEqual([409, 'episode_archived']);
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_takes').get()).toEqual(takes);
    const resume = await t.http(`/v1/episodes/${a}/resume`, {});
    expect([resume.status, resume.body.code]).toEqual([409, 'episode_archived']);
    expect(t.app.store.job(one).status).toBe('failed');
  } finally {
    await t.close();
  }
});

test('an archive or delete that lands while generate or retake awaits the Fish schema wins: nothing is queued', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a'),
      b = await t.prepare('b');
    t.hooks.duringTools = () => {
      t.hooks.duringTools = undefined;
      t.app.production.archives.archive(a, {owner: true});
    };
    const raced = await t.call(null, 'generate_episode', {episodeId: a, revision: 1});
    expect(raced.structuredContent.code).toBe('episode_archived');
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_lines WHERE episode=?').get(a)).toEqual({n: 0});
    expect(t.app.store.fishUsage().reserved).toBe(0);
    // The same window closes for delete.
    t.hooks.duringTools = () => {
      t.hooks.duringTools = undefined;
      t.app.production.deleteEpisode(b, {actor: {owner: true}});
    };
    expect((await t.call(null, 'generate_episode', {episodeId: b, revision: 1})).structuredContent.code).toBe(
      'episode_deleted',
    );
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_lines WHERE episode=?').get(b)).toEqual({n: 0});
    // Retake: a generated line, archived during the schema read.
    await t.http(`/v1/episodes/${a}/unarchive`, {});
    await t.call(null, 'generate_episode', {episodeId: a, revision: 1});
    for (const job of t.jobs(a)) {
      t.app.store.update(job, 'failed');
      t.app.store.settleFish(job, 0);
    }
    t.hooks.duringTools = () => {
      t.hooks.duringTools = undefined;
      t.app.production.archives.archive(a, {owner: true});
    };
    const takes = t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_takes').get();
    const retake = await t.http(`/v1/episodes/${a}/retake`, {lineId: '1', requestKey: 'r1', text: 'One.'});
    expect([retake.status, retake.body.code]).toEqual([409, 'episode_archived']);
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_takes').get()).toEqual(takes);
    expect(t.app.store.fishUsage().reserved).toBe(0);
  } finally {
    await t.close();
  }
});

test('provider tasks: new requests are refused in the reserving transaction; exact replays still answer', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    const journal = t.app.providerJournal;
    t.app.store.db.query('INSERT OR REPLACE INTO provider_limits VALUES (?,?)').run('openai', 1000);
    const task = (key: string) => ({
      provider: 'openai',
      operation: 'transcription',
      requestKey: key,
      source: {episode: a, revision: 1, clips: []},
      input: {},
      reservation: 5,
    });
    const first = journal.queue(task('k1'));
    // A queued task refuses the archive; once cancelled (released), the episode can be archived.
    expect((await t.http(`/v1/episodes/${a}/archive`, {})).body.code).toBe('episode_busy');
    journal.cancel(first.id);
    expect((await t.http(`/v1/episodes/${a}/archive`, {})).status).toBe(200);
    expect(() => journal.queue(task('k2'))).toThrow('is archived');
    expect(t.app.store.db.query("SELECT COUNT(*) AS n FROM provider_tasks WHERE request_key='k2'").get()).toEqual({
      n: 0,
    });
    // The same request key and payload replays the original task without a new reservation.
    expect(journal.queue(task('k1')).id).toBe(first.id);
  } finally {
    await t.close();
  }
});

test('agents may read an archived episode but not change it; review notes, repairs and the owner’s own edits stay allowed', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    const bot = t.agent('Pod Bot', ['read', 'propose', 'generate']);
    await t.http(`/v1/episodes/${a}/archive`, {});
    // Reads.
    expect((await t.call(bot, 'get_episode', {episodeId: a})).structuredContent.archived).toBe(true);
    expect((await t.call(bot, 'get_agent_activity', {episodeId: a})).isError).toBeFalsy();
    // Writes are refused, pointing at the owner who archived it.
    for (const [name, args] of [
      ['generate_episode', {episodeId: a, revision: 1}],
      ['prepare_episode', {requestKey: 'u', showId: t.show.id, episodeId: a, title: 'New', script: 'Maya: Hi.'}],
      ['set_episode_markup_overrides', {episodeId: a, acceptMarkup: {lines: ['1']}}],
      ['resume_episode', {episodeId: a}],
      ['prepare_sync_episode', {episodeId: a}],
    ] as const) {
      const r = (await t.call(bot, name, args)).structuredContent;
      expect([name, r.code]).toEqual([name, 'episode_archived']);
      expect(r.error).toContain('owner archived');
    }
    // A review note changes no audio: allowed.
    const note = await t.call(bot, 'add_review_note', {episodeId: a, at: 1, kind: 'note', comment: 'Old take.'});
    expect(note.isError).toBeFalsy();
    // The owner may still edit the draft (only paid work is refused for the owner).
    const edited = await t.call(null, 'prepare_episode', {
      showId: t.show.id,
      episodeId: a,
      expectedRevision: 1,
      title: 'Renamed',
      script: 'Maya: One.\nMaya: Two.',
    });
    expect(edited.structuredContent.error).toBeUndefined();
    expect(t.app.production.episode(a).title).toBe('Renamed');
    // An agent archive names the agent and invites unarchive_episode.
    await t.http(`/v1/episodes/${a}/unarchive`, {});
    await t.call(bot, 'archive_episode', {episodeId: a});
    const r = (await t.call(bot, 'generate_episode', {episodeId: a, revision: 2})).structuredContent;
    expect(r.code).toBe('episode_archived');
    expect(r.error).toContain('unarchive_episode');
  } finally {
    await t.close();
  }
});

test('owner device sync keeps working on an archived episode (installed apps never loop on a refusal)', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    await t.http(`/v1/episodes/${a}/archive`, {});
    const file = `${t.app.store.dir}/input.wav`;
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await t.app.sync.audio.registerFile(file, makeProject().assets[0].duration);
    const snapshot = (name: string) => ({
      format: 1,
      document: packDocument(openDocument({...makeProject(), src: 'episode:' + a, episode: name})),
      review: emptyReview(),
      media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
    });
    const device = crypto.randomUUID();
    const first = t.app.sync.publish(
      {episode: a, device, requestKey: 'one', base: null, snapshot: snapshot('One')},
      true,
    );
    expect(first.published).toBe(true);
    const second = t.app.sync.publish(
      {episode: a, device, requestKey: 'two', base: first.version, snapshot: snapshot('Two')},
      true,
    );
    expect([second.published, second.head]).toEqual([true, second.version]);
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM cloud_retired').get()).toEqual({n: 0});
  } finally {
    await t.close();
  }
});

test('show-wide stale pronunciation scans leave archived episodes out; one named by id is still scanned', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a'),
      b = await t.prepare('b');
    const entry = {id: 'e1', term: 'One', chosen: 'Wun', alternatives: ['Wun'], earlier: ['Won']};
    // Both episodes' lines were generated with the earlier rendering, so each has stale audio to find.
    for (const id of [a, b]) {
      await t.call(null, 'generate_episode', {episodeId: id, revision: 1});
      for (const job of t.jobs(id)) {
        t.app.store.db.query("UPDATE jobs SET args=json_set(args,'$.text','Won.') WHERE id=?").run(job);
        t.app.store.update(job, 'succeeded', {result: {project: {duration: makeProject().duration, peaks: [0.1]}}});
        t.app.store.settleFish(job, 5);
      }
    }
    const before = t.app.staleAudit.scan(t.show.id, [entry as any]);
    expect(new Set(before.items.map(i => i.episodeId))).toEqual(new Set([a, b]));
    await t.http(`/v1/episodes/${a}/archive`, {});
    // The scans run (no SQL error) with and without an episode id.
    expect(() => t.app.staleAudit.scan(t.show.id, [entry as any])).not.toThrow();
    expect(() => t.app.staleAudit.scan(t.show.id, [entry as any], a)).not.toThrow();
    const all = t.app.staleAudit.scan(t.show.id, [entry as any]),
      one = t.app.staleAudit.scan(t.show.id, [entry as any], a);
    expect(all.items.length).toBeGreaterThan(0);
    expect(one.items.length).toBeGreaterThan(0);
    for (const item of [...all.items, ...all.unusedTakes]) expect(item.episodeId).toBe(b);
    for (const item of [...one.items, ...one.unusedTakes]) expect(item.episodeId).toBe(a);
  } finally {
    await t.close();
  }
});

test('v14 survives a rollback window: user_version lowered to 13 and migrated again keeps every archive', () => {
  const db = new Database(':memory:');
  try {
    expect(migrate(db)).toBe(18);
    db.exec(
      "CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,data TEXT NOT NULL);INSERT INTO episodes VALUES ('e1','k1','{\"title\":\"Old\"}')",
    );
    const archives = new EpisodeArchives(db);
    archives.archive('e1', {owner: true});
    // rollback.py --schema 13, then the 0.17.1 image (which ignores the table), then 0.18 again.
    db.exec('PRAGMA user_version=13');
    expect(schemaVersion(db)).toBe(13);
    expect(migrate(db)).toBe(18);
    expect(archives.state('e1')).toMatchObject({actor: 'owner', label: 'Owner'});
    // Work started during the rollback window does not block unarchiving.
    expect(archives.unarchive('e1', {owner: true}).changed).toBe(true);
  } finally {
    db.close();
  }
});

test('list_episodes filters before paging, for unscoped and SEC-7 scoped callers alike', async () => {
  const t = setup();
  try {
    const ids: string[] = [];
    for (const key of ['1', '2', '3', '4', '5', '6']) ids.push(await t.prepare(key));
    // Newest first: 6 5 4 3 2 1. Archive 5, 3 and 2.
    for (const id of [ids[4], ids[2], ids[1]]) await t.http(`/v1/episodes/${id}/archive`, {});
    const scoped = t.agent('Scoped', ['read'], {shows: [t.show.id]});
    for (const principal of [null, scoped]) {
      const walk = async (archived: string) => {
        const seen: string[] = [];
        let cursor: string | undefined;
        for (;;) {
          const page = (await t.call(principal, 'list_episodes', {limit: 2, archived, ...(cursor ? {cursor} : {})}))
            .structuredContent;
          expect(page.items.length).toBeGreaterThan(0);
          seen.push(...page.items.map((e: any) => e.id));
          if (!page.nextCursor) return seen;
          cursor = page.nextCursor;
          // An episode archived between pages never breaks the walk.
          if (archived === 'exclude' && seen.length === 2) await t.http(`/v1/episodes/${seen[1]}/archive`, {});
        }
      };
      expect(await walk('only')).toEqual([ids[4], ids[2], ids[1]]);
      const live = await walk('exclude');
      expect(live).toEqual([ids[5], ids[3], ids[0]]);
      expect(await walk('include')).toEqual([...ids].reverse());
      await t.http(`/v1/episodes/${ids[3]}/unarchive`, {});
    }
  } finally {
    await t.close();
  }
});

test('review fixes: an agent replaying an owner’s prepare_episode never becomes its creator (so cannot delete it)', async () => {
  const t = setup();
  try {
    const a = await t.prepare('owner-key');
    await t.http(`/v1/episodes/${a}/archive`, {});
    const bot = t.agent('Pod Bot', ['read', 'propose']);
    const replay = (
      await t.call(bot, 'prepare_episode', {
        requestKey: 'owner-key',
        showId: t.show.id,
        title: 'Ep owner-key',
        script: 'Maya: One.\nMaya: Two.',
      })
    ).structuredContent;
    expect(replay.id).toBe(a);
    expect(t.app.production.creator(a)).toBeNull();
    expect((await t.call(bot, 'delete_episode', {episodeId: a})).isError).toBe(true);
    expect(t.app.production.tombstone(a)).toBeNull();
    // A new episode an agent prepares is its own, recorded with the insert.
    const own = (
      await t.call(bot, 'prepare_episode', {
        requestKey: 'agent-key',
        showId: t.show.id,
        title: 'Own',
        script: 'Maya: Hi.',
      })
    ).structuredContent.id;
    expect(t.app.production.creator(own)).toEqual({principal: bot.id, label: 'Pod Bot'});
  } finally {
    await t.close();
  }
});

test('review fixes: an agent write that lands after an archive made while it awaited is refused, head unchanged', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    const bot = t.agent('Pod Bot', ['read', 'propose']);
    // A version to edit (the owner's device publishes one).
    const file = `${t.app.store.dir}/input.wav`;
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await t.app.sync.audio.registerFile(file, makeProject().assets[0].duration);
    const first = t.app.sync.publish(
      {
        episode: a,
        device: crypto.randomUUID(),
        requestKey: 'one',
        base: null,
        snapshot: {
          format: 1,
          document: packDocument(openDocument({...makeProject(), src: 'episode:' + a})),
          review: emptyReview(),
          media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
        },
      },
      true,
    );
    const versions = () => t.app.store.db.query('SELECT COUNT(*) AS n FROM cloud_versions').get();
    const before = versions();
    // The registry's check passed before the archive; the write itself (after the await) is refused.
    await t.http(`/v1/episodes/${a}/archive`, {});
    await expect(
      t.app.sync.proposeEdits(
        {
          baseVersion: first.version,
          requestKey: 'late',
          label: 'Late gain',
          operations: [{kind: 'gain', clip: '1', gain: 0.5}],
        },
        bot,
      ),
    ).rejects.toThrow('Agents can read an archived episode but not change it');
    // prepare_sync_episode: a generated episode, archived while its preparation awaited, publishes nothing.
    await t.http(`/v1/episodes/${a}/unarchive`, {});
    await t.call(null, 'generate_episode', {episodeId: a, revision: 1});
    for (const job of t.jobs(a)) {
      await Bun.write(`${t.app.store.dir}/${job}.wav`, Bun.file('studio/assets/trial.wav'));
      t.app.store.update(job, 'succeeded', {result: {project: {duration: makeProject().duration, peaks: [0.1]}}});
      t.app.store.settleFish(job, 5);
    }
    const register = t.app.sync.audio.registerFile.bind(t.app.sync.audio);
    t.app.sync.audio.registerFile = async (...args: Parameters<typeof register>) => {
      t.app.production.archives.archive(a, {owner: true});
      return register(...args);
    };
    await expect(t.app.sync.prepare(a, false)).rejects.toThrow('Agents can read an archived episode');
    expect(versions()).toEqual(before);
    expect(t.app.sync.versions.head(a)).toBe(first.version);
  } finally {
    await t.close();
  }
});

test('review fixes: a held alternate take does not block archive; its credits are reported in Fish credits', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    await t.call(null, 'generate_episode', {episodeId: a, revision: 1});
    const [one, two] = t.jobs(a);
    t.app.store.update(one, 'failed');
    t.app.store.settleFish(one, 0);
    t.app.store.update(two, 'succeeded', {result: {project: {duration: makeProject().duration, peaks: [0.1]}}});
    t.app.store.settleFish(two, 12);
    // A retake of line 1 (an alternate take; the line's current job stays the original), then held.
    const retake = await t.http(`/v1/episodes/${a}/retake`, {lineId: '1', requestKey: 'r1', text: 'One.'});
    expect([retake.status, retake.body.error]).toEqual([202, undefined]);
    const alternate = (
      t.app.store.db.query('SELECT job FROM episode_takes WHERE episode=? AND job NOT IN (?,?)').get(a, one, two) as {
        job: string;
      }
    ).job;
    t.app.store.update(alternate, 'held');
    const ok = await t.http(`/v1/episodes/${a}/archive`, {});
    expect(ok.status).toBe(200);
    expect(ok.body.heldCredits).toBe(t.app.store.job(alternate).reserved);
    expect(ok.body.heldProviderMicroUSD).toBe(0);
    // A held current line still refuses.
    await t.http(`/v1/episodes/${a}/unarchive`, {});
    t.app.store.update(one, 'held');
    expect((await t.http(`/v1/episodes/${a}/archive`, {})).body.code).toBe('episode_held');
  } finally {
    await t.close();
  }
});

test('review fixes: provider holds are micro-dollars, reported apart from Fish credits, in reads and lists', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    t.app.store.db.query('INSERT OR REPLACE INTO provider_limits VALUES (?,?)').run('openai', 1_000_000);
    const task = t.app.providerJournal.queue({
      provider: 'openai',
      operation: 'transcription',
      requestKey: 'k1',
      source: {episode: a, revision: 1, clips: []},
      input: {},
      reservation: 50_000,
    });
    // Awaiting settlement (not running): the archive is allowed and the hold is visible, in its own unit.
    t.app.store.db.query("UPDATE provider_tasks SET status='needs_review' WHERE id=?").run(task.id);
    const archived = await t.http(`/v1/episodes/${a}/archive`, {});
    expect(archived.body).toMatchObject({heldCredits: 0, heldProviderMicroUSD: 50_000});
    const read = (await t.call(null, 'get_episode', {episodeId: a})).structuredContent;
    expect([read.heldCredits, read.heldProviderMicroUSD]).toEqual([0, 50_000]);
    const listed = (await t.call(null, 'list_episodes', {archived: 'only'})).structuredContent.items[0];
    expect([listed.heldCredits, listed.heldProviderMicroUSD]).toEqual([0, 50_000]);
    await t.http(`/v1/episodes/${a}/unarchive`, {});
    const live = (await t.call(null, 'get_episode', {episodeId: a})).structuredContent;
    expect([live.heldCredits, live.heldProviderMicroUSD]).toEqual([null, null]);
  } finally {
    await t.close();
  }
});

test('review fixes: the owner archiving an agent’s archive makes it the owner’s; agents can then not undo it', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    const bot = t.agent('Pod Bot', ['read', 'propose']);
    await t.call(bot, 'archive_episode', {episodeId: a});
    const claimed = await t.http(`/v1/episodes/${a}/archive`, {});
    expect(claimed.body).toMatchObject({archived: true, archivedBy: 'Owner', changed: true});
    expect(t.app.production.archives.state(a)?.actor).toBe('owner');
    expect((await t.call(bot, 'unarchive_episode', {episodeId: a})).structuredContent.code).toBe('owner_archived');
    expect((await t.http(`/v1/episodes/${a}/archive`, {})).body.changed).toBe(false);
  } finally {
    await t.close();
  }
});

test('review fixes: a repeated generate on an archived episode whose lines are all queued returns it, as before', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a');
    await t.call(null, 'generate_episode', {episodeId: a, revision: 1});
    for (const job of t.jobs(a)) {
      t.app.store.update(job, 'succeeded', {result: {project: {duration: makeProject().duration, peaks: [0.1]}}});
      t.app.store.settleFish(job, 5);
    }
    await t.http(`/v1/episodes/${a}/archive`, {});
    const jobs = t.app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get();
    const again = await t.call(null, 'generate_episode', {episodeId: a, revision: 1});
    expect(again.structuredContent.code).toBeUndefined();
    expect(again.structuredContent.id).toBe(a);
    expect(t.app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get()).toEqual(jobs);
  } finally {
    await t.close();
  }
});

test('archive prune: the library names deleted episodes, so each device drops its copy', async () => {
  const t = setup();
  try {
    const a = await t.prepare('a'),
      b = await t.prepare('b'),
      c = await t.prepare('c');
    expect((await t.http('/v1/library')).body.deleted).toEqual([]);
    // An archive is not a delete: the episode stays listed (marked) and out of `deleted`.
    expect((await t.http(`/v1/episodes/${c}/archive`, {})).status).toBe(200);
    t.app.production.deleteEpisode(a, {actor: {owner: true}});
    t.app.production.deleteEpisode(b, {actor: {owner: true}});
    const library = (await t.http('/v1/library')).body;
    expect(library.deleted.toSorted()).toEqual([a, b].toSorted());
    expect(library.episodes.map((e: any) => [e.id, e.archived])).toEqual([[c, true]]);
  } finally {
    await t.close();
  }
});
