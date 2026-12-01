import {test, expect} from 'bun:test';
import {quoteXaiSpeech, runXaiSpeech} from './xai-speech';
import type {TaskIntent} from './journal';
const intent: TaskIntent = {
  provider: 'xai',
  operation: 'synthesis',
  requestKey: 'xai-example',
  source: {episode: '11111111-1111-4111-8111-111111111111', revision: 0, clips: ['1']},
  input: {text: 'Hello', voiceId: 'eve'},
};
test('trusted speech quote validates its input and adapter retains one complete artifact', async () => {
  expect(quoteXaiSpeech(intent)).toBe(75);
  expect(() => quoteXaiSpeech({...intent, input: {text: 'Hello', voiceId: 'eve', temperature: 1}})).toThrow();
  let calls = 0;
  const mocked = async (input: unknown, init?: RequestInit) => {
    calls++;
    expect(input).toBe('https://api.x.ai/v1/tts');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer dummy');
    return new Response(new Uint8Array([1, 2]), {
      headers: {'content-type': 'audio/wav', 'x-request-id': 'req-example'},
    });
  };
  const result = await runXaiSpeech(
    intent,
    'dummy',
    async response => ({bytes: (await response.arrayBuffer()).byteLength, path: 'owned/example.wav'}),
    mocked as typeof fetch,
  );
  expect(result.kind).toBe('completed');
  expect(calls).toBe(1);
  expect(JSON.stringify(result)).not.toContain('dummy');
});
test('no automatic retries after network, server or artifact failures; local/explicit rejection is definite', async () => {
  let calls = 0;
  const failure = async () => {
    calls++;
    throw new Error('dummy-secret');
  };
  const sink = async () => ({bytes: 1, path: 'owned.wav'});
  expect((await runXaiSpeech(intent, '', sink, failure as unknown as typeof fetch)).kind).toBe('rejected');
  expect(calls).toBe(0);
  const uncertain = await runXaiSpeech(intent, 'dummy', sink, failure as unknown as typeof fetch);
  expect(uncertain.kind).toBe('uncertain');
  expect(calls).toBe(1);
  expect(JSON.stringify(uncertain)).not.toContain('dummy-secret');
  for (const status of [400, 401, 408, 409, 429, 500, 503]) {
    const result = await runXaiSpeech(intent, 'dummy', sink, (async () =>
      Response.json({error: 'mock provider rejection'}, {status})) as unknown as typeof fetch);
    expect(result.kind).toBe([400, 401, 429].includes(status) ? 'rejected' : 'uncertain');
  }
  expect(
    (
      await runXaiSpeech(
        intent,
        'dummy',
        async () => {
          throw new Error('disk');
        },
        (async () => new Response('audio', {headers: {'content-type': 'audio/wav'}})) as unknown as typeof fetch,
      )
    ).kind,
  ).toBe('uncertain');
});
