/**
 * Agent edits as the installed (0.18) app sees them against the DEV-44 service: an agent edit lands on live and
 * arrives as one undo step named by its author, with the episode's notice — also when it changed a clip the owner
 * changed after the agent read it (the newer edit wins); legacy edits still waiting from before DEV-44 show under
 * "Needs you" and Apply all lands them; Revert takes back one change on every device; Dismiss declines; a lost
 * reply is retried under its key; a connection with automatic apply off is refused; and a service without the
 * new routes leaves the app as it was. Real local service, in-memory app clients (autosync-fixture.ts).
 */
import {test, expect} from 'bun:test';
import {fixture, open} from './autosync-fixture';
import {commit, currentProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import type {AgentPrincipal} from './agent-tokens';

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
    step = async (d: D) => {
      const doc = await d.document();
      return doc.states.find(s => s.id === doc.cursor)?.label;
    },
    propose = (base: string, key: string, label: string, operations: unknown[]) =>
      f.app.sync.proposeEdits({baseVersion: base, requestKey: key, label, operations}, grok()) as Promise<any>,
    /** An edit left waiting before DEV-44 (an agent with automatic apply off): recorded beside live, unapplied. */
    legacy = (base: string, key: string, label: string, operations: unknown[], who: AgentPrincipal = grok()) => {
      const sync = f.app.sync as any,
        v = sync.versions.get(base),
        doc = openDocument(v.snapshot.document),
        next = commit(doc, sync.applyOperations(currentProject(doc), label, operations), label),
        published = sync.versions.publish(
          {
            episode: f.ep.id,
            device: who.id,
            requestKey: key,
            base,
            label,
            snapshot: {...v.snapshot, document: packDocument(next)},
          },
          false,
        );
      return {...published, ...sync.edits.propose(published.version, false)};
    };
  return {
    f,
    endpoint,
    connection: issued.connection.id as string,
    auto,
    view,
    act,
    gains,
    step,
    propose,
    legacy,
    close: async () => {
      server.stop(true);
      await f.close();
    },
  };
}

test('an applied agent edit arrives as one step named by its author, with a notice until the next edit', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'none'});
    const edit = await t.propose(t.f.head()!, 'eli', 'Name retakes and master −6 dB', [
      {kind: 'gain', clip: '2', gain: 0.5},
    ]);
    expect(edit.state).toBe('applied');

    // Playing: the device waits and says whose change it is.
    expect(await t.auto(phone, true)).toMatchObject({ok: true, action: 'waiting', incoming: 'Grokbot'});
    expect((await t.gains(phone))[1]).toBe(1);

    // Paused: it lands as one undoable step named by its author.
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'updated', incoming: 'Grokbot'});
    expect((await t.gains(phone))[1]).toBe(0.5);
    expect(await t.step(phone)).toBe('Grokbot · Name retakes and master −6 dB');
    const v = await t.view(phone);
    expect(v).toMatchObject({
      supported: true,
      count: 0,
      arrivalName: 'Grokbot',
      arrivalLabel: 'Name retakes and master −6 dB',
      arrivalRevision: (await phone.project()).revision,
      currentWho: 'Grokbot',
      currentTitle: 'Name retakes and master −6 dB',
      deviceState: 'up-to-date',
    });
    expect(v.arrivalSummary).toContain('1 clip quieter');
    // History: the agent's change on top, revertable; nothing names a hash or a device id.
    expect(v.history[0]).toMatchObject({id: edit.version, who: 'Grokbot', current: true, canRevert: true});
    expect(JSON.stringify({...v, source: ''})).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    for (const row of v.history) expect(`${row.who} ${row.title}`).not.toMatch(/[a-f0-9]{16}/);

    // Undo is the ordinary undo: the step goes, the revision moves (the notice ends), and sync shares it.
    expect((await phone.call('historyStep', [t.f.source, 'undo'])).ok).toBe(true);
    expect((await t.gains(phone))[1]).toBe(1);
    expect((await t.view(phone)).arrivalRevision).not.toBe((await phone.project()).revision);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'shared'});
  } finally {
    await t.close();
  }
}, 30000);

test('the update notice closes for good; the change and its undo stay', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'none'});
    await t.propose(t.f.head()!, 'eli', 'Master −6 dB', [{kind: 'gain', clip: '2', gain: 0.5}]);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'updated'});
    expect((await t.view(phone)).arrivalName).toBe('Grokbot');

    expect(await phone.call('dismissArrival', [t.f.source, t.endpoint])).toEqual({ok: true, error: ''});
    expect((await t.view(phone)).arrivalName).toBe('');
    // Another sync cycle doesn't bring it back; the change stays, and Undo still takes it back.
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'none'});
    expect((await t.view(phone)).arrivalName).toBe('');
    expect((await t.gains(phone))[1]).toBe(0.5);
    expect(await t.step(phone)).toBe('Grokbot · Master −6 dB');
    expect((await phone.call('historyStep', [t.f.source, 'undo'])).ok).toBe(true);
    expect((await t.gains(phone))[1]).toBe(1);
  } finally {
    await t.close();
  }
}, 30000);

