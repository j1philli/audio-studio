import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from './store';
import {Worker} from './worker';
import {Production} from './production';
import {makeProject, splitClip, replaceTake, duplicateClip} from '../studio/model';
import {contextFor, mergeRemote} from '../studio/takes';
const schema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  additionalProperties: false,
};
function setup() {
  const dir = mkdtempSync(`${tmpdir()}/recovery-`),
    store = new Store(dir);
  const fish = {tools: async () => [{name: 'text_to_speech', inputSchema: schema}]} as any;
  const p = new Production(store, fish),
    show = p.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: 'Warm'}]}),
    ep = p.prepare({
      requestKey: 'recovery',
      showId: show.id,
      title: 'Recovery',
      script: 'Maya: First.\nMaya: Second.',
      pause: 0,
    });
  return {
    store,
    p,
    fish,
    ep,
    close: () => {
      store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
test('poll and download retries reuse the paid submission with bounded backoff', async () => {
  const t = setup();
  let now = 100,
    paid = 0,
    polls = 0,
    downloads = 0;
  try {
    const job = t.store.enqueue({text: 'Hello'}, 'retries', 10000),
      audio = await Bun.file('studio/assets/trial.wav').arrayBuffer();
    const worker = new Worker(
      t.store,
      {
        call: async (name: string) => {
          if (name === 'text_to_speech') {
            paid++;
            return {structuredContent: {task_id: 'retained-task'}};
          }
          if (++polls === 1) throw new Error('Temporary poll failure');
          return {structuredContent: {audio_url: 'https://audio.test/a.wav'}};
        },
      } as any,
      async () => {
        if (++downloads === 1) throw new Error('Temporary download failure');
        return new Response(audio);
      },
      () => now,
    );
    await worker.tick();
    await worker.tick();
    expect(t.store.job(job.id).status).toBe('waiting');
    await worker.tick();
    expect(polls).toBe(1);
    now += 1000;
    await worker.tick();
    expect(t.store.job(job.id).status).toBe('downloading');
    now += 2000;
    await worker.tick();
    expect(t.store.job(job.id).status).toBe('succeeded');
    expect(paid).toBe(1);
    expect(downloads).toBe(2);
  } finally {
    t.close();
  }
}, 30000);
test('an uncertain line needs explicit retake authorization and held lines resume after adoption', async () => {
  const t = setup();
  try {
    await t.p.generate(t.ep.id, 1);
    let ep = t.p.episode(t.ep.id);
    t.store.update(ep.lines[0].jobId, 'needs_review');
    t.store.update(ep.lines[1].jobId, 'held');
    expect(() => t.p.resume(ep.id)).toThrow('Fish history');
    await expect(t.p.takes.request(ep.id, {lineId: '1', requestKey: 'repair', text: 'First again.'})).rejects.toThrow(
      'only the owner',
    );
    const list = await t.p.takes.request(ep.id, {
      lineId: '1',
      requestKey: 'repair',
      text: 'First again.',
      confirmUncertain: true,
    });
    const replacement = list.takes.find(x => x.requestKey === 'repair')!;
    t.store.update(replacement.id, 'succeeded', {result: {project: {duration: 1}}});
    t.p.takes.adopt(ep.id, {lineId: '1', takeId: replacement.id, expectedAudioRevision: 0});
    const count = t.store.list().length;
    ep = t.p.resume(ep.id);
    expect(ep.lines[1].status).toBe('queued');
    expect(t.store.list()).toHaveLength(count);
    t.store.update(ep.lines[0].jobId, 'failed');
    await expect(
      t.p.takes.request(ep.id, {lineId: '1', requestKey: 'failed-repair', text: 'Once more.'}),
    ).rejects.toThrow('only the owner');
    await expect(
      t.p.takes.request(ep.id, {lineId: '1', requestKey: 'failed-repair', text: 'Once more.', confirmUncertain: true}),
    ).resolves.toBeDefined();
  } finally {
    t.close();
  }
});
test('two device reviews preserve overlapping note IDs and local revisions', () => {
  const t = setup();
  try {
    for (const clientId of ['mac', 'iphone'])
      t.p.feedback(t.ep.id, {
        clientId,
        revision: 0,
        notes: [{id: '1', at: 0, end: 1, kind: 'fix', comment: clientId}],
        timeline: {duration: 1, muted: [], clips: []},
      });
    const ep = t.p.episode(t.ep.id);
    expect(ep.feedback.map(x => x.comment)).toEqual(['mac', 'iphone']);
    expect(ep.reviews).toHaveLength(2);
    t.p.feedback(ep.id, {
      clientId: 'mac',
      revision: 0,
      notes: [{id: '1', at: 0, end: 1, kind: 'keep', comment: 'updated'}],
    });
    expect(t.p.episode(ep.id).feedback).toHaveLength(2);
  } finally {
    t.close();
  }
});
test('split performance replacement refuses orphaned continuations; independent copies remain editable', () => {
  const p = makeProject(),
    asset = {id: 'new-take', src: 'new.wav', duration: 5, bins: []};
  expect(() => replaceTake(splitClip(p, '1', 2), '1', asset, 0, 5, 'New line', false)).toThrow('Undo the split');
  expect(replaceTake(duplicateClip(p, '1'), '1', asset, 0, 5, 'New line', false).segments[0].assetId).toBe('new-take');
});
test('refresh reconciles a lost retake reply and only billed fields count toward the cap', () => {
  const p = makeProject();
  p.src = 'episode:123';
  p.assets[0].id = '1';
  p.segments[0].assetId = '1';
  const context = contextFor(p, '1'),
    cache = {
      nextRequest: 2,
      entries: {
        [context.key]: {
          audioRevision: 0,
          total: 1,
          takes: [],
          pending: {key: 'request-1', text: 'hello', direction: ''},
        },
      },
    };
  mergeRemote(
    context,
    {
      episodeId: '123',
      lineId: '1',
      audioRevision: 0,
      total: 1,
      takes: [{id: '11111111-1111-1111-1111-111111111111', requestKey: 'request-1'}],
    },
    cache,
  );
  expect(cache.entries[context.key].pending).toBeUndefined();
  const t = setup();
  try {
    // Fish bills `text` only, unless the live schema says another field is billed.
    expect(t.store.enqueue({text: 'hello', instructions: 'warmer'}, 'instructions', 10000).reserved).toBe(5 + 16);
    expect(
      t.store.enqueue({text: 'hello', instructions: 'warmer!'}, 'billed', 10000, {billedFields: ['instructions']})
        .reserved,
    ).toBe(5 + 7 + 16);
  } finally {
    t.close();
  }
});
test('exhausted downloads can resume retained paid results without new reservations', async () => {
  const t = setup();
  let now = 100;
  try {
    await t.p.generate(t.ep.id, 1);
    const ep = t.p.episode(t.ep.id),
      first = ep.lines[0];
    t.store.update(first.jobId, 'downloading', {
      result: {structuredContent: {audio_url: 'https://audio.test/retained.wav'}},
    });
    t.store.update(ep.lines[1].jobId, 'held');
    const reserved = t.store.used();
    let paid = 0;
    const worker = new Worker(
      t.store,
      {
        call: async () => {
          paid++;
          throw new Error('Paid call must not happen');
        },
      } as any,
      async () => {
        throw new Error('Unavailable');
      },
      () => now,
    );
    for (let n = 0; n < 6; n++) {
      await worker.tick();
      now += 60000;
    }
    expect(t.store.job(first.jobId).status).toBe('failed');
    const resumed = t.p.resume(ep.id);
    expect(resumed.lines[0].status).toBe('downloading');
    expect(resumed.lines[1].status).toBe('queued');
    expect(t.store.used()).toBe(reserved);
    expect(paid).toBe(0);
    worker.download = async () => new Response(await Bun.file('studio/assets/trial.wav').arrayBuffer());
    await worker.tick();
    expect(t.store.job(first.jobId).status).toBe('succeeded');
    expect(paid).toBe(0);
  } finally {
    t.close();
  }
}, 30000);
test('pending tasks yield to later jobs and time out with their task ID retained for free resume', async () => {
  const t = setup();
  let now = 100,
    paid = 0;
  try {
    await t.p.generate(t.ep.id, 1);
    const worker = new Worker(
      t.store,
      {
        call: async (name: string) => {
          if (name === 'text_to_speech') return {structuredContent: {task_id: `task-${++paid}`}};
          return {structuredContent: {status: 'processing'}};
        },
      } as any,
      fetch,
      () => now,
    );
    await worker.tick();
    await worker.tick(); // Initial task and one pending poll.
    await worker.tick();
    expect(paid).toBe(2); // The second line gets submitted even while the first is pending.
    await worker.tick();
    now += 5000;
    await worker.tick();
    expect(t.p.episode(t.ep.id).lines.every(l => l.status === 'waiting')).toBe(true);
    now += 30 * 60 * 1000;
    await worker.tick();
    await worker.tick();
    const stopped = t.p.episode(t.ep.id);
    expect(stopped.lines.every(l => l.status === 'failed')).toBe(true);
    expect(t.store.job(stopped.lines[0].jobId).task_id).toBeTruthy();
    const used = t.store.used();
    expect(t.p.resume(t.ep.id).lines.every(l => l.status === 'waiting')).toBe(true);
    expect(t.store.used()).toBe(used);
    expect(paid).toBe(2);
  } finally {
    t.close();
  }
});
test('trial REST calls cannot claim production request-key namespaces', async () => {
  const {createService} = await import('./server');
  const dir = mkdtempSync(`${tmpdir()}/prefix-`),
    app = createService({dir, token: 'prefix'});
  try {
    for (const requestKey of ['episode:claimed:1', 'retake:claimed:1']) {
      const response = await app.fetch(
        new Request('http://localhost/v1/jobs', {
          method: 'POST',
          headers: {Authorization: 'Bearer prefix', 'Content-Type': 'application/json'},
          body: JSON.stringify({requestKey, args: {text: 'Wrong words'}}),
        }),
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain('reserved');
    }
    expect(app.store.list()).toHaveLength(0);
  } finally {
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('legacy review data migrates once and new device records survive service restarts', () => {
  const t = setup(),
    notes = {id: '1', at: 0, end: 1, kind: 'fix', comment: 'Legacy note'};
  try {
    t.store.db.query('INSERT INTO episode_feedback VALUES (?,?,?)').run(t.ep.id, '1', JSON.stringify(notes));
    t.store.db
      .query('INSERT INTO episode_reviews VALUES (?,?,?)')
      .run(t.ep.id, 0, JSON.stringify({revision: 0, timeline: {duration: 1, muted: [], clips: []}}));
    for (let n = 0; n < 2; n++) {
      const migrated = new Production(t.store, t.fish);
      if (n === 0)
        migrated.feedback(t.ep.id, {clientId: 'iphone', revision: 0, notes: [{...notes, comment: 'Phone note'}]});
      expect(migrated.episode(t.ep.id).feedback.map(x => x.comment)).toEqual(['Legacy note', 'Phone note']);
      expect(migrated.episode(t.ep.id).reviews).toHaveLength(1);
    }
  } finally {
    t.close();
  }
});
test('authenticated REST and MCP resume retained results without another paid call', async () => {
  const {createService} = await import('./server'),
    {Client} = await import('@modelcontextprotocol/sdk/client/index.js'),
    {StreamableHTTPClientTransport} = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const dir = mkdtempSync(`${tmpdir()}/resume-routes-`);
  let paid = 0;
  const app = createService({
    dir,
    token: 'resume-test',
    fish: {
      tools: async () => [{name: 'text_to_speech', inputSchema: schema}],
      call: async () => {
        paid++;
        throw new Error('Must reuse result');
      },
    } as any,
  });
  app.worker.download = async () => new Response(await Bun.file('studio/assets/trial.wav').arrayBuffer());
  const server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'resume-test', version: '1'});
  try {
    const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
      ep = app.production.prepare({
        requestKey: 'routes',
        showId: show.id,
        title: 'Routes',
        script: 'Maya: Hello.',
        pause: 0,
      });
    await app.production.generate(ep.id, 1);
    const job = app.production.episode(ep.id).lines[0].jobId;
    app.store.update(job, 'failed', {result: {structuredContent: {audio_url: 'https://audio.test/retained.wav'}}});
    const reserved = app.store.used();
    const url = `${server.url.origin}/v1/episodes/${ep.id}/resume`;
    expect((await app.fetch(new Request(url, {method: 'POST'}))).status).toBe(401);
    expect(
      (await app.fetch(new Request(url, {method: 'POST', headers: {Authorization: 'Bearer resume-test'}}))).status,
    ).toBe(202);
    await app.worker.tick();
    expect(app.store.job(job).status).toBe('succeeded');
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer resume-test'}},
      }),
    );
    const result = await client.callTool({name: 'resume_episode', arguments: {episodeId: ep.id}});
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content as any)[0].text).status).toBe('ready_for_review');
    expect(paid).toBe(0);
    expect(app.store.used()).toBe(reserved);
  } finally {
    await client.close();
    await app.worker.tick();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
