/** Live sync: the web console follows GET /v1/events and reads the library again when it changes. */
import {test, expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

type El = {
  textContent: string;
  hidden: boolean;
  value: string;
  children: unknown[];
  append: () => void;
  replaceChildren: () => void;
  onclick?: () => unknown;
};
const element = (): El => ({
  textContent: '',
  hidden: false,
  value: '',
  children: [],
  append: () => {},
  replaceChildren: () => {},
});

test('the console opens one change feed after sign-in and re-reads on library, production and settings changes', async () => {
  const script = readFileSync(join(import.meta.dir, 'console.html'), 'utf8')
    .split('<script>')[1]!
    .split('</script>')[0]!;
  const byId = new Map<string, El>();
  const document = {
    getElementById: (id: string) => byId.get(id) ?? byId.set(id, element()).get(id)!,
    createElement: () => element(),
  };
  const reads: string[] = [];
  const fetch = async (path: string) => {
    reads.push(path);
    const body =
      path === '/v1/status'
        ? {budget: 100, reserved: 0}
        : path === '/v1/library'
          ? {archiving: false, shows: [], episodes: []}
          : {providers: []};
    return {status: 200, ok: true, json: async () => body};
  };
  const feeds: {url: string; on: Map<string, (e: {data: string}) => void>; source: {readyState: number}}[] = [];
  class EventSource {
    readyState = 1;
    on = new Map<string, (e: {data: string}) => void>();
    constructor(url: string) {
      feeds.push({url, on: this.on, source: this});
    }
    addEventListener(type: string, fn: (e: {data: string}) => void) {
      this.on.set(type, fn);
    }
  }
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  new Function('document', 'fetch', 'location', 'history', 'crypto', 'confirm', 'EventSource', script)(
    document,
    fetch,
    {hash: '', assign: () => {}},
    {replaceState: () => {}},
    crypto,
    () => true,
    EventSource,
  );
  await wait(10);
  expect(feeds.map(f => f.url)).toEqual(['/v1/events']);
  const libraryReads = () => reads.filter(p => p === '/v1/library').length;
  const jobReads = () => reads.filter(p => p === '/v1/status').length;
  const change = (...topics: string[]) =>
    feeds[0]!.on.get('change')!({data: JSON.stringify({seq: 1, changes: topics.map(topic => ({topic}))})});

  // Listening is the apps' business, not the console's. Notes change the review counts, not the job list.
  const first = libraryReads(),
    firstJobs = jobReads();
  change('episode:e1/listening');
  await wait(350);
  expect(libraryReads()).toBe(first);
  change('episode:e1/notes');
  await wait(350);
  expect(libraryReads()).toBe(first + 1);
  expect(jobReads()).toBe(firstJobs);
  const before = libraryReads();

  // A burst of production changes is one read, a moment later. The Fish settings form, which may hold an unsaved
  // choice, is not read again.
  const fishReads = () => reads.filter(p => p.startsWith('/v1/providers')).length,
    fishBefore = fishReads();
  change('library');
  change('episode:e1/status');
  await wait(350);
  expect(libraryReads()).toBe(before + 1);
  expect(fishReads()).toBe(fishBefore);
  // A standalone Fish job finishing updates the job list.
  const statusBefore = jobReads();
  change('jobs');
  await wait(350);
  expect(jobReads()).toBe(statusBefore + 1);
  change('settings');
  await wait(350);
  expect(jobReads()).toBe(statusBefore + 2);
  expect(fishReads()).toBe(fishBefore);
  // Reading again opens no second feed.
  expect(feeds.length).toBe(1);

  // The service restarted or the feed fell behind: read everything once.
  feeds[0]!.on.get('reset')!({data: '{}'});
  await wait(350);
  expect(libraryReads()).toBe(before + 4);

  // The session ended: the service refused the reconnect and the browser gave up. Signing in again reopens it.
  feeds[0]!.source.readyState = 2;
  feeds[0]!.on.get('error')!({data: ''});
  byId.get('status')!.onclick?.();
  await wait(20);
  expect(feeds.length).toBe(2);
});

test('the console can remove and restore the Fish limit without changing the key or path', async () => {
  const script = readFileSync(join(import.meta.dir, 'console.html'), 'utf8')
    .split('<script>')[1]!
    .split('</script>')[0]!;
  const elements = new Map<string, El & {checked?: boolean}>();
  const get = (id: string) => elements.get(id) ?? elements.set(id, element()).get(id)!;
  let cap: number | null = 100;
  const writes: unknown[] = [];
  const fetch = async (path: string, init: {body?: string}) => {
    if (init.body) {
      const body = JSON.parse(init.body);
      writes.push(body);
      cap = body.cap === 'unlimited' ? null : body.cap;
    }
    const result =
      path === '/v1/status'
        ? {budget: cap, reserved: 40}
        : path === '/v1/library'
          ? {episodes: [], shows: []}
          : {revision: writes.length, providers: [{provider: 'fish', fishProvider: 'api', cap}]};
    return {ok: true, status: 200, json: async () => result};
  };
  new Function('document', 'fetch', 'location', 'crypto', 'EventSource', script)(
    {getElementById: get, createElement: element},
    fetch,
    {hash: ''},
    crypto,
    undefined,
  );
  await Bun.sleep(10);
  expect(get('fishcap').value).toBe('100');
  get('fishkey').value = 'unsaved';
  get('fishunlimited').checked = true;
  await get('checkfish').onclick?.();
  expect(get('fishunlimited').checked).toBe(true);
  await get('savecap').onclick?.();
  expect(writes).toEqual([{provider: 'fish', expectedRevision: 0, key: {action: 'keep'}, cap: 'unlimited'}]);
  expect(get('limit').textContent).toContain('No limit');
  expect(get('limit').textContent).toContain('40');
  expect(get('fishkey').value).toBe('unsaved');
  get('fishkey').value = '';
  get('fishpath').value = 'mcp';
  await get('savefish').onclick?.();
  expect(writes[1]).toMatchObject({fishProvider: 'mcp', cap: 'unlimited'});
  get('fishunlimited').checked = false;
  get('fishcap').value = '';
  await get('savecap').onclick?.();
  expect(writes.length).toBe(2);
  get('fishcap').value = '0';
  await get('savecap').onclick?.();
  expect(writes[2]).toEqual({provider: 'fish', expectedRevision: 2, key: {action: 'keep'}, cap: 0});
  expect(get('limit').textContent).toContain('0 credits');
});