test('legacy edits still waiting show under Needs you, and Apply all lands them on every device', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint),
      mac = await open(t.f, t.endpoint);
    // Left waiting before DEV-44. A chain: the second step builds on the first, so it is the one waiting and carries both.
    const first = t.legacy(t.f.head()!, 'eli', 'Quieter Eli', [{kind: 'gain', clip: '2', gain: 0.7}]);
    const second = t.legacy(first.version, 'maya', 'Quieter Maya', [{kind: 'gain', clip: '3', gain: 0.2}]);
    expect(second.state).toBe('waiting');
    // A second agent's edit waits too.
    const other = t.f.app.agentTokens.issue({label: 'Claude', scopes: ['propose'], days: 1});
    t.legacy(
      t.f.head()!,
      'master',
      'Master −6 dB',
      [{kind: 'master', gainDb: -6}],
      t.f.app.agentTokens.verify(other.token)!,
    );
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'none'});
    const v = await t.view(phone);
    expect(v).toMatchObject({count: 2, overlaps: 0, title: '2 changes waiting from Grokbot and Claude'});
    expect(v.detail).toBe('Quieter Maya · Master −6 dB');
    expect(v.groups.map((g: {name: string; earlier: number}) => [g.name, g.earlier])).toEqual([
      ['Grokbot', 1],
      ['Claude', 0],
    ]);
    expect(v.groups[0].items[0].summary).toBe('2 clips quieter');

    const applied = await t.act(phone, 'apply');
    expect(applied).toMatchObject({ok: true, kind: 'apply', applied: 2, message: ''});
    // This device took the new head at once; the step names the newest change and counts the earlier one.
    expect(await t.gains(phone)).toEqual([1, 0.7, 0.2, 1]);
    expect((await phone.project()).master?.gainDb).toBe(-6);
    expect(await t.step(phone)).toBe('Claude · Master −6 dB · and 1 earlier change');
    expect(await t.view(phone)).toMatchObject({
      count: 0,
      arrivalName: 'Claude',
      arrivalSummary: 'Master −6 dB · 2 clips quieter',
    });
    // The other device follows on its own.
    expect(await t.auto(mac)).toMatchObject({ok: true, action: 'updated'});
    expect(await t.gains(mac)).toEqual([1, 0.7, 0.2, 1]);
    expect(await t.view(mac)).toMatchObject({count: 0});
    expect(
      (await t.view(mac)).history.slice(0, 2).map((r: {who: string; title: string}) => r.who + ' · ' + r.title),
    ).toEqual(['Claude · Master −6 dB', 'Grokbot · Quieter Maya']);
    // The service agrees.
    expect(t.f.app.sync.edits.pending(t.f.ep.id).count).toBe(0);
  } finally {
    await t.close();
  }
}, 30000);

test('an agent edit on a clip the owner changed after the agent read it lands (the newer edit wins); every device follows', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint),
      mac = await open(t.f, t.endpoint),
      start = t.f.head()!;
    expect((await phone.call('setGain', [t.f.source, '2', 0.4])).ok).toBe(true);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'shared'});
    expect(await t.auto(mac)).toMatchObject({ok: true, action: 'updated'});
    // The agent worked from the version before Josh's edit and changed the same clip.
    const edit = await t.propose(start, 'eli', 'Louder Eli', [{kind: 'gain', clip: '2', gain: 1.5}]);
    expect(edit).toMatchObject({state: 'applied', liveVersion: t.f.head()});
    expect(edit.overwrote).toEqual([{clip: '2', group: 'edited since your base'}]);
    // Both installed apps take it as an ordinary update named by its author; nothing waits.
    for (const d of [phone, mac]) {
      expect(await t.auto(d)).toMatchObject({ok: true, action: 'updated', incoming: 'Grokbot'});
      expect((await t.gains(d))[1]).toBe(1.5);
      expect(await t.view(d)).toMatchObject({count: 0, overlaps: 0, arrivalName: 'Grokbot'});
    }
    // Josh's value is one undo away on the device, which shares like any edit.
    expect((await phone.call('historyStep', [t.f.source, 'undo'])).ok).toBe(true);
    expect((await t.gains(phone))[1]).toBe(0.4);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'shared'});
    expect(await t.auto(mac)).toMatchObject({ok: true, action: 'updated'});
    expect((await t.gains(mac))[1]).toBe(0.4);
  } finally {
    await t.close();
  }
}, 30000);

