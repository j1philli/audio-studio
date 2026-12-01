/**
 * Preloaded into every `bun test` (bunfig.toml). A gate has no timeout in the app (data code has no timers), so a
 * gate taken twice on one call path, or two paths taking gates in opposite orders, would hang for good. Here a wait
 * longer than WAIT_MS fails loudly, naming the gate, its holder and the waiter.
 */
import {beforeEach} from 'bun:test';
import {gatesHeld, nextGateEpoch, watchGates} from '../../studio/gates';

beforeEach(nextGateEpoch);

const WAIT_MS = 3000;
watchGates((key, holder, waiter) => {
  const timer = setTimeout(() => {
    throw new Error(
      `Gate ${key} waited ${WAIT_MS} ms: held by ${holder || 'an unnamed step'}, wanted by ${waiter || 'an unnamed step'}. A gate taken twice on one path, or gates taken out of order (sync, then project, then review)?`,
    );
  }, WAIT_MS);
  return () => clearTimeout(timer);
});

// No gate is held across a request (docs/STATE-ARCHITECTURE.md): read a snapshot, fetch, then take the gate to
// commit. A request made while any gate is held fails here.
const fetchWithoutGates = globalThis.fetch;
globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  if (gatesHeld() > 0)
    return Promise.reject(new Error(`A request was made while a gate was held: ${String(input).slice(0, 120)}`));
  return fetchWithoutGates(input, init);
}, fetchWithoutGates);

// A fake storage without `sqlite` gets an in-memory database that keeps Exact's rules (test-sqlite.ts).
import {testSqlite} from './test-sqlite';
(globalThis as {studioTestSqlite?: unknown}).studioTestSqlite = testSqlite;
