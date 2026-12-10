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
};
const element = (): El => ({
  textContent: '',
  hidden: false,
  value: '',
  children: [],
  append: () => {},
  replaceChildren: () => {},
});

test('the console opens one change feed after sign-in and re-reads on library and production changes only', async () => {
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
  const feeds: {url: string; on: Map<string, (e: {data: string}) => void>}[] = [];
  class EventSource {
    on = new Map<string, (e: {data: string}) => void>();
    constructor(url: string) {
      feeds.push({url, on: this.on});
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
  const before = libraryReads();
  const change = (...topics: string[]) =>
    feeds[0]!.on.get('change')!({data: JSON.stringify({seq: 1, changes: topics.map(topic => ({topic}))})});

  // Notes and listening are the apps' business, not the console's.
  change('episode:e1/notes', 'episode:e1/listening');
  await wait(350);
  expect(libraryReads()).toBe(before);

  // A burst of production changes is one read, a moment later.
  change('library');
  change('episode:e1/status');
  await wait(350);
  expect(libraryReads()).toBe(before + 1);
  // Reading again opens no second feed.
  expect(feeds.length).toBe(1);

  // The service restarted or the feed fell behind: read everything once.
  feeds[0]!.on.get('reset')!({data: '{}'});
  await wait(350);
  expect(libraryReads()).toBe(before + 2);
});