test('Revert takes back one applied change on every device; later changes stay', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint),
      mac = await open(t.f, t.endpoint);
    const first = await t.propose(t.f.head()!, 'eli', 'Quieter Eli', [{kind: 'gain', clip: '2', gain: 0.7}]);
    const second = await t.propose(first.version, 'maya', 'Quieter Maya', [{kind: 'gain', clip: '3', gain: 0.2}]);
    expect(await t.auto(phone)).toMatchObject({action: 'updated'});
    expect(await t.auto(mac)).toMatchObject({action: 'updated'});
    const rows = (await t.view(phone)).history;
    const eli = rows.find((r: {id: string}) => r.id === first.version);
    expect(eli).toMatchObject({who: 'Grokbot', title: 'Quieter Eli', canRevert: true, reverted: false});

    const reverted = await t.act(phone, 'revert', eli.id, eli.before);
    expect(reverted).toMatchObject({ok: true, kind: 'revert', reverted: true});
    expect(await t.gains(phone)).toEqual([1, 1, 0.2, 1]);
    expect(await t.auto(mac)).toMatchObject({action: 'updated'});
    expect(await t.gains(mac)).toEqual([1, 1, 0.2, 1]);
    const after = (await t.view(phone)).history;
    expect(after.find((r: {id: string}) => r.id === first.version)).toMatchObject({reverted: true});
    expect(after[0]).toMatchObject({title: 'Revert: Quieter Eli', current: true});
    expect(second.state).toBe('applied');
  } finally {
    await t.close();
  }
}, 30000);

test('Dismiss declines waiting edits; they stay under Advanced', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint);
    const edit = t.legacy(t.f.head()!, 'eli', 'Quieter Eli', [{kind: 'gain', clip: '2', gain: 0.7}]);
    expect(await t.auto(phone)).toMatchObject({ok: true});
    expect((await t.view(phone)).count).toBe(1);
    expect(await t.act(phone, 'dismiss', edit.version)).toMatchObject({ok: true, kind: 'dismiss'});
    expect(await t.auto(phone)).toMatchObject({ok: true});
    const v = await t.view(phone);
    expect(v.count).toBe(0);
    expect(v.others.find((o: {id: string}) => o.id === edit.version)).toMatchObject({
      who: 'Grokbot',
      status: 'Dismissed',
    });
    expect((await t.gains(phone))[1]).toBe(1);
  } finally {
    await t.close();
  }
}, 30000);

test('an apply whose reply was lost is sent again under its key and applied once', async () => {
  let lose = false;
  const t = await setup(async (r, f) => {
    if (lose && r.method === 'POST' && r.url.endsWith('/apply')) {
      lose = false;
      await f.app.fetch(r);
      return Response.json({error: 'Lost response'}, {status: 503});
    }
    return f.app.fetch(r);
  });
  try {
    const phone = await open(t.f, t.endpoint);
    t.legacy(t.f.head()!, 'eli', 'Quieter Eli', [{kind: 'gain', clip: '2', gain: 0.7}]);
    expect(await t.auto(phone)).toMatchObject({ok: true});
    lose = true;
    const failed = await t.act(phone, 'apply');
    expect(failed.ok).toBe(false);
    const versions = t.f.versions(),
      head = t.f.head();
    const again = await t.act(phone, 'apply');
    expect(again).toMatchObject({ok: true, applied: 1});
    expect(t.f.versions()).toBe(versions);
    expect(t.f.head()).toBe(head);
    expect((await t.gains(phone))[1]).toBe(0.7);
  } finally {
    await t.close();
  }
}, 30000);

test('a service without the history and pending routes leaves the app as it was', async () => {
  const t = await setup((r, f) =>
    /\/(history|pending)$/.test(new URL(r.url).pathname)
      ? Response.json({error: 'Not found'}, {status: 404})
      : f.app.fetch(r),
  );
  try {
    const phone = await open(t.f, t.endpoint),
      mac = await open(t.f, t.endpoint);
    expect((await phone.call('setGain', [t.f.source, '2', 0.4])).ok).toBe(true);
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'shared'});
    expect(await t.auto(mac)).toMatchObject({ok: true, action: 'updated', incoming: ''});
    // The undo step reads as it did; no banner, no notice; the plain list still shows every version.
    expect(await t.step(mac)).toBe('Update from another device');
    const v = await t.view(mac);
    expect(v).toMatchObject({supported: false, count: 0, arrivalName: ''});
    expect(v.history.length).toBe(2);
    expect(v.history[0]).toMatchObject({who: 'Another device', current: true, canRevert: false});
  } finally {
    await t.close();
  }
}, 30000);

test('an agent connection’s switch lets it edit live, or refuses its edits', async () => {
  const t = await setup();
  try {
    const phone = await open(t.f, t.endpoint);
    const listed = await phone.call('agentConnections', [t.endpoint]);
    expect(listed.items[0]).toMatchObject({label: 'Grokbot', autoApply: true, autoApplyKnown: true});
    expect(await phone.call('setAgentAutoApply', [t.endpoint, '', t.connection, false])).toMatchObject({ok: true});
    expect((await phone.call('agentConnections', [t.endpoint])).items[0].autoApply).toBe(false);
    await expect(
      t.propose(t.f.head()!, 'eli', 'Quieter Eli', [{kind: 'gain', clip: '2', gain: 0.7}]),
    ).rejects.toMatchObject({
      code: 'connection_not_live_writer',
    });
    expect(await t.auto(phone)).toMatchObject({ok: true, action: 'none'});
    expect(await phone.call('setAgentAutoApply', [t.endpoint, '', t.connection, true])).toMatchObject({ok: true});
    expect((await t.propose(t.f.head()!, 'eli-2', 'Quieter Eli', [{kind: 'gain', clip: '2', gain: 0.7}])).state).toBe(
      'applied',
    );
  } finally {
    await t.close();
  }
}, 30000);
