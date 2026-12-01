import {test, expect} from 'bun:test';
import {RealtimeAudioReceipt, realtimeSpeechRequest} from './realtime-speech';
const id = '11111111-1111-4111-8111-111111111111';
const event = (type: string, props: Record<string, unknown> = {}) => JSON.stringify({type, ...props});
test('Realtime speech isolates exact script input and requests PCM using current workflow', () => {
  const r = realtimeSpeechRequest({text: 'Hello Maya.', voice: 'marin', requestId: id});
  expect(r.url).toContain('/v1/realtime?model=gpt-realtime-2.1-mini');
  expect(r.response.response.conversation).toBe('none');
  expect(r.response.response.input[0].content[0].text).toBe('Hello Maya.');
  expect(r.session.session.audio.output.format).toEqual({type: 'audio/pcm', rate: 24000});
});
test('ordered writes ignore other responses and duplicate events; done carries no audio', async () => {
  const chunks: number[] = [];
  const receipts: any[] = [];
  const receipt = new RealtimeAudioReceipt(
    id,
    async c => {
      await Promise.resolve();
      chunks.push(...c);
    },
    async s => {
      receipts.push({...s});
    },
  );
  await receipt.accept(event('response.created', {response: {id: 'r1', metadata: {studio_request: id}}}));
  await receipt.accept(event('response.output_audio.delta', {response_id: 'other', event_id: 'other', delta: 'CQk='}));
  const a = event('response.output_audio.delta', {response_id: 'r1', event_id: 'one', delta: 'AQI='});
  await Promise.all([
    receipt.accept(a),
    receipt.accept(a),
    receipt.accept(event('response.output_audio.delta', {response_id: 'r1', event_id: 'two', delta: 'AwQ='})),
  ]);
  await receipt.accept(event('response.output_audio.done', {response_id: 'r1'}));
  expect(receipt.status).toBe('streaming');
  await receipt.accept(event('response.done', {response: {id: 'r1', status: 'completed', usage: {output_tokens: 1}}}));
  expect(chunks).toEqual([1, 2, 3, 4]);
  expect(receipt.bytes).toBe(4);
  expect(receipt.status).toBe('completed');
  expect(receipts.at(-1)).toMatchObject({responseId: 'r1', bytes: 4, status: 'completed', usage: {output_tokens: 1}});
  await receipt.disconnected();
  expect(receipt.status).toBe('completed');
});
test('disconnect and incomplete response retain partial audio without a second submission', async () => {
  const receipts: any[] = [];
  const receipt = new RealtimeAudioReceipt(
    id,
    async () => {},
    async s => {
      receipts.push({...s});
    },
  );
  await receipt.accept(event('response.created', {response: {id: 'r1', metadata: {studio_request: id}}}));
  await receipt.accept(event('response.output_audio.delta', {response_id: 'r1', delta: 'AQI='}));
  await receipt.disconnected();
  expect(receipts.at(-1)).toMatchObject({responseId: 'r1', bytes: 2, status: 'uncertain'});
  const failed = new RealtimeAudioReceipt(
    id,
    async () => {},
    async () => {},
  );
  await failed.accept(event('response.created', {response: {id: 'r2', metadata: {studio_request: id}}}));
  await failed.accept(event('response.done', {response: {id: 'r2', status: 'incomplete'}}));
  expect(failed.status).toBe('uncertain');
});
test('invalid audio and oversized streams never become successful results', async () => {
  const receipt = new RealtimeAudioReceipt(
    id,
    async () => {},
    async () => {},
    2,
  );
  await receipt.accept(event('response.created', {response: {id: 'r', metadata: {studio_request: id}}}));
  await expect(
    receipt.accept(event('response.output_audio.delta', {response_id: 'r', delta: '??=='})),
  ).rejects.toThrow();
  const oversized = new RealtimeAudioReceipt(
    id,
    async () => {},
    async () => {},
    2,
  );
  await oversized.accept(event('response.created', {response: {id: 'r2', metadata: {studio_request: id}}}));
  await expect(
    oversized.accept(event('response.output_audio.delta', {response_id: 'r2', delta: 'AQIDBA=='})),
  ).rejects.toThrow();
  expect(oversized.status).toBe('uncertain');
  await receipt.accept(event('response.done', {response: {id: 'r', status: 'completed'}}));
  await receipt.disconnected();
  expect(receipt.status).toBe('uncertain');
  expect(receipt.bytes).toBe(0);
});
