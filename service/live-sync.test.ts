/**
 * Live sync end to end (docs/LIVE-SYNC.md): two in-memory app clients and one real local service. A change on one
 * device reaches the other's stream as a topic, and the pull that topic runs (as members-live.contract schedules it)
 * makes the other device current with no refresh button and no poll. A wake that finds nothing makes no server write;
 * conflicts still go to Compare.
 *
 * Bun's fetch ignores Exact's `exactStream`, so each device reads the real stream here (testing/sse.ts) and folds it
 * with the app's own mapper (studio/live.ts mapLive).
 */
import {expect, test} from 'bun:test';
import {fixture, open} from './autosync-fixture';
import {liveFeedState, liveUrl, mapLive, openLive, type LiveFeed} from '../studio/live';
import {sseReader} from './testing/sse';

/** One device's live stream: the cumulative value the view would see, and a wait for a topic to change. */
async function stream(endpoint: string) {
  const feed = liveFeedState();
  openLive(feed, endpoint);
  const response = await fetch(liveUrl(feed), {headers: {Authorization: 'Bearer autosync-owner'}});
  expect(response.status).toBe(200);
  const sse = sseReader(response.body!);
  let value: LiveFeed = {status: 'down', resets: 0, topics: []};
  const take = async (ms: number) => {
    const frame = await sse.event(ms);
    if (frame) value = mapLive(feed, {type: frame.event, data: frame.data, lastEventId: frame.id});
    return frame;
  };
  await take(2000);
  const n = (topic: string) => value.topics.find(t => t.topic === topic)?.n ?? 0;
  return {
    get value() {
      return value;
    },
    n,
    /** Waits until `topic`'s counter moves past `after` (what the contract's want/done compares). */
    async changed(topic: string, after: number, ms = 3000) {
      const deadline = Date.now() + ms;
      while (n(topic) <= after && Date.now() < deadline) await take(deadline - Date.now());
      return n(topic) > after;
    },
    /** Drains what has arrived; true when nothing did within `ms`. */
    async quiet(ms = 300) {
      let any = false;
      while (await take(ms)) any = true;
      return !any;
    },
    close: () => sse.cancel(),
  };
}

test('an edit and a note on one device reach the other through the live feed alone', async () => {
  const f = await fixture(),
    requests: string[] = [],
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: r => {
        const url = new URL(r.url);
        if (!url.pathname.startsWith('/v1/events')) requests.push(`${r.method} ${url.pathname}`);
        return f.app.fetch(r);
      },
    }),
    endpoint = server.url.origin;
  // A real service sends a topic at most once a second; the test needs every change at once.
  (f.app.live as unknown as {gapMs: number}).gapMs = 0;
  try {
    const phone = await open(f, endpoint),
      mac = await open(f, endpoint),
      auto = (d: typeof phone, probe: boolean) => d.call('autoSync', [f.source, endpoint, '', false, probe]);
    // Both devices took the head when they opened; the edit cycle settles each.
    expect(await auto(phone, false)).toMatchObject({ok: true, action: 'none'});
    expect(await auto(mac, false)).toMatchObject({ok: true, action: 'none'});
    const live = await stream(endpoint);
    // A first connection asks for one pull of everything shown.
    expect(live.value).toMatchObject({status: 'open', resets: 2});
    const sync = `${f.source}/sync`,
      notes = `${f.source}/notes`;

    // The phone edits and shares (its own edit cycle). The Mac's stream says the episode's versions moved.
    expect((await phone.call('setGain', [f.source, '1', 0.4])).ok).toBe(true);
    const before = live.n(sync);
    expect(await auto(phone, false)).toMatchObject({ok: true, action: 'shared'});
    expect(await live.changed(sync, before)).toBe(true);
    // The Mac's live pull: the head moved, so the whole cycle runs and takes it.
    expect(await auto(mac, true)).toMatchObject({ok: true, action: 'updated'});
    expect((await mac.project()).segments[0].gain).toBe(0.4);
    expect(f.versions()).toBe(2);

    // The phone's own publish poked it too (one token for both here, so not marked self): its live pull finds the
    // head it already has and stops after one GET, with no prepare or publish.
    requests.length = 0;
    expect(await auto(phone, true)).toMatchObject({ok: true, action: 'none'});
    expect(requests.filter(r => r.startsWith('POST'))).toEqual([]);
    expect(requests.some(r => r.endsWith(`/v1/sync/episodes/${f.ep.id}/history`))).toBe(true);
    expect(f.versions()).toBe(2);
    // Nor does taking an edit announce anything: no device pokes another back.
    expect(await live.quiet()).toBe(true);

    // A note made on the Mac reaches the phone's notes pull, announced as the episode's notes.
    const mark = await mac.call('captureNote', [
      f.source,
      (await mac.project()).revision,
      1,
      1,
      1,
      'fix',
      false,
      false,
      '',
      '',
    ]);
    expect(mark.ok).toBe(true);
    const notesBefore = live.n(notes);
    const delivered = await mac.call('deliverNotes', [f.source, endpoint, '', 'stamp']);
    expect(delivered.ok).toBe(true);
    expect(await live.changed(notes, notesBefore)).toBe(true);
    const pulled = await phone.call('pullNotes', [f.source, endpoint, '', Date.now()]);
    expect(pulled).toMatchObject({ok: true});
    expect(pulled.changed).toBeGreaterThan(0);
    expect((await phone.review(f.source)).markers).toHaveLength(1);
    live.close();
  } finally {
    server.stop(true);
    f.app.live.close();
    await f.close();
  }
}, 30000);

