// The live feed's mapper (studio/live.ts): every message folds into one cumulative value, so a burst Exact commits
// once loses nothing; ends map to the states the view acts on.
import {expect, test} from 'bun:test';
import {liveFeedState, liveUrl, mapLive, openLive} from '../live';

const epoch = 'a1b2c3d4e5f6';
const hello = (seq: number) => ({type: 'hello', data: JSON.stringify({epoch, seq}), lastEventId: `${epoch}:${seq}`});
const change = (seq: number, changes: {topic: string; self?: true}[]) => ({
  type: 'change',
  data: JSON.stringify({seq, changes}),
  lastEventId: `${epoch}:${seq}`,
});
const tick = (value: {topics: {topic: string; n: number}[]}, topic: string) =>
  value.topics.find(t => t.topic === topic)?.n ?? 0;

test('a first connection pulls once; changes count per topic; the cursor follows the last change', () => {
  const feed = liveFeedState();
  openLive(feed, 'https://studio.example');
  expect(liveUrl(feed)).toBe('https://studio.example/v1/events');
  const opened = mapLive(feed, hello(7));
  // openLive (a new service) and the first hello: everything shown is pulled.
  expect(opened).toEqual({status: 'open', resets: 2, topics: []});
  const a = mapLive(feed, change(8, [{topic: 'episode:e/notes'}, {topic: 'library'}]));
  const b = mapLive(feed, change(9, [{topic: 'episode:e/notes'}]));
  expect(tick(a, 'episode:e/notes')).toBeLessThan(tick(b, 'episode:e/notes'));
  // Only the last value of a burst may commit, and it still holds every topic of the burst.
  expect(b.topics.map(t => t.topic).sort()).toEqual(['episode:e/notes', 'library']);
  expect(tick(b, 'library')).toBe(tick(a, 'library'));
  expect(liveUrl(feed)).toBe(`https://studio.example/v1/events?since=${encodeURIComponent(`${epoch}:9`)}`);
});

test('a resumed connection is not a reset; a reset is', () => {
  const feed = liveFeedState();
  openLive(feed, 'https://studio.example');
  mapLive(feed, hello(1));
  const resets = mapLive(feed, change(2, [{topic: 'library'}])).resets;
  // The stream dropped; the replay after the cursor follows the hello. A connection that ends between the two asks
  // again from the same place, so changes 3 and 4 are not skipped.
  expect(mapLive(feed, hello(4)).resets).toBe(resets);
  expect(liveUrl(feed)).toContain(`since=${encodeURIComponent(`${epoch}:2`)}`);
  expect(mapLive(feed, change(4, [{topic: 'show:s'}])).resets).toBe(resets);
  expect(
    mapLive(feed, {type: 'reset', data: JSON.stringify({epoch: 'ffffffffffff', seq: 0}), lastEventId: 'ffffffffffff:0'})
      .resets,
  ).toBe(resets + 1);
  expect(liveUrl(feed)).toContain('since=ffffffffffff%3A0');
  // Another service starts over.
  openLive(feed, 'https://other.example');
  expect(liveUrl(feed)).toBe('https://other.example/v1/events');
  expect(mapLive(feed, hello(1)).resets).toBe(resets + 3);
});

test("this device's own notes and listening spot are skipped; anything else it caused is pulled", () => {
  const feed = liveFeedState();
  openLive(feed, 'https://studio.example');
  mapLive(feed, hello(0));
  const value = mapLive(
    feed,
    change(1, [
      {topic: 'episode:e/notes', self: true},
      {topic: 'episode:e/listening', self: true},
      {topic: 'episode:e', self: true},
      {topic: 'episode:e/sync', self: true},
    ]),
  );
  // A merged live version, or a provider task its request started that finished later, must still be taken.
  expect(value.topics.map(t => t.topic)).toEqual(['episode:e', 'episode:e/sync']);
});

test('the end of the stream says what the view does next', () => {
  const feed = liveFeedState();
  openLive(feed, 'https://studio.example');
  expect(mapLive(feed, {type: 'error', kind: 'Response', status: 404}).status).toBe('unsupported');
  expect(mapLive(feed, {type: 'error', kind: 'Response', status: 401}).status).toBe('unauthorized');
  expect(mapLive(feed, {type: 'error', kind: 'Network', message: 'the socket closed (1000)'}).status).toBe('down');
  expect(mapLive(feed, {type: 'error', kind: 'Response', status: 502}).status).toBe('down');
  // A malformed message is ignored, the stream stays open.
  expect(mapLive(feed, {type: 'change', data: '{not json'}).status).toBe('open');
});

test('the value stays small: the least recently changed topics go first, and what is shown is pulled again', () => {
  const feed = liveFeedState();
  openLive(feed, 'https://studio.example');
  mapLive(feed, hello(0));
  let value = mapLive(feed, change(1, [{topic: 'library'}]));
  const resets = value.resets;
  // One burst: the first change could be forgotten before any view saw it, so forgetting starts everything over.
  value = mapLive(
    feed,
    change(2, [{topic: 'episode:e/notes'}, ...Array.from({length: 200}, (_, i) => ({topic: `provider-task:${i}`}))]),
  );
  expect(value.topics.length).toBe(128);
  expect(value.topics.some(t => t.topic === 'library' || t.topic === 'episode:e/notes')).toBe(false);
  expect(value.topics.at(-1)?.topic).toBe('provider-task:199');
  expect(value.resets).toBe(resets + 1);
  // Under the cap nothing is forgotten and nothing starts over.
  expect(mapLive(feed, change(3, [{topic: 'provider-task:199'}])).resets).toBe(resets + 1);
});

test('a full replay requests one catch-up without folding thousands of topics into one turn', () => {
  const feed = liveFeedState();
  openLive(feed, 'https://studio.example');
  mapLive(feed, hello(0));
  const last = mapLive(feed, change(1, [{topic: 'library'}]));
  // The service remembers up to 5,000 topics. One reset covers every view, including topics we never kept.
  const replay = change(
    5001,
    Array.from({length: 5000}, (_, i) => ({topic: `episode:${i}/notes`})),
  );
  const value = mapLive(feed, replay);
  expect(value.resets).toBe(last.resets + 1);
  expect(value.topics).toEqual(last.topics);
  expect(liveUrl(feed)).toEndWith('since=a1b2c3d4e5f6%3A5001');
  expect(mapLive(feed, change(5002, [{topic: 'library'}])).topics[0].n).toBeGreaterThan(last.topics[0].n);
});

test('the next hello carries changes from a mapper turn Exact refused after it ran', () => {
  const feed = liveFeedState();
  openLive(feed, 'https://studio.example');
  const last = mapLive(feed, hello(1));
  mapLive(feed, change(2, [{topic: 'episode:e/sync'}])); // No commit to the view.
  openLive(feed, 'https://studio.example');
  expect(liveUrl(feed)).toEndWith('since=a1b2c3d4e5f6%3A2');
  const resumed = mapLive(feed, hello(3));
  expect(last.topics).toEqual([]);
  expect(tick(resumed, 'episode:e/sync')).toBeGreaterThan(0);
  expect(liveUrl(feed)).toEndWith('since=a1b2c3d4e5f6%3A2');
});

test('a change at the size limit still updates individual topics', () => {
  const feed = liveFeedState();
  openLive(feed, 'https://studio.example');
  const opened = mapLive(feed, hello(0));
  const event = change(1, [{topic: 'library'}]);
  const value = mapLive(feed, {...event, data: event.data.padEnd(65536)});
  expect(value.resets).toBe(opened.resets);
  expect(tick(value, 'library')).toBeGreaterThan(0);
});
