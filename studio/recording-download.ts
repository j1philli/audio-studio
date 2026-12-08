import type {Storage, NativeModule} from './app.contract.d.ts';
import {serviceBase} from './service-url';
import {withNetworkRetry} from './net-retry';
import {unreachable} from './app-service';
import {downloadBatch, downloadBatches, transferFailure} from './download-batch';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function recordingId(id: unknown): string {
  if (typeof id !== 'string' || !UUID.test(id)) throw new Error('The service returned an invalid recording identity.');
  return id;
}
// The largest recording: a two-hour line (the service's limit) as mono PCM16 at up to 48 kHz is 659 MiB
// (DEV-48: lines are stored at 44.1 kHz now; 400 MiB fit only 24 kHz). Downloads.swift allows the same.
export const RECORDING_LIMIT = 700 * 1024 * 1024;
const LIMIT = RECORDING_LIMIT,
  FALLBACK = 8 * 1024 * 1024;
type FileResponse = Response & {exactBodyTo?: {path: string; bytes: number}};
/** Exact streams into a staging file outside the JS heap. Standard Fetch adapters
 * can handle small fixtures through a bounded stream; native downloads use no body copy. */
export async function downloadRecording(
  storage: Storage,
  endpoint: string,
  token: string,
  id: string,
  duration: number,
  native?: NativeModule | null,
) {
  recordingId(id);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 7200) throw new Error('Invalid recording duration.');
  const partial = 'app:/data/download-' + crypto.randomUUID() + '.part.wav';
  try {
    const options: RequestInit & {
      exactBodyTo: string;
      exactTimeout: number;
      exactIndependentHttp: {maxResponseBytes: number};
    } = {
      headers: {Authorization: 'Bearer ' + token},
      exactBodyTo: partial,
      exactTimeout: 180000,
      exactIndependentHttp: {maxResponseBytes: LIMIT},
    };
    // A GET of an immutable recording: a dropped connection is retried (the staging file is rewritten),
    // and a request that never got an answer is said in a person's words.
    let response: FileResponse;
    try {
      response = (await withNetworkRetry(() =>
        fetch(serviceBase(endpoint) + '/v1/audio/' + id, options),
      )) as FileResponse;
    } catch (e) {
      throw new Error(unreachable(endpoint, e));
    }
    if (!response.ok) throw new Error('The recording could not be downloaded. Your session is unchanged.');
    if (response.exactBodyTo) {
      if (
        response.exactBodyTo.path !== partial ||
        !Number.isSafeInteger(response.exactBodyTo.bytes) ||
        response.exactBodyTo.bytes <= 0 ||
        response.exactBodyTo.bytes > LIMIT
      )
        throw new Error('The recording download is incomplete.');
    } else {
      if (!response.body || Number(response.headers.get('content-length')) > FALLBACK)
        throw new Error('This host requires file streaming for this recording.');
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > FALLBACK) throw new Error('This host requires file streaming for this recording.');
          chunks.push(value);
        }
      } catch (e) {
        void reader.cancel().catch(() => {});
        throw e;
      }
      if (!bytes) throw new Error('The recording is empty.');
      const all = new Uint8Array(bytes);
      let at = 0;
      for (const chunk of chunks) {
        all.set(chunk, at);
        at += chunk.length;
      }
      await storage.fs.atomicWriteFile(partial, all);
    }
    return await installRecording(storage, partial, id, duration, native);
  } finally {
    if (storage.fs.rm) await storage.fs.rm(partial).catch(() => {});
  }
}
/**
 * Fetches several line recordings, each as `downloadRecording` does (staged, verified, renamed into
 * place), several at a time through the native module's batch downloads where it has them, else one
 * at a time. `done` is told each recording now on this device. A failure is thrown after the batch it
 * was in, so every recording that batch completed stays for the next open. `guard` throws once the
 * opening was superseded: no further batch is started (the one-at-a-time path needs no check, as the
 * runtime refuses the fetches of an answer it let go).
 */
export async function downloadRecordings(
  storage: Storage,
  endpoint: string,
  token: string,
  recordings: {id: string; duration: number}[],
  native: NativeModule | null | undefined,
  done: (id: string) => void,
  guard?: {check(): void},
) {
  for (const r of recordings) {
    recordingId(r.id);
    if (!Number.isFinite(r.duration) || r.duration <= 0 || r.duration > 7200)
      throw new Error('Invalid recording duration.');
  }
  const source = {base: serviceBase(endpoint), authorization: 'Bearer ' + token},
    queue = recordings.map(r => ({
      recording: r,
      file: {path: '/v1/audio/' + r.id, to: 'app:/data/download-' + crypto.randomUUID() + '.part.wav', max: LIMIT},
      // A line's likely size (open-progress.ts speechBytes, a 24 kHz estimate) fills the batch.
      size: Math.round(r.duration * 48000) + 44,
    }));
  let next = 0;
  for (const batch of downloadBatches(queue)) {
    guard?.check();
    const results = await downloadBatch(
      native,
      source,
      batch.map(b => b.file),
    );
    if (!results) break;
    let failure: Error | undefined;
    const installed = new Set<string>();
    try {
      for (let i = 0; i < batch.length; i++) {
        const {recording, file} = batch[i],
          result = results[i];
        if (!result.ok) {
          failure ??=
            transferFailure(endpoint, result) ??
            new Error(
              result.kind === 'status'
                ? 'The recording could not be downloaded. Your session is unchanged.'
                : 'The recording download is incomplete.',
            );
          continue;
        }
        try {
          await installRecording(storage, file.to, recording.id, recording.duration, native);
          installed.add(file.to);
          done(recording.id);
        } catch (e) {
          failure ??= e as Error;
        }
      }
    } finally {
      if (storage.fs.rm)
        for (const b of batch) if (!installed.has(b.file.to)) await storage.fs.rm(b.file.to).catch(() => {});
    }
    if (failure) throw failure;
    next += batch.length;
  }
  for (const {recording} of queue.slice(next)) {
    await downloadRecording(storage, endpoint, token, recording.id, recording.duration, native);
    done(recording.id);
  }
}
/** A staged download, verified, becomes the recording at `app:/data/ID.wav`. */
async function installRecording(
  storage: Storage,
  partial: string,
  id: string,
  duration: number,
  native: NativeModule | null | undefined,
) {
  const src = 'app:/data/' + id + '.wav';
  if (native?.available) {
    const result = await native.later({op: 'verifyDownload', path: partial, duration});
    if (!result.ok)
      throw new Error(
        typeof result.error === 'string' ? result.error : 'The downloaded recording could not be verified.',
      );
  }
  if (storage.fs.rename) await storage.fs.rename(partial, src);
  else await storage.fs.atomicWriteFile(src, new Uint8Array(await storage.fs.readFile(partial)));
  return src;
}
