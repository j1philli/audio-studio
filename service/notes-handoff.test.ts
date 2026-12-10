/**
 * A review carries on across the person's devices: notes made, edited or deleted on one show up on the other
 * (members-delivery.contract pulls them every 5 s), with one row per note in the service however many devices
 * edited it; and the place one device was listening is taken up by another (members-handoff.contract).
 */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {client} from './testing/review-client';
import {createService} from './server';

function service() {
  const dir = mkdtempSync(`${tmpdir()}/notes-handoff-`),
    app = createService({dir, token: 'test'});
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'fixture', personality: ''}]}),
    ep = app.production.prepare({
      requestKey: 'handoff',
      showId: show.id,
      title: 'Review',
      script: 'Maya: Hi.',
      pause: 0,
    });
  const server = Bun.serve({port: 0, fetch: app.fetch});
  return {
    app,
    ep,
    url: server.url.origin,
    close: () => {
      server.stop(true);
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
function device(fixture: ReturnType<typeof service>, stamp: string) {
  const c = client(`episode:${fixture.ep.id}`);
  return {
    ...c,
    sync: () => c.call('deliverNotes', [c.source, fixture.url, 'test', stamp]),
    pull: () => c.call('pullNotes', [c.source, fixture.url, 'test', 1_800_000_000_000]),
    notes: async () =>
      (
        (await c.call('workspace', [false])).markers as {id: string; comment: string; kind: string; version: number}[]
      ).map(m => [m.comment, m.kind, m.version]),
    unsent: async () => (await c.call('workspace', [false])).unsent,
  };
}

test('notes made, edited and deleted on one device appear on the other, with one row each in the service', async () => {
  const fixture = service(),
    phone = device(fixture, 'phone'),
    mac = device(fixture, 'mac');
  try {
    await phone.call('captureNote', [phone.source, 0, 1, 0, 0, 'fix', false, false, '', '']);
    await phone.call('setMarkerComment', [phone.source, '1', 'Nissa’s last name is wrong', 1]);
    expect((await phone.sync()).ok).toBe(true);

    expect(await mac.pull()).toEqual({ok: true, error: '', changed: 1, reviewSeq: 0});
    expect(await mac.notes()).toEqual([['Nissa’s last name is wrong', 'fix', 2]]);
    // Taken notes count as synced: nothing goes back, and a second pull changes nothing.
    expect(await mac.unsent()).toBe(0);
    expect(await mac.pull()).toEqual({ok: true, error: '', changed: 0, reviewSeq: 0});

    // The Mac edits the phone's note: the service keeps one row, and the phone takes the edit.
    await mac.call('setMarkerComment', [mac.source, '1', 'Nissa Revane, not Nissa Ravine', 2]);
    expect((await mac.sync()).ok).toBe(true);
    let rows = fixture.app.production.episodeNotes(fixture.ep.id).notes;
    expect(rows.map(n => [n.comment, n.version])).toEqual([['Nissa Revane, not Nissa Ravine', 3]]);
    expect(await phone.pull()).toEqual({ok: true, error: '', changed: 1, reviewSeq: 0});
    expect(await phone.notes()).toEqual([['Nissa Revane, not Nissa Ravine', 'fix', 3]]);
    expect(await phone.unsent()).toBe(0);

    // A deletion reaches the other device too.
    await phone.call('deleteNote', [phone.source, '1']);
    expect((await phone.sync()).ok).toBe(true);
    expect((await mac.pull()).changed).toBe(1);
    expect(await mac.notes()).toEqual([]);
    rows = fixture.app.production.episodeNotes(fixture.ep.id).notes;
    expect(rows.map(n => n.deleted)).toEqual([true]);
    // Agents see one withdrawn note, not a copy per device.
    expect((fixture.app.production.episode(fixture.ep.id).feedback as {status: string}[]).map(n => n.status)).toEqual([
      'withdrawn',
    ]);
  } finally {
    fixture.close();
  }
});

test('a note changed here and not yet synced keeps its text when the other device changed it too', async () => {
  const fixture = service(),
    phone = device(fixture, 'phone'),
    mac = device(fixture, 'mac');
  try {
    await phone.call('captureNote', [phone.source, 0, 1, 0, 0, 'fix', false, false, '', '']);
    expect((await phone.sync()).ok).toBe(true);
    expect((await mac.pull()).changed).toBe(1);
    // Both edit the same note before either syncs; the phone's goes first.
    await phone.call('setMarkerComment', [phone.source, '1', 'From the phone', 1]);
    await mac.call('setMarkerComment', [mac.source, '1', 'From the Mac', 1]);
    expect((await phone.sync()).ok).toBe(true);
    // The Mac's unsynced edit is not overwritten by the pull...
    expect((await mac.pull()).changed).toBe(0);
    expect(await mac.notes()).toEqual([['From the Mac', 'fix', 2]]);
    // ...and it goes up and wins (the later edit), with no conflict that would stall syncing.
    expect(await mac.sync()).toEqual({ok: true, error: ''});
    expect(fixture.app.production.episodeNotes(fixture.ep.id).notes.map(n => n.comment)).toEqual(['From the Mac']);
    expect((await phone.pull()).changed).toBe(1);
    expect(await phone.notes()).toEqual([['From the Mac', 'fix', 2]]);
  } finally {
    fixture.close();
  }
});

test('the place one device was listening is taken up once by another, and never by the device itself', async () => {
  const fixture = service(),
    phone = device(fixture, 'phone'),
    mac = device(fixture, 'mac');
  const share = (d: typeof phone, stamp: string, at: number) =>
    d.call('shareListening', [d.source, fixture.url, 'test', stamp, at, false, 'clip-2', 'listen', 0, 0, false]);
  const take = (d: typeof phone, stamp: string) => d.call('takeListening', [d.source, fixture.url, 'test', stamp]);
  try {
    expect((await take(mac, 'mac')).found).toBe(false);
    expect(await share(phone, 'phone', 381.5)).toEqual({ok: true, error: ''});
    // The phone does not take its own place back.
    expect((await take(phone, 'phone')).found).toBe(false);
    const taken = await take(mac, 'mac');
    expect([taken.ok, taken.found, taken.at, taken.selected, taken.mode]).toEqual([
      true,
      true,
      381.5,
      'clip-2',
      'listen',
    ]);
    // Taken once: a later check finds nothing new until the phone moves again.
    expect((await take(mac, 'mac')).found).toBe(false);
    await Bun.sleep(2);
    await share(phone, 'phone', 400);
    expect((await take(mac, 'mac')).at).toBe(400);
    // Once the Mac reports its own place, the phone takes that up.
    await Bun.sleep(2);
    await share(mac, 'mac', 410);
    expect((await take(phone, 'phone')).at).toBe(410);
    expect((await take(mac, 'mac')).found).toBe(false);
  } finally {
    fixture.close();
  }
});
