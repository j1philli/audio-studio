/**
 * The review queue end to end: the owner marks a line on a device, Pod Bot addresses the note over MCP, the device
 * takes the state with its notes pull and lists it To check, and the owner's verdicts (given offline, then sent)
 * reach the service. Uses the app's data module (`answer`) against a real service, as notes-handoff.test.ts does.
 */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {client} from './testing/review-client';
import {createService} from './server';
import {makeProject, openDocument} from '../studio/model';

const TOKEN = 'review-queue-app-owner-token-0123456789abcdef';
function service() {
  const dir = mkdtempSync(`${tmpdir()}/review-queue-app-`),
    app = createService({dir, token: TOKEN});
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'fixture', personality: ''}]}),
    ep = app.production.prepare({
      requestKey: 'queue',
      showId: show.id,
      title: 'Queue',
      script: 'Maya: One.\nEli: Two.\nMaya: Three.',
      pause: 0,
    });
  // `down` makes the service unreachable (a 503 without a code, as a proxy gives while it restarts). For verdicts
  // only: `failNext` refuses the next n the same way, `loseReply` lets the service take one and loses its reply, and
  // `html` answers 200 with a sign-in page, as a captive proxy might.
  const state = {down: false, failNext: 0, loseReply: false, html: false},
    unavailable = () => new Response('Service unavailable', {status: 503}),
    server = Bun.serve({
      port: 0,
      fetch: async req => {
        if (state.down) return unavailable();
        if (!new URL(req.url).pathname.endsWith('/note-reviews/verdict')) return app.fetch(req);
        if (state.html) return new Response('<html>Sign in</html>', {headers: {'content-type': 'text/html'}});
        if (state.failNext > 0) {
          state.failNext--;
          return unavailable();
        }
        const reply = await app.fetch(req);
        return state.loseReply ? unavailable() : reply;
      },
    });
  const podbot = app.agentTokens.verify(
    app.agentTokens.issue({label: 'Pod Bot', scopes: ['read', 'propose'], days: 1, resources: null}).token,
  )!;
  const mcp = async (name: string, args: Record<string, unknown>) =>
    ((await app.registry.call(name, args, {owner: false, principal: podbot, requestId: 'queue'})) as any)
      .structuredContent;
  return {
    app,
    ep,
    mcp,
    state,
    url: server.url.origin,
    close: () => {
      server.stop(true);
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
/** A generated episode as the app holds it: line n's clip plays asset "n" (or "n@<take>" after a retake). */
function lineProject(src: string, retake: Record<number, string> = {}) {
  const base = makeProject(),
    lines: [number, string, string, number, number][] = [
      [1, 'Maya', 'One.', 0, 2],
      [2, 'Eli', 'Two.', 2.5, 5],
      [3, 'Maya', 'Three.', 5.5, 8],
    ],
    asset = (n: number) => (retake[n] ? `${n}@${retake[n]}` : String(n));
  return {
    ...base,
    src,
    duration: 9,
    assets: lines.map(([n]) => ({
      id: asset(n),
      src: `assets/line_${n}_${retake[n] ? 'retake' : 'original'}.wav`,
      duration: 3,
      bins: [],
    })),
    segments: lines.map(([n, speaker, text, start, end]) => ({
      id: String(n),
      speaker,
      text,
      start,
      end,
      gain: 1,
      assetId: asset(n),
      sourceStart: 0,
      sourceEnd: end - start,
    })),
  };
}
function device(fixture: ReturnType<typeof service>, retake: Record<number, string> = {}) {
  const c = client(`episode:${fixture.ep.id}`);
  c.files.set(
    'app:/data/project.json',
    new TextEncoder().encode(JSON.stringify(openDocument(lineProject(c.source, retake)))),
  );
  return {
    ...c,
    sync: () => c.call('deliverNotes', [c.source, fixture.url, TOKEN, 'phone']),
    pull: () => c.call('pullNotes', [c.source, fixture.url, TOKEN, 1_800_000_000_000]),
    queue: () => c.call('reviewQueue', [c.source, 0, 0, '']) as Promise<any>,
    verdict: (endpoint: string, entityId: string, verdict: string, rev: number, comment = '') =>
      c.call('giveNoteVerdict', [c.source, endpoint, entityId, verdict, rev, comment]),
    send: () => c.call('sendNoteVerdicts', [TOKEN]) as Promise<any>,
  };
}

test('the device queue includes open praise without counting it as waiting for a fix', async () => {
  const fixture = service();
  try {
    const phone = device(fixture);
    await phone.call('captureNote', [phone.source, 0, 3, 0, 0, 'keep', false, false, '', '']);
    expect(await phone.queue()).toMatchObject({waiting: 0, items: [{kind: 'keep', state: 'open'}]});
  } finally {
    fixture.close();
  }
});

test('a note Pod Bot addressed is To check on the device; Fixed given offline reaches the service later', async () => {
  const fixture = service(),
    take = crypto.randomUUID();
  fixture.app.store.db
    .query('INSERT INTO episode_takes VALUES (?,?,?,?,?,?)')
    .run(take, fixture.ep.id, '2', 'Two.', '', Date.now());
  try {
    const phone = device(fixture);
    // The owner marks L2 while paused on it, and says what is wrong; the note syncs.
    await phone.call('captureNote', [phone.source, 0, 3, 0, 0, 'fix', false, false, '', '']);
    await phone.call('setMarkerComment', [phone.source, '1', 'Too fast', 1]);
    const synced = await phone.sync();
    expect(synced).toEqual({ok: true, error: ''});
    // Before any review: the device knows nothing yet, and the queue says so.
    expect(await phone.pull()).toMatchObject({ok: true, reviewSeq: 0});
    expect(await phone.queue()).toMatchObject({available: false, toCheck: 0});

    // Pod Bot finds the note by line and addresses it with its retake.
    const todo = await fixture.mcp('list_review_notes', {episodeId: fixture.ep.id, line: 2});
    expect(todo.notes.map((n: any) => [n.lineLabel, n.comment, n.state])).toEqual([['L2', 'Too fast', 'open']]);
    const entityId = todo.notes[0].entityId;
    await fixture.mcp('address_review_note', {
      episodeId: fixture.ep.id,
      entityIds: [entityId],
      summary: 'Retook L2 slower.',
      links: [{kind: 'take', takeId: take}],
      requestKey: 'pb-1',
    });

    // The next pull brings the state; the queue lists it To check, with where L2 plays now.
    const pulled = await phone.pull();
    expect(pulled.reviewSeq).toBeGreaterThan(0);
    let queue = await phone.queue();
    expect(queue).toMatchObject({available: true, toCheck: 1, waiting: 0, fixed: 0, unsent: 0});
    expect(queue.items[0]).toMatchObject({
      id: '1',
      entityId,
      state: 'addressed',
      rev: 1,
      title: 'Too fast',
      lineLabel: 'L2',
      speaker: 'Eli',
      summary: 'Retook L2 slower.',
      by: 'Pod Bot',
      change: 'New take',
      clipId: '2',
      start: 2.5,
      end: 5,
      contextStart: 0.5,
      contextEnd: 6,
      located: true,
      // The retake is not on this device's timeline yet.
      takeMissing: true,
    });
    // A pull that brings nothing new keeps the seq (the queue is not read again) and writes nothing.
    expect((await phone.pull()).reviewSeq).toBe(pulled.reviewSeq);

    // Fixed while the service is out of reach: it shows at once and waits.
    fixture.state.down = true;
    expect(await phone.verdict(fixture.url, entityId, 'fixed', 1)).toEqual({ok: true, error: ''});
    queue = await phone.queue();
    expect(queue).toMatchObject({toCheck: 0, fixed: 1, unsent: 1});
    expect(queue.items[0]).toMatchObject({state: 'fixed', waitingToSend: true});
    const offline = await phone.send();
    expect(offline.ok).toBe(false);
    expect((await phone.queue()).unsent).toBe(1);
    // The service is still waiting on the owner.
    expect((await fixture.mcp('list_review_notes', {episodeId: fixture.ep.id})).notes[0].state).toBe('addressed');

    // Back online: the same verdict (the same requestKey, so it can never land twice) goes.
    fixture.state.down = false;
    expect(await phone.send()).toMatchObject({ok: true, sent: 1});
    queue = await phone.queue();
    expect(queue).toMatchObject({toCheck: 0, fixed: 1, unsent: 0, notice: ''});
    expect((await fixture.mcp('list_review_notes', {episodeId: fixture.ep.id})).notes[0].state).toBe('fixed');
  } finally {
    fixture.close();
  }
});

test('Needs work with a reason, Undo before it is sent, and a stale verdict dropped with a notice', async () => {
  const fixture = service();
  try {
    const mac = device(fixture);
    await mac.call('captureNote', [mac.source, 0, 6, 0, 0, 'fix', false, false, '', '']);
    await mac.call('setMarkerComment', [mac.source, '1', 'Name stress', 1]);
    await mac.sync();
    const entityId = (await fixture.mcp('list_review_notes', {episodeId: fixture.ep.id})).notes[0].entityId;
    const address = (summary: string, requestKey: string) =>
      fixture.mcp('address_review_note', {episodeId: fixture.ep.id, entityIds: [entityId], summary, requestKey});
    await address('Respelled the name.', 'a1');
    await mac.pull();
    expect((await mac.queue()).items[0]).toMatchObject({state: 'addressed', lineLabel: 'L3', rev: 1});

    // Fixed, then Undo before it was sent: nothing is left to send.
    await mac.verdict(fixture.url, entityId, 'fixed', 1);
    expect((await mac.queue()).unsent).toBe(1);
    await mac.verdict(fixture.url, entityId, 'addressed', 1);
    expect(await mac.queue()).toMatchObject({toCheck: 1, unsent: 0});

    // Needs work with a reason reaches Pod Bot.
    await mac.verdict(fixture.url, entityId, 'reopened', 1, 'Still says BELL-er-in');
    expect(await mac.send()).toMatchObject({ok: true, sent: 1});
    const back = (await fixture.mcp('list_review_notes', {episodeId: fixture.ep.id})).notes[0];
    expect(back).toMatchObject({state: 'reopened', ownerReply: 'Still says BELL-er-in'});
    expect((await mac.queue()).items[0]).toMatchObject({state: 'reopened', reply: 'Still says BELL-er-in'});
    // Fixed, then Undo (the app passes back the reason it showed): nothing to send, and the reason stays.
    await mac.verdict(fixture.url, entityId, 'fixed', 1);
    await mac.verdict(fixture.url, entityId, 'reopened', 1, 'Still says BELL-er-in');
    expect(await mac.queue()).toMatchObject({unsent: 0});
    expect((await mac.queue()).items[0]).toMatchObject({state: 'reopened', reply: 'Still says BELL-er-in'});

    // Pod Bot tries again; meanwhile the Mac, not yet pulled, judges the old change. The service refuses it, the
    // verdict is dropped, and the next pull shows the new change To check.
    await address('Respelled it again, with the show pick.', 'a2');
    await mac.verdict(fixture.url, entityId, 'fixed', 1);
    expect(await mac.send()).toMatchObject({ok: true, sent: 0});
    let queue = await mac.queue();
    expect(queue.unsent).toBe(0);
    expect(queue.notice).toContain('changed a note again');
    await mac.pull();
    queue = await mac.queue();
    expect(queue).toMatchObject({toCheck: 1});
    expect(queue.items[0]).toMatchObject({
      state: 'addressed',
      rev: 2,
      summary: 'Respelled it again, with the show pick.',
    });
    // A new verdict clears the notice.
    await mac.verdict(fixture.url, entityId, 'fixed', 2);
    expect((await mac.queue()).notice).toBe('');
  } finally {
    fixture.close();
  }
});

test('after the retake is adopted, Play finds the line by its new take', async () => {
  const fixture = service(),
    take = crypto.randomUUID();
  fixture.app.store.db
    .query('INSERT INTO episode_takes VALUES (?,?,?,?,?,?)')
    .run(take, fixture.ep.id, '1', 'One.', '', Date.now());
  try {
    const phone = device(fixture);
    await phone.call('captureNote', [phone.source, 0, 1, 0, 0, 'fix', false, false, '', '']);
    await phone.sync();
    const entityId = (await fixture.mcp('list_review_notes', {episodeId: fixture.ep.id})).notes[0].entityId;
    await fixture.mcp('address_review_note', {
      episodeId: fixture.ep.id,
      entityIds: [entityId],
      summary: 'New take.',
      links: [{kind: 'take', takeId: take}],
      requestKey: 'a1',
    });
    // Another device whose timeline already plays the retake on L1.
    const mac = device(fixture, {1: take});
    await mac.pull();
    await mac.pull();
    const item = (await mac.queue()).items[0];
    expect(item).toMatchObject({lineLabel: 'L1', clipId: '1', start: 0, end: 2, contextStart: 0, located: true});
    expect(item.takeMissing).toBe(false);
  } finally {
    fixture.close();
  }
});

test("the owner's last decision lands last, and a lost reply never hides a newer change", async () => {
  const fixture = service();
  try {
    const phone = device(fixture);
    await phone.call('captureNote', [phone.source, 0, 1, 0, 0, 'fix', false, false, '', '']);
    await phone.sync();
    const entityId = (await fixture.mcp('list_review_notes', {episodeId: fixture.ep.id})).notes[0].entityId;
    const address = (summary: string, requestKey: string) =>
      fixture.mcp('address_review_note', {episodeId: fixture.ep.id, entityIds: [entityId], summary, requestKey});
    const serverState = async () => (await fixture.mcp('list_review_notes', {episodeId: fixture.ep.id})).notes[0].state;
    await address('Retook L1.', 'a1');
    await phone.pull();

    // Fixed goes out but the service is down; then Undo. Back up, the retry of Fixed fails once more: Undo waits
    // behind it rather than landing first, so the note ends where the owner left it.
    await phone.verdict(fixture.url, entityId, 'fixed', 1);
    fixture.state.down = true;
    expect((await phone.send()).ok).toBe(false);
    fixture.state.down = false;
    expect(await phone.verdict(fixture.url, entityId, 'addressed', 1)).toEqual({ok: true, error: ''});
    fixture.state.failNext = 1;
    expect(await phone.send()).toMatchObject({ok: false, sent: 0});
    expect((await phone.queue()).unsent).toBe(2);
    expect(await phone.send()).toMatchObject({ok: true, sent: 2});
    expect(await serverState()).toBe('addressed');
    expect(await phone.queue()).toMatchObject({toCheck: 1, unsent: 0});

    // A sign-in page instead of the service's answer settles nothing: the verdict stays and goes again.
    await phone.verdict(fixture.url, entityId, 'fixed', 1);
    fixture.state.html = true;
    expect(await phone.send()).toMatchObject({ok: false, sent: 0});
    expect((await phone.queue()).unsent).toBe(1);
    fixture.state.html = false;

    // Fixed lands but its reply is lost; Pod Bot changes the note again and the phone pulls that. The retry replays
    // the first reply, which must not cover the newer change.
    fixture.state.loseReply = true;
    expect((await phone.send()).ok).toBe(false);
    fixture.state.loseReply = false;
    expect(await serverState()).toBe('fixed');
    await address('Retook L1 again.', 'a2');
    await phone.pull();
    expect(await phone.send()).toMatchObject({ok: true, sent: 1});
    const queue = await phone.queue();
    expect(queue).toMatchObject({toCheck: 1, unsent: 0});
    expect(queue.items[0]).toMatchObject({state: 'addressed', rev: 2, summary: 'Retook L1 again.'});
    // And the next pull, at the same seq, agrees.
    await phone.pull();
    expect((await phone.queue()).items[0]).toMatchObject({state: 'addressed', rev: 2});
  } finally {
    fixture.close();
  }
});

test('unchanged clients pull suggestions as To check, judge them, and see each other’s verdicts', async () => {
  const f = service();
  try {
    const mac = device(f),
      phone = device(f),
      episodeId = f.ep.id;
    const suggest = (at: number, comment: string) =>
      f.mcp('add_review_note', {episodeId, at, kind: 'fix', comment, requestReview: true, requestKey: comment});
    const first = await suggest(1, 'Keep this pause?'),
      second = await suggest(3, 'Shorten this pause?');
    for (const d of [mac, phone]) {
      expect(await d.pull()).toMatchObject({ok: true, changed: 2});
      expect(await d.queue()).toMatchObject({
        available: true,
        toCheck: 2,
        waiting: 0,
        items: [
          {
            entityId: first.entityId,
            state: 'addressed',
            title: first.comment,
            by: 'Pod Bot',
            referenceAvailable: false,
            located: true,
            start: 1,
            rev: 1,
          },
          {entityId: second.entityId, state: 'addressed', title: second.comment, by: 'Pod Bot', start: 3, rev: 1},
        ],
      });
      expect(await d.pull()).toMatchObject({ok: true, changed: 0});
    }
    expect(await phone.verdict(f.url, first.entityId, 'fixed', 1)).toMatchObject({ok: true});
    expect(await mac.verdict(f.url, second.entityId, 'reopened', 1, 'Trim a beat')).toMatchObject({ok: true});
    for (const d of [mac, phone]) expect(await d.send()).toMatchObject({ok: true, sent: 1});
    for (const d of [mac, phone]) {
      await d.pull();
      expect(await d.queue()).toMatchObject({toCheck: 0, waiting: 1, fixed: 1, unsent: 0});
    }
    expect((await f.mcp('list_review_notes', {episodeId})).notes).toMatchObject([
      {entityId: first.entityId, author: 'agent', state: 'fixed'},
      {entityId: second.entityId, author: 'agent', state: 'reopened', ownerReply: 'Trim a beat'},
    ]);
  } finally {
    f.close();
  }
});
