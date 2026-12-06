/**
 * DEV-44 slice 2: the app on a service that keeps one live version per episode. A device whose edit was made on
 * an older live version sends it anyway, the service merges it onto live (the newer edit wins on the same item)
 * and the device takes the merged live version at once; the change it replaced is named with a way back
 * (Restore the version before it); any earlier live version can be restored from History; a merge the service
 * refuses stays in Compare without sending again; an older service (no /live) leaves the app as it was; and a
 * take adopted on this device needs no take counter. Real local service, in-memory app clients.
 */
import {test, expect} from 'bun:test';
import {fixture, open} from './autosync-fixture';
import {currentProject, openDocument} from '../studio/model';

type F = Awaited<ReturnType<typeof fixture>>;
type D = Awaited<ReturnType<typeof open>>;

async function setup(wrap?: (r: Request, f: F) => Promise<Response> | Response) {
  const f = await fixture(),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => (wrap ? wrap(r, f) : f.app.fetch(r))}),
    endpoint = server.url.origin,
    issued = f.app.agentTokens.issue({label: 'Grokbot', scopes: ['propose'], days: 1}),
    grok = () => f.app.agentTokens.verify(issued.token)!;
  const auto = (d: D, playing = false) => d.call('autoSync', [f.source, endpoint, '', playing]),
    view = (d: D) => d.call('syncEdits', [f.source, endpoint, 0]),
    act = (d: D, kind: string, versions = '', before = '') =>
      d.call('syncEditAction', [f.source, endpoint, '', kind, versions, before, false]),
    gains = async (d: D) => (await d.project()).segments.map(s => s.gain),
    liveGains = () =>
      currentProject(openDocument(f.app.sync.versions.get(f.head()!).snapshot.document)).segments.map(s => s.gain),
    propose = (key: string, label: string, operations: unknown[]) =>
      f.app.sync.proposeEdits({episodeId: f.ep.id, requestKey: key, label, operations}, grok()) as Promise<any>;
  return {
    f,
    endpoint,
    auto,
    view,
    act,
    gains,
    liveGains,
    propose,
    close: async () => {
      server.stop(true);
      await f.close();
    },
  };
}

test('an edit made on an older live version is sent, merged onto live, and the device takes the merge at once', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'none'});
    // The agent changes line 2 on live; the phone, not yet updated, changes line 1.
    expect((await t.propose('g2', 'Quieter line 2', [{kind: 'gain', clip: '2', gain: 0.5}])).state).toBe('applied');
    expect((await phone.call('setGain', [t.f.source, '1', 0.3])).ok).toBe(true);
    const sent = await t.auto(phone);
    expect(sent).toMatchObject({ok: true, action: 'updated'});
    // Both changes are live, and the phone plays live (nothing waits for Compare).
    expect(t.liveGains().slice(0, 2)).toEqual([0.3, 0.5]);
    expect((await t.gains(phone)).slice(0, 2)).toEqual([0.3, 0.5]);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'none'});
    expect((await t.view(phone)).deviceState).toBe('up-to-date');
    // A device that opened the episode and edits before its first sync cycle merges too (it asks /live).
    const mac = await open(t.f, t.endpoint);
    expect((await t.propose('g1', 'Louder line 1', [{kind: 'gain', clip: '1', gain: 0.9}])).state).toBe('applied');
    expect((await mac.call('setGain', [t.f.source, '2', 0.7])).ok).toBe(true);
    expect(await t.auto(mac)).toMatchObject({ok: true, action: 'updated'});
    expect(t.liveGains().slice(0, 2)).toEqual([0.9, 0.7]);
  } finally {
    await t.close();
  }
}, 30000);

