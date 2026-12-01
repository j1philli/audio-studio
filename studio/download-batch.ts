// Cloud audio fetched several files at a time by the app's native module (modules/apple/Downloads.swift).
// Part of the data module composed in app.ts.
//
// The runtime streams a fetch into a file one request at a time, and each request waits a round trip
// for its first byte, so an episode of a hundred parts spends most of its time waiting. The native
// module overlaps them (eight at a time, each on its own connection) and writes each file straight to its path. It is asked in
// batches so an opening's progress moves after each, and every file a batch completed stays on this
// device when another in it failed: a second open finds them and fetches only the rest.
import type {NativeModule} from './app.contract.d.ts';
import {unreachable} from './app-service';

/** A file to fetch: a service path, the `app:/data/` path it is written to, its bound, and when known its size and SHA-256. */
export type BatchFile = {path: string; to: string; max: number; bytes?: number; sha256?: string};
/**
 * What became of one file. `kind`: '' (written), network (no reply), status (not 200), bound (larger
 * than its bound), integrity (not its size or digest), space (this device is full), storage (it could
 * not be written).
 */
export type BatchResult = {to: string; ok: boolean; bytes: number; kind: string; status: number; error: string};
/** Where the files come from: the service address and the Authorization header to send. */
export type DirectSource = {base: string; authorization: string};

const FILES = 32,
  BYTES = 128 * 1024 * 1024,
  // Measured against the service: 4 MiB parts at 13 MB/s one at a time, 39 MB/s four at once, 60 MB/s eight.
  CONCURRENCY = 8;

/**
 * The files in batches of at most 32 files and about 128 MiB (a file larger than that is a batch of its
 * own), each sized by `size` (an estimate), else its known bytes, else its bound.
 */
export function downloadBatches<T extends {file: BatchFile; size?: number}>(items: T[]) {
  const batches: T[][] = [];
  let current: T[] = [],
    bytes = 0;
  for (const item of items) {
    const size = item.size ?? item.file.bytes ?? item.file.max;
    if (current.length && (current.length >= FILES || bytes + size > BYTES)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

/**
 * The service address the module may fetch from: https, or http to this device (a local stand-in
 * service). Any other address is left to the runtime's fetch, which checks it against the app's grants.
 */
function directBase(base: string) {
  try {
    const url = new URL(base),
      loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
    return url.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Fetches one batch. Null when this host's module has no batch downloads (a test's module, a build
 * older than this code) or the address is not one it fetches from: the caller then fetches the files
 * one at a time as before.
 */
export async function downloadBatch(
  native: NativeModule | null | undefined,
  source: DirectSource | undefined,
  files: BatchFile[],
): Promise<BatchResult[] | null> {
  const base = source && directBase(source.base);
  if (!native?.available || !source || !base || !files.length) return null;
  let value: Record<string, unknown>;
  try {
    value = await native.later({
      op: 'downloadFiles',
      base,
      authorization: source.authorization,
      // The longest wait for the next byte: a slow link that keeps moving is never cut off.
      timeout: 60000,
      concurrency: CONCURRENCY,
      files,
    });
  } catch (error) {
    if (UNAVAILABLE.test(String((error as Error)?.message ?? error))) return null;
    throw error;
  }
  if (!Array.isArray(value?.files)) {
    const error = typeof value?.error === 'string' ? value.error : '';
    if (error && !UNAVAILABLE.test(error)) throw new Error(error);
    return null;
  }
  const results = value.files;
  if (results.length !== files.length) throw new Error('The audio download answered for other files.');
  return results.map((r: any, i) => {
    if (r?.to !== files[i].to || typeof r.ok !== 'boolean')
      throw new Error('The audio download answered for other files.');
    const bytes = Number(r.bytes),
      sized = Number.isSafeInteger(bytes) && bytes > 0;
    return {
      to: files[i].to,
      ok: r.ok && sized && bytes <= files[i].max,
      bytes: sized ? bytes : 0,
      kind: r.ok ? (!sized ? 'integrity' : bytes > files[i].max ? 'bound' : '') : String(r.kind || 'network'),
      status: Number(r.status) || 0,
      error: String(r.error || ''),
    };
  });
}

/** A module without batch downloads, or one that does not fetch from this address. */
const UNAVAILABLE = /Unknown audio command|Invalid service address for downloads/i;

/**
 * A file that never arrived or could not be kept, in a person's words: no reply (said as the runtime's
 * fetch says it), a full device, or another write failure. Undefined for the service's own answers
 * (status, bound, integrity), which each caller words for what it fetched.
 */
export function transferFailure(base: string, result: {kind: string; error: string}) {
  switch (result.kind) {
    case 'network':
      return new Error(
        unreachable(
          base,
          Object.assign(new Error(result.error || 'The network connection was lost.'), {name: 'TypeError'}),
        ),
      );
    case 'space':
      return new Error(
        'This device is out of space for the episode’s audio. Free some space, then open it again: what downloaded is kept.',
      );
    case 'storage':
      return new Error(
        `The episode’s audio could not be saved on this device. Open it again to resume.${result.error ? ` (Details: ${result.error.slice(0, 160)})` : ''}`,
      );
  }
  return undefined;
}
