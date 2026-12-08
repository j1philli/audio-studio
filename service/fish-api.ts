/**
 * DEV-42: Fish's HTTP text-to-speech API (`POST https://api.fish.audio/v1/tts`), the alternative to the
 * Fish MCP connection. Read from docs.fish.audio on Dec 4 2026:
 * - Bearer authentication; the model is a request header named `model` (an unknown or missing value
 *   falls back to Fish's own default, s3-pro, so this service always sends one it validated).
 * - JSON body: `text`, `reference_id`, `format` (mp3 default; this service sends FISH_API_AUDIO from voice-format.ts,
 *   explicitly, never relying on the default), `sample_rate`, `latency` (low|normal|balanced),
 *   `normalize`, `chunk_length` (100–300), `temperature`/`top_p` (0–1), `prosody`, `language`,
 *   `pronunciation_dictionary` (reference form `[{id, version}]`, at most 3).
 * - A 200 answers with the audio itself (chunked). 401/402/403 are documented refusals with a JSON
 *   `{status, message, reason}` body; 429 is the concurrency limit. There is no dry run or free quote.
 * - Billing is per UTF-8 byte of the text (USD per million bytes); phoneme rules never change it.
 *
 * Job arguments keep the MCP argument names (`voice_id`, `model`, …) so every reader of `jobs.args`
 * works on both paths; `fish_path: 'api'` marks an API job. The API schema below carries the marker as a
 * constant with a default, so `speechArguments` puts it in every API line's arguments (and so in the
 * take-reuse key and cached quotes); MCP arguments never have it. It is never sent to Fish.
 */
import {z} from 'zod';
import {FISH_API_AUDIO} from './voice-format';

export const FISH_TTS_URL = 'https://api.fish.audio/v1/tts';
/** The documented `model` header values. */
export const FISH_API_MODELS = [
  's1',
  's2-pro',
  's2.1-pro',
  's2.1-pro-free',
  'drama-3',
  's3-pro',
  's3-pro-free',
] as const;
/** The model an API line uses when its voice names none (DEV-42: both paths use drama-3). */
export const FISH_API_DEFAULT_MODEL = 'drama-3';
/** The job-argument key that marks an API job. MCP jobs never carry it. */
export const FISH_PATH_KEY = 'fish_path';
/** How long the request may wait for Fish's answer to start (status and headers). */
export const FISH_API_TIMEOUT_MS = 180_000;
/** How long the audio body may take to arrive once Fish has answered; separate, so a long line isn't cut off. */
export const FISH_API_BODY_MS = 600_000;
export type FishPath = 'mcp' | 'api';
export const fishPath = z.enum(['mcp', 'api']);
/** The owner's global Fish path (settings row); no row means `mcp`. A show's `fishProvider` overrides it. */
export const FISH_PROVIDER_SETTING = 'fish.provider';
export const globalFishPath = (store: {get<T>(key: string): T | undefined}): FishPath =>
  store.get<string>(FISH_PROVIDER_SETTING) === 'api' ? 'api' : 'mcp';
/** The speech schema a line is built against, and the path it goes out on. */
export type FishSpeech = {path: FishPath; schema: Record<string, any>};

const ref = {type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$'};
/**
 * The API's text-to-speech controls, in the MCP argument names (`voice_id` is sent as `reference_id`,
 * `model` as the header). Descriptions avoid billing words: `fishBilledFields` reads them.
 */
export const FISH_API_TTS_SCHEMA: Record<string, any> = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['text', 'voice_id', 'fish_path'],
  properties: {
    // The path marker, copied into every API line's arguments by `speechArguments` (schema defaults), so no
    // call site can build an API job without it. Never sent: `fishApiRequest` strips it.
    [FISH_PATH_KEY]: {type: 'string', const: 'api', default: 'api', description: 'Internal: marks an API job.'},
    text: {type: 'string', minLength: 1, description: 'The text to speak.'},
    voice_id: {type: 'string', minLength: 1, maxLength: 128, description: 'The Fish voice (sent as reference_id).'},
    model: {
      type: 'string',
      enum: [...FISH_API_MODELS],
      default: FISH_API_DEFAULT_MODEL,
      description: 'The Fish model, sent as the model header.',
    },
    language: {type: 'string', maxLength: 35, pattern: '^[A-Za-z0-9_-]*$'},
    latency: {type: 'string', enum: ['low', 'normal', 'balanced']},
    normalize: {type: 'boolean'},
    chunk_length: {type: 'integer', minimum: 100, maximum: 300},
    temperature: {type: 'number', minimum: 0, maximum: 1},
    top_p: {type: 'number', minimum: 0, maximum: 1},
    prosody: {
      type: 'object',
      additionalProperties: false,
      properties: {
        speed: {type: 'number', minimum: 0.5, maximum: 2},
        volume: {type: 'number'},
        normalize_loudness: {type: 'boolean'},
      },
    },
    pronunciation_dictionary: {
      type: 'array',
      minItems: 1,
      maxItems: 3,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'version'],
        properties: {id: ref, version: ref},
      },
    },
  },
});
/** Body fields sent as they are (after `voice_id` → `reference_id`). Anything else is refused locally. */
const BODY_FIELDS = new Set([
  'text',
  'language',
  'latency',
  'normalize',
  'chunk_length',
  'temperature',
  'top_p',
  'prosody',
  'pronunciation_dictionary',
]);

/** The path a job was submitted on: its marker, else MCP (every job made before DEV-42). */
export const fishPathOf = (args: Record<string, unknown>): FishPath => (args[FISH_PATH_KEY] === 'api' ? 'api' : 'mcp');

