// The live change feed (live.ts, http/event-routes.ts; docs/LIVE-SYNC.md): what changed reaches every open app at
// once, a client that missed some catches up or is told to reset, and streams end on revocation and shutdown.
import {afterEach, beforeEach, expect, test} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Database} from 'bun:sqlite';
import {detached, LiveBus, liveStream, topics, withOrigin} from './live';
import {createService} from './server';
import {sseReader} from './testing/sse';
import {fallbackTopic} from './http/routes';

const tick = () => new Promise(r => setTimeout(r, 0));

test('changes staged in one task go out once, deduplicated, after the task (and after a transaction)', async () => {
  const bus = new LiveBus(100, 0),
    seen: unknown[] = [];
  bus.subscribe(null, '', batch => seen.push(batch));
  const db = new Database(':memory:');
  db.exec('CREATE TABLE t(x)');
  db.transaction(() => {
    db.query('INSERT INTO t VALUES (1)').run();
    bus.publish(topics.notes('e1'));
    bus.publish(topics.notes('e1'));
    bus.publish(topics.library);
    // Nothing leaves while the transaction is open.
    expect(seen).toEqual([]);
  })();
  expect(seen).toEqual([]);
  await tick();
  expect(seen).toEqual([{seq: 2, changes: [{topic: 'episode:e1/notes'}, {topic: 'library'}]}]);
  expect(bus.head).toBe(2);
});

test('a cursor in this epoch replays the topics changed after it; another epoch, the future or a forgotten past resets', () => {
  const bus = new LiveBus(3, 0);
  for (const t of ['a', 'b', 'c', 'a', 'd']) {
    bus.publish(t);
    bus.flush();
  }
  // Latest per topic: c 3, a 4, d 5 (b, seq 2, was evicted to keep 3).
  expect(bus.since(`${bus.epoch}:3`)).toEqual({reset: false, batch: {seq: 5, changes: [{topic: 'a'}, {topic: 'd'}]}});
  expect(bus.since(`${bus.epoch}:2`)).toEqual({
    reset: false,
    batch: {seq: 5, changes: [{topic: 'c'}, {topic: 'a'}, {topic: 'd'}]},
  });
  expect(bus.since(`${bus.epoch}:5`)).toEqual({reset: false, batch: null});
  expect(bus.since(`${bus.epoch}:1`).reset).toBe(true);
  expect(bus.since(`${bus.epoch}:9`).reset).toBe(true);
  expect(bus.since(`000000000000:2`).reset).toBe(true);
  expect(bus.since('garbage').reset).toBe(true);
  // No cursor: a first connection, nothing to replay and nothing to reset.
  expect(bus.since(null)).toEqual({reset: false, batch: null});
  expect(bus.since('')).toEqual({reset: false, batch: null});
});

test('a change made by the subscribing device is marked self; the same topic from anyone else is not', () => {
  const bus = new LiveBus(100, 0),
    phone: unknown[] = [],
    mac: unknown[] = [];
  bus.subscribe(null, 'phone', b => phone.push(b));
  bus.subscribe(null, 'mac', b => mac.push(b));
  withOrigin('phone', () => bus.publish('episode:e/notes'));
  bus.flush();
  expect(phone).toEqual([{seq: 1, changes: [{topic: 'episode:e/notes', self: true}]}]);
  expect(mac).toEqual([{seq: 1, changes: [{topic: 'episode:e/notes'}]}]);
  withOrigin('phone', () => bus.publish('episode:e/sync'));
  withOrigin('mac', () => bus.publish('episode:e/sync'));
  bus.flush();
  expect(phone.at(-1)).toEqual({seq: 2, changes: [{topic: 'episode:e/sync'}]});
  expect(mac.at(-1)).toEqual({seq: 2, changes: [{topic: 'episode:e/sync'}]});
  // Work with no request behind it (a worker, the console) is nobody's own.
  bus.publish('library');
  bus.flush();
  expect(phone.at(-1)).toEqual({seq: 3, changes: [{topic: 'library'}]});
  // Replay never says self: the topic may have changed elsewhere too.
  expect(bus.since(`${bus.epoch}:0`).batch?.changes.some(c => 'self' in c)).toBe(false);
});

