// Settings › Providers & limits for Fish (docs/providers/FISH-SETTINGS.md): the provider rows the
// view reads, the credit limit, Refresh, Disconnect. The service is a mocked fetch; nothing goes out.
import {afterEach, expect, test} from 'bun:test';
import {answer} from '../app';
import {defaultLibrary, readLibrary} from '../production';
import {accountUpdated, fishCredits, limitChanged} from '../provider-settings';
import type {Storage, Store} from '../app.contract.d.ts';

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const NOW = 1_800_000_000_000;
const E = 'http://127.0.0.1:4318';
const store = {get: async () => 'test-only-credential', set: async () => {}} as unknown as Store;
const call = answer as (...args: any[]) => Promise<any>;

function memory() {
  const files = new Map<string, Uint8Array>([
    ['app:/data/production.json', new TextEncoder().encode(JSON.stringify({...defaultLibrary(), connected: true}))],
  ]);
  return {
    fs: {
      flock: async () => ({unlock: async () => {}}),
      readFile: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return value;
      },
      atomicWriteFile: async (path: string, value: Uint8Array) => void files.set(path, value.slice()),
    },
  } as unknown as Storage;
}
const serve = (route: (method: string, path: string, body: any) => [number, unknown]) => {
  const seen: {method: string; path: string; body: any}[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input)),
      method = init.method || 'GET',
      body = init.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({method, path: url.pathname + url.search, body});
    const [status, reply] = route(method, url.pathname + url.search, body);
    return Response.json(reply, {status, headers: {date: new Date(NOW).toUTCString()}});
  }) as typeof fetch;
  return seen;
};
const fish = {
  provider: 'fish',
  configured: true,
  error: '',
  managedKey: false,
  unit: 'credits',
  cap: 50000,
  used: 1200,
  reserved: 300,
  charged: 1200,
  available: 48500,
  account: {plan: 'Plus', remaining: 182345, perCallTextLimit: 2000, checkedAt: NOW - 2 * 60000},
  accountError: '',
  limitChangedAt: NOW - 3600_000,
  limitChangedBy: 'Josh’s Mac',
  fishProvider: 'api',
  apiKeyConfigured: true,
  apiKeySource: 'ui',
  apiKeyError: '',
};
const openai = {
  provider: 'openai',
  configured: false,
  error: '',
  managedKey: false,
  unit: 'usd_micros',
  cap: 0,
  used: 0,
  reserved: 0,
  charged: 0,
  available: 0,
};

test('the provider rows carry exactly the view’s fields, with the Fish account flattened', async () => {
  serve(() => [200, {revision: 3, providers: [openai, fish], extra: true}]);
  const settings = await call('providerSettings', [E], store, memory());
  expect(settings.ok).toBe(true);
  expect(settings.revision).toBe(3);
  expect(settings.providers.find((p: any) => p.provider === 'fish')).toEqual({
    provider: 'fish',
    configured: true,
    error: '',
    managedKey: false,
    unit: 'credits',
    cap: 50000,
    used: 1200,
    reserved: 300,
    charged: 1200,
    available: 48500,
    unlimited: false,
    hasAccount: true,
    plan: 'Plus',
    remaining: 182345,
    updated: 'Updated 2 minutes ago',
    accountError: '',
    limitChanged: 'Changed 1 hour ago on Josh’s Mac',
    fishProvider: 'api',
    apiKeyConfigured: true,
    apiKeySource: 'ui',
    apiKeyError: '',
  });
  expect(settings.providers.find((p: any) => p.provider === 'openai')).toMatchObject({
    hasAccount: false,
    plan: '',
    remaining: 0,
    updated: '',
    accountError: '',
    fishProvider: '',
    apiKeyConfigured: false,
    apiKeySource: '',
  });
});

