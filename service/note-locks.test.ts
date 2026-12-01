/**
 * Exclusion inside the data module is an in-memory gate (studio/gates.ts), not `storage.fs.flock`: a waiting flock
 * held Exact's one storage queue until its timeout, so any contention froze storage for 10 s and failed with EBUSY
 * (2026-11-29: cancelling a mark on the iPhone). Note work takes the notes gate alone, so it never waits behind the
 * episode document.
 */
import {test, expect} from 'bun:test';
import {client} from './testing/review-client';
import {gate, gatesHeld, singleFlight} from '../studio/gates';

test('marking, commenting, cancelling and undoing a note go ahead while the episode document is held', async () => {
  const c = client();
  const held = await gate(c.storage, 'app:/data/project.lock', 'a long document save');
  try {
    expect(await c.call('captureNote', [c.source, 0, 1, 0, 0, 'fix', false, false, '', ''])).toMatchObject({ok: true});
    expect(await c.call('setMarkerComment', [c.source, '1', 'Vraska', 1])).toMatchObject({ok: true, version: 2});
    expect(await c.call('deleteNote', [c.source, '1'])).toMatchObject({ok: true});
    expect(await c.call('undoNoteDelete', [c.source])).toMatchObject({ok: true});
  } finally {
    await held.unlock();
  }
});

test('a gate admits its waiters in order, each as soon as the one before releases it, and uses no storage', async () => {
  const storage = {fs: new Proxy({}, {get: () => () => Promise.reject(new Error('a gate made a storage call'))})};
  const order: string[] = [];
  const first = await gate(storage, 'k', 'first');
  const second = gate(storage, 'k', 'second').then(async lock => {
    order.push('second');
    await lock.unlock();
  });
  const third = gate(storage, 'k', 'third').then(async lock => {
    order.push('third');
    await lock.unlock();
  });
  await Promise.resolve();
  expect(order).toEqual([]);
  order.push('first');
  await first.unlock();
  await Promise.all([second, third]);
  expect(order).toEqual(['first', 'second', 'third']);
  expect(gatesHeld()).toBe(0);
  // Another storage, or another key, never waits on this one.
  await (await gate({}, 'k')).unlock();
});

test('a second caller of a running flight joins it', async () => {
  const storage = {};
  let runs = 0,
    finish!: () => void;
  const one = singleFlight(storage, 'publish', () => new Promise<number>(r => (finish = () => r(++runs))));
  const two = singleFlight(storage, 'publish', async () => ++runs * 100);
  finish();
  expect(await one).toBe(1);
  expect(await two).toBe(1);
  expect(await singleFlight(storage, 'publish', async () => ++runs)).toBe(2);
});
