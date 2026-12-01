import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {TaskJournal} from './journal';
import {TaskWorker, type TaskAdapter} from './worker';
import {WorkerLease} from './lease';
const request = {
  provider: 'xai',
  operation: 'synthesis',
  requestKey: 'background',
  source: {episode: '11111111-1111-4111-8111-111111111111', revision: 0, clips: ['1']},
  input: {text: 'Hello', voiceId: 'eve'},
  reservation: 75,
};
test('concurrent ticks make one submission, retain its artifact and reservation, and keep working without a native app', async () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('xai', 100);
    const task = journal.queue(request);
    let calls = 0;
    let finish!: (value: any) => void;
    const adapter: TaskAdapter = {
      provider: 'xai',
      async run(_input, checkpoint) {
        calls++;
        checkpoint({providerRequest: 'one'});
        return new Promise(resolve => {
          finish = resolve;
        });
      },
    };
    const worker = new TaskWorker(journal, new WorkerLease(db, () => 100), [adapter]);
    worker.start('service');
    const first = worker.tick(),
      second = worker.tick();
    expect(first).toBe(second);
    expect(calls).toBe(1);
    finish({kind: 'completed', receipt: {requestId: 'one'}, artifact: {bytes: 2, path: 'owned.wav'}});
    await first;
    expect(journal.get(task.id)?.status).toBe('completed');
    expect(journal.used('xai')).toBe(75);
    await worker.tick();
    expect(calls).toBe(1);
    await worker.stop();
  } finally {
    db.close();
  }
});
test('successor recovers an expired submission, and a late result cannot overwrite it or trigger another payment', async () => {
  const db = new Database(':memory:');
  let now = 0;
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('xai', 100);
    const task = journal.queue(request);
    let calls = 0,
      finish!: (value: any) => void;
    const adapter: TaskAdapter = {
      provider: 'xai',
      async run() {
        calls++;
        return new Promise(resolve => {
          finish = resolve;
        });
      },
    };
    const locks = new WorkerLease(db, () => now, 1000),
      old = new TaskWorker(journal, locks, [adapter]);
    old.start('old');
    const pending = old.tick();
    expect(() => new TaskWorker(journal, locks, [adapter]).start('too-soon')).toThrow('Another');
    now = 1000;
    const next = new TaskWorker(journal, locks, [adapter]);
    next.start('new');
    expect(journal.get(task.id)?.status).toBe('needs_review');
    finish({kind: 'completed', receipt: {requestId: 'late'}, artifact: {bytes: 2, path: 'late.wav'}});
    await pending;
    await next.tick();
    expect(calls).toBe(1);
    expect(journal.get(task.id)?.status).toBe('needs_review');
    expect(journal.used('xai')).toBe(75);
    await next.stop();
    try {
      await old.stop();
    } catch {
      /* Expected ownership loss. */
    }
  } finally {
    db.close();
  }
});
test('definite rejection releases cost; uncertain failure is retained and never retried automatically', async () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('xai', 200);
    const a = journal.queue(request),
      b = journal.queue({...request, requestKey: 'other'});
    let calls = 0;
    const adapter: TaskAdapter = {
      provider: 'xai',
      async run() {
        calls++;
        return calls === 1 ? {kind: 'rejected', receipt: {status: 400}} : {kind: 'uncertain', reason: 'Lost response'};
      },
    };
    const worker = new TaskWorker(journal, new WorkerLease(db, () => 100), [adapter]);
    worker.start('worker');
    await worker.tick();
    await worker.tick();
    await worker.tick();
    expect(calls).toBe(2);
    expect(journal.get(a.id)?.status).toBe('rejected');
    expect(journal.get(b.id)?.status).toBe('needs_review');
    expect(journal.used('xai')).toBe(75);
    await worker.stop();
  } finally {
    db.close();
  }
});

test('an unavailable provider at the front does not starve configured tasks', async () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('xai', 100);
    journal.setLimit('openai', 100);
    const blocked = journal.queue({...request, provider: 'openai', requestKey: 'no-adapter'}),
      ready = journal.queue(request);
    const adapter: TaskAdapter = {
      provider: 'xai',
      async run() {
        return {kind: 'rejected', receipt: {status: 400}};
      },
    };
    const worker = new TaskWorker(journal, new WorkerLease(db, () => 100), [adapter]);
    worker.start('worker');
    await worker.tick();
    expect(journal.get(blocked.id)?.status).toBe('queued');
    expect(journal.get(ready.id)?.status).toBe('rejected');
    await worker.stop();
  } finally {
    db.close();
  }
});
test('a sole worker reclaims a lapsed lease and late work keeps its original generation', async () => {
  const db = new Database(':memory:');
  let now = 0,
    calls = 0,
    orphaned = 0,
    finish!: (v: any) => void,
    oldPublish!: (action: () => unknown) => unknown;
  try {
    const journal = new TaskJournal(db);
    journal.setLimit('xai', 1000);
    const old = journal.queue(request),
      worker = new TaskWorker(
        journal,
        new WorkerLease(db, () => now, 1000),
        [
          {
            provider: 'xai',
            async run(_intent, _checkpoint, scope) {
              calls++;
              if (calls === 1) {
                oldPublish = scope.owned;
                return new Promise(resolve => {
                  finish = resolve;
                });
              }
              return {kind: 'rejected', receipt: {status: 400}};
            },
          },
        ],
        async () => {
          orphaned++;
        },
      );
    worker.start('sole');
    const pending = worker.tick();
    now = 1001;
    const next = journal.queue({...request, requestKey: 'after-sleep'});
    await worker.tick();
    expect(journal.get(old.id)?.status).toBe('needs_review');
    expect(journal.get(next.id)?.status).toBe('rejected');
    expect(() =>
      oldPublish(() => {
        throw new Error('Must not publish');
      }),
    ).toThrow('expired');
    finish({kind: 'completed', receipt: {requestId: 'late'}, artifact: {bytes: 2, path: 'late.wav'}});
    await pending;
    expect(orphaned).toBe(1);
    expect(journal.get(old.id)?.status).toBe('needs_review');
    await worker.tick();
    expect(calls).toBe(2);
    expect(worker.owned(() => true)).toBe(true);
    now += 2000;
    await worker.stop();
  } finally {
    db.close();
  }
});
