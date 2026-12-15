/**
 * Episode edits sync between devices on their own (studio/sync-auto.ts, scheduled by members-autosync.contract):
 * a device's edits are published, a device with none takes the newer cloud edit keeping its own notes, and
 * when both changed nothing is automatic. Two in-memory app clients share one real local service.
 */
import {test, expect} from 'bun:test';
import {device, fixture, open} from './autosync-fixture';

test('an edit on one device reaches the other with its notes kept, and nothing loops', async () => {
  const f = await fixture(),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => f.app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const phone = await open(f, endpoint),
      mac = await open(f, endpoint),
      auto = (d: typeof phone, playing = false) => d.call('autoSync', [f.source, endpoint, '', playing]);
    // Freshly opened, neither device has anything to send or take.
    expect(await auto(phone)).toEqual({source: f.source, ok: true, error: '', action: 'none', incoming: ''});
    expect(await auto(mac)).toMatchObject({ok: true, action: 'none'});
    expect(f.versions()).toBe(1);

    // The Mac has a note of its own; notes are not edits and never publish.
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
    expect(await auto(mac)).toMatchObject({ok: true, action: 'none'});
    expect(f.versions()).toBe(1);
    const macNotes = (await mac.review(f.source)).markers;
    expect(macNotes).toHaveLength(1);

    // The phone edits: it publishes, once.
    expect((await phone.call('setGain', [f.source, '1', 0.4])).ok).toBe(true);
    expect(await auto(phone)).toMatchObject({ok: true, action: 'shared'});
    expect(f.versions()).toBe(2);
    expect(await auto(phone)).toMatchObject({ok: true, action: 'none'});

    // Playing, the Mac waits; paused, it takes the edit and keeps its own note untouched.
    expect(await auto(mac, true)).toMatchObject({ok: true, action: 'waiting'});
    expect((await mac.project()).segments[0].gain).toBe(1);
    expect(await auto(mac)).toMatchObject({ok: true, action: 'updated'});
    expect((await mac.project()).segments[0].gain).toBe(0.4);
    expect((await mac.review(f.source)).markers).toEqual(macNotes);
    expect(mac.ops.some(op => op === 'live:pause')).toBe(false);
    const status = await mac.call('syncStatus', [f.source, endpoint]);
    expect(status.backups).toHaveLength(1);
    // The update left nothing to share: the Versions screen says what arrived, not that edits wait.
    expect(status.progress).toStartWith('Updated');

    // No loop: neither device publishes again or takes anything.
    expect(await auto(mac)).toMatchObject({ok: true, action: 'none'});
    expect(await auto(phone)).toMatchObject({ok: true, action: 'none'});
    expect(await auto(mac)).toMatchObject({ok: true, action: 'none'});
    expect(f.versions()).toBe(2);

    // An edit on the Mac now goes the other way.
    expect((await mac.call('setGain', [f.source, '2', 0.7])).ok).toBe(true);
    expect(await auto(mac)).toMatchObject({ok: true, action: 'shared'});
    expect(await auto(phone)).toMatchObject({ok: true, action: 'updated'});
    expect((await phone.project()).segments.map(s => s.gain).slice(0, 2)).toEqual([0.4, 0.7]);
    expect(await auto(phone)).toMatchObject({ok: true, action: 'none'});
    expect(await auto(mac)).toMatchObject({ok: true, action: 'none'});
    expect(f.versions()).toBe(3);
    expect(f.app.store.used()).toBe(0);
  } finally {
    server.stop(true);
    await f.close();
  }
}, 30000);

// DEV-44: on a service that keeps one live version, the Mac's edit merges onto live instead
// (live-editing-app.test.ts); a service without live history (no /live) keeps this behavior.
test('on a service without live editing, when both devices changed the episode nothing is automatic; a compared merge then syncs on its own', async () => {
  const f = await fixture(),
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: r =>
        new URL(r.url).pathname.endsWith('/live') ? new Response('Not found', {status: 404}) : f.app.fetch(r),
    }),
    endpoint = server.url.origin;
  try {
    const phone = await open(f, endpoint),
      mac = await open(f, endpoint),
      auto = (d: typeof phone) => d.call('autoSync', [f.source, endpoint, '', false]);
    expect((await phone.call('setGain', [f.source, '1', 0.4])).ok).toBe(true);
    expect((await mac.call('setGain', [f.source, '2', 0.6])).ok).toBe(true);
    expect(await auto(phone)).toMatchObject({ok: true, action: 'shared'});
    const head = f.head();
    expect(await auto(mac)).toMatchObject({ok: true, action: 'conflict'});
    expect(await auto(mac)).toMatchObject({ok: true, action: 'conflict'});
    expect(f.head()).toBe(head);
    expect((await mac.project()).segments.map(s => s.gain).slice(0, 2)).toEqual([1, 0.6]);

    // The existing compare-and-choose flow still works, and its merge then reaches the phone automatically.
    expect((await mac.call('syncAction', [f.source, endpoint, '', 'compare', head, ''])).ok).toBe(true);
    const view = await mac.call('syncStatus', [f.source, endpoint]);
    expect(view.ready).toBe(true);
    expect(await mac.call('syncAction', [f.source, endpoint, '', 'adopt-merge', head, view.fingerprint])).toMatchObject(
      {ok: true},
    );
    expect(await auto(mac)).toMatchObject({ok: true, action: 'shared'});
    expect(await auto(phone)).toMatchObject({ok: true, action: 'updated'});
    expect((await phone.project()).segments.map(s => s.gain).slice(0, 2)).toEqual([0.4, 0.6]);
    expect(await auto(phone)).toMatchObject({ok: true, action: 'none'});
    expect(await auto(mac)).toMatchObject({ok: true, action: 'none'});
  } finally {
    server.stop(true);
    await f.close();
  }
}, 30000);

