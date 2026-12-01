import {renameSync} from 'node:fs';
/** Fresh Realtime socket per durable synthesis task. Partial PCM and receipts survive interruption. */
import {open, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {realtimeSpeechRequest, RealtimeAudioReceipt, realtimeVoiceInput} from './realtime-speech';
import {runMedia, processMedia} from '../media';
import type {TaskIntent} from './journal';
import type {SpeechOutcome} from './xai-speech';
export type RealtimeSocket = {
  send(data: string): void;
  close(): void;
  addEventListener(event: string, listener: (event: any) => void): void;
};
export type RealtimeConnect = (url: string, key: string) => RealtimeSocket;
// Bun's documented constructor accepts headers; lib.dom omits that runtime extension.
const BunSocket = globalThis.WebSocket as unknown as {new (url: string, options: Bun.WebSocketOptions): WebSocket};
const connect: RealtimeConnect = (url, key) => new BunSocket(url, {headers: {Authorization: 'Bearer ' + key}});
const request = (intent: Readonly<TaskIntent>, id: string) => {
  if (intent.provider !== 'openai' || intent.operation !== 'synthesis')
    throw new Error('Unsupported Realtime synthesis operation.');
  return realtimeSpeechRequest({...realtimeVoiceInput.parse(intent.input), requestId: id});
};
export function quoteOpenAISpeech(intent: Readonly<TaskIntent>) {
  const wire = request(intent, '11111111-1111-4111-8111-111111111111');
  // UTF-8 bytes bound input tokens. Reserve audio plus text output at a conservative
  // $30/M ceiling for the entire 4096-token response, above 2026-11-17 mini rates.
  return Buffer.byteLength(JSON.stringify(wire)) * 2 + 4096 * 30;
}
export async function runOpenAISpeech(
  intent: Readonly<TaskIntent>,
  key: string,
  id: string,
  dir: string,
  checkpoint: (receipt: unknown) => void,
  createSocket: RealtimeConnect = connect,
  timeoutMs = 480000,
  publish: (from: string, to: string) => void = renameSync,
): Promise<SpeechOutcome> {
  const wire = request(intent, id);
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Invalid synthesis task identity.');
  if (!key || /[\u0000-\u0020\u007f]/.test(key))
    return {kind: 'rejected', receipt: {provider: 'openai', submitted: false, classification: 'local-validation'}};
  const pcm = join(dir, 'provider-' + id + '.pcm'),
    raw = join(dir, 'provider-' + id + '.realtime.wav'),
    wav = join(dir, id + '.wav'),
    staging = join(dir, 'provider-' + id + '.normalized-' + crypto.randomUUID() + '.wav');
  const file = await open(pcm, 'wx', 0o600);
  let closed = false,
    lastBytes = 0,
    lastStatus = '',
    session = '',
    submitted = false;
  const retained = () => ({
    provider: 'openai',
    task: id,
    session,
    responseId: audio.responseId,
    bytes: audio.bytes,
    status: audio.status,
    transcript: audio.transcript,
    usage: audio.usage,
    partial: 'provider-' + id + '.pcm',
    submitted,
  });
  const audio = new RealtimeAudioReceipt(
    id,
    chunk => file.writeFile(chunk),
    async state => {
      if (state.status !== lastStatus || state.bytes - lastBytes >= 256 * 1024) {
        await file.sync();
        checkpoint(retained());
        lastStatus = state.status;
        lastBytes = state.bytes;
      }
    },
  );
  let socket: RealtimeSocket | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    checkpoint({provider: 'openai', task: id, stage: 'connecting', submitted: false});
    socket = createSocket(wire.url, key);
    let done = false;
    let tail = Promise.resolve();
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: unknown) => {
        if (done) return;
        done = true;
        error ? reject(error) : resolve();
      };
      const enqueue = (run: () => Promise<void>) => {
        tail = tail
          .then(async () => {
            if (!done) await run();
          })
          .catch(error => finish(error));
      };
      timer = setTimeout(() => finish(new Error('Realtime synthesis timed out.')), timeoutMs);
      socket!.addEventListener('open', () =>
        enqueue(async () => {
          checkpoint({provider: 'openai', task: id, stage: 'configuring', submitted: false});
          socket!.send(JSON.stringify(wire.session));
        }),
      );
      socket!.addEventListener('message', event =>
        enqueue(async () => {
          if (typeof event.data !== 'string' || event.data.length > 4 * 1024 * 1024)
            throw new Error('Unexpected Realtime event.');
          const e = JSON.parse(event.data);
          if (e.type === 'session.updated' && !submitted) {
            session = typeof e.session?.id === 'string' ? e.session.id : '';
            checkpoint({provider: 'openai', task: id, session, stage: 'response-requested', submitted: true});
            submitted = true;
            socket!.send(JSON.stringify(wire.response));
            return;
          }
          await audio.accept(event.data);
          if (audio.status === 'completed') finish();
          else if (audio.status === 'uncertain') finish(new Error('Realtime returned an uncertain result.'));
        }),
      );
      socket!.addEventListener('error', () =>
        enqueue(async () => {
          await audio.disconnected();
          finish(new Error('Realtime connection failed.'));
        }),
      );
      socket!.addEventListener('close', () =>
        enqueue(async () => {
          await audio.disconnected();
          finish(audio.status === 'completed' ? undefined : new Error('Realtime disconnected before completion.'));
        }),
      );
    });
    clearTimeout(timer);
    socket.close();
    await file.sync();
    await file.close();
    closed = true;
    await runMedia([
      'ffmpeg',
      '-v',
      'error',
      '-nostdin',
      '-y',
      '-f',
      's16le',
      '-ar',
      '24000',
      '-ac',
      '1',
      '-i',
      pcm,
      '-c:a',
      'pcm_s16le',
      raw,
    ]);
    const project = await processMedia(raw, staging, 'tools/audio_metadata.py', {seconds: 900});
    publish(staging, wav);
    checkpoint({...retained(), stage: 'artifact-ready', duration: project.duration});
    // Raw/PCM stay recoverable until the worker commits completion atomically.
    return {kind: 'completed', receipt: retained(), artifact: {bytes: audio.bytes, path: wav, project}};
  } catch {
    try {
      await audio.disconnected();
    } catch {
      /* Original durable receipt and partial file remain. */
    }
    return {
      kind: 'uncertain',
      receipt: retained(),
      reason:
        'Realtime synthesis did not retain one complete validated recording. Partial audio and its response identity remain for inspection; this task will not be submitted again automatically.',
    };
  } finally {
    clearTimeout(timer);
    socket?.close();
    if (!closed) await file.close();
    await rm(staging, {force: true});
  }
}