test('a change that replaced newer edits says so and restores the version before it; History restores any version', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint),
      mac = await open(t.f, t.endpoint);
    expect(await t.auto(phone)).toMatchObject({action: 'none'});
    expect(await t.auto(mac)).toMatchObject({action: 'none'});
    const first = t.f.head()!;
    // The Mac makes line 2 quieter and shares it; the phone, still on the version before, makes it louder.
    expect((await mac.call('setGain', [t.f.source, '2', 0.4])).ok).toBe(true);
    expect(await t.auto(mac)).toMatchObject({action: 'shared'});
    const macVersion = t.f.head()!;
    expect((await phone.call('setGain', [t.f.source, '2', 1.5])).ok).toBe(true);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'updated'});
    expect(t.liveGains()[1]).toBe(1.5);
    // The newer edit (the phone's) won; the view names what it replaced and offers the version before it.
    expect(await t.auto(mac)).toMatchObject({action: 'updated'});
    const seen = await t.view(mac);
    expect(seen.liveEditing).toBe(true);
    expect(seen.overwroteNote).toContain('replaced newer edits to 1 clip');
    expect(seen.overwroteBefore).toBe(macVersion);
    // Restore puts it back on top of live, on every device.
    const restored = await t.act(mac, 'restore', seen.overwroteBefore);
    expect(restored).toMatchObject({ok: true, kind: 'restore', restored: true});
    expect(t.liveGains()[1]).toBe(0.4);
    expect((await t.gains(mac))[1]).toBe(0.4);
    expect(await t.auto(phone)).toMatchObject({action: 'updated'});
    expect((await t.gains(phone))[1]).toBe(0.4);
    // Earlier live versions offer Restore; the live one does not.
    const history = (await t.view(phone)).history as {id: string; canRestore: boolean; current: boolean}[];
    expect(history.find(h => h.current)?.canRestore).toBe(false);
    expect(history.some(h => h.id === first || h.canRestore)).toBe(true);
    // Restoring what already plays changes nothing.
    const again = await t.act(phone, 'restore', macVersion);
    expect(again).toMatchObject({ok: true, restored: false});
  } finally {
    await t.close();
  }
}, 30000);

test('a merge the service refuses stays in Compare, and the device does not send it again', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint);
    expect(await t.auto(phone)).toMatchObject({action: 'none'});
    const p = await phone.project(),
      [a, b] = [p.segments.find(s => s.id === '1')!, p.segments.find(s => s.id === '2')!],
      gap = b.start - a.end;
    expect(gap).toBeGreaterThan(0);
    // Live moves line 2 earlier; the phone moves line 1 later: merged they would talk over each other.
    await t.propose('earlier', 'Line 2 earlier', [
      {kind: 'timing', clip: '2', start: b.start - gap * 0.8, sourceStart: b.sourceStart, sourceEnd: b.sourceEnd},
    ]);
    const live = t.f.head();
    expect((await phone.call('setTiming', [t.f.source, '1', a.start + gap * 0.5, a.sourceStart, a.sourceEnd])).ok).toBe(
      true,
    );
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'conflict'});
    expect(t.f.head()).toBe(live);
    const versions = t.f.versions();
    // The next cycles keep Compare and send nothing new.
    expect(await t.auto(phone)).toMatchObject({action: 'conflict'});
    expect(await t.auto(phone)).toMatchObject({action: 'conflict'});
    expect(t.f.versions()).toBe(versions);
  } finally {
    await t.close();
  }
}, 30000);

test('an older service without live history leaves the view as it was', async () => {
  const t = await setup((r, f) =>
    new URL(r.url).pathname.endsWith('/live') ? new Response('Not found', {status: 404}) : f.app.fetch(r),
  );
  try {
    const phone = await open(t.f, t.endpoint);
    expect(await t.auto(phone)).toMatchObject({ok: true});
    const v = await t.view(phone);
    expect(v).toMatchObject({supported: true, liveEditing: false, overwroteNote: '', overwroteBefore: ''});
    for (const row of v.history) expect(row.canRestore).toBe(false);
  } finally {
    await t.close();
  }
}, 30000);