test('a publication whose reply was lost is sent again under its key, never duplicated', async () => {
  const f = await fixture();
  let lose = false;
  const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async r => {
        if (lose && r.method === 'POST' && r.url.endsWith('/publish')) {
          lose = false;
          await f.app.fetch(r);
          return Response.json({error: 'Lost response'}, {status: 503});
        }
        return f.app.fetch(r);
      },
    }),
    endpoint = server.url.origin;
  try {
    const phone = await open(f, endpoint),
      auto = () => phone.call('autoSync', [f.source, endpoint, '', false]);
    expect((await phone.call('setGain', [f.source, '1', 0.4])).ok).toBe(true);
    lose = true;
    const failed = await auto();
    expect(failed.ok).toBe(false);
    expect(failed.action).toBe('waiting');
    expect(f.versions()).toBe(2);
    expect(await auto()).toMatchObject({ok: true, action: 'shared'});
    expect(f.versions()).toBe(2);
    expect(await auto()).toMatchObject({ok: true, action: 'none'});
    expect(f.versions()).toBe(2);
  } finally {
    server.stop(true);
    await f.close();
  }
}, 30000);

test('agent edits applied on the service reach every device through the same automatic update', async () => {
  const f = await fixture(),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => f.app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const phone = await open(f, endpoint),
      mac = await open(f, endpoint),
      auto = (d: typeof phone) => d.call('autoSync', [f.source, endpoint, '', false]),
      gains = async (d: typeof phone) => (await d.project()).segments.map(s => s.gain),
      issued = f.app.agentTokens.issue({label: 'Grokbot', scopes: ['propose'], days: 1}),
      grok = f.app.agentTokens.verify(issued.token)!;
    // Built on the head: the head moves to it and both devices take it.
    const first = (await f.app.sync.proposeEdits(
      {
        baseVersion: f.head()!,
        requestKey: 'eli',
        label: 'Quieter Eli',
        operations: [{kind: 'gain', clip: '2', gain: 0.7}],
      },
      grok,
    )) as any;
    expect(first.state).toBe('applied');
    expect(await auto(phone)).toMatchObject({ok: true, action: 'updated'});
    expect(await auto(mac)).toMatchObject({ok: true, action: 'updated'});
    expect(await gains(phone)).toEqual([1, 0.7, 1, 1]);
    expect(await gains(mac)).toEqual([1, 0.7, 1, 1]);

    // The phone edits and shares; the agent's next edit is on the head it read before that, so it merges.
    expect((await phone.call('setGain', [f.source, '1', 0.4])).ok).toBe(true);
    expect(await auto(phone)).toMatchObject({ok: true, action: 'shared'});
    const second = (await f.app.sync.proposeEdits(
      {
        baseVersion: first.version,
        requestKey: 'maya',
        label: 'Quieter Maya',
        operations: [{kind: 'gain', clip: '3', gain: 0.2}],
      },
      grok,
    )) as any;
    expect(second.state).toBe('applied');
    expect(f.head()).toBe(second.appliedAs);
    expect(await auto(mac)).toMatchObject({ok: true, action: 'updated'});
    expect(await auto(phone)).toMatchObject({ok: true, action: 'updated'});
    expect(await gains(mac)).toEqual([0.4, 0.7, 0.2, 1]);
    expect(await gains(phone)).toEqual([0.4, 0.7, 0.2, 1]);
    // Nothing loops back.
    const count = f.versions();
    expect(await auto(mac)).toMatchObject({ok: true, action: 'none'});
    expect(await auto(phone)).toMatchObject({ok: true, action: 'none'});
    expect(f.versions()).toBe(count);
  } finally {
    server.stop(true);
    await f.close();
  }
}, 30000);

test('a local-only episode never syncs', async () => {
  const d = device({hash: '0'.repeat(64), bytes: 1, duration: 1, chunks: []});
  expect(await d.call('autoSync', ['assets/trial.wav', 'http://127.0.0.1:1', '', false])).toEqual({
    source: 'assets/trial.wav',
    ok: true,
    error: '',
    action: 'none',
    incoming: '',
  });
});

test('sync metadata reads check episode existence without building the production manifest or decoding the timeline', async () => {
  const f = await fixture();
  try {
    const {sync, production} = f.app,
      episode = f.ep.id,
      head = f.head()!,
      manifest = production.episode.bind(production),
      get = sync.versions.get.bind(sync.versions);
    let manifests = 0,
      snapshots = 0;
    production.episode = id => {
      manifests++;
      return manifest(id);
    };
    sync.versions.get = version => {
      snapshots++;
      return get(version);
    };
    expect(sync.listVersions(episode).head).toBe(head);
    expect(sync.edits.pending(episode)).toEqual({head, count: 0, groups: []});
    expect(sync.liveHistory(episode).liveVersion).toBe(head);
    expect({manifests, snapshots}).toEqual({manifests: 0, snapshots: 0});
    expect(() => sync.listVersions(crypto.randomUUID())).toThrow('Episode not found');
    production.deleteEpisode(episode, {actor: {owner: true}});
    expect(() => sync.listVersions(episode)).toThrow('deleted');
    expect(() => sync.versions.get(head)).toThrow('deleted');
    expect(() => sync.liveHistory(episode)).toThrow('deleted');
  } finally {
    await f.close();
  }
});
