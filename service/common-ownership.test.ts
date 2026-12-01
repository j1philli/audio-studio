import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync, readdirSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from './store';
import {Worker} from './worker';
import {TaskJournal} from './providers/journal';
import {TaskWorker} from './providers/worker';
import {WorkerLease} from './providers/lease';
import {createService} from './server';
test('a fenced Fish response is retained privately and cannot overwrite its successor or submit twice', async () => {
  const dir = mkdtempSync(tmpdir() + '/fish-fence-'),
    store = new Store(dir);
  let now = 0,
    calls = 0,
    finish!: (v: unknown) => void;
  const journal = new TaskJournal(store.db),
    locks = new WorkerLease(store.db, () => now, 1000),
    old = new TaskWorker(journal, locks, []),
    next = new TaskWorker(journal, locks, []);
  const fish = {
    call: async () => {
      calls++;
      return new Promise(resolve => {
        finish = resolve;
      });
    },
  } as any;
  const worker = new Worker(store, fish, fetch, () => now, false),
    job = store.enqueue({text: 'A supplied line.'}, 'one-submission', 10000);
  old.start('old');
  worker.useOwnership(action => old.owned(action));
  worker.recoverInFlight();
  const pending = worker.tick();
  try {
    expect(store.job(job.id).status).toBe('submitting');
    expect(() => new TaskWorker(journal, locks, []).start('too-soon')).toThrow('Another');
    now = 1000;
    next.start('new');
    const successor = new Worker(store, fish, fetch, () => now, false);
    successor.useOwnership(action => next.owned(action));
    successor.recoverInFlight();
    finish({structuredContent: {audio_url: 'https://retained.invalid/one.wav'}});
    await pending;
    await successor.tick();
    expect(calls).toBe(1);
    expect(store.job(job.id).status).toBe('needs_review');
    const receipts = readdirSync(dir).filter(name => name.startsWith(job.id + '.receipt-'));
    expect(receipts).toHaveLength(1);
    expect(JSON.parse(readFileSync(dir + '/' + receipts[0], 'utf8')).structuredContent.audio_url).toBe(
      'https://retained.invalid/one.wav',
    );
  } finally {
    await next.stop();
    try {
      await old.stop();
    } catch {}
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('constructing a second service does not recover or seize an active Fish submission', async () => {
  const dir = mkdtempSync(tmpdir() + '/service-owner-'),
    first = createService({dir, token: 'owner-test'});
  let second: ReturnType<typeof createService> | undefined;
  try {
    first.startBackground();
    const job = first.store.enqueue({text: 'Not submitted to any provider.'}, 'active-state', 10000);
    first.store.update(job.id, 'submitting');
    second = createService({dir, token: 'owner-test'});
    expect(second.store.job(job.id).status).toBe('submitting');
    expect(() => second!.startBackground()).toThrow('Another');
    expect(second.store.job(job.id).status).toBe('submitting');
  } finally {
    await first.stopBackground();
    await first.closeMcp();
    if (second) {
      await second.closeMcp();
      second.store.db.close();
    }
    first.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('a standby deployment waits for the old owner, then processes its durable queue once', async () => {
  const dir = mkdtempSync(tmpdir() + '/service-handoff-');
  let calls = 0;
  const first = createService({dir, token: 'handoff'});
  let second: ReturnType<typeof createService> | undefined;
  try {
    const show = first.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
      ep = first.production.prepare({
        requestKey: 'script',
        showId: show.id,
        title: 'Handoff',
        script: 'Maya: Welcome.',
      });
    const {makeProject} = await import('../studio/model'),
      {contextProject} = await import('../studio/proposals'),
      context = first.agents.saveContext({
        episode: ep.id,
        client: 'fixture',
        requestKey: 'base',
        project: contextProject({...makeProject(), src: 'episode:' + ep.id}),
      });
    first.startBackground();
    second = createService({
      dir,
      token: 'handoff',
      providerKeys: {openai: 'dummy-only'},
      providerTransport: async () => {
        calls++;
        return Response.json({
          id: 'handoff-response',
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({label: 'Keep it', message: 'No change needed.', operations: []}),
                },
              ],
            },
          ],
        });
      },
    });
    second.providerConfig.update({expectedRevision: 0, provider: 'openai', key: {action: 'keep'}, cap: 1000000});
    second.startBackground({standby: true});
    const task = second.provider.coordinator.queue({
      provider: 'openai',
      operation: 'assistant',
      requestKey: 'handoff-once',
      source: {episode: ep.id, revision: 0, clips: ['1']},
      input: {context: context.id, prompt: 'Does it need an edit?'},
    });
    await second.provider.worker.tick();
    expect(calls).toBe(0);
    expect(second.providerJournal.get(task.id)?.status).toBe('queued');
    await first.stopBackground();
    await new Promise(resolve => setTimeout(resolve, 1200));
    await second.provider.worker.tick();
    expect(second.providerJournal.get(task.id)?.status).toBe('completed');
    expect(calls).toBe(1);
    await second.provider.worker.tick();
    expect(calls).toBe(1);
  } finally {
    await first.stopBackground();
    await first.closeMcp();
    if (second) {
      await second.stopBackground();
      await second.closeMcp();
      second.store.db.close();
    }
    first.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('self-reclaim fences an old Fish run and retains its paid receipt without replaying it', async () => {
  const dir = mkdtempSync(tmpdir() + '/fish-self-reclaim-'),
    store = new Store(dir);
  let now = 0,
    paid = 0,
    finish!: (v: unknown) => void;
  const journal = new TaskJournal(store.db),
    owner = new TaskWorker(journal, new WorkerLease(store.db, () => now, 1000), []),
    fish = {
      call: async () => {
        paid++;
        if (paid === 1)
          return new Promise(resolve => {
            finish = resolve;
          });
        return {structuredContent: {task_id: 'second-task', status: 'pending'}};
      },
    } as any,
    worker = new Worker(store, fish, fetch, () => now, false);
  try {
    worker.useOwnership(
      action => owner.owned(action),
      () => owner.capture(),
    );
    owner.onRecovered = () => worker.recoverInFlight();
    owner.start('sole');
    const first = store.enqueue({text: 'First.'}, 'one', 10000),
      pending = worker.tick();
    now = 1001;
    await owner.tick();
    expect(store.job(first.id).status).toBe('needs_review');
    finish({structuredContent: {audio_url: 'https://fixture.invalid/old.wav'}});
    await pending;
    expect(store.job(first.id).status).toBe('needs_review');
    const second = store.enqueue({text: 'Second.'}, 'two', 10000);
    await worker.tick();
    expect(store.job(second.id).status).toBe('waiting');
    expect(paid).toBe(2);
    expect(readdirSync(dir).some(n => n.startsWith(first.id + '.receipt-'))).toBe(true);
    now += 2000;
    await owner.stop();
  } finally {
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
