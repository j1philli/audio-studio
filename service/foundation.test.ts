import {test, expect, describe, afterEach, afterAll} from 'bun:test';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {z} from 'zod';
import type {CallToolResult} from '@modelcontextprotocol/server';
import {
  DomainError,
  NotFound,
  Conflict,
  Invalid,
  Forbidden,
  INTERNAL_MESSAGE,
  describeError,
  looksInternal,
  toHttp,
  toMcpResult,
} from './errors';
import {log, redact, errorFields, logFailure, setLogSink, newRequestId} from './log';
import {loadEnv, assets} from './env';
import * as limits from './limits';
import {limits as media} from './media';
import {CHUNK, LIMIT} from './sync-audio';
import {SYNC_ARCHIVE_BYTES, SYNC_RESPONSE_BYTES} from '../studio/sync-limits';
import {transcriptionBytes} from './providers/speech-requests';
import {ValidatorCache, compiledValidator} from './schema-cache';

const captured: string[] = [],
  restore = setLogSink(line => captured.push(line));
afterEach(() => {
  captured.length = 0;
});
afterAll(restore);
const lines = () => captured.map(l => JSON.parse(l));

describe('log', () => {
  test('writes one redacted JSON line per entry', () => {
    const token = 'mcp_' + 'a'.repeat(43);
    log.warn('tick failed', {
      requestId: 'r1',
      task: 't1',
      err: Object.assign(new Error(`open /data/studio.sqlite with ${token}`), {code: 'ENOENT'}),
      header: 'Bearer ' + 'b'.repeat(43),
    });
    const [entry] = lines();
    expect(entry).toMatchObject({
      level: 'warn',
      msg: 'tick failed',
      requestId: 'r1',
      task: 't1',
      header: 'Bearer [redacted]',
      err: {name: 'Error', code: 'ENOENT', message: 'open [path]/studio.sqlite with mcp_[redacted]'},
    });
    expect(typeof entry.time).toBe('string');
    expect(captured[0]).not.toContain('aaaaaaaa');
  });
  test('redacts paths and keys but leaves URLs and ordinary prose', () => {
    expect(redact('at /Users/someone/project/x and file:///private/var/y.wav')).toBe('at [path] and file:[path]/y.wav');
    expect(redact('see https://example.com/data/x and /v1/sync/sessions')).toBe(
      'see https://example.com/data/x and /v1/sync/sessions',
    );
    expect(redact('key sk-proj-' + 'c'.repeat(30) + ' cookie studio=' + 'd'.repeat(43))).toBe(
      'key sk-[redacted] cookie studio=[redacted]',
    );
    expect(redact('A Bearer token is required.')).toBe('A Bearer token is required.');
  });
  test('survives circular fields and reports non-Error throws', () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    log.error('odd', {loop, requestId: 'r2'});
    expect(lines()[0]).toMatchObject({msg: 'odd', requestId: 'r2', unserializable: true});
    expect(errorFields('plain /tmp/x')).toEqual({name: 'string', message: 'plain [path]'});
  });
  test('logFailure logs instead of swallowing, and sinks can be restored', async () => {
    await Promise.reject(new Error('boom')).catch(logFailure('background tick', {task: 'worker'}));
    expect(lines()[0]).toMatchObject({level: 'warn', msg: 'background tick', task: 'worker', err: {message: 'boom'}});
    const other: string[] = [];
    const back = setLogSink(l => other.push(l));
    log.info('x');
    back();
    log.info('y');
    expect(other.length).toBe(1);
    expect(lines().map(l => l.msg)).toEqual(['background tick', 'y']);
    expect(newRequestId()).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('errors', () => {
  test('domain errors carry stable codes and statuses', () => {
    expect(
      [new NotFound(), new Conflict(), new Invalid(), new Forbidden()].map(e => [
        e.code,
        e.status,
        e instanceof DomainError,
        e.name,
      ]),
    ).toEqual([
      ['not_found', 404, true, 'NotFound'],
      ['conflict', 409, true, 'Conflict'],
      ['invalid', 400, true, 'Invalid'],
      ['forbidden', 403, true, 'Forbidden'],
    ]);
    expect(new Conflict('Stale.', {code: 'revision_conflict'}).code).toBe('revision_conflict');
    expect(new Invalid('Too large.', {status: 422}).status).toBe(422);
  });
  test('toHttp maps domain errors with details and no-store', async () => {
    const res = toHttp(new Conflict('The configuration changed.', {details: {revision: 4, code: 'ignored'}}), 'req-1');
    expect(res.status).toBe(409);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-request-id')).toBe('req-1');
    expect(await res.json()).toEqual({
      revision: 4,
      error: 'The configuration changed.',
      code: 'conflict',
      requestId: 'req-1',
    });
    expect(captured.length).toBe(0);
  });
  test('toHttp maps ZodError to 400 with an issue list', async () => {
    const failure = z.object({name: z.string(), count: z.number()}).safeParse({count: 'x'});
    if (failure.success) throw new Error('expected failure');
    const res = toHttp(failure.error, 'req-2'),
      body = await res.json();
    expect(res.status).toBe(400);
    expect(body.code).toBe('invalid');
    expect(body.issues.map((i: {path: string}) => i.path)).toEqual(['name', 'count']);
    expect(body.error).toStartWith('Invalid request: name:');
  });
  test('unknown errors become a logged 500 with a generic message', async () => {
    const res = toHttp(new Error('SQLITE_BUSY at /data/studio.sqlite'), 'req-3'),
      body = await res.json();
    expect(res.status).toBe(500);
    expect(body).toEqual({error: INTERNAL_MESSAGE, code: 'internal', requestId: 'req-3'});
    expect(lines()[0]).toMatchObject({
      level: 'error',
      requestId: 'req-3',
      surface: 'http',
      status: 500,
      err: {message: 'SQLITE_BUSY at [path]/studio.sqlite'},
    });
  });
  test('exposeUnknown keeps the previous 400 catch-all behaviour', () => {
    expect(describeError(new Error('Choose a voice.'), {exposeUnknown: true})).toEqual({
      status: 400,
      code: 'request_failed',
      message: 'Choose a voice.',
      hidden: false,
    });
    expect(describeError(new Error('ENOENT: /app/x'), {exposeUnknown: true})).toMatchObject({
      status: 400,
      message: INTERNAL_MESSAGE,
      hidden: true,
    });
    expect(looksInternal('database is locked')).toBe(true);
    expect(looksInternal('auth mcp_' + 'z'.repeat(40))).toBe(true);
    expect(looksInternal('Choose a voice.')).toBe(false);
  });
  test('unexposed domain errors hide their message but keep the code', () => {
    const d = describeError(new Forbidden('token mcp_secret leaked', {expose: false}));
    expect(d).toEqual({status: 403, code: 'forbidden', message: INTERNAL_MESSAGE, hidden: true});
  });
  test('toMcpResult returns an isError tool result', () => {
    const result: CallToolResult = toMcpResult(
      new NotFound('Provider task was not found.', {details: {task: 't'}}),
      'req-4',
    );
    expect(result).toEqual({
      isError: true,
      content: [{type: 'text', text: 'Provider task was not found.'}],
      structuredContent: {task: 't', error: 'Provider task was not found.', code: 'not_found', requestId: 'req-4'},
    });
    const internal = toMcpResult(new Error('EACCES /data/x'));
    expect(internal.structuredContent).toEqual({error: INTERNAL_MESSAGE, code: 'internal'});
    expect(lines()[0]).toMatchObject({surface: 'mcp', status: 500});
  });
});

describe('env', () => {
  test('defaults match the previous inline reads', () => {
    expect(loadEnv({})).toEqual({
      host: '127.0.0.1',
      port: 4318,
      publicOrigin: undefined,
      origin: 'http://127.0.0.1:4318',
      dataDir: resolve('.runtime'),
      studioToken: undefined,
      trustProxy: 0,
      providerKeys: {openai: undefined, xai: undefined},
      credentialKey: undefined,
      asr: {bin: undefined, model: undefined, threads: 2, parallel: 2},
      assets,
    });
    expect(loadEnv({HOST: '', PORT: '', PUBLIC_ORIGIN: '', DATA_DIR: '', STUDIO_TOKEN: ''}).port).toBe(4318);
  });
  test('parses configured values', () => {
    const token = 'A'.repeat(43);
    const e = loadEnv({
      HOST: '0.0.0.0',
      PORT: '8080',
      PUBLIC_ORIGIN: 'https://studio.example',
      DATA_DIR: '/tmp/studio-data',
      STUDIO_TOKEN: token,
      AUDIO_STUDIO_OPENAI_KEY: 'o',
      AUDIO_STUDIO_XAI_KEY: 'x',
      AUDIO_STUDIO_CREDENTIAL_KEY: 'k',
    });
    expect(e).toMatchObject({
      host: '0.0.0.0',
      port: 8080,
      origin: 'https://studio.example',
      dataDir: '/tmp/studio-data',
      studioToken: token,
      providerKeys: {openai: 'o', xai: 'x'},
      credentialKey: 'k',
    });
  });
  test('rejects weak tokens and bad values without echoing them', () => {
    expect(() => loadEnv({STUDIO_TOKEN: 'short-secret'})).toThrow(
      'STUDIO_TOKEN must be at least 32 base64url characters',
    );
    try {
      loadEnv({STUDIO_TOKEN: 'short-secret', PORT: 'nope'});
    } catch (e) {
      expect((e as Error).message).not.toContain('short-secret');
      expect((e as Error).message).toContain('PORT is invalid');
    }
    expect(() => loadEnv({PUBLIC_ORIGIN: 'not a url'})).toThrow('PUBLIC_ORIGIN is invalid');
    expect(() => loadEnv({HOST: '0.0.0.0'})).toThrow('PUBLIC_ORIGIN is required when listening publicly.');
  });
  test('asset paths resolve independently of the working directory', () => {
    expect(existsSync(assets.console)).toBe(true);
    expect(existsSync(assets.audioMetadata)).toBe(true);
  });
});

test('limits re-export the owning modules', () => {
  expect(limits.FISH_CREDIT_CAP).toBe(10000);
  expect(limits.REQUEST_BODY_BYTES).toBe(20 * 1024 * 1024);
  expect(limits.MEDIA_LIMITS).toBe(media);
  expect([
    limits.SYNC_AUDIO_CHUNK_BYTES,
    limits.SYNC_AUDIO_MAX_BYTES,
    limits.SYNC_ARCHIVE_BYTES,
    limits.SYNC_RESPONSE_BYTES,
    limits.TRANSCRIPTION_UPLOAD_BYTES,
  ]).toEqual([CHUNK, LIMIT, SYNC_ARCHIVE_BYTES, SYNC_RESPONSE_BYTES, transcriptionBytes]);
});

describe('schema cache', () => {
  const schema = {type: 'object', required: ['text'], properties: {text: {type: 'string'}, speed: {type: 'number'}}};
  test('reuses validators for equivalent schemas regardless of key order', () => {
    const reordered = {
      properties: {speed: {type: 'number'}, text: {type: 'string'}},
      required: ['text'],
      type: 'object',
    };
    const validate = compiledValidator(schema);
    expect(compiledValidator(reordered)).toBe(validate);
    expect(validate({text: 'hi'})).toBe(true);
    expect(validate({speed: 1})).toBe(false);
    expect(validate.errors?.[0]?.keyword).toBe('required');
    expect(compiledValidator({...schema, required: ['speed']})).not.toBe(validate);
  });
  test('evicts the least recently used validator and never caches compile failures', () => {
    const cache = new ValidatorCache(2),
      a = {type: 'string'},
      b = {type: 'number'},
      c = {type: 'boolean'};
    const va = cache.get(a);
    cache.get(b);
    cache.get(a);
    cache.get(c);
    expect(cache.size).toBe(2);
    expect(cache.get(a)).toBe(va);
    expect(() => cache.get({type: 'not-a-type'})).toThrow();
    expect(cache.size).toBe(2);
    expect(() => new ValidatorCache(0)).toThrow();
    cache.clear();
    expect(cache.size).toBe(0);
  });
  test('validators with the same $id do not collide', () => {
    const one = compiledValidator({$id: 'fish:tool', type: 'string'}),
      two = compiledValidator({$id: 'fish:tool', type: 'number'});
    expect(one('x')).toBe(true);
    expect(two(1)).toBe(true);
    expect(two('x')).toBe(false);
  });
});