test('a service without the HTTP API path reports no Fish path, which hides the API card', async () => {
  const {fishProvider: _p, apiKeyConfigured: _c, apiKeySource: _s, apiKeyError: _e, ...old} = fish;
  serve(() => [200, {revision: 1, providers: [old, {...openai, fishProvider: 'api', apiKeyConfigured: true}]}]);
  const rows = (await call('providerSettings', [E], store, memory())).providers;
  expect(rows[0]).toMatchObject({fishProvider: '', apiKeyConfigured: false, apiKeySource: '', apiKeyError: ''});
  // Only Fish's row carries them.
  expect(rows[1]).toMatchObject({fishProvider: '', apiKeyConfigured: false});
});

test('a failed balance read keeps the last account and says why', async () => {
  serve(() => [
    200,
    {revision: 1, providers: [{...fish, account: null, accountError: 'Fish Audio didn’t answer. Try again.'}]},
  ]);
  const [row] = (await call('providerSettings', [E], store, memory())).providers;
  expect(row).toMatchObject({hasAccount: false, updated: '', accountError: 'Fish Audio didn’t answer. Try again.'});
});

test('Updated reads in plain words on the service clock', () => {
  expect(accountUpdated(NOW - 10_000, NOW)).toBe('Updated just now');
  expect(accountUpdated(NOW - 60_000, NOW)).toBe('Updated 1 minute ago');
  expect(accountUpdated(NOW - 3 * 3600_000, NOW)).toBe('Updated 3 hours ago');
  expect(accountUpdated(NOW - 30 * 3600_000, NOW)).toBe('Updated yesterday');
  expect(accountUpdated(0, NOW)).toBe('');
  expect(accountUpdated(NOW, Number.NaN)).toBe('Updated just now');
});

test('Changed says when the credit limit last changed and on which device', () => {
  expect(limitChanged(NOW - 5 * 60_000, 'Josh’s Mac', NOW)).toBe('Changed 5 minutes ago on Josh’s Mac');
  expect(limitChanged(NOW - 10_000, 'Owner', NOW)).toBe('Changed just now');
  expect(limitChanged(NOW - 30 * 3600_000, null, NOW)).toBe('Changed yesterday');
  expect(limitChanged(null, null, NOW)).toBe('');
  expect(limitChanged(undefined, 'Josh’s Mac', NOW)).toBe('');
});

test('the Fish limit is whole credits, sent with the key kept', async () => {
  expect(fishCredits('25,000')).toBe(25000);
  expect(fishCredits(' 0 ')).toBe(0);
  expect(() => fishCredits('12.5')).toThrow('Enter the limit as a whole number of credits.');
  expect(() => fishCredits('2000000000')).toThrow('The limit must be between 0 and 1,000,000,000 credits.');
  const seen = serve((method, path) =>
    method === 'POST' && path === '/v1/providers/settings' ? [200, {revision: 4, providers: [fish]}] : [404, {}],
  );
  expect(await call('saveProviderSettings', [E, '', 3, 'fish', 'keep', '', '25,000', ''], store, memory())).toEqual({
    ok: true,
    error: '',
  });
  expect(seen).toEqual([
    {
      method: 'POST',
      path: '/v1/providers/settings',
      body: {expectedRevision: 3, provider: 'fish', key: {action: 'keep'}, cap: 25000},
    },
  ]);
  expect((await call('saveProviderSettings', [E, '', 3, 'fish', 'keep', '', '1.5', ''], store, memory())).error).toBe(
    'Enter the limit as a whole number of credits.',
  );
});

