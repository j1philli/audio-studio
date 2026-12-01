import {test, expect} from 'bun:test';
import {client} from './testing/review-client';
test('preflight freezes exact note and timeline versions before Send, keeping later edits unsent', async () => {
  const c = client(),
    s = c.source;
  let payload: any,
    calls = 0;
  const server = Bun.serve({
    port: 0,
    fetch: async (r: Request) => {
      calls++;
      payload = await r.json();
      return Response.json({deliveryId: payload.deliveryId, created: 123});
    },
  });
  try {
    await c.call('captureNote', [s, 0, 1, 0, 0, 'fix', false, false, '', '']);
    await c.call('setMarkerComment', [s, '1', 'First critique', 1]);
    expect((await c.call('prepareReview', [s, 'preflight-client'])).ok).toBe(true);
    const staged = await c.call('workspace', [true]);
    expect(staged.pendingAttempted).toBe(false);
    expect(staged.pendingNotes[0].comment).toBe('First critique');
    expect(calls).toBe(0);
    await c.call('setMarkerComment', [s, '1', 'Updated critique', 2]);
    await c.call('setGain', [s, '2', 0.5]);
    expect((await c.call('sendPreparedReview', [s, staged.pendingId, server.url.origin, 'test'])).ok).toBe(true);
    expect(payload.revision).toBe(0);
    expect(payload.timeline.clips[1].gain).toBe(1);
    expect(payload.notes[0].comment).toBe('First critique');
    const delivered = await c.call('workspace', [true]);
    expect(delivered.markers[0].delivery).toBe('Changed since sent');
    expect(delivered.receipts[0].notes[0].comment).toBe('First critique');
    expect(delivered.pendingDelivery).toBe(false);
    await c.call('deleteNote', [s, '1']);
    const heard = await c.call('buildAudition', [
      s,
      1,
      '',
      `${staged.pendingId}/1`,
      'receipt',
      true,
      false,
      '',
      '',
      '',
      11,
    ]);
    expect(heard.ok).toBe(true);
    expect(heard.label).toBe('Delivered mix · revision 0');
    expect(JSON.parse(heard.spec).clips[0].src).toBe('assets/trial.wav');
  } finally {
    server.stop(true);
  }
});
test('unsent packages can be discarded, uncertain packages must reconcile, and stale preflights never send', async () => {
  const c = client(),
    s = c.source;
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      calls++;
      return Response.json({error: 'Simulated lost response'}, {status: 503});
    },
  });
  try {
    await c.call('captureNote', [s, 0, 1, 0, 0, 'fix', false, false, '', '']);
    await c.call('prepareReview', [s, 'preflight-client']);
    const first = (await c.call('workspace', [true])).pendingId;
    expect((await c.call('discardReview', [s, first])).ok).toBe(true);
    expect((await c.call('workspace', [true])).markers).toHaveLength(1);
    await c.call('prepareReview', [s, 'preflight-client']);
    const next = (await c.call('workspace', [true])).pendingId;
    expect(next).not.toBe(first);
    expect((await c.call('sendPreparedReview', [s, first, server.url.origin, 'test'])).ok).toBe(false);
    expect(calls).toBe(0);
    expect((await c.call('sendPreparedReview', [s, next, server.url.origin, 'test'])).ok).toBe(false);
    expect(calls).toBe(1);
    expect((await c.call('workspace', [true])).pendingAttempted).toBe(true);
    expect((await c.call('discardReview', [s, next])).ok).toBe(false);
    expect((await c.call('prepareReview', [s, 'preflight-client'])).ok).toBe(true);
    expect((await c.call('workspace', [true])).pendingId).toBe(next);
    expect((await c.call('prepareReview', ['other', 'preflight-client'])).ok).toBe(false);
  } finally {
    server.stop(true);
  }
});