test('a topic goes out at most once per gap; the last change in a burst still goes', async () => {
  let now = 1000;
  const bus = new LiveBus(100, 50, () => now),
    seen: string[][] = [];
  bus.subscribe(null, '', b => seen.push(b.changes.map(c => c.topic)));
  bus.publish('episode:e/status');
  bus.flush();
  for (let i = 0; i < 20; i++) {
    now += 1;
    bus.publish('episode:e/status');
    bus.publish('library');
    bus.flush();
  }
  // The first status went at once, the first library too; the rest wait for the gap.
  expect(seen).toEqual([['episode:e/status'], ['library']]);
  now += 60;
  await new Promise(r => setTimeout(r, 80));
  expect(seen.slice(2).flat().sort()).toEqual(['episode:e/status', 'library']);
  bus.close();
});

test('one subscriber that throws does not stop the others', () => {
  const bus = new LiveBus(),
    seen: unknown[] = [];
  bus.subscribe(null, '', () => {
    throw new Error('broken pipe');
  });
  bus.subscribe(null, '', b => seen.push(b));
  bus.publish('x');
  bus.flush();
  expect(seen.length).toBe(1);
});

test('a stream sends hello, its replay, changes, heartbeats, and ends when its credential goes or the bus closes', async () => {
  const bus = new LiveBus();
  bus.publish('before');
  bus.flush();
  let allowed = true;
  const response = liveStream(bus, {cursor: `${bus.epoch}:0`, device: '', still: () => allowed, heartbeatMs: 30});
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  expect(response.headers.get('cache-control')).toBe('no-store, no-transform');
  const sse = sseReader(response.body!);
  const hello = await sse.event();
  expect(hello?.event).toBe('hello');
  expect(JSON.parse(hello!.data)).toEqual({epoch: bus.epoch, seq: 1});
  const replay = await sse.event();
  expect(replay?.event).toBe('change');
  expect(JSON.parse(replay!.data)).toEqual({seq: 1, changes: [{topic: 'before'}]});
  expect(replay?.id).toBe(`${bus.epoch}:1`);
  bus.publish('after');
  const change = await sse.event();
  expect(JSON.parse(change!.data)).toEqual({seq: 2, changes: [{topic: 'after'}]});
  const beat = await sse.next();
  expect(beat?.comment).toBe('keep-alive');
  expect(bus.listeners).toBe(1);
  allowed = false;
  expect(await sse.event(500)).toBeNull();
  expect(sse.ended).toBe(true);
  expect(bus.listeners).toBe(0);

  const second = sseReader(liveStream(bus, {cursor: 'feedfeedfeed:3', device: '', still: () => true}).body!);
  expect((await second.event())?.event).toBe('hello');
  expect((await second.event())?.event).toBe('reset');
  bus.close();
  expect(await second.event(500)).toBeNull();
  expect(second.ended).toBe(true);
  expect(bus.listeners).toBe(0);
});

test('a client that goes away is unsubscribed', async () => {
  const bus = new LiveBus();
  const sse = sseReader(liveStream(bus, {cursor: null, device: '', still: () => true}).body!);
  await sse.event();
  expect(bus.listeners).toBe(1);
  await sse.cancel();
  await tick();
  expect(bus.listeners).toBe(0);
});

let dir = '',
  app: ReturnType<typeof createService>,
  server: ReturnType<typeof Bun.serve>;
beforeEach(() => {
  dir = mkdtempSync(tmpdir() + '/studio-live-');
  app = createService({dir, token: 'live-owner', providerKeys: {}});
  server = Bun.serve({port: 0, fetch: (req, s) => app.fetch(req, s)});
});
afterEach(async () => {
  app.live.close();
  await server.stop(true);
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
});

test('GET /v1/events needs an owner credential and streams the changes routes make', async () => {
  expect((await fetch(new URL('/v1/events', server.url))).status).toBe(401);
  const controller = new AbortController(),
    response = await fetch(new URL('/v1/events', server.url), {
      headers: {Authorization: 'Bearer live-owner'},
      signal: controller.signal,
    });
  expect(response.status).toBe(200);
  const sse = sseReader(response.body!);
  expect((await sse.event())?.event).toBe('hello');
  app.live.publish(topics.library);
  const change = await sse.event();
  expect(JSON.parse(change!.data).changes).toEqual([{topic: 'library'}]);
  controller.abort();
});