/**
 * The HTTP request for an API job's arguments: the model header and an allow-listed JSON body.
 * Throws (before anything is sent) for arguments this path cannot send.
 */
export function fishApiRequest(args: Record<string, unknown>): {model: string; body: Record<string, unknown>} {
  if (fishPathOf(args) !== 'api') throw new Error('This job is not a Fish API job.');
  const {[FISH_PATH_KEY]: _path, model, voice_id, ...rest} = args;
  if (typeof model !== 'string' || !(FISH_API_MODELS as readonly string[]).includes(model))
    throw new Error(
      `The Fish API takes models ${FISH_API_MODELS.join(', ')}; this job names ${JSON.stringify(model)}.`,
    );
  if (typeof voice_id !== 'string' || !voice_id) throw new Error('A Fish API job needs a voice.');
  const unknown = Object.keys(rest).filter(key => !BODY_FIELDS.has(key));
  if (unknown.length) throw new Error(`The Fish API cannot send ${unknown.join(', ')}.`);
  if (typeof rest.text !== 'string' || !rest.text) throw new Error('A Fish API job needs text.');
  return {model, body: {...rest, reference_id: voice_id, ...FISH_API_AUDIO}};
}

/**
 * The API key's syntax: printable ASCII only (no spaces, control, zero-width or other non-ASCII characters), so
 * it is always a valid header value and a bad paste is refused when saved, never at send time.
 */
export const fishApiKey = z
  .string()
  .trim()
  .min(1)
  .max(8192)
  .refine(v => /^[\x21-\x7e]+$/.test(v), 'The key can contain only letters, digits and printable symbols.');

/** Response headers kept in a take's receipt: none can carry a credential. */
const RECEIPT_HEADERS = ['content-type', 'content-length', 'date', 'x-request-id', 'request-id', 'cf-ray'];
export function receiptHeaders(headers: Headers, key?: string): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const name of RECEIPT_HEADERS) {
    const value = headers.get(name);
    // The key is removed from the whole value before it is shortened, so no cut can leave part of it.
    if (value) kept[name] = scrubKey(value, key).slice(0, 200);
  }
  return kept;
}
/** Fish's documented `{status, message, reason}` error body, bounded; else a bounded text excerpt. */
export function errorDetail(text: string): string {
  try {
    const body = JSON.parse(text) as {message?: unknown; reason?: unknown};
    const parts = [body.message, body.reason].filter((v): v is string => typeof v === 'string' && !!v.trim());
    if (parts.length) return parts.join(': ').replace(/\s+/g, ' ').slice(0, 300);
  } catch {}
  return text.replace(/\s+/g, ' ').trim().slice(0, 300);
}
/**
 * Removes the request's own key from text that came back from upstream (an error body, a header value, a
 * transport error), so nothing an echoing proxy returns can put the key in a receipt, job error or log.
 */
export function scrubKey(text: string, key: string | undefined): string {
  if (!key) return text;
  return text.split(key).join('[key removed]');
}
/**
 * At most `max` bytes of a response body, read from the stream; the rest is cancelled, never buffered. With
 * `key`, the key is removed, and a cut body loses its last `key.length` characters too, so a key split by the
 * cut leaves no prefix behind.
 */
export async function readPrefix(response: Response, max = 4096, key?: string): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const {done, value} = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const all = new Uint8Array(Math.min(size, max));
  let at = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, all.length - at);
    all.set(part, at);
    at += part.byteLength;
    if (at >= all.length) break;
  }
  const text = new TextDecoder().decode(all);
  if (!key) return text;
  const cut = size >= max ? text.slice(0, Math.max(0, text.length - key.length)) : text;
  return scrubKey(cut, key);
}
/** Audio a 200 may carry: Fish documents raw audio bytes; a JSON or HTML body is not audio. */
export const isAudioType = (type: string | null) =>
  !type || /^(audio\/|application\/octet-stream\b|binary\/octet-stream\b)/i.test(type.trim());

/**
 * The API client. `key` is read on every call (owner settings first, then the environment), so a key
 * saved or removed takes effect without a restart. Redirects are never followed: a 3xx could replay
 * the billable POST, so it is treated as an uncertain answer.
 */
export class FishApi {
  constructor(
    readonly key: () => string | undefined,
    private readonly http: (input: string, init: RequestInit) => Promise<Response> = (input, init) =>
      fetch(input, init),
    readonly timeoutMs = FISH_API_TIMEOUT_MS,
  ) {}
  configured(): boolean {
    try {
      return !!this.key();
    } catch {
      return false;
    }
  }
  /**
   * The request, built and checked locally: throws (before anything is sent) for arguments or a key this path
   * cannot send, so the caller can release the reservation instead of reviewing an unsent line.
   */
  request(args: Record<string, unknown>, key: string): {headers: Headers; body: string} {
    const {model, body} = fishApiRequest(args);
    if (!fishApiKey.safeParse(key).success) throw new Error('The Fish API key is not a valid header value.');
    return {
      headers: new Headers({Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', model}),
      body: JSON.stringify(body),
    };
  }
  /**
   * Sends one prepared request. Resolves with Fish's response (any status) once its headers arrive; the timeout
   * covers only that wait (the body has its own deadline in the worker). Rejects only for transport failures.
   */
  async speak(request: {headers: Headers; body: string}): Promise<Response> {
    const controller = new AbortController(),
      timer = setTimeout(
        () => controller.abort(new DOMException('The Fish API did not answer in time.', 'TimeoutError')),
        this.timeoutMs,
      );
    try {
      return await this.http(FISH_TTS_URL, {
        method: 'POST',
        redirect: 'manual',
        headers: request.headers,
        body: request.body,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
