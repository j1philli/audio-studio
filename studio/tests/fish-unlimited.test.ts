// No Fish credit limit: the service takes `cap: "unlimited"` on POST /v1/providers/settings and reads back null
// for cap, available, budget, creditLimit and remaining (a show's own limit keeps `remaining` a number). The app
// must say "No limit", keep it on unrelated saves, and never read null as 0 credits left (which would block
// generation and retakes).
import {afterEach, expect, test} from 'bun:test';
import {answer} from '../app';
import {defaultLibrary, productionView, readLibrary, type Library} from '../production';
import {fishCredits, providerRow} from '../provider-settings';
import type {Storage, Store} from '../app.contract.d.ts';

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const E = 'http://127.0.0.1:4318',
  SHOW = '44000000-0000-4000-8000-000000000001',
  EPISODE = '44000000-0000-4000-8000-000000000002';
const store = {get: async () => 'test-only-credential', set: async () => {}} as unknown as Store;
const call = answer as (...args: any[]) => Promise<any>;

function memory(library: Library = {...defaultLibrary(), connected: true}) {
  const files = new Map<string, Uint8Array>();
  const put = (path: string, value: unknown) => files.set(path, new TextEncoder().encode(JSON.stringify(value)));
  put('app:/data/production.json', library);
  const storage = {
    fs: {
      flock: async () => ({unlock: async () => {}}),
      readFile: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return value.slice();
      },
      stat: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return {size: value.byteLength};
      },
      atomicWriteFile: async (path: string, value: Uint8Array) => void files.set(path, value.slice()),
    },
  } as unknown as Storage;
  return {storage, put};
}
const serve = (route: (method: string, path: string, body: any) => unknown) => {
  const seen: {method: string; path: string; body: any}[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input)),
      method = init.method || 'GET',
      body = init.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({method, path: url.pathname + url.search, body});
    return Response.json(route(method, url.pathname, body));
  }) as typeof fetch;
  return seen;
};
const fish = {
  provider: 'fish',
  configured: true,
  error: '',
  managedKey: false,
  unit: 'credits',
  cap: null,
  used: 1200,
  reserved: 300,
  charged: 1200,
  available: null,
  account: null,
  accountError: '',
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

test('a Fish row with no limit reads unlimited, not a cap of 0', () => {
  expect(providerRow(fish, 0)).toMatchObject({cap: 0, available: 0, used: 1200, reserved: 300, unlimited: true});
  expect(providerRow({...fish, cap: 5000, available: 3500}, 0)).toMatchObject({
    cap: 5000,
    available: 3500,
    unlimited: false,
  });
  // Only Fish has no-limit; another provider's missing cap is still 0.
  expect(providerRow({...openai, cap: null}, 0).unlimited).toBe(false);
});

test('No limit saves as cap "unlimited"; a number restores a limit', async () => {
  expect(fishCredits('unlimited')).toBe('unlimited');
  expect(fishCredits(' Unlimited ')).toBe('unlimited');
  const seen = serve(() => ({revision: 2, providers: [fish]}));
  expect(
    await call('saveProviderSettings', [E, '', 1, 'fish', 'keep', '', 'unlimited', ''], store, memory().storage),
  ).toEqual({ok: true, error: ''});
  expect(
    await call('saveProviderSettings', [E, '', 2, 'fish', 'keep', '', '20,000', ''], store, memory().storage),
  ).toEqual({ok: true, error: ''});
  expect(seen.map(s => s.body.cap)).toEqual(['unlimited', 20000]);
  // OpenAI and xAI have no such choice.
  expect(
    (await call('saveProviderSettings', [E, '', 2, 'openai', 'keep', '', 'unlimited', ''], store, memory().storage)).ok,
  ).toBe(false);
  expect(seen).toHaveLength(2);
});

test('the HTTP API card keeps No limit when it saves the key or path', async () => {
  const seen = serve(() => ({revision: 3, providers: [fish]}));
  expect(
    await call(
      'saveProviderSettings',
      [E, '', 2, 'fish', 'replace', 'test-fish-key-0004', 'unlimited', 'api'],
      store,
      memory().storage,
    ),
  ).toEqual({ok: true, error: ''});
  expect(seen[0].body).toEqual({
    expectedRevision: 2,
    provider: 'fish',
    key: {action: 'replace', value: 'test-fish-key-0004'},
    cap: 'unlimited',
    fishProvider: 'api',
  });
});

const status = (budget: number | null) => ({connected: true, budget, reserved: 1500});

test('a status with no budget is no limit, and generation is not held back by it', async () => {
  const {storage} = memory();
  serve((_m, path) => (path === '/v1/status' ? status(null) : {revision: 1, providers: [fish, openai]}));
  expect(await call('refreshServiceSettings', [E, ''], store, storage)).toEqual({ok: true, error: ''});
  let library = await readLibrary(storage);
  expect(library.unlimited).toBe(true);
  expect(productionView(library)).toMatchObject({unlimited: true, remaining: 0});
  // Back to a numeric limit.
  serve((_m, path) => (path === '/v1/status' ? status(50000) : {revision: 1, providers: [fish, openai]}));
  expect(await call('refreshServiceSettings', [E, ''], store, storage)).toEqual({ok: true, error: ''});
  library = await readLibrary(storage);
  expect(library.unlimited).toBe(false);
  expect(productionView(library)).toMatchObject({unlimited: false, remaining: 48500});
});

const remoteLibrary = {shows: [], episodes: []};
test('library pulls use one request and manual refresh skips the upstream Fish balance read', async () => {
  for (const verb of ['pullLibrary', 'refreshProduction']) {
    const {storage} = memory();
    const requests = serve((_m, path) =>
      path === '/v1/library'
        ? {...remoteLibrary, status: {...status(9000), fish: {showAvailable: {[SHOW]: 300}}}}
        : {revision: 1, providers: [openai]},
    );
    expect((await call(verb, [E, '', 's'], store, storage)).ok).toBe(true);
    expect(requests.map(r => r.path)).toEqual(
      verb === 'pullLibrary' ? ['/v1/library?status=1'] : ['/v1/library?status=1', '/v1/providers?account=cached'],
    );
    expect(await readLibrary(storage)).toMatchObject({connected: true, remaining: 7500, showAvailable: {[SHOW]: 300}});
  }
});

test('a library pull or refresh reads no budget as no limit', async () => {
  for (const verb of ['pullLibrary', 'refreshProduction']) {
    const {storage} = memory();
    serve((_m, path) =>
      path === '/v1/status'
        ? status(null)
        : path === '/v1/library'
          ? remoteLibrary
          : {revision: 1, providers: [openai]},
    );
    expect((await call(verb, [E, '', 's'], store, storage)).ok).toBe(true);
    expect(productionView(await readLibrary(storage))).toMatchObject({unlimited: true, remaining: 0});
    serve((_m, path) =>
      path === '/v1/status'
        ? status(9000)
        : path === '/v1/library'
          ? remoteLibrary
          : {revision: 1, providers: [openai]},
    );
    expect((await call(verb, [E, '', 's'], store, storage)).ok).toBe(true);
    expect(productionView(await readLibrary(storage))).toMatchObject({unlimited: false, remaining: 7500});
  }
});

function prepared(remaining: number | null | undefined) {
  return {
    id: EPISODE,
    title: 'The first listen',
    show: {id: SHOW, name: 'Signal & Sound', revision: 1},
    status: 'draft',
    lines: [],
    reserved: 40,
    created: 0,
    ...(remaining === undefined
      ? {}
      : {remaining, creditLimit: null, showCreditLimit: remaining === null ? null : 1000}),
  };
}
async function prepare(library: Library, remaining: number | null | undefined) {
  const {storage} = memory(library);
  serve(() => prepared(remaining));
  const before = await readLibrary(storage);
  expect((await call('prepareProduction', [before.selectedShow, before.draft.id, E, '', 's'], store, storage)).ok).toBe(
    true,
  );
  return productionView(await readLibrary(storage));
}

test('a show’s own limit counts for its draft when the service has no limit', async () => {
  const unlimited = {...defaultLibrary(), connected: true, unlimited: true, remaining: 0};
  // The prepared episode's show has a limit: what is left under it, not "no limit".
  expect(await prepare(unlimited, 700)).toMatchObject({episodeId: EPISODE, unlimited: false, remaining: 700});
  // Neither has one.
  expect(await prepare(unlimited, null)).toMatchObject({episodeId: EPISODE, unlimited: true});
  // An older service says nothing about the episode: the global reading stands.
  expect(await prepare(unlimited, undefined)).toMatchObject({unlimited: true});
  // With a global limit too, the smaller one counts (the show's is as of its prepare).
  const limited = {...defaultLibrary(), connected: true, remaining: 500};
  expect(await prepare(limited, 700)).toMatchObject({unlimited: false, remaining: 500});
  expect(await prepare({...limited, remaining: 5000}, 700)).toMatchObject({unlimited: false, remaining: 700});
  expect(await prepare(limited, null)).toMatchObject({unlimited: false, remaining: 500});
});

test('editing the draft forgets its prepared show limit', async () => {
  const {storage} = memory({...defaultLibrary(), connected: true, unlimited: true, remaining: 0});
  serve(() => prepared(700));
  const before = await readLibrary(storage);
  await call('prepareProduction', [before.selectedShow, before.draft.id, E, '', 's'], store, storage);
  expect(productionView(await readLibrary(storage)).unlimited).toBe(false);
  const after = await readLibrary(storage);
  expect(
    (await call('draftField', [after.selectedShow, after.draft.id, 'title', 'Retitled', 's'], store, storage)).ok,
  ).toBe(true);
  expect(productionView(await readLibrary(storage))).toMatchObject({episodeId: '', unlimited: true});
});

test('the retake panel reads a null remaining as no limit and a number as credits left', async () => {
  const {storage, put} = memory();
  const src = 'episode:' + EPISODE;
  const {makeProject} = await import('../model');
  const {openDocument} = await import('../model');
  const {packDocument} = await import('../document-codec');
  const job = '44000000-0000-4000-8000-000000000003',
    p = {...makeProject(), src, showId: '1'};
  p.assets = p.assets.map(a => ({...a, id: '1', src: `app:/data/${job}.wav`}));
  p.segments = p.segments.map(c => ({...c, assetId: '1'}));
  put('app:/data/project.json', packDocument(openDocument(p)));
  const clip = '1';
  const panel = async (remaining: unknown) => {
    put('app:/data/takes.json', {
      nextRequest: 1,
      entries: {
        [`${src}:${clip}`]: {audioRevision: 0, total: 0, takes: [], ...(remaining === undefined ? {} : {remaining})},
      },
    });
    return call('takePanel', [src, p.revision, clip, 3], store, storage);
  };
  expect(await panel(null)).toMatchObject({error: '', remaining: 0, unlimited: true});
  expect(await panel(320)).toMatchObject({error: '', remaining: 320, unlimited: false});
  // An older cache (or service) without it: 0 left, as before.
  expect(await panel(undefined)).toMatchObject({remaining: 0, unlimited: false});
});

test('removing the global cap unblocks an already prepared draft on refresh', async () => {
  const {storage} = memory({...defaultLibrary(), connected: true, remaining: 0});
  serve(() => ({...prepared(0), creditLimit: 50, showCreditLimit: null}));
  const before = await readLibrary(storage);
  await call('prepareProduction', [before.selectedShow, before.draft.id, E, '', 's'], store, storage);
  const refresh = async (showAvailable: Record<string, number>) => {
    serve((_m, path) =>
      path === '/v1/status' ? {...status(null), fish: {showAvailable}} : {revision: 2, providers: [fish]},
    );
    expect(await call('refreshServiceSettings', [E, ''], store, storage)).toEqual({ok: true, error: ''});
    return productionView(await readLibrary(storage));
  };
  expect(await refresh({})).toMatchObject({episodeId: EPISODE, unlimited: true});
  expect(await refresh({[SHOW]: 8})).toMatchObject({unlimited: false, remaining: 8});
  expect(await refresh({})).toMatchObject({unlimited: true});
});

test('saving the Fish limit updates what Generate reads at once', async () => {
  const {storage} = memory({...defaultLibrary(), connected: true, remaining: 8500});
  serve(() => ({revision: 2, providers: [fish, openai]}));
  expect((await call('saveProviderSettings', [E, '', 1, 'fish', 'keep', '', 'unlimited', ''], store, storage)).ok).toBe(
    true,
  );
  expect(productionView(await readLibrary(storage))).toMatchObject({unlimited: true, remaining: 0});
  serve(() => ({revision: 3, providers: [{...fish, cap: 30000, available: 28500}, openai]}));
  expect((await call('saveProviderSettings', [E, '', 2, 'fish', 'keep', '', '30000', ''], store, storage)).ok).toBe(
    true,
  );
  expect(productionView(await readLibrary(storage))).toMatchObject({unlimited: false, remaining: 28500});
  // An OpenAI save leaves the Fish reading alone.
  serve(() => ({revision: 4, providers: [fish, openai]}));
  expect((await call('saveProviderSettings', [E, '', 3, 'openai', 'keep', '', '5', ''], store, storage)).ok).toBe(true);
  expect(productionView(await readLibrary(storage))).toMatchObject({unlimited: false, remaining: 28500});
});

test('a global zero at prepare cannot overwrite the show budget after saving No limit', async () => {
  const {storage} = memory({...defaultLibrary(), connected: true, remaining: 0, showAvailable: {[SHOW]: 700}});
  serve(() => ({...prepared(0), creditLimit: 0, showCreditLimit: 1000}));
  const before = await readLibrary(storage);
  await call('prepareProduction', [before.selectedShow, before.draft.id, E, '', 's'], store, storage);
  serve(() => ({revision: 2, providers: [fish]}));
  await call('saveProviderSettings', [E, '', 1, 'fish', 'keep', '', 'unlimited', ''], store, storage);
  expect(productionView(await readLibrary(storage))).toMatchObject({unlimited: false, remaining: 700});
});
