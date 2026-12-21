/** Fish billing accuracy (docs/podbot-feedback-2026-11-19/run-report.md items 1, 10 and 11). Fixtures only. */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import type {CallToolResult} from '@modelcontextprotocol/client';
import {Store} from './store';
import {Production} from './production';
import {Worker} from './worker';
import {createService} from './server';
import {withUtf8Charset} from './mcp/endpoint';
import {
  FISH_CREDIT_MARGIN,
  fishBilledFields,
  fishCallEstimate,
  parseFishQuote,
  reportedFishCharge,
} from './fish-credits';
import {planScript} from '../studio/script';

const cast = [{name: 'Maya', voiceId: 'voice-maya', personality: 'Warm, curious and unhurried. '.repeat(40)}];
const ttsSchema = (dryRun: boolean) => ({
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {
    text: {type: 'string'},
    voice_id: {type: 'string'},
    ...(dryRun ? {dry_run: {type: 'boolean', description: 'Return a free credit quote instead of audio.'}} : {}),
  },
  additionalProperties: false,
});
const ok = (structuredContent: Record<string, unknown>): CallToolResult => ({content: [], structuredContent});

/** A fixture Fish: `dry_run` answers with a quote; real calls answer with `answer(args)`. */
function fixtureFish(options: {
  dryRun?: boolean;
  quote?: (args: Record<string, any>) => CallToolResult;
  answer?: (args: Record<string, any>) => CallToolResult | Promise<CallToolResult>;
}) {
  const calls: Record<string, any>[] = [];
  return {
    calls,
    fish: {
      tools: async () => [{name: 'text_to_speech', inputSchema: ttsSchema(options.dryRun ?? true)}],
      call: async (name: string, args: Record<string, any>) => {
        if (name !== 'text_to_speech') throw new Error('Unexpected Fish tool ' + name);
        calls.push(args);
        if (args.dry_run)
          return (options.quote ?? (a => ok({credits: Buffer.byteLength(a.text) * (a.voice_id === 'pvc' ? 2 : 1)})))(
            args,
          );
        return (options.answer ?? (() => ok({audio_url: 'https://audio.test/take.wav'})))(args);
      },
    } as any,
  };
}