test('the HTTP API card sends the path and a new or removed Fish key, and nothing it was not given', async () => {
  const seen = serve((method, path) =>
    method === 'POST' && path === '/v1/providers/settings' ? [200, {revision: 5, providers: [fish]}] : [404, {}],
  );
  const save = (args: unknown[]) => call('saveProviderSettings', [E, '', 4, 'fish', ...args], store, memory());
  expect(await save(['replace', 'test-fish-key-0003', '50,000', 'api'])).toEqual({ok: true, error: ''});
  expect(await save(['remove', '', '50,000', 'mcp'])).toEqual({ok: true, error: ''});
  expect(await save(['keep', '', '50,000', ''])).toEqual({ok: true, error: ''});
  expect(seen.map(s => s.body)).toEqual([
    {
      expectedRevision: 4,
      provider: 'fish',
      key: {action: 'replace', value: 'test-fish-key-0003'},
      cap: 50000,
      fishProvider: 'api',
    },
    {expectedRevision: 4, provider: 'fish', key: {action: 'remove'}, cap: 50000, fishProvider: 'mcp'},
    {expectedRevision: 4, provider: 'fish', key: {action: 'keep'}, cap: 50000},
  ]);
  // A path is Fish's only, and only mcp or api.
  expect((await save(['keep', '', '1', 'http'])).error).toBe('Choose how Fish voices are sent.');
  expect(
    (await call('saveProviderSettings', [E, '', 4, 'openai', 'keep', '', '1', 'api'], store, memory())).error,
  ).toBe('Choose how Fish voices are sent.');
  expect(seen).toHaveLength(3);
});

test('Refresh asks the service for a fresh Fish balance', async () => {
  const seen = serve(() => [200, {revision: 1, providers: [fish, openai]}]);
  expect(await call('refreshFishAccount', [E, ''], store, memory())).toEqual({ok: true, error: ''});
  expect(seen.map(s => `${s.method} ${s.path}`)).toEqual(['GET /v1/providers?refresh=fish']);
});

test('Check key reads the cached status only, so it never contacts Fish, and returns no key', async () => {
  const seen = serve(() => [200, {revision: 1, providers: [fish, openai]}]);
  expect(await call('checkFishApiKey', [E, ''], store, memory())).toEqual({
    ok: true,
    error: '',
    configured: true,
    source: 'ui',
    problem: '',
  });
  expect(seen.map(s => `${s.method} ${s.path}`)).toEqual(['GET /v1/providers?account=cached']);
  serve(() => [200, {revision: 1, providers: [{...fish, apiKeySource: 'env', apiKeyError: 'not a valid key'}]}]);
  expect(await call('checkFishApiKey', [E, ''], store, memory())).toMatchObject({
    source: 'env',
    problem: 'not a valid key',
  });
  const {fishProvider: _p, ...old} = fish;
  serve(() => [200, {revision: 1, providers: [old]}]);
  expect((await call('checkFishApiKey', [E, ''], store, memory())).error).toBe(
    'This service has no Fish HTTP API settings. Update the service first.',
  );
});

test('Disconnect signs the service out and the library reads not connected', async () => {
  const storage = memory();
  const seen = serve((method, path) =>
    method === 'POST' && path === '/v1/fish/disconnect' ? [200, {connected: false}] : [404, {}],
  );
  expect(await call('disconnectFish', [E, ''], store, storage)).toEqual({ok: true, error: ''});
  expect(seen).toEqual([{method: 'POST', path: '/v1/fish/disconnect', body: {}}]);
  expect((await readLibrary(storage)).connected).toBe(false);
  serve(() => [500, {error: 'Fish Audio is busy.'}]);
  expect(await call('disconnectFish', [E, ''], store, memory())).toEqual({ok: false, error: 'Fish Audio is busy.'});
});

test('the key providers’ availability skips the Fish row', async () => {
  const storage = memory();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    return Response.json(
      path === '/v1/status'
        ? {connected: true, budget: 50000, reserved: 1500}
        : {revision: 1, providers: [fish, {...openai, configured: true, available: 5}]},
    );
  }) as typeof fetch;
  expect(await call('refreshServiceSettings', [E, ''], store, storage)).toEqual({ok: true, error: ''});
  const library = await readLibrary(storage);
  expect(library.providerStatus).toEqual({openai: {configured: true, available: 5}});
  expect(library.remaining).toBe(48500);
});
