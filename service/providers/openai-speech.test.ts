import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync, readFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {runOpenAISpeech, quoteOpenAISpeech, type RealtimeConnect} from './openai-speech';
import type {TaskIntent} from './journal';
const intent: TaskIntent = {
  provider: 'openai',
  operation: 'synthesis',
  requestKey: 'speech',
  source: {episode: '11111111-1111-4111-8111-111111111111', revision: 0, clips: ['1']},
  input: {text: 'A provided line.', voice: 'marin', direction: 'Conversational'},
};
function fake(interrupt = false) {
  const sent: any[] = [];
  const create: RealtimeConnect = () => {
    const socket = new EventTarget() as EventTarget & {send(data: string): void; close(): void};
    const emit = (value: unknown) => socket.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(value)}));
    socket.close = () => {};
    socket.send = data => {
      const value = JSON.parse(data);
      sent.push(value);
      queueMicrotask(() => {
        if (value.type === 'session.update') emit({type: 'session.updated', session: {id: 'session-fixture'}});
        if (value.type === 'response.create') {
          emit({
            type: 'response.created',
            event_id: 'created',
            response: {id: 'response-fixture', metadata: value.response.metadata},
          });
          emit({
            type: 'response.output_audio.delta',
            event_id: 'foreign',
            response_id: 'other',
            delta: Buffer.alloc(100).toString('base64'),
          });
          const delta = {
            type: 'response.output_audio.delta',
            event_id: 'delta-one',
            response_id: 'response-fixture',
            delta: Buffer.alloc(4800).toString('base64'),
          };
          emit(delta);
          emit(delta);
          if (interrupt) socket.dispatchEvent(new Event('close'));
          else
            emit({
              type: 'response.done',
              event_id: 'done',
              response: {id: 'response-fixture', status: 'completed', usage: {output_tokens: 10}},
            });
        }
      });
    };
    queueMicrotask(() => socket.dispatchEvent(new Event('open')));
    return socket;
  };
  return {create, sent};
}
test('Realtime socket sends one isolated response and retains a validated recording without duplicating PCM events', async () => {
  const dir = mkdtempSync(tmpdir() + '/realtime-audio-'),
    id = crypto.randomUUID(),
    wire = fake(),
    receipts: any[] = [];
  try {
    expect(quoteOpenAISpeech(intent)).toBeGreaterThan(4096 * 20);
    const result = await runOpenAISpeech(
      intent,
      'dummy-key',
      id,
      dir,
      v => {
        receipts.push(v);
      },
      wire.create,
      1000,
    );
    expect(result.kind).toBe('completed');
    if (result.kind !== 'completed' || !('path' in result.artifact)) throw new Error('Missing audio');
    expect(result.artifact.bytes).toBe(4800);
    expect(existsSync(result.artifact.path)).toBe(true);
    expect(result.artifact.project?.duration).toBeCloseTo(0.1, 3);
    expect(wire.sent.map(v => v.type)).toEqual(['session.update', 'response.create']);
    expect(wire.sent[1].response.conversation).toBe('none');
    expect(wire.sent[1].response.metadata.studio_request).toBe(id);
    expect(receipts.some(v => v.responseId === 'response-fixture' && v.status === 'completed')).toBe(true);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
test('interrupted Realtime audio remains on disk with its response identity and is never resubmitted', async () => {
  const dir = mkdtempSync(tmpdir() + '/realtime-partial-'),
    id = crypto.randomUUID(),
    wire = fake(true),
    receipts: any[] = [];
  try {
    const result = await runOpenAISpeech(
      intent,
      'dummy-key',
      id,
      dir,
      v => {
        receipts.push(v);
      },
      wire.create,
      1000,
    );
    expect(result.kind).toBe('uncertain');
    expect(readFileSync(dir + '/provider-' + id + '.pcm').length).toBe(4800);
    expect(wire.sent.filter(v => v.type === 'response.create')).toHaveLength(1);
    expect(receipts.at(-1).responseId).toBe('response-fixture');
    expect(receipts.at(-1).status).toBe('uncertain');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
