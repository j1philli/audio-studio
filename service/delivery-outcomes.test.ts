import {test, expect} from 'bun:test';
import {client} from './testing/review-client';
import {createService} from './server';
import {feedbackInput} from './production';
import {capture} from '../studio/review';
import {makeProject} from '../studio/model';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {storedReviews} from './testing/stored-reviews';
async function stage(c: ReturnType<typeof client>) {
  await c.call('captureNote', [c.source, 0, 1, 0, 0, 'fix', false, false, '', '']);
  expect((await c.call('prepareReview', [c.source, 'outcome-client'])).ok).toBe(true);
  return (await c.call('workspace', [true])).pendingId;
}
function service() {
  const dir = mkdtempSync(`${tmpdir()}/review-outcomes-`),
    app = createService({dir, token: 'test'});
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'fixture', personality: ''}]}),
    ep = app.production.prepare({
      requestKey: 'outcome',
      showId: show.id,
      title: 'Review',
      script: 'Maya: Local test.',
      pause: 0,
    });
  return {
    app,
    ep,
    close: () => {
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
test('missing credentials and invalid service URLs are unattempted and discardable', async () => {
  const c = client(),
    s = c.source;
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      requests++;
      return new Response();
    },
  });
  try {
    let id = await stage(c);
    expect((await c.call('sendPreparedReview', [s, id, server.url.origin, ''])).ok).toBe(false);
    expect((await c.call('workspace', [true])).pendingAttempted).toBe(false);
    expect((await c.call('discardReview', [s, id])).ok).toBe(true);
    await c.call('prepareReview', [s, 'outcome-client']);
    id = (await c.call('workspace', [true])).pendingId;
    expect((await c.call('sendPreparedReview', [s, id, 'not a URL', 'test'])).ok).toBe(false);
    expect((await c.call('workspace', [true])).pendingAttempted).toBe(false);
    expect((await c.call('discardReview', [s, id])).ok).toBe(true);
    expect(requests).toBe(0);
  } finally {
    server.stop(true);
  }
});
test('transactional rejection is replaceable, while unverified gateway responses remain uncertain', async () => {
  const fixture = service(),
    c = client(),
    s = c.source;
  const server = Bun.serve({port: 0, fetch: fixture.app.fetch});
  try {
    const id = await stage(c),
      sent = await c.call('sendPreparedReview', [s, id, server.url.origin, 'test']);
    expect(sent.ok).toBe(false);
    expect(sent.error).toContain('Episode not found');
    expect((await c.call('workspace', [true])).pendingAttempted).toBe(false);
    await c.call('setMarkerComment', [s, '1', 'Repaired critique', 1]);
    expect((await c.call('discardReview', [s, id])).ok).toBe(true);
    await c.call('prepareReview', [s, 'outcome-client']);
    expect((await c.call('workspace', [true])).pendingNotes[0].comment).toBe('Repaired critique');
  } finally {
    server.stop(true);
    fixture.close();
  }
  for (const response of [
    () => new Response('Bad gateway', {status: 502}),
    () => Response.json({error: 'Unverified proxy rejection'}, {status: 400}),
  ]) {
    const c = client(),
      server = Bun.serve({port: 0, fetch: response});
    try {
      const id = await stage(c);
      expect((await c.call('sendPreparedReview', [c.source, id, server.url.origin, 'test'])).ok).toBe(false);
      expect((await c.call('workspace', [true])).pendingAttempted).toBe(true);
      expect((await c.call('discardReview', [c.source, id])).ok).toBe(false);
    } finally {
      server.stop(true);
    }
  }
});
test('a retry rejection cannot erase earlier uncertainty; resolution acknowledges the exact stored receipt', async () => {
  const fixture = service(),
    c = client(`episode:${fixture.ep.id}`),
    s = c.source;
  let mode = 'lost';
  const server = Bun.serve({
    port: 0,
    fetch: async (req: Request) => {
      if (req.url.endsWith('/feedback')) {
        if (mode === 'rejected') {
          const p = await req.json();
          return Response.json(
            {error: 'Changed schema', code: 'review_rejected', accepted: false, deliveryId: p.deliveryId},
            {status: 400},
          );
        }
        const response = await fixture.app.fetch(req);
        return Response.json({error: 'Lost response'}, {status: 503});
      }
      return fixture.app.fetch(req);
    },
  });
  try {
    const id = await stage(c);
    expect((await c.call('sendPreparedReview', [s, id, server.url.origin, 'test'])).ok).toBe(false);
    mode = 'rejected';
    expect((await c.call('sendPreparedReview', [s, id, server.url.origin, 'test'])).ok).toBe(false);
    expect((await c.call('workspace', [true])).pendingAttempted).toBe(true);
    await c.call('setMarkerComment', [s, '1', 'Later critique', 1]);
    expect((await c.call('resolveReview', [s, id, server.url.origin, 'test'])).ok).toBe(true);
    const view = await c.call('workspace', [true]);
    expect(view.pendingDelivery).toBe(false);
    expect(view.deliveryCount).toBe(1);
    expect(view.unsent).toBe(1);
    expect(view.receipts[0].notes[0].comment).toBe('');
    expect(fixture.app.production.episode(fixture.ep.id).deliveries).toHaveLength(1);
  } finally {
    server.stop(true);
    fixture.close();
  }
});
test('resolution fences an absent delivery before replacement, including a late original POST', async () => {
  const fixture = service(),
    c = client(`episode:${fixture.ep.id}`),
    s = c.source;
  let reject = true;
  const server = Bun.serve({
    port: 0,
    fetch: async (req: Request) =>
      req.url.endsWith('/feedback') && reject
        ? Response.json({error: 'Gateway lost request'}, {status: 503})
        : fixture.app.fetch(req),
  });
  try {
    const id = await stage(c),
      frozen = (await storedReviews(c.storage)).projects[s].pending.payload;
    expect((await c.call('sendPreparedReview', [s, id, server.url.origin, 'test'])).ok).toBe(false);
    expect((await c.call('resolveReview', [s, id, server.url.origin, 'test'])).ok).toBe(true);
    expect((await c.call('workspace', [true])).pendingDelivery).toBe(false);
    expect((await c.call('workspace', [true])).unsent).toBe(1);
    const late = await fixture.app.fetch(
      new Request(`http://localhost/v1/episodes/${fixture.ep.id}/feedback`, {
        method: 'POST',
        headers: {Authorization: 'Bearer test', 'Content-Type': 'application/json'},
        body: JSON.stringify(frozen),
      }),
    );
    expect(late.status).toBe(410);
    expect(fixture.app.production.episode(fixture.ep.id).deliveries).toHaveLength(0);
    await c.call('prepareReview', [s, 'outcome-client']);
    const replacement = (await c.call('workspace', [true])).pendingId;
    expect(replacement).not.toBe(id);
    reject = false;
    expect((await c.call('sendPreparedReview', [s, replacement, server.url.origin, 'test'])).ok).toBe(true);
  } finally {
    server.stop(true);
    fixture.close();
  }
});
test('review batches respect the service boundary and carry only changed versions', async () => {
  const c = client(),
    p = {...makeProject(), src: c.source},
    note = capture(p, 1, 0, 0, 'fix', false, false);
  c.files.set(
    'app:/data/review.json',
    new TextEncoder().encode(
      JSON.stringify({
        projects: {
          [c.source]: {
            markers: Array.from({length: 1001}, (_, i) => ({...note, id: String(i + 1)})),
            directions: {},
            muted: [],
            receipts: [],
          },
        },
      }),
    ),
  );
  const batches: number[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req: Request) => {
      const input = feedbackInput.parse(await req.json());
      batches.push(input.notes.length);
      return Response.json({deliveryId: input.deliveryId, created: 100 + batches.length});
    },
  });
  try {
    for (let i = 0; i < 2; i++) {
      expect((await c.call('prepareReview', [c.source, 'batch-client'])).ok).toBe(true);
      const view = await c.call('workspace', [true]);
      expect((await c.call('sendPreparedReview', [c.source, view.pendingId, server.url.origin, 'test'])).ok).toBe(true);
    }
    expect(batches).toEqual([1000, 1]);
    expect((await c.call('workspace', [true])).unsent).toBe(0);
  } finally {
    server.stop(true);
  }
});
test('stale comment saves preserve the newer critique and report the stored version', async () => {
  const c = client(),
    s = c.source;
  await c.call('captureNote', [s, 0, 1, 0, 0, 'fix', false, false, '', '']);
  expect((await c.call('setMarkerComment', [s, '1', 'A', 1])).ok).toBe(true);
  expect((await c.call('setMarkerComment', [s, '1', 'B', 2])).ok).toBe(true);
  const stale = await c.call('setMarkerComment', [s, '1', 'AC', 2]);
  expect(stale.ok).toBe(false);
  expect(stale.version).toBe(3);
  expect((await c.call('workspace', [true])).markers[0].comment).toBe('B');
  expect((await c.call('setMarkerComment', [s, '1', 'BC', 3])).ok).toBe(true);
  await c.call('prepareReview', [s, 'comment-client']);
  expect((await c.call('workspace', [true])).pendingNotes[0].comment).toBe('BC');
});

