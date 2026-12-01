/** Stable object-key order; array order and numeric values retain their meaning. */
export const stableJSON = (value: unknown) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map(key => [key, item[key]]),
        )
      : item,
  );

/** Streaming equivalent of the canonical JSON writer, preserving JSON's integer-key order. */
function* tokens(value: any, key = '', ancestors = new Set<object>()): Generator<string> {
  if (value && typeof value === 'object' && typeof value.toJSON === 'function') value = value.toJSON(key);
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value);
    if (text === undefined) throw new Error('A canonical JSON value is missing.');
    yield text;
    return;
  }
  if (ancestors.has(value)) throw new Error('A cloud archive contains a circular value.');
  ancestors.add(value);
  if (Array.isArray(value)) {
    yield '[';
    for (let i = 0; i < value.length; i++) {
      if (i) yield ',';
      const item = value[i];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') yield 'null';
      else yield* tokens(item, String(i), ancestors);
    }
    yield ']';
  } else {
    const order = Object.create(null);
    for (const k of Object.keys(value).sort()) order[k] = true;
    yield '{';
    let first = true;
    for (const k of Object.keys(order)) {
      const item = value[k];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
      if (!first) yield ',';
      first = false;
      yield JSON.stringify(k);
      yield ':';
      yield* tokens(item, k, ancestors);
    }
    yield '}';
  }
  ancestors.delete(value);
}
export function* stableJSONChunks(value: unknown, size = 8192): Generator<string> {
  let pending = '';
  for (const token of tokens(value)) {
    pending += token;
    while (pending.length >= size) {
      let end = size;
      const last = pending.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
      yield pending.slice(0, end);
      pending = pending.slice(end);
    }
  }
  if (pending) yield pending;
}
declare const scheduler: {yield(): Promise<void>};
export async function yieldArchive() {
  if (typeof scheduler !== 'undefined') await scheduler.yield();
}
export async function freezeArchive(value: unknown) {
  const queue = [value],
    seen = new Set<object>();
  let steps = 0;
  while (queue.length) {
    const item = queue.pop();
    if (item && typeof item === 'object' && !seen.has(item)) {
      seen.add(item);
      for (const child of Object.values(item)) queue.push(child);
      Object.freeze(item);
    }
    if (++steps % 512 === 0) await yieldArchive();
  }
}
