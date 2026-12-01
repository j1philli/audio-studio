// In-memory exclusion for the data module's read-change-write sections (docs/STATE-ARCHITECTURE.md).
//
// Every writer of app:/data runs in this one data module, so exclusion lives in memory. `storage.fs.flock` is
// for coordinating processes: a waiting flock holds the head of the module's one storage queue until it times
// out, and the holder's `unlock()` queues behind it, so any contention inside the module froze all storage for
// 10 s and then failed with EBUSY.
//
// A gate is a FIFO promise chain per (storage, key). It makes no storage call, has no timeout (data code has no
// timers), and must never be held across a `fetch` or a slow native call: read a snapshot, do the I/O, then take
// the gate for a short read-check-write. Gates nest only in one order: a sync gate, then project, then review.
// Tests install a watchdog (`watchGates`) that fails a wait that never ends and names its holder.

type Entry = {tail: Promise<void>; holder: string; waiting: number};
const entries = new WeakMap<object, Map<string, Entry>>();
/** Gates held now, each tagged with the test epoch it was taken in (always 0 in the app). */
const holding = new Set<{epoch: number}>();
let epoch = 0;
let watchdog: ((key: string, holder: string, waiter: string) => () => void) | undefined;

/** The first callers on the stack outside the gate wrappers ("deleteNote < answer"), or '' when unnamed. */
function callerLabel() {
  const skip =
    /^(gate|callerLabel|withGate|singleFlight|withProject|withSyncProject|withNotes|changeReview|guardedReview|amendSync|Error|anonymous|<anonymous>|Promise|async|next|step|run|fulfilled|asyncGeneratorStep|_next|tryCatch|invoke|__awaiter)$/;
  const names: string[] = [];
  for (const line of (new Error().stack ?? '').split('\n')) {
    const name = /^\s*at\s+(?:async\s+)?([\w$.]+)/.exec(line)?.[1]?.split('.').at(-1);
    if (!name || skip.test(name) || names.includes(name)) continue;
    names.push(name);
    if (names.length === 2) break;
  }
  return names.join(' < ');
}

/**
 * Waits for the gate `key` of this storage, then holds it until `unlock()`. The returned object has a lock's
 * shape, so a `storage.fs.flock` call site changes only in what it calls.
 */
export async function gate(storage: object, key: string, label = callerLabel()): Promise<{unlock(): Promise<void>}> {
  let map = entries.get(storage);
  if (!map) entries.set(storage, (map = new Map()));
  let entry = map.get(key);
  if (!entry) map.set(key, (entry = {tail: Promise.resolve(), holder: '', waiting: 0}));
  const before = entry.tail;
  let release!: () => void;
  const mine = new Promise<void>(resolve => (release = resolve));
  entry.tail = before.then(() => mine);
  entry.waiting++;
  const stop = watchdog?.(key, entry.holder, label);
  await before;
  stop?.();
  entry.waiting--;
  entry.holder = label || 'unnamed';
  const token = {epoch};
  holding.add(token);
  let open = true;
  const current = entry;
  return {
    unlock: async () => {
      if (!open) return;
      open = false;
      holding.delete(token);
      current.holder = '';
      release();
      if (current.waiting === 0 && map!.get(key) === current) map!.delete(key);
    },
  };
}

/** Runs `run` holding the gate `key`, releasing it however `run` ends. */
export async function withGate<T>(storage: object, key: string, run: () => Promise<T>, label = callerLabel()) {
  const lock = await gate(storage, key, label);
  try {
    return await run();
  } finally {
    await lock.unlock();
  }
}

const flights = new WeakMap<object, Map<string, Promise<unknown>>>();
/** One run of `run` per (storage, key) at a time: a caller that arrives during a run joins it instead of starting
 * another (duplicate polls, a second publish of the same pending snapshot). */
export function singleFlight<T>(storage: object, key: string, run: () => Promise<T>): Promise<T> {
  let map = flights.get(storage);
  if (!map) flights.set(storage, (map = new Map()));
  const running = map.get(key);
  if (running) return running as Promise<T>;
  const flight = run().finally(() => {
    if (map!.get(key) === flight) map!.delete(key);
  });
  map.set(key, flight);
  return flight;
}

const orders = new WeakMap<object, Map<string, Promise<unknown>>>();
/**
 * Runs `run` after every earlier run with the same (storage, key) has ended: an ordering of network work, such as
 * an episode's outbox sends, that must not overlap. It holds no gate, so state commits never wait behind it.
 */
export function inOrder<T>(storage: object, key: string, run: () => Promise<T>): Promise<T> {
  let map = orders.get(storage);
  if (!map) orders.set(storage, (map = new Map()));
  const before = map.get(key) ?? Promise.resolve();
  const mine = before.then(run, run);
  const tail = mine.then(
    () => {},
    () => {},
  );
  map.set(key, tail);
  void tail.then(() => {
    if (map!.get(key) === tail) map!.delete(key);
  });
  return mine;
}

/** How many gates taken in this epoch are held now, across every storage (tests assert none is held across I/O). */
export const gatesHeld = () => [...holding].filter(h => h.epoch === epoch).length;
/** Tests only: a new test starts a new epoch, so a gate an earlier test left held is not counted. */
export function nextGateEpoch() {
  epoch++;
}
/** Tests only: `start` runs when a wait begins and returns the function that ends it. */
export function watchGates(start: typeof watchdog) {
  watchdog = start;
}