function setup(fixture: ReturnType<typeof fixtureFish>, limit?: number) {
  const dir = mkdtempSync(`${tmpdir()}/fish-credits-`),
    store = new Store(dir);
  if (limit !== undefined) store.setFishLimit(limit);
  const production = new Production(store, fixture.fish),
    worker = new Worker(store, fixture.fish, async () => new Response('fixture audio'), Date.now, false);
  worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  const show = production.saveShow({name: 'Credits', cast});
  const episode = async (script: string, key = 'ep') => {
    const ep = production.prepare({requestKey: key, showId: show.id, title: 'T', script, pause: 0});
    return production.generate(ep.id, 1);
  };
  return {
    dir,
    store,
    production,
    worker,
    show,
    episode,
    close: () => {
      store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('the estimator bills UTF-8 bytes of the text only (tags included), ×2 for a known foreign PVC, plus the margin', () => {
  expect(FISH_CREDIT_MARGIN).toBe(16);
  expect(fishCallEstimate({text: 'Hello.'})).toBe(6 + 16);
  expect(fishCallEstimate({text: '你好'})).toBe(6 + 16);
  expect(fishCallEstimate({text: 'Café 🎙️'})).toBe(Buffer.byteLength('Café 🎙️') + 16);
  // Inline audio and speaker tags travel in `text`, so they are billed.
  expect(fishCallEstimate({text: '[excited] <slow>Hi</slow>'})).toBe(25 + 16);
  expect(fishCallEstimate({text: 'Hello.'}, {pvc: true})).toBe(12 + 16);
  // Instructions are not billed unless the live schema itself says so.
  expect(fishCallEstimate({text: 'Hi', instructions: 'Warm and slow'})).toBe(2 + 16);
  expect(fishBilledFields(ttsSchema(true))).toEqual(['text']);
  const described = (description: string) => ({
    properties: {text: {type: 'string'}, instructions: {type: 'string', description}},
  });
  expect(fishBilledFields(described('Style notes; billed like text at 1 credit per byte.'))).toEqual([
    'text',
    'instructions',
  ]);
  expect(fishBilledFields(described('Style notes. These are not billed.'))).toEqual(['text']);
  expect(fishCallEstimate({text: 'Hi', instructions: 'Warm'}, {billedFields: ['instructions']})).toBe(6 + 16);
  // The studio plan uses the same estimator offline: personality is never billed.
  const plan = planScript('Maya: [laughing] Hello.\nMaya: 你好', cast);
  expect(plan.reserved).toBe(Buffer.byteLength('[laughing] Hello.') + 16 + 6 + 16);
  expect(planScript('Maya: Hello.', cast, {pvcVoices: new Set(['voice-maya'])}).reserved).toBe(12 + 16);
  // Quotes and reported charges are read defensively.
  expect(parseFishQuote(ok({credits: 42}))).toBe(42);
  expect(parseFishQuote({content: [{type: 'text', text: '{"data":{"estimated_credits":"7"}}'}]} as any)).toBe(7);
  expect(parseFishQuote({isError: true, content: []} as any)).toBeUndefined();
  expect(reportedFishCharge(ok({audio_url: 'x', credits_charged: 9}))).toBe(9);
  expect(reportedFishCharge(ok({audio_url: 'x', remaining_credits: 9}))).toBeUndefined();
});

test('a ~19 KB script under a 100,000-credit limit reserves ~19k, not ~57k', async () => {
  const t = setup(fixtureFish({dryRun: false}), 100000);
  try {
    const line = 'The planeswalker’s spark flickered — “not yet,” she said. '.repeat(7).trim();
    const script = Array.from({length: 40}, () => 'Maya: ' + line).join('\n'),
      bytes = 40 * Buffer.byteLength(line);
    expect(bytes).toBeGreaterThan(18000);
    expect(bytes).toBeLessThan(20000);
    const generating = await t.episode(script);
    expect(generating.status).toBe('generating');
    expect(generating.reserved).toBe(bytes + 40 * 16);
    expect(generating.reserved).toBeLessThan(bytes * 1.05);
    expect(t.store.used()).toBe(generating.reserved);
    expect(t.store.fishUsage()).toEqual({used: 0, reserved: generating.reserved, charged: 0});
  } finally {
    t.close();
  }
});

test('the dry-run quote becomes the reservation, and success settles to it (or to Fish’s reported charge)', async () => {
  const fixture = fixtureFish({
    quote: () => ok({credits: 9}),
    answer: a =>
      a.text === 'Reported.'
        ? ok({audio_url: 'https://audio.test/r.wav', credits_charged: 8})
        : ok({audio_url: 'https://audio.test/q.wav'}),
  });
  const t = setup(fixture);
  try {
    const ep = await t.episode('Maya: Quoted.\nMaya: Reported.');
    const [quoted, reported] = ep.lines.map(l => l.jobId);
    expect(t.store.job(quoted).reserved).toBe(Buffer.byteLength('Quoted.') + 16);
    await t.worker.tick();
    // One free dry run with exactly the submitted arguments, then the one real submission.
    expect(fixture.calls).toEqual([
      {text: 'Quoted.', voice_id: 'voice-maya', dry_run: true},
      {text: 'Quoted.', voice_id: 'voice-maya'},
    ]);
    expect(t.store.job(quoted)).toMatchObject({status: 'succeeded', quoted: 9, reserved: 9, charged: 9});
    await t.worker.tick();
    expect(t.store.job(reported)).toMatchObject({status: 'succeeded', quoted: 9, charged: 8});
    expect(t.store.fishUsage()).toEqual({used: 17, reserved: 0, charged: 17});
    expect(t.store.used()).toBe(17);
    expect(t.production.episode(ep.id).remaining).toBe(10000 - 17);
  } finally {
    t.close();
  }
});

test('a quote reveals a foreign PVC voice: reserved exactly, remembered for later estimates', async () => {
  const fixture = fixtureFish({});
  const t = setup(fixture);
  try {
    t.production.saveShow({id: t.show.id, expectedRevision: 1, name: 'Credits', cast: [{...cast[0], voiceId: 'pvc'}]});
    const ep = await t.episode('Maya: Hello.');
    expect(ep.reserved).toBe(6 + 16);
    await t.worker.tick();
    expect(t.store.job(ep.lines[0].jobId)).toMatchObject({quoted: 12, charged: 12});
    expect(t.store.fishPvcVoices()).toEqual(new Set(['pvc']));
    const later = t.production.prepare({requestKey: 'later', showId: t.show.id, title: 'L', script: 'Maya: Hello.'});
    expect(later.reserved).toBe(12 + 16);
  } finally {
    t.close();
  }
});

test('failures Fish reports are refunded; an uncertain submission stays fully reserved and is never resubmitted', async () => {
  let mode: 'failed' | 'error' | 'lost' = 'failed';
  const fixture = fixtureFish({
    dryRun: false,
    answer: async () => {
      if (mode === 'failed') return ok({status: 'failed', error: 'Synthesis failed.'});
      if (mode === 'error') return {isError: true, content: [{type: 'text', text: 'Rejected'}]};
      throw new Error('socket hang up');
    },
  });
  const t = setup(fixture);
  try {
    const a = await t.episode('Maya: One.', 'a');
    await t.worker.tick();
    expect(t.store.job(a.lines[0].jobId)).toMatchObject({status: 'failed', charged: 0});
    mode = 'error';
    const b = await t.episode('Maya: Two.', 'b');
    await t.worker.tick();
    expect(t.store.job(b.lines[0].jobId)).toMatchObject({status: 'failed', charged: 0});
    expect(t.store.used()).toBe(0);
    expect(t.store.fishUsage()).toEqual({used: 0, reserved: 0, charged: 0});
    mode = 'lost';
    const c = await t.episode('Maya: Three.', 'c'),
      held = t.store.job(c.lines[0].jobId).reserved;
    await t.worker.tick();
    expect(t.store.job(c.lines[0].jobId)).toMatchObject({status: 'needs_review', charged: null, reserved: held});
    expect(t.store.fishUsage()).toEqual({used: 0, reserved: held, charged: 0});
    expect(t.store.used()).toBe(held);
    await t.worker.tick();
    expect(fixture.calls).toHaveLength(3);
    expect(() => t.production.resume(c.id)).toThrow('No generation was resubmitted');
  } finally {
    t.close();
  }
});

test('historical rows keep their old reservation as used', async () => {
  const t = setup(fixtureFish({}));
  try {
    const legacy = t.store.enqueue({text: 'Old.'}, 'legacy', 10000);
    // A pre-reconciliation row: finished long ago at a 2× reservation, never settled.
    t.store.db.query("UPDATE jobs SET reserved=40,status='succeeded' WHERE id=?").run(legacy.id);
    t.store.db.query("UPDATE jobs SET reserved=30,status='failed' WHERE id<>?").run(legacy.id);
    expect(t.store.fishUsage()).toEqual({used: 40, reserved: 0, charged: 0});
    expect(t.store.used()).toBe(40);
  } finally {
    t.close();
  }
});

test('a quote above the estimate that no longer fits the limit holds the line unsubmitted until resumed', async () => {
  const fixture = fixtureFish({quote: a => ok({credits: Buffer.byteLength(a.text) * 2})});
  const t = setup(fixture, 40);
  try {
    // 22 bytes: estimate 22 + 16 = 38 fits the limit of 40; the 44-credit quote (an unknown PVC) does not.
    const ep = await t.episode('Maya: Hello there, everyone.');
    expect(ep.reserved).toBe(38);
    await t.worker.tick();
    const job = t.store.job(ep.lines[0].jobId);
    expect(job).toMatchObject({status: 'held', quoted: 44, reserved: 38});
    expect(job.error).toContain('Fish quoted 44 credits');
    expect(fixture.calls.every(c => c.dry_run)).toBe(true);
    // After the owner raises the limit, resuming quotes again and submits once.
    t.store.setFishLimit(1000);
    t.production.resume(ep.id);
    await t.worker.tick();
    expect(t.store.job(job.id)).toMatchObject({status: 'succeeded', reserved: 44, charged: 44});
    expect(fixture.calls.filter(c => !c.dry_run)).toHaveLength(1);
  } finally {
    t.close();
  }
});

const owner = 'fish-credits-owner',
  origin = 'http://127.0.0.1:4318';
function service() {
  const dir = mkdtempSync(tmpdir() + '/fish-credits-service-'),
    app = createService({
      dir,
      token: owner,
      origin,
      providerKeys: {},
      fish: {
        connected: () => true,
        tools: async () => [
          {name: 'text_to_speech', inputSchema: ttsSchema(false)},
          {name: 'get_credit_balance', inputSchema: {type: 'object', properties: {}}},
        ],
        call: async (name: string) => {
          if (name !== 'get_credit_balance') throw new Error('No speech in this test.');
          return ok({plan: 'Plus', remaining_credits: 123456});
        },
      } as any,
    });
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const request = async (path: string, body?: unknown, bearer = owner) => {
    const response = await app.fetch(
      new Request(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
    return {status: response.status, body: (await response.json()) as any};
  };
  return {
    app,
    request,
    async close() {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('an owner-set per-show limit applies in addition to the global one; agents cannot set it', async () => {
  const t = service();
  try {
    const {app} = t;
    const show = app.production.saveShow({name: 'Capped', cast}),
      other = app.production.saveShow({name: 'Open', cast});
    expect((await t.request(`/v1/shows/${show.id}/fish-limit`)).body).toMatchObject({
      showId: show.id,
      limit: null,
      used: 0,
      reserved: 0,
      available: null,
    });
    const set = await t.request(`/v1/shows/${show.id}/fish-limit`, {cap: 40});
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({showId: show.id, limit: 40, available: 40, remaining: 40});
    expect((await t.request(`/v1/shows/${show.id}/fish-limit`, {cap: -1})).status).toBe(400);
    expect((await t.request(`/v1/shows/${crypto.randomUUID()}/fish-limit`, {cap: 5})).status).toBe(404);
    const prepare = (showId: string, key: string, script: string) =>
      app.production.prepare({requestKey: key, showId, title: key, script, pause: 0});
    // 6 + 16 = 22 fits; a second 22 would pass the show's 40.
    const first = prepare(show.id, 'first', 'Maya: Hello.');
    expect(first).toMatchObject({showCreditLimit: 40, remaining: 40});
    expect((await app.production.generate(first.id, 1)).status).toBe('generating');
    const second = prepare(show.id, 'second', 'Maya: Hello.');
    expect(second.remaining).toBe(18);
    await expect(app.production.generate(second.id, 1)).rejects.toThrow("this show's 40-credit limit");
    // Retakes count against the show too.
    app.store.update(app.production.episode(first.id).lines[0].jobId, 'succeeded', {result: {project: {duration: 1}}});
    await expect(
      app.production.takes.request(first.id, {lineId: '1', requestKey: 'again', text: 'Hello again.'}),
    ).rejects.toThrow("show's Fish credit limit of 40");
    // Other shows only see the global limit.
    const free = prepare(other.id, 'free', 'Maya: Hello.');
    expect((await app.production.generate(free.id, 1)).status).toBe('generating');
    // The library totals capped shows together, including unused shows, holds and settled charges.
    const idle = app.production.saveShow({name: 'Idle', cast});
    app.store.setShowFishLimit(idle.id, 50);
    app.store.setShowFishLimit(other.id, 10);
    const firstJob = app.production.episode(first.id).lines[0].jobId;
    app.store.db.query('UPDATE jobs SET charged=11 WHERE id=?').run(firstJob);
    expect(app.store.showFishAvailable()).toEqual({[show.id]: 29, [other.id]: 0, [idle.id]: 50});
    app.store.setShowFishLimit(other.id, null);
    expect(app.store.showFishAvailable()).toEqual({[show.id]: 29, [idle.id]: 50});
    // Removing the limit lifts it.
    expect((await t.request(`/v1/shows/${show.id}/fish-limit`, {cap: null})).body.limit).toBeNull();
    expect((await app.production.generate(second.id, 1)).status).toBe('generating');
    // An agent credential can neither call the owner route nor find an MCP tool that writes limits.
    const agent = app.agentTokens.issue({label: 'Pod Bot', scopes: ['read', 'propose', 'generate'], days: 1});
    expect((await t.request(`/v1/shows/${show.id}/fish-limit`, {cap: 999999}, agent.token)).status).toBe(403);
    expect((await t.request('/v1/providers/settings', {}, agent.token)).status).toBe(403);
    expect(app.registry.names.filter(n => /limit|setting/.test(n))).toEqual([]);
  } finally {
    await t.close();
  }
});

test('get_fish_credits reports the owner limit, usage, a show limit and the cached Fish balance', async () => {
  const t = service();
  try {
    const {app} = t;
    app.store.set('oauth.tokens', {access_token: 'fixture', token_type: 'Bearer'});
    app.store.setFishLimit(100000);
    const show = app.production.saveShow({name: 'Credits', cast});
    app.store.setShowFishLimit(show.id, 5000);
    const ep = app.production.prepare({requestKey: 'e', showId: show.id, title: 'E', script: 'Maya: Hello.', pause: 0});
    await app.production.generate(ep.id, 1);
    const agent = app.agentTokens.issue({label: 'Pod Bot', scopes: ['read'], days: 1}),
      principal = app.agentTokens.verify(agent.token)!;
    expect(app.registry.access('get_fish_credits')).toBe('read');
    const result = (await app.registry.call(
      'get_fish_credits',
      {showId: show.id},
      {owner: false, principal, requestId: 'credits'},
    )) as any;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      limit: 100000,
      used: 0,
      reserved: 22,
      charged: 0,
      available: 100000 - 22,
      show: {showId: show.id, limit: 5000, reserved: 22, available: 5000 - 22, remaining: 5000 - 22},
      account: {plan: 'Plus', remaining: 123456},
      accountError: '',
    });
    expect(result.structuredContent.reservationRule).toContain('dry-run quote');
    const global = (await app.registry.call(
      'get_fish_credits',
      {},
      {owner: true, principal: null, requestId: 'g'},
    )) as any;
    expect(global.structuredContent).toMatchObject({limit: 100000, show: null});
    // /v1/status carries the same split.
    expect((await t.request('/v1/status')).body).toMatchObject({
      budget: 100000,
      reserved: 22,
      fish: {limit: 100000, used: 0, reserved: 22, charged: 0, available: 100000 - 22},
    });
  } finally {
    await t.close();
  }
});

test('every MCP JSON and SSE response declares charset=utf-8', async () => {
  const t = service();
  try {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'charset', version: '1'}},
    });
    const post = (accept: string) =>
      t.app.fetch(
        new Request(origin + '/mcp', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + owner,
            Host: '127.0.0.1:4318',
            'Content-Type': 'application/json',
            Accept: accept,
          },
          body,
        }),
      );
    const answered = await post('application/json, text/event-stream');
    expect(answered.status).toBe(200);
    expect(answered.headers.get('content-type')).toMatch(/^(application\/json|text\/event-stream).*charset=utf-8/i);
    expect(await answered.text()).toContain('audio-studio-trial');
    // SSE and JSON both gain the charset; one already present is left alone.
    const sse = await withUtf8Charset(new Response('data: “hi”\n\n', {headers: {'content-type': 'text/event-stream'}}));
    expect(sse.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(await sse.text()).toBe('data: “hi”\n\n');
    const json = await withUtf8Charset(new Response('{}', {headers: {'content-type': 'application/json'}}));
    expect(json.headers.get('content-type')).toBe('application/json; charset=utf-8');
    const kept = await withUtf8Charset(Response.json({}));
    expect(kept.headers.get('content-type')).toBe('application/json;charset=utf-8');
  } finally {
    await t.close();
  }
});
