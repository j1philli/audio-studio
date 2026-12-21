/** Fish settings (docs/providers/FISH-SETTINGS.md): credit limit, account balance and disconnect. */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import type {CallToolResult, Tool} from '@modelcontextprotocol/client';
import {createService} from './server';
import {FishAccount, parseCreditBalance, type FishBalanceSource} from './fish-account';
import {FISH_CREDIT_CAP} from './limits';
import {quoteEpisode} from './credit-plan';

const origin = 'http://127.0.0.1:4318',
  token = 'fish-settings-owner';
const balanceTool: Tool = {
  name: 'get_credit_balance',
  description:
    "Get the authenticated user's Fish Audio plan, remaining package credits, and the per-call TTS text budget",
  inputSchema: {type: 'object', properties: {}},
};
const balance = (structuredContent: Record<string, unknown>): CallToolResult => ({
  content: [{type: 'text', text: JSON.stringify(structuredContent)}],
  structuredContent,
});
const ttsSchema = {
  type: 'object',
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  required: ['text'],
  additionalProperties: true,
};

function service(
  fishCalls: string[] = [],
  result: () => Promise<CallToolResult> = async () => balance({plan: 'Plus', remaining_credits: 250000}),
) {
  const dir = mkdtempSync(tmpdir() + '/studio-fish-settings-'),
    fish = {
      tools: async () => [balanceTool, {name: 'text_to_speech', inputSchema: ttsSchema}],
      call: async (name: string) => {
        fishCalls.push(name);
        if (name !== 'get_credit_balance') throw new Error('Only the balance may be read in these tests.');
        return result();
      },
      begin: async () => 'https://fish.invalid/authorize',
      finish: async () => {},
      disconnect: () => {},
    },
    app = createService({dir, token, origin, fish: fish as any, providerKeys: {}});
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const request = async (path: string, body?: unknown) => {
    const response = await app.fetch(
      new Request(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
    return {status: response.status, body: (await response.json()) as any};
  };
  const fishEntry = async (query = '') =>
    (await request('/v1/providers' + query)).body.providers.find((p: any) => p.provider === 'fish');
  return {
    app,
    dir,
    request,
    fishEntry,
    async close() {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('library refresh includes current credit totals without listing jobs or rereading each episode', async () => {
  const t = service();
  try {
    const {production, store, sync} = t.app;
    const show = production.saveShow({name: 'Signal', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]});
    const prepare = (key: string) =>
      production.prepare({requestKey: key, showId: show.id, title: key, script: 'Maya: Hello.'});
    const draft = prepare('draft'),
      published = prepare('published');
    store.db.query('INSERT INTO cloud_heads VALUES(?,?)').run(published.id, 'a'.repeat(64));
    store.setShowFishLimit(show.id, 100);
    const job = store.enqueue({text: 'Welcome'}, 'welcome');
    const {jobs, ...summary} = (await t.request('/v1/status')).body;
    expect(jobs).toHaveLength(1);
    expect(summary.reserved).toBe(job.reserved);
    const legacy = (await t.request('/v1/library')).body;
    expect(legacy).not.toHaveProperty('status');
    expect(legacy.episodes).toMatchObject([
      {id: published.id, status: 'ready_for_review'},
      {id: draft.id, status: 'draft'},
    ]);
    store.list = () => {
      throw new Error('Unexpected job history read');
    };
    sync.versions.head = () => {
      throw new Error('Unexpected per-episode lookup');
    };
    expect((await t.request('/v1/status?jobs=0')).body).toEqual(summary);
    expect((await t.request('/v1/library?status=1')).body).toEqual({...legacy, status: summary});
  } finally {
    await t.close();
  }
});

test('an existing install keeps the 10,000-credit Fish limit until the owner sets one', async () => {
  const t = service();
  try {
    const fish = await t.fishEntry();
    expect(fish).toEqual({
      provider: 'fish',
      configured: false,
      error: '',
      managedKey: false,
      unit: 'credits',
      cap: FISH_CREDIT_CAP,
      used: 0,
      reserved: 0,
      charged: 0,
      available: 10000,
      limitChangedAt: null,
      limitChangedBy: null,
      account: null,
      accountError: '',
      // DEV-42: the global Fish path (MCP until the owner chooses the API) and whether an API key is set.
      fishProvider: 'mcp',
      apiKeyConfigured: false,
      apiKeySource: null,
      apiKeyError: '',
    });
    expect((await t.request('/v1/status')).body.budget).toBe(10000);
    expect(t.app.store.fishLimit()).toBe(10000);
  } finally {
    await t.close();
  }
});

test('Fish settings round-trip through the shared revision, refuse bad keys and bound the limit', async () => {
  const t = service();
  try {
    const saved = await t.request('/v1/providers/settings', {
      expectedRevision: 0,
      provider: 'fish',
      key: {action: 'keep'},
      cap: 250000,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.revision).toBe(1);
    expect(saved.body.providers.find((p: any) => p.provider === 'fish')).toMatchObject({
      cap: 250000,
      available: 250000,
    });
    expect((await t.fishEntry()).cap).toBe(250000);
    expect((await t.request('/v1/status')).body.budget).toBe(250000);
    // The OpenAI and xAI dollar limits are untouched.
    expect(t.app.providerJournal.limit('openai')).toBe(0);
    const stale = await t.request('/v1/providers/settings', {
      expectedRevision: 0,
      provider: 'fish',
      key: {action: 'keep'},
      cap: 1,
    });
    expect(stale.status).toBeGreaterThanOrEqual(400);
    expect(stale.body.error).toContain('changed on another device');
    // DEV-42: Fish's key is now its optional HTTP API key (fish-api.test.ts covers saving it); a malformed
    // key and an unknown path are still refused.
    for (const bad of [
      {expectedRevision: 1, provider: 'fish', key: {action: 'replace', value: 'two words'}, cap: 1},
      {expectedRevision: 1, provider: 'fish', key: {action: 'keep'}, cap: 1, fishProvider: 'http'},
      {expectedRevision: 1, provider: 'fish', key: {action: 'keep'}, cap: 1000000001},
      {expectedRevision: 1, provider: 'fish', key: {action: 'keep'}, cap: -1},
      {expectedRevision: 1, provider: 'fish', key: {action: 'keep'}, cap: 1.5},
    ])
      expect((await t.request('/v1/providers/settings', bad)).status).toBe(400);
    expect(t.app.providerConfig.revision()).toBe(1);
    const zero = await t.request('/v1/providers/settings', {
      expectedRevision: 1,
      provider: 'fish',
      key: {action: 'keep'},
      cap: 0,
    });
    expect(zero.body.providers.find((p: any) => p.provider === 'fish').cap).toBe(0);
    const max = t.app.providerConfig.update({
      expectedRevision: 2,
      provider: 'fish',
      key: {action: 'keep'},
      cap: 1000000000,
    });
    expect(max.providers.find(p => p.provider === 'fish')!.cap).toBe(1000000000);
    expect(
      t.app.store.db
        .query("SELECT provider,cap,key_action FROM provider_configuration_events WHERE provider='fish'")
        .all(),
    ).toEqual([
      {provider: 'fish', cap: 250000, key_action: 'keep'},
      {provider: 'fish', cap: 0, key_action: 'keep'},
      {provider: 'fish', cap: 1000000000, key_action: 'keep'},
    ]);
  } finally {
    await t.close();
  }
});

test('No limit lets a blocked episode generate, keeps usage and respects show and request budgets', async () => {
  const t = service();
  try {
    const {production, store} = t.app;
    const show = production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'maya', personality: 'Warm'}]});
    const draft = production.prepare({
      requestKey: 'limit',
      showId: show.id,
      title: 'Limit',
      script: 'Maya: Hello.',
      pause: 0,
    });
    const save = (expectedRevision: number, cap: unknown) =>
      t.request('/v1/providers/settings', {expectedRevision, provider: 'fish', key: {action: 'keep'}, cap});
    expect((await save(0, 0)).status).toBe(200);
    await expect(production.generate(draft.id, 1)).rejects.toMatchObject({code: 'insufficient_credits'});
    expect((await quoteEpisode(production, draft.id)).fits).toBe(false);
    for (const bad of [null, undefined, -1, '0', false]) expect((await save(1, bad)).status).toBe(400);
    expect((await save(1, 'unlimited')).status).toBe(200);
    expect(await t.fishEntry()).toMatchObject({cap: null, available: null, used: 0});
    expect((await t.request('/v1/status')).body).toMatchObject({budget: null, fish: {available: null}});
    expect(await quoteEpisode(production, draft.id)).toMatchObject({
      creditLimit: null,
      available: null,
      fits: true,
      shortBy: 0,
      fitsThrough: '1',
    });
    await expect(production.generate(draft.id, 1, {maxCredits: 1})).rejects.toThrow('maxCredits');
    expect(() => store.enqueue({text: 'Budget'}, 'direct', 1)).toThrow('Fish credit limit');
    store.setShowFishLimit(show.id, 1);
    expect((await t.request('/v1/status')).body.fish.showAvailable).toEqual({[show.id]: 1});
    expect(await quoteEpisode(production, draft.id)).toMatchObject({creditLimit: null, available: 1, fits: false});
    await expect(production.generate(draft.id, 1)).rejects.toThrow("this show's 1-credit limit");
    store.setShowFishLimit(show.id, null);
    const generated = await production.generate(draft.id, 1);
    expect(generated).toMatchObject({creditLimit: null, remaining: null, status: 'generating'});
    const id = generated.lines[0].jobId;
    expect(store.used()).toBeGreaterThan(0);
    expect(store.applyFishQuote(id, 1000000001)).toBe(true);
    expect(await t.fishEntry()).toMatchObject({reserved: 1000000001, available: null});
    store.update(id, 'succeeded', {result: {}});
    expect((await save(2, 5)).status).toBe(200);
    expect(await t.fishEntry()).toMatchObject({cap: 5, available: 0, used: 1000000001, reserved: 0});
    expect(() => store.enqueue({text: 'Again'}, 'again')).toThrow('Fish credit limit');
    expect(store.db.query("SELECT cap FROM fish_limit_changes WHERE scope='owner' ORDER BY sequence").all()).toEqual([
      {cap: 0},
      {cap: null},
      {cap: 5},
    ]);
  } finally {
    await t.close();
  }
});

test('a lowered Fish limit blocks new reservations everywhere but leaves in-flight work alone', async () => {
  const t = service();
  try {
    const {app} = t;
    const show = app.production.saveShow({
      name: 'Show',
      cast: [{name: 'Maya', voiceId: 'voice-maya', personality: 'Warm'}],
    });
    // Above the old 10,000 default: a raised limit is honoured, not silently capped.
    app.providerConfig.update({expectedRevision: 0, provider: 'fish', key: {action: 'keep'}, cap: 30000});
    const big = app.production.prepare({
      requestKey: 'big',
      showId: show.id,
      title: 'Big',
      script: 'Maya: ' + 'x'.repeat(12000),
      pause: 0,
    });
    const generating = await app.production.generate(big.id, 1);
    expect(generating.status).toBe('generating');
    const reserved = app.store.used();
    expect(reserved).toBeGreaterThan(10000);
    expect(generating.creditLimit).toBe(30000);
    const jobId = generating.lines[0].jobId;
    // Lower the limit below what is already reserved.
    app.providerConfig.update({expectedRevision: 1, provider: 'fish', key: {action: 'keep'}, cap: 5000});
    expect(app.store.job(jobId).status).toBe('queued');
    expect(app.store.used()).toBe(reserved);
    const fish = await t.fishEntry();
    expect(fish).toMatchObject({cap: 5000, used: 0, reserved, available: 0});
    // Replaying the same request still answers with the existing job instead of failing.
    const job = app.store.job(jobId);
    expect(app.store.enqueue(JSON.parse(job.args), job.request_key).id).toBe(jobId);
    // Every new reservation path refuses: episodes, retakes, legacy direct jobs.
    const small = app.production.prepare({
      requestKey: 'small',
      showId: show.id,
      title: 'Small',
      script: 'Maya: Hi.',
      pause: 0,
    });
    await expect(app.production.generate(small.id, 1)).rejects.toThrow('5,000-credit limit');
    const direct = await t.request('/v1/jobs', {args: {text: 'Hello.'}, requestKey: 'direct'});
    expect(direct.status).toBeGreaterThanOrEqual(400);
    expect(direct.body.error).toContain('Fish credit limit of 5,000');
    // Agents read the same limit.
    expect(app.production.episode(small.id)).toMatchObject({creditLimit: 5000, remaining: 0});
    expect(app.production.takes.list(big.id, '1', 0)).toMatchObject({creditLimit: 5000, remaining: 0});
    expect((await t.request('/v1/status')).body).toMatchObject({budget: 5000, reserved});
    // Finished work moves from reserved to used; the total still counts against the limit.
    app.store.update(jobId, 'succeeded', {result: {project: {duration: 1}}});
    expect(await t.fishEntry()).toMatchObject({used: reserved, reserved: 0, available: 0});
    expect(app.store.job(jobId).status).toBe('succeeded');
    await expect(
      app.production.takes.request(big.id, {lineId: '1', requestKey: 'retake', text: 'Hello again.'}),
    ).rejects.toThrow('Fish credit limit of 5,000');
  } finally {
    await t.close();
  }
});

test('the Fish account is read from get_credit_balance, cached for 60 s, refreshed on request and kept on failure', async () => {
  let now = 1_000_000;
  const calls: string[] = [];
  let next: () => Promise<CallToolResult> = async () =>
    balance({plan: 'Plus', remaining_credits: 123456, per_call_text_limit: 5000});
  const source: FishBalanceSource = {
    connected: () => true,
    tools: async () => [balanceTool],
    call: async (name, args, options) => {
      calls.push(name);
      expect(args).toEqual({});
      expect(options?.timeoutMs).toBe(10000);
      return next();
    },
  };
  const account = new FishAccount(source, {now: () => now});
  const first = await account.read();
  expect(first).toEqual({
    account: {plan: 'Plus', remaining: 123456, perCallTextLimit: 5000, checkedAt: 1_000_000},
    accountError: '',
  });
  now += 59_000;
  expect((await account.read()).account?.remaining).toBe(123456);
  expect(calls).toHaveLength(1);
  next = async () => balance({plan: 'Plus', remaining_credits: 120000});
  expect((await account.read({refresh: true})).account).toEqual({plan: 'Plus', remaining: 120000, checkedAt: now});
  expect(calls).toHaveLength(2);
  now += 60_000;
  next = async () => {
    throw new Error('fetch failed');
  };
  const failed = await account.read();
  expect(failed.account?.remaining).toBe(120000);
  expect(failed.accountError).toBe('The Fish balance could not be read right now. Try Refresh in a moment.');
  // The failure is cached too, so a burst of requests does not hammer Fish.
  expect((await account.read()).accountError).not.toBe('');
  expect(calls).toHaveLength(3);
  next = async () => ({content: [{type: 'text', text: 'Fish is down'}], isError: true});
  expect((await account.read({refresh: true})).accountError).toContain('could not report the credit balance');
  next = async () => balance({plan: 'Plus'});
  expect((await account.read({refresh: true})).accountError).toBe(
    'Fish returned a balance this service does not recognize.',
  );
  next = async () => balance({plan: 'Pro', remaining_credits: 1});
  expect(await account.read({refresh: true})).toMatchObject({account: {plan: 'Pro', remaining: 1}, accountError: ''});
  expect(calls.every(name => name === 'get_credit_balance')).toBe(true);
  account.forget();
  expect(account.snapshot()).toEqual({account: null, accountError: ''});
});

test('a slow balance read returns the cached value within the deadline', async () => {
  let release: (v: CallToolResult) => void = () => {};
  let slow = false;
  const account = new FishAccount(
    {
      connected: () => true,
      tools: async () => [balanceTool],
      call: () =>
        slow
          ? new Promise<CallToolResult>(done => {
              release = done;
            })
          : Promise.resolve(balance({plan: 'Plus', remaining_credits: 42})),
    },
    {timeoutMs: 30},
  );
  await account.read();
  slow = true;
  const started = performance.now();
  const late = await account.read({refresh: true});
  expect(performance.now() - started).toBeLessThan(1000);
  expect(late.account?.remaining).toBe(42);
  expect(late.accountError).toBe('Fish did not answer within 1 s. Try Refresh in a moment.');
  // The read still lands when Fish answers.
  release(balance({plan: 'Plus', remaining_credits: 41}));
  await Bun.sleep(0);
  expect(account.snapshot()).toMatchObject({account: {remaining: 41}, accountError: ''});
});

test('the balance tool result is parsed defensively', () => {
  const at = 5;
  expect(
    parseCreditBalance(balance({plan: {name: 'Creator'}, credits: {remaining: '9,876.5'}, max_text_length: 15000}), at),
  ).toEqual({
    plan: 'Creator',
    remaining: 9876.5,
    perCallTextLimit: 15000,
    checkedAt: at,
  });
  expect(parseCreditBalance({content: [{type: 'text', text: JSON.stringify({tier: 'free', balance: 0})}]}, at)).toEqual(
    {plan: 'free', remaining: 0, checkedAt: at},
  );
  expect(parseCreditBalance(balance({remainingPackageCredits: 7, perCallTtsTextBudget: 2000}), at)).toEqual({
    plan: '',
    remaining: 7,
    perCallTextLimit: 2000,
    checkedAt: at,
  });
  expect(() => parseCreditBalance(balance({remaining_credits: -1}), at)).toThrow('does not recognize');
  expect(() => parseCreditBalance({content: [{type: 'text', text: 'You have lots of credits'}]}, at)).toThrow(
    'does not recognize',
  );
});

test('GET /v1/providers reads the account once per minute and ?refresh=fish forces a fresh read', async () => {
  const calls: string[] = [];
  let fail = false;
  const t = service(calls, async () => {
    if (fail) throw new Error('socket hang up');
    return balance({plan: 'Plus', remaining_credits: 250000 - calls.length});
  });
  try {
    expect((await t.fishEntry()).account).toBeNull();
    expect(calls).toHaveLength(0);
    t.app.store.set('oauth.tokens', {access_token: 'dummy-access', token_type: 'Bearer'});
    const first = await t.fishEntry();
    expect(first.configured).toBe(true);
    expect(first.account).toMatchObject({plan: 'Plus', remaining: 249999});
    expect(typeof first.account.checkedAt).toBe('number');
    expect((await t.fishEntry()).account.remaining).toBe(249999);
    expect(calls).toHaveLength(1);
    expect((await t.fishEntry('?refresh=fish')).account.remaining).toBe(249998);
    fail = true;
    const failed = await t.fishEntry('?refresh=fish');
    expect(failed.account.remaining).toBe(249998);
    expect(failed.accountError).not.toBe('');
    // Settings responses include the cached account without another read.
    const saved = await t.request('/v1/providers/settings', {
      expectedRevision: 0,
      provider: 'fish',
      key: {action: 'keep'},
      cap: 9,
    });
    expect(saved.body.providers.find((p: any) => p.provider === 'fish').account.remaining).toBe(249998);
    expect(calls).toEqual(['get_credit_balance', 'get_credit_balance', 'get_credit_balance']);
    expect(t.app.store.list()).toHaveLength(0);
  } finally {
    await t.close();
  }
});

test('POST /v1/fish/disconnect forgets the Fish sign-in and keeps jobs readable', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-fish-disconnect-'),
    app = createService({dir, token, origin, providerKeys: {}});
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const call = (method: string, path: string) =>
    app.fetch(new Request(origin + path, {method, headers: {Authorization: 'Bearer ' + token}}));
  try {
    const {store} = app;
    store.set('oauth.tokens', {access_token: 'dummy-access', token_type: 'Bearer'});
    store.set('oauth.client', {client_id: 'dummy-client', redirect_uris: [origin + '/oauth/callback']});
    store.set('oauth.clientOrigin', origin);
    store.set('oauth.verifier', 'dummy-verifier');
    store.set('oauth.discovery', {authorizationServerUrl: 'https://fish.invalid'});
    store.set('oauth.state', {state: 'dummy', expires: Date.now() + 60000});
    const job = store.enqueue({text: 'Keep me.'}, 'kept');
    store.update(job.id, 'succeeded', {result: {project: {}}});
    expect(app.providerConfig.status().providers.find(p => p.provider === 'fish')!.configured).toBe(true);
    const response = await call('POST', '/v1/fish/disconnect');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({connected: false});
    for (const key of [
      'oauth.tokens',
      'oauth.client',
      'oauth.clientOrigin',
      'oauth.verifier',
      'oauth.discovery',
      'oauth.state',
    ])
      expect(store.get(key)).toBeUndefined();
    expect(store.db.query("SELECT key FROM settings WHERE key LIKE 'oauth.%'").all()).toEqual([]);
    const providers = (await (await call('GET', '/v1/providers')).json()) as any;
    expect(providers.providers.find((p: any) => p.provider === 'fish')).toMatchObject({
      configured: false,
      account: null,
      accountError: '',
      reserved: 0,
      used: job.reserved,
    });
    expect((await (await call('GET', `/v1/jobs/${job.id}`)).json()) as any).toMatchObject({
      id: job.id,
      status: 'succeeded',
    });
    expect(((await (await call('GET', '/v1/status')).json()) as any).connected).toBe(false);
    // Disconnecting twice is harmless.
    expect((await call('POST', '/v1/fish/disconnect')).status).toBe(200);
  } finally {
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('a prose get_credit_balance reply is read', () => {
  const at = 1_700_000_000_000;
  const reply = (text: string) => ({content: [{type: 'text' as const, text}]});
  expect(
    parseCreditBalance(
      reply('Plan: Plus\nRemaining package credits: 123,456\nPer-call TTS text budget: 15000 UTF-8 bytes'),
      at,
    ),
  ).toEqual({plan: 'Plus', remaining: 123456, perCallTextLimit: 15000, checkedAt: at});
  expect(parseCreditBalance(reply('You have 9,800 package credits remaining on the Free plan.'), at).remaining).toBe(
    9800,
  );
});

test('the live Fish get_credit_balance reply (package balance plus extra) is read', () => {
  const at = 1_700_000_000_000;
  const live = {
    team_id: 'team',
    workspace_id: 'team',
    team_name: 'My Team',
    plan: 'plus',
    package_balance: 215846,
    package_extra_balance: 1000,
    package_cycle_ends_at: '2026-12-12T19:33:58+00:00',
    api_credit_usd: '1.000000',
    tts_max_text_bytes_per_call: 15000,
  };
  const expected = {plan: 'plus', remaining: 216846, perCallTextLimit: 15000, checkedAt: at};
  expect(
    parseCreditBalance({content: [{type: 'text', text: JSON.stringify(live)}], structuredContent: live}, at),
  ).toEqual(expected);
  expect(parseCreditBalance({content: [{type: 'text', text: JSON.stringify(live)}]}, at)).toEqual(expected);
});
