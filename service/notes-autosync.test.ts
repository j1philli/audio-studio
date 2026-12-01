/**
 * Review notes sync to the cloud on their own (members-delivery.contract runs `deliverNotes` a moment after a
 * note is made, edited or deleted, and retries every 15 s while any wait). Each call settles any earlier package
 * and sends what is unsent; the service keeps the newest version of each note, so agents (get_episode feedback)
 * always see the current notes with no Send step and no duplicates.
 */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {client} from './testing/review-client';
import {createService} from './server';

function service() {
  const dir = mkdtempSync(`${tmpdir()}/notes-autosync-`),
    app = createService({dir, token: 'test'});
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'fixture', personality: ''}]}),
    ep = app.production.prepare({
      requestKey: 'autosync',
      showId: show.id,
      title: 'Review',
      script: 'Maya: Local test.',
      pause: 0,
    });
  return {
    app,
    ep,
    feedback: () =>
      (app.production.episode(ep.id).feedback as {id: string; comment: string; version: number; status: string}[]).map(
        n => [n.id, n.comment, n.version, n.status],
      ),
    close: () => {
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
const mark = (c: ReturnType<typeof client>, at: number) =>
  c.call('captureNote', [c.source, 0, at, 0, 0, 'fix', false, false, '', '']);

test('a note reaches the service with no Send step; edits replace it and a deletion withdraws it', async () => {
  const fixture = service(),
    c = client(`episode:${fixture.ep.id}`),
    server = Bun.serve({port: 0, fetch: fixture.app.fetch}),
    sync = () => c.call('deliverNotes', [c.source, server.url.origin, 'test', 'autosync-client']);
  try {
    await mark(c, 1);
    expect(await sync()).toEqual({ok: true, error: ''});
    expect(fixture.feedback()).toEqual([['1', '', 1, 'marked_for_review']]);
    let view = await c.call('workspace', [true]);
    expect([view.unsent, view.pendingDelivery, view.deliveryCount]).toEqual([0, false, 1]);
    // Nothing new: nothing is sent.
    expect(await sync()).toEqual({ok: true, error: ''});
    expect(fixture.app.production.episode(fixture.ep.id).deliveries).toHaveLength(1);

    await c.call('setMarkerComment', [c.source, '1', 'Too quiet here', 1]);
    await mark(c, 2);
    expect((await sync()).ok).toBe(true);
    expect(fixture.feedback()).toEqual([
      ['1', 'Too quiet here', 2, 'marked_for_review'],
      ['2', '', 1, 'marked_for_review'],
    ]);
    await c.call('deleteNote', [c.source, '2']);
    expect((await sync()).ok).toBe(true);
    expect(fixture.feedback()[1][3]).toBe('withdrawn');
    view = await c.call('workspace', [true]);
    expect(view.unsent).toBe(0);
  } finally {
    server.stop(true);
    fixture.close();
  }
});

test('offline, notes wait on the device and go on the next attempt; a lost reply settles without duplicates', async () => {
  const fixture = service(),
    c = client(`episode:${fixture.ep.id}`);
  let mode: 'down' | 'lost' | 'up' = 'down';
  const server = Bun.serve({
      port: 0,
      fetch: async (req: Request) => {
        if (mode === 'down') return new Response('Service unavailable', {status: 503});
        if (mode === 'lost' && req.url.endsWith('/feedback')) {
          await fixture.app.fetch(req);
          return Response.json({error: 'Lost response'}, {status: 503});
        }
        return fixture.app.fetch(req);
      },
    }),
    sync = () => c.call('deliverNotes', [c.source, server.url.origin, 'test', 'autosync-client']);
  try {
    await mark(c, 1);
    const failed = await sync();
    expect(failed.ok).toBe(false);
    expect((await c.call('workspace', [true])).unsent).toBe(1);
    expect(fixture.feedback()).toEqual([]);

    // The service stores the package but the reply is lost: the next attempt resolves it, then sends the edit.
    mode = 'lost';
    expect((await sync()).ok).toBe(false);
    await c.call('setMarkerComment', [c.source, '1', 'Later critique', 1]);
    mode = 'up';
    expect(await sync()).toEqual({ok: true, error: ''});
    expect(fixture.feedback()).toEqual([['1', 'Later critique', 2, 'marked_for_review']]);
    const view = await c.call('workspace', [true]);
    expect([view.unsent, view.pendingDelivery]).toEqual([0, false]);
  } finally {
    server.stop(true);
    fixture.close();
  }
});

test('a local-only episode never syncs (its notes stay on the device)', async () => {
  const c = client('local:recording');
  expect(await c.call('deliverNotes', [c.source, 'http://127.0.0.1:1', 'test', 'autosync-client'])).toEqual({
    ok: true,
    error: '',
  });
});
