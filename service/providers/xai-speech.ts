/** Private trusted xAI adapter; transport and artifact sink are injected for tests. */
import {xaiSpeechRequest} from './speech-requests';
import type {TaskIntent} from './journal';
export type SpeechOutcome =
  | {
      kind: 'completed';
      receipt: unknown;
      artifact:
        | {bytes: number; path: string; project?: {duration: number; peaks: number[]}}
        | {type: 'assistant'; message: string; responseId: string; proposalId: string | null; classification?: string}
        | {
            type: 'pronunciation';
            term: string;
            locale: string;
            meaning: string;
            summary: string;
            alternatives: import('../../studio/creative-resources').PronunciationEntry['alternatives'];
            responseId: string;
            classification: string;
          }
        | {
            type: 'transcription';
            recording?: import('zod').infer<typeof import('./transcription-source').sourceChunk>;
            text: string;
            words: unknown[];
            duration: number | null;
            alignment: string;
            languages: unknown[];
          };
    }
  | {kind: 'rejected'; receipt: unknown}
  | {kind: 'uncertain'; reason: string; receipt?: unknown};
export type ArtifactSink = (
  response: Response,
) => Promise<{bytes: number; path: string; project?: {duration: number; peaks: number[]}}>;
export function quoteXaiSpeech(intent: Readonly<TaskIntent>) {
  if (intent.provider !== 'xai' || intent.operation !== 'synthesis') throw new Error('Unsupported speech operation.');
  const request = xaiSpeechRequest(intent.input);
  // UTF-8 bytes conservatively bound code points and UTF-16 units. $15 / 1M chars.
  return Math.max(1, Buffer.byteLength(request.body.text) * 15);
}
export async function runXaiSpeech(
  intent: Readonly<TaskIntent>,
  key: string,
  sink: ArtifactSink,
  transport: typeof fetch = fetch,
): Promise<SpeechOutcome> {
  if (!key || /[\u0000-\u0020\u007f]/.test(key))
    return {
      kind: 'rejected',
      receipt: {classification: 'local-validation', submitted: false, reason: 'A valid xAI key is required.'},
    };
  const request = xaiSpeechRequest(intent.input);
  let response: Response;
  try {
    response = await transport(request.url, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(180000),
    });
  } catch {
    return {kind: 'uncertain', reason: 'The speech submission lost its response. No automatic retry will be made.'};
  }
  const receipt = {status: response.status, requestId: response.headers.get('x-request-id') || '', provider: 'xai'};
  if (!response.ok) {
    // A gateway timeout/conflict is not proof that generation never happened.
    const explicit =
      [400, 401, 402, 403, 404, 413, 415, 422, 429].includes(response.status) &&
      /application\/json/i.test(response.headers.get('content-type') || '');
    if (explicit) {
      try {
        const reader = response.body?.getReader();
        if (!reader) throw new Error('No error body.');
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const v = await reader.read();
            if (v.done) break;
            size += v.value.length;
            if (size > 65536) throw new Error('Error body exceeds its bound.');
            chunks.push(v.value);
          }
        } finally {
          void reader.cancel().catch(() => {});
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body && typeof body === 'object' && body.error)
          return {kind: 'rejected', receipt: {...receipt, classification: 'explicit-provider-rejection'}};
      } catch {
        /* Keep its reservation when rejection cannot be established. */
      }
    } else void response.body?.cancel().catch(() => {});
    return {
      kind: 'uncertain',
      receipt,
      reason: 'The speech provider returned an uncertain response (' + response.status + ').',
    };
  }
  try {
    const contentType = response.headers.get('content-type') || '';
    if (!/^audio\//i.test(contentType)) throw new Error('Unexpected speech body.');
    const artifact = await sink(response);
    if (!artifact.path || !Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0)
      throw new Error('Missing speech artifact.');
    return {
      kind: 'completed',
      receipt: {...receipt, ...artifact, billing: 'reservation retained until reconciled'},
      artifact,
    };
  } catch {
    return {
      kind: 'uncertain',
      receipt,
      reason:
        'Speech was submitted, but its complete audio artifact could not be retained. Inspect the provider request before trying again.',
    };
  }
}