test('an EventSource reconnecting with Last-Event-ID gets what it missed', async () => {
  app.live.publish('one');
  app.live.flush();
  app.live.publish('two');
  app.live.flush();
  const response = await fetch(new URL('/v1/events', server.url), {
    headers: {Authorization: 'Bearer live-owner', 'Last-Event-ID': `${app.live.epoch}:1`},
  });
  const sse = sseReader(response.body!);
  expect((await sse.event())?.event).toBe('hello');
  expect(JSON.parse((await sse.event())!.data)).toEqual({seq: 2, changes: [{topic: 'two'}]});
  await sse.cancel();
});

test('an owner write that announced nothing still pokes, coarsely; reads and quiet POSTs do not', async () => {
  const seen: string[][] = [];
  app.live.subscribe(null, '', b => seen.push(b.changes.map(c => c.topic)));
  const owner = {Authorization: 'Bearer live-owner'};
  // Creating a pairing code changes Settings and has no publish of its own.
  expect((await fetch(new URL('/v1/pairing/codes', server.url), {method: 'POST', headers: owner})).status).toBe(200);
  await tick();
  expect(seen).toEqual([['settings']]);
  expect((await fetch(new URL('/v1/pairing/devices', server.url), {headers: owner})).status).toBe(200);
  // A refused write changed nothing.
  await fetch(new URL('/v1/shows', server.url), {method: 'POST', headers: owner, body: '{}'});
  await tick();
  expect(seen).toEqual([['settings']]);
});

test('the fallback topic is the episode, the show, settings or the library; quiet POSTs have none', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  expect(fallbackTopic(`/v1/episodes/${id}/feedback`)).toBe(`episode:${id}`);
  expect(fallbackTopic(`/v1/sync/episodes/${id}/restore`)).toBe(`episode:${id}`);
  expect(fallbackTopic(`/v1/sync/episodes/${id}/prepare`)).toBeNull();
  expect(fallbackTopic(`/v1/episodes/${id}/feedback/resolve`)).toBeNull();
  expect(fallbackTopic('/v1/agent/contexts')).toBeNull();
  expect(fallbackTopic(`/v1/shows/${id}/settings`)).toBe(`show:${id}`);
  expect(fallbackTopic('/v1/provider-tasks/abc/cancel')).toBe('provider-tasks');
  expect(fallbackTopic('/v1/providers/openai')).toBe('settings');
  expect(fallbackTopic('/v1/music/imports')).toBe('library');
});

test("work a request starts is nobody's own once the request is answered, so it reaches the device that asked", async () => {
  const bus = new LiveBus(100, 0),
    phone: unknown[] = [];
  bus.subscribe(null, 'phone', b => phone.push(b));
  let finish = () => {};
  const worker = new Promise<void>(resolve => {
    finish = resolve;
  });
  // The phone asks for a retake: the handler kicks a worker in its own async context and answers at once.
  await withOrigin('phone', async () => {
    void worker.then(() => bus.publish('episode:e/takes'));
    // A kick made detached never carries the origin at all.
    detached(() => bus.publish('provider-tasks'));
    bus.publish('episode:e/proposals');
  });
  bus.flush();
  expect(phone.at(-1)).toEqual({
    seq: 2,
    changes: [{topic: 'provider-tasks'}, {topic: 'episode:e/proposals', self: true}],
  });
  // The take arrives later, after the reply: the phone pulls it.
  finish();
  await worker;
  await Promise.resolve();
  bus.flush();
  expect(phone.at(-1)).toEqual({seq: 3, changes: [{topic: 'episode:e/takes'}]});
});

test('a stream nobody reads is ended rather than holding every change; its client resumes from its cursor', async () => {
  const bus = new LiveBus(5000, 0),
    response = liveStream(bus, {cursor: null, device: '', still: () => true});
  expect(bus.listeners).toBe(1);
  for (let i = 0; i < 1000; i++) {
    bus.publish(`provider-task:${i}`);
    bus.flush();
  }
  expect(bus.listeners).toBe(0);
  // What it had queued still reads, then the stream ends.
  const sse = sseReader(response.body!);
  expect((await sse.event())?.event).toBe('hello');
  let frames = 1;
  while (await sse.next(500)) frames++;
  expect(sse.ended).toBe(true);
  expect(frames).toBeLessThan(300);
});