test('history before and after use the same bounded window and preserve abandoned audio', async () => {
  const c = client(),
    s = c.source;
  await c.call('setGain', [s, '2', 0.5]);
  const before = await c.call('buildAudition', [s, 1, '', '1', 'history-before', true, false, '', '', '', 1]);
  const after = await c.call('buildAudition', [s, 1, '', '1', 'history', true, false, '', '', '', 2]);
  expect(before.ok).toBe(true);
  expect(after.ok).toBe(true);
  expect(before.windowStart).toBe(after.windowStart);
  expect(before.duration).toBe(after.duration);
  expect(after.duration).toBeLessThanOrEqual(20);
  expect(JSON.parse(before.spec).clips.find((x: any) => x.id === '2').gain).toBe(1);
  expect(JSON.parse(after.spec).clips.find((x: any) => x.id === '2').gain).toBe(0.5);
  await c.call('historyRestore', [s, 0]);
  await c.call('setGain', [s, '1', 0.7]);
  const oldBranch = await c.call('buildAudition', [s, 2, '', '1', 'history', true, false, '', '', '', 3]);
  expect(oldBranch.ok).toBe(true);
  expect(JSON.parse(oldBranch.spec).clips.find((x: any) => x.id === '2').gain).toBe(0.5);
  expect((await c.call('workspace', [false])).clips[1].gain).toBe(1);
  const whole = await c.call('buildAudition', [s, 2, '', '1', 'history', false, false, '', '', '', 4]);
  expect(whole.duration).toBe(makeProject().duration);
});