test('a live wake never decides a conflict: when both devices changed the episode it still goes to Compare', async () => {
  let prepares = 0;
  const f = await fixture(),
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      // A service without live editing (no /live), so the two edits cannot merge on their own.
      fetch: r => {
        const path = new URL(r.url).pathname;
        if (path.endsWith('/prepare')) prepares++;
        return path.endsWith('/live') ? new Response('Not found', {status: 404}) : f.app.fetch(r);
      },
    }),
    endpoint = server.url.origin;
  (f.app.live as unknown as {gapMs: number}).gapMs = 0;
  try {
    const phone = await open(f, endpoint),
      mac = await open(f, endpoint),
      clean = await open(f, endpoint),
      auto = (d: typeof phone, probe: boolean) => d.call('autoSync', [f.source, endpoint, '', false, probe]);
    expect(await auto(phone, false)).toMatchObject({action: 'none'});
    expect(await auto(mac, false)).toMatchObject({action: 'none'});
    expect(await auto(clean, false)).toMatchObject({action: 'none'});
    const live = await stream(endpoint),
      sync = `${f.source}/sync`;
    expect((await phone.call('setGain', [f.source, '1', 0.4])).ok).toBe(true);
    expect((await mac.call('setGain', [f.source, '2', 0.6])).ok).toBe(true);
    const before = live.n(sync);
    expect(await auto(phone, false)).toMatchObject({ok: true, action: 'shared'});
    expect(await live.changed(sync, before)).toBe(true);
    const head = f.head();
    // Older services still prepare after a moved head, even on a device with no local edit.
    prepares = 0;
    expect(await auto(clean, true)).toMatchObject({ok: true, action: 'updated'});
    expect(prepares).toBe(1);
    expect(await auto(mac, true)).toMatchObject({ok: true, action: 'conflict'});
    expect(f.head()).toBe(head);
    expect((await mac.project()).segments.map(s => s.gain).slice(0, 2)).toEqual([1, 0.6]);
    live.close();
  } finally {
    server.stop(true);
    f.app.live.close();
    await f.close();
  }
}, 30000);

test('a device that missed changes while disconnected gets them when it resumes; after a restart it re-pulls', async () => {
  const f = await fixture(),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => f.app.fetch(r)}),
    endpoint = server.url.origin;
  (f.app.live as unknown as {gapMs: number}).gapMs = 0;
  try {
    const feed = liveFeedState();
    openLive(feed, endpoint);
    // Connected once, then dropped.
    const first = sseReader((await fetch(liveUrl(feed), {headers: {Authorization: 'Bearer autosync-owner'}})).body!);
    const hello = (await first.event())!;
    const opened = mapLive(feed, {type: hello.event, data: hello.data, lastEventId: hello.id});
    await first.cancel();
    // Meanwhile a note arrives on the service.
    f.app.production.feedback(f.ep.id, {
      clientId: 'other',
      revision: 0,
      deliveryId: 'd1',
      notes: [{id: '9', at: 0, end: 1, kind: 'fix', comment: 'Later', version: 1}],
    });
    await new Promise(r => setTimeout(r, 10));
    // Resuming from its cursor replays the missed topic, with no reset.
    const again = sseReader((await fetch(liveUrl(feed), {headers: {Authorization: 'Bearer autosync-owner'}})).body!);
    const frames = [await again.event(), await again.event()];
    let value = opened;
    for (const frame of frames) value = mapLive(feed, {type: frame!.event, data: frame!.data, lastEventId: frame!.id});
    expect(value.resets).toBe(opened.resets);
    expect(value.topics.map(t => t.topic)).toContain(`${f.source}/notes`);
    await again.cancel();
    // A service that restarted (another epoch) cannot replay: the device re-pulls what it shows.
    feed.cursor = 'ffffffffffff:3';
    const restarted = sseReader(
      (await fetch(liveUrl(feed), {headers: {Authorization: 'Bearer autosync-owner'}})).body!,
    );
    for (const frame of [await restarted.event(), await restarted.event()])
      value = mapLive(feed, {type: frame!.event, data: frame!.data, lastEventId: frame!.id});
    expect(value.resets).toBe(opened.resets + 1);
    await restarted.cancel();
  } finally {
    server.stop(true);
    f.app.live.close();
    await f.close();
  }
}, 30000);

