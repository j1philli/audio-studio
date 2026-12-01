import {sourceChunk, checkedTranscriptionSource, prepareTranscriptionChunk} from './transcription-source';
import {logFailure} from '../log';
import type {AudioStore} from '../sync-audio';
import type {CloudVersions} from '../sync';
/** File transcription is restricted to a retained recording in the immutable episode context. */
import {z} from 'zod';
import {join} from 'node:path';
import {Store} from '../store';
import {Agents} from '../agents';
import type {TaskIntent} from './journal';
import type {SpeechOutcome} from './xai-speech';
import {boundedJSON, explicitRejection, responseReceipt, type HTTPTransport} from './http-result';
import {transcriptionRequest, transcriptionResult, transcriptionBytes} from './speech-requests';
const input = z
  .object({
    context: z.string().uuid(),
    recording: z.string().uuid().optional(),
    chunk: sourceChunk.optional(),
    prompt: z.string().max(4000).default(''),
    languages: z.array(z.string()).max(20).default([]),
    keywords: z.array(z.string()).max(100).default([]),
  })
  .strict()
  .refine(v => !!v.recording !== !!v.chunk, 'Choose one retained recording or one verified recording chunk.');
function request(
  store: Store,
  agents: Agents,
  intent: Readonly<TaskIntent>,
  audioStore?: AudioStore,
  versions?: CloudVersions,
) {
  if (intent.operation !== 'transcription') throw new Error('Choose a transcription operation.');
  const v = input.parse(intent.input),
    context = agents.context(v.context),
    project = agents.project(context.id),
    src = `app:/data/${v.recording}.wav`;
  if (
    context.episode !== intent.source.episode ||
    project.revision !== intent.source.revision ||
    intent.source.clips.some(id => !project.segments.some(c => c.id === id))
  )
    throw new Error('Transcription source does not match its shared episode state.');
  if (v.chunk) {
    if (!audioStore || !versions) throw new Error('Verified imported transcription is unavailable.');
    const checked = checkedTranscriptionSource(agents, versions, audioStore, intent, v.context, v.chunk);
    return {
      wire: null,
      duration: v.chunk.seconds,
      recording: '',
      bytes: Math.ceil(v.chunk.seconds * 32000) + 44,
      chunk: v.chunk,
      path: checked.path,
    };
  }
  if (!v.recording) throw new Error('Choose a retained recording.');
  const asset = project.assets.find(a => a.src === src);
  if (!asset) throw new Error('This recording is not part of the shared episode state.');
  const job = store.job(v.recording),
    metadata = job?.result ? JSON.parse(job.result).project : null;
  if (
    job?.status !== 'succeeded' ||
    !metadata ||
    !Number.isFinite(metadata.duration) ||
    metadata.duration <= 0 ||
    metadata.duration > 7200 ||
    Math.abs(metadata.duration - asset.duration) > 0.001
  )
    throw new Error(
      'The completed server recording is unavailable or has different timing. Repair it before transcribing.',
    );
  const audio = Bun.file(join(store.dir, v.recording + '.wav'));
  const wire = transcriptionRequest(
    {
      provider: intent.provider,
      filename: v.recording + '.wav',
      prompt: v.prompt,
      languages: v.languages,
      keywords: v.keywords,
    },
    audio,
  );
  return {
    wire,
    duration: metadata.duration as number,
    recording: v.recording,
    bytes: audio.size,
    chunk: undefined,
    path: undefined,
  };
}
/** Conservative whole-minute ceilings (micro-dollars) above published 2026-11-17 rates. A price, not the Fish credit cap. */
export const transcriptionMicroDollarsPerMinute = {openai: 10000, xai: 1667} as const;
export function quoteTranscription(
  store: Store,
  agents: Agents,
  intent: Readonly<TaskIntent>,
  audioStore?: AudioStore,
  versions?: CloudVersions,
) {
  const {duration} = request(store, agents, intent, audioStore, versions);
  return Math.max(1, Math.ceil(duration / 60) * transcriptionMicroDollarsPerMinute[intent.provider]);
}
export async function runTranscription(
  store: Store,
  agents: Agents,
  intent: Readonly<TaskIntent>,
  key: string,
  checkpoint: (receipt: unknown) => void,
  transport: HTTPTransport = fetch,
  audioStore?: AudioStore,
  versions?: CloudVersions,
): Promise<SpeechOutcome> {
  const prepared = request(store, agents, intent, audioStore, versions),
    {duration} = prepared;
  let wire = prepared.wire,
    cleanup: undefined | (() => Promise<void>);
  if (prepared.chunk) {
    try {
      const chunk = await prepareTranscriptionChunk(prepared.path!, prepared.chunk.hash, prepared.chunk, store.dir);
      cleanup = chunk.cleanup;
      const hints = input.parse(intent.input);
      wire = transcriptionRequest(
        {
          provider: intent.provider,
          filename: 'chunk.wav',
          prompt: hints.prompt,
          languages: hints.languages,
          keywords: hints.keywords,
        },
        chunk.file,
      );
    } catch {
      return {
        kind: 'rejected',
        receipt: {provider: intent.provider, submitted: false, classification: 'local-source-validation'},
      };
    }
  }
  if (!wire) throw new Error('No verified recording chunk.');
  if (!key || /[\u0000-\u0020\u007f]/.test(key)) {
    await cleanup?.();
    return {
      kind: 'rejected',
      receipt: {provider: intent.provider, classification: 'local-validation', submitted: false},
    };
  }
  let receipt: unknown = {provider: intent.provider, submitted: true};
  try {
    const response = await transport(wire.url, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + key},
      body: wire.body,
      signal: AbortSignal.timeout(180000),
    });
    receipt = responseReceipt(intent.provider, response);
    checkpoint(receipt);
    if (!response.ok)
      return (await explicitRejection(response))
        ? {kind: 'rejected', receipt}
        : {kind: 'uncertain', receipt, reason: 'The transcription submission has an uncertain provider response.'};
    const body = await boundedJSON(response),
      result = transcriptionResult(intent.provider, body);
    if (result.words.some(w => w.end > duration + 0.1))
      throw new Error('Transcription word timing exceeds the actual source recording.');
    return {
      kind: 'completed',
      receipt,
      artifact: {type: 'transcription', ...result, ...(prepared.chunk ? {recording: prepared.chunk} : {})},
    };
  } catch {
    return {
      kind: 'uncertain',
      receipt,
      reason:
        'The transcription was submitted, but its complete result was not retained. Inspect the request before retrying.',
    };
  } finally {
    await cleanup?.().catch(logFailure('Could not remove a transcription chunk.'));
  }
}
