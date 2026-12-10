import {test, expect} from 'bun:test';
import {existsSync, mkdtempSync, rmSync, readdirSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from './store';
import {Worker} from './worker';
test('explicit repair replaces a corrupt retained artifact and missing server WAV without another paid generation', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-corrupt-repair-'),
    store = new Store(dir);
  let paid = 0,
    downloads = 0,
    now = 100;
  const fish = {
    call: async () => {
      paid++;
      return {structuredContent: {audio_url: 'https://audio.test/immutable.wav'}};
    },
  } as any;
  const fixture = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  const worker = new Worker(
      store,
      fish,
      async () => {
        downloads++;
        return new Response(downloads === 1 ? 'Not audio' : fixture);
      },
      () => now,
    ),
    job = store.enqueue({text: 'A provided script.'}, 'one-paid-request', 10000),
    reserved = store.used();
  try {
    for (let i = 0; i < 6; i++) {
      await worker.tick();
      now += 60001;
    }
    expect(store.job(job.id).status).toBe('failed');
    expect(paid).toBe(1);
    expect(downloads).toBe(1);
    expect(worker.repairDownload(job.id).status).toBe('downloading');
    await worker.tick();
    expect(store.job(job.id).status).toBe('succeeded');
    expect(downloads).toBe(2);
    expect(paid).toBe(1);
    expect(store.used()).toBe(reserved);
    expect(readdirSync(dir).some(name => name.startsWith(job.id + '.download.rejected-'))).toBe(true);
    expect(worker.repairDownload(job.id).status).toBe('succeeded');
    expect(downloads).toBe(2);
    // DEV-48: a lost WAV is rebuilt from the kept original (<id>.original), without another download.
    unlinkSync(dir + '/' + job.id + '.wav');
    worker.repairDownload(job.id);
    await worker.tick();
    expect(store.job(job.id).status).toBe('succeeded');
    expect(downloads).toBe(2);
    expect(existsSync(dir + '/' + job.id + '.original')).toBe(true);
    // With the original gone too, the provider's address is fetched again; still no new generation.
    unlinkSync(dir + '/' + job.id + '.wav');
    unlinkSync(dir + '/' + job.id + '.original');
    worker.repairDownload(job.id);
    await worker.tick();
    expect(store.job(job.id).status).toBe('succeeded');
    expect(downloads).toBe(3);
    expect(paid).toBe(1);
  } finally {
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
test('a failed provider task with a task ID fails promptly instead of polling until timeout', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-failed-task-'),
    store = new Store(dir);
  let paid = 0;
  const worker = new Worker(store, {
      call: async (name: string) => {
        if (name === 'text_to_speech') {
          paid++;
          return {structuredContent: {task_id: 'retained-task'}};
        }
        return {
          structuredContent: {
            task_id: 'retained-task',
            status: 'failed',
            error: 'Provider could not render this take.',
          },
        };
      },
    } as any),
    job = store.enqueue({text: 'A script.'}, 'failure', 10000);
  try {
    await worker.tick();
    await worker.tick();
    expect(store.job(job.id).status).toBe('failed');
    expect(store.job(job.id).task_id).toBe('retained-task');
    expect(paid).toBe(1);
  } finally {
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