test('a live wake never stands in for sharing an edit this device has not got out yet', async () => {
  const f = await fixture(),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => f.app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const phone = await open(f, endpoint),
      auto = (probe: boolean) => phone.call('autoSync', [f.source, endpoint, '', false, probe]);
    expect(await auto(false)).toMatchObject({ok: true, action: 'none'});
    // An edit whose own cycle has not run (or failed), then a wake for something else in the episode: the head has
    // not moved, but the edit is shared all the same.
    expect((await phone.call('setGain', [f.source, '1', 0.3])).ok).toBe(true);
    expect(await auto(true)).toMatchObject({ok: true, action: 'shared'});
    expect(f.versions()).toBe(2);
    // With nothing left to share, the next wake is a read.
    expect(await auto(true)).toMatchObject({ok: true, action: 'none'});
    expect(f.versions()).toBe(2);
  } finally {
    server.stop(true);
    f.app.live.close();
    await f.close();
  }
}, 30000);

test('a live wake for a moved head reads the version page once: no prepare, no second page, before the branch', async () => {
  const f = await fixture(),
    requests: string[] = [],
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: r => {
        const url = new URL(r.url);
        if (!url.pathname.startsWith('/v1/events')) requests.push(`${r.method} ${url.pathname}`);
        return f.app.fetch(r);
      },
    }),
    endpoint = server.url.origin;
  try {
    const phone = await open(f, endpoint),
      mac = await open(f, endpoint),
      auto = (d: typeof phone, probe: boolean) => d.call('autoSync', [f.source, endpoint, '', false, probe]);
    expect(await auto(phone, false)).toMatchObject({ok: true, action: 'none'});
    expect(await auto(mac, false)).toMatchObject({ok: true, action: 'none'});
    expect((await phone.call('setGain', [f.source, '1', 0.4])).ok).toBe(true);
    expect(await auto(phone, false)).toMatchObject({ok: true, action: 'shared'});
    const head = f.head();
    // The Mac's live wake: clean, already shared, and the head moved. The page the probe read is the cycle's page.
    requests.length = 0;
    expect(await auto(mac, true)).toMatchObject({ok: true, action: 'updated'});
    expect((await mac.project()).segments[0].gain).toBe(0.4);
    const page = `GET /v1/sync/episodes/${f.ep.id}/history`,
      branch = `GET /v1/sync/versions/${head}`,
      upToBranch = requests.slice(0, requests.indexOf(branch) + 1);
    expect(upToBranch).toEqual([page, branch]);
    expect(requests.filter(r => r.endsWith('/prepare'))).toEqual([]);
    expect(f.versions()).toBe(2);
    // Nothing left: the next wake is one read.
    requests.length = 0;
    expect(await auto(mac, true)).toMatchObject({ok: true, action: 'none'});
    expect(requests.filter(r => r.startsWith('POST'))).toEqual([]);
  } finally {
    server.stop(true);
    f.app.live.close();
    await f.close();
  }
}, 30000);

test('a slow probe cannot roll back a newer timeline pulled while it was in flight', async () => {
  const f = await fixture(),
    blocked = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let delay = false;
  const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async req => {
        const reply = await f.app.fetch(req);
        if (delay && new URL(req.url).pathname.endsWith('/history')) {
          delay = false;
          blocked.resolve();
          await release.promise;
        }
        return reply;
      },
    }),
    endpoint = server.url.origin;
  try {
    const phone = await open(f, endpoint),
      mac = await open(f, endpoint),
      pull = () => mac.call('autoSync', [f.source, endpoint, '', false, true]),
      publish = async (gain: number) => {
        expect(await phone.call('setGain', [f.source, '1', gain])).toMatchObject({ok: true});
        expect(await phone.call('autoSync', [f.source, endpoint, '', false])).toMatchObject({action: 'shared'});
      };
    expect(await pull()).toMatchObject({action: 'none'});
    await publish(0.4);
    delay = true;
    const slow = pull();
    await blocked.promise;
    await publish(0.7);
    expect(await pull()).toMatchObject({action: 'updated'});
    release.resolve();
    expect(await slow).toMatchObject({ok: false, action: 'waiting'});
    expect((await mac.project()).segments[0].gain).toBe(0.7);
    expect(await pull()).toMatchObject({ok: true, action: 'none'});
  } finally {
    release.resolve();
    server.stop(true);
    await f.close();
  }
}, 30000);
