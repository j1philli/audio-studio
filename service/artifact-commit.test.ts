import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {TaskJournal} from './providers/journal';
import {TaskWorker} from './providers/worker';
import {WorkerLease} from './providers/lease';
import {runOpenAISpeech, type RealtimeConnect} from './providers/openai-speech';
import {recoverProviderArtifact} from './providers/recovery';
import {Database} from 'bun:sqlite';
const source = {episode: '11111111-1111-4111-8111-111111111111', revision: 0, clips: ['1']};
function socket(): RealtimeConnect {
  return () => {
    const s = new EventTarget() as EventTarget & {send(data: string): void; close(): void};
    const emit = (v: unknown) => s.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(v)}));
    s.close = () => {};
    s.send = raw => {
      const r = JSON.parse(raw);
      queueMicrotask(() => {
        if (r.type === 'session.update') emit({type: 'session.updated', session: {id: 'retained-session'}});
        else {
          emit({type: 'response.created', response: {id: 'retained-response', metadata: r.response.metadata}});
          emit({
            type: 'response.output_audio.delta',
            response_id: 'retained-response',
            delta: Buffer.alloc(4800).toString('base64'),
          });
          emit({type: 'response.done', response: {id: 'retained-response', status: 'completed'}});
        }
      });
    };
    queueMicrotask(() => s.dispatchEvent(new Event('open')));
    return s;
  };
}
test('xAI retains recoverable raw bytes and request identity until the fenced task commit succeeds', async () => {
  const dir = mkdtempSync(tmpdir() + '/artifact-commit-');
  let calls = 0;
  const bytes = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    app = createService({
      dir,
      token: 'fixture',
      providerKeys: {xai: 'dummy-only'},
      providerTransport: async () => {
        calls++;
        return new Response(bytes, {headers: {'content-type': 'audio/wav', 'x-request-id': 'paid-once'}});
      },
    });
  try {
    app.providerJournal.setLimit('xai', 1000);
    const task = app.providerJournal.queue({
      provider: 'xai',
      operation: 'synthesis',
      requestKey: 'one',
      source,
      input: {text: 'Welcome.', voiceId: 'eve'},
      reservation: 100,
    });
    app.providerJournal.complete = () => {
      expect(existsSync(dir + '/provider-' + task.id + '.raw')).toBe(true);
      throw new Error('Crash immediately before commit');
    };
    app.startBackground();
    await app.provider.worker.tick();
    expect(app.providerJournal.get(task.id)?.status).toBe('needs_review');
    expect(JSON.parse(app.providerJournal.get(task.id)!.receipt!).requestId).toBe('paid-once');
    expect(existsSync(dir + '/' + task.id + '.wav')).toBe(true);
    await recoverProviderArtifact(app.providerJournal, dir, task.id, action => app.provider.worker.owned(action));
    expect(app.providerJournal.get(task.id)?.status).toBe('completed');
    expect(app.providerJournal.used('xai')).toBe(100);
    expect(calls).toBe(1);
    expect(existsSync(dir + '/provider-' + task.id + '.raw')).toBe(false);
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
test('Realtime retains completed PCM after normalization until commit, and fencing prevents file publication', async () => {
  const dir = mkdtempSync(tmpdir() + '/realtime-commit-'),
    db = new Database(':memory:'),
    journal = new TaskJournal(db);
  journal.setLimit('openai', 1000);
  const task = journal.queue({
    provider: 'openai',
    operation: 'synthesis',
    requestKey: 'one',
    source,
    input: {text: 'Welcome.', voice: 'marin'},
    reservation: 100,
  });
  const worker = new TaskWorker(journal, new WorkerLease(db, Date.now), [
    {
      provider: 'openai',
      run: (intent, checkpoint, t) =>
        runOpenAISpeech(intent, 'dummy-only', t.id, dir, checkpoint, socket(), 1000, (from, to) =>
          worker.owned(() => require('node:fs').renameSync(from, to)),
        ),
    },
  ]);
  try {
    journal.complete = () => {
      expect(existsSync(dir + '/provider-' + task.id + '.pcm')).toBe(true);
      throw new Error('Crash before journal commit');
    };
    worker.start('fixture');
    await worker.tick();
    expect(journal.get(task.id)?.status).toBe('needs_review');
    expect(JSON.parse(journal.get(task.id)!.receipt!).status).toBe('completed');
    await recoverProviderArtifact(journal, dir, task.id, action => worker.owned(action));
    expect(journal.get(task.id)?.status).toBe('completed');
    expect(journal.used('openai')).toBe(100);
    const fenced = crypto.randomUUID(),
      result = await runOpenAISpeech(
        {
          provider: 'openai',
          operation: 'synthesis',
          requestKey: 'fenced',
          source,
          input: {text: 'Welcome.', voice: 'marin'},
        },
        'dummy-only',
        fenced,
        dir,
        () => {},
        socket(),
        1000,
        () => {
          throw new Error('Lease expired');
        },
      );
    expect(result.kind).toBe('uncertain');
    expect(existsSync(dir + '/' + fenced + '.wav')).toBe(false);
    expect(existsSync(dir + '/provider-' + fenced + '.pcm')).toBe(true);
  } finally {
    await worker.stop();
    db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
