/**
 * ARCH-5 characterization: the externally visible behaviour of the three background systems
 * (legacy Fish `jobs`, the `provider_tasks` journal bridged through `provider_jobs`, and
 * `fish_voice_tasks`). These tests were written against the pre-fold code and must keep passing
 * unchanged: states, no automatic resubmission after uncertainty, lease takeover, retained
 * receipts, explicit Request again, and crash/restart recovery. No network or provider calls.
 */
import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store';
import {Worker} from './worker';
import {TaskJournal} from './providers/journal';
import {TaskCoordinator} from './providers/coordinator';
import {setLogSink} from './log';
import {createService} from './server';

const speechSchema = {
  type: 'object',
  required: ['text'],
  properties: {text: {type: 'string'}, reference_id: {type: 'string'}},
  additionalProperties: false,
};
const designSchema = {
  type: 'object',
  required: ['description'],
  properties: {description: {type: 'string'}},
  additionalProperties: false,
};
const xaiInput = {text: 'Hello there.', voiceId: 'eve', language: 'en', speed: 1};

/** A Fish double that records every call; `respond` decides each reply. */
function fakeFish(respond: (name: string, args: any) => unknown = () => ({structuredContent: {task_id: 'fish-task'}})) {
  const calls: string[] = [];
  return {
    calls,
    fish: {
      tools: async () => [
        {name: 'text_to_speech', inputSchema: speechSchema},
        {name: 'design_voice', inputSchema: designSchema},
      ],
      call: async (name: string, args: any) => {
        calls.push(name);
        return respond(name, args);
      },
    } as any,
  };
}
/** Polls until `check` passes (the background interval is 1 s). */
async function until(check: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for background work.');
    await Bun.sleep(25);
  }
}
function episode(app: ReturnType<typeof createService>) {
  const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]});
  return app.production.prepare({
    requestKey: 'characterization',
    showId: show.id,
    title: 'Characterization',
    script: 'Maya: Hello.',
    pause: 0,
  });
}
const statusTrail = (db: Database, id: string) =>
  (db.query('SELECT action FROM events WHERE job=? ORDER BY id').all(id) as {action: string}[])
    .map(r => r.action)
    .filter((a, i, all) => a !== all[i - 1]);
const activity = (db: Database, id: string) =>
  (db.query('SELECT kind FROM provider_activity WHERE task=? ORDER BY sequence').all(id) as {kind: string}[]).map(
    r => r.kind,
  );

test('Fish job: one paid submission walks queued→submitting→waiting→downloading→succeeded and retains every receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'char-fish-')),
    store = new Store(dir);
  let now = 1000,
    polls = 0,
    downloads = 0;
  const {calls, fish} = fakeFish(name =>
    name === 'text_to_speech'
      ? {structuredContent: {task_id: 'fish-task'}}
      : ++polls === 1
        ? {structuredContent: {status: 'processing'}}
        : {structuredContent: {audio_url: 'https://audio.test/a.wav'}},
  );
  try {
    const worker = new Worker(
      store,
      fish,
      async () => {
        downloads++;
        return new Response('fixture audio');
      },
      () => now,
      false,
    );
    worker.processAudio = async (raw, staged) => {
      await Bun.write(staged, Bun.file(raw));
      return {duration: 1.5, peaks: [0, 1]} as any;
    };
    const job = store.enqueue({text: 'Hello.'}, 'char-one', 10000);
    expect(job.status).toBe('queued');
    await worker.tick();
    expect(store.job(job.id)).toMatchObject({status: 'waiting', task_id: 'fish-task', next_attempt: 0});
    await worker.tick();
    expect(polls).toBe(1);
    expect(store.job(job.id).status).toBe('waiting');
    await worker.tick();
    expect(polls).toBe(1); // Backoff: a pending poll waits five seconds.
    now += 5000;
    await worker.tick();
    const done = store.job(job.id);
    expect(done.status).toBe('succeeded');
    expect(JSON.parse(done.result!).project).toMatchObject({
      duration: 1.5,
      provenance: 'Generated through Fish Audio MCP',
    });
    expect(statusTrail(store.db, job.id)).toEqual(['queued', 'submitting', 'waiting', 'downloading', 'succeeded']);
    expect(calls.filter(n => n === 'text_to_speech')).toHaveLength(1);
    expect(downloads).toBe(1);
    // One private receipt file per provider reply, plus the latest one in settings.
    expect(readdirSync(dir).filter(n => n.startsWith(job.id + '.receipt-'))).toHaveLength(3);
    expect(store.get('job.provider-receipt:' + job.id)).toEqual({
      structuredContent: {audio_url: 'https://audio.test/a.wav'},
    });
    await worker.tick();
    expect(calls).toHaveLength(3);
  } finally {
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('Fish job: a lost submission reply is needs_review and is never submitted again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'char-fish-lost-')),
    store = new Store(dir);
  const {calls, fish} = fakeFish(() => {
    throw new Error('Reply lost after the provider accepted it');
  });
  try {
    const worker = new Worker(store, fish, fetch, Date.now, false),
      job = store.enqueue({text: 'Hello.'}, 'char-lost', 10000);
    for (let i = 0; i < 3; i++) await worker.tick();
    expect(store.job(job.id).status).toBe('needs_review');
    expect(store.job(job.id).error).toContain('Reply lost');
    expect(calls).toEqual(['text_to_speech']);
  } finally {
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('provider journal: states, activity and Request again as an explicit, idempotent new attempt', () => {
  const db = new Database(':memory:');
  try {
    const journal = new TaskJournal(db),
      coordinator = new TaskCoordinator(journal, [{provider: 'xai', quote: () => 10}]);
    journal.setLimit('xai', 1000);
    const source = {episode: crypto.randomUUID(), revision: 0, clips: ['1']},
      intent = {provider: 'xai' as const, operation: 'synthesis' as const, source, input: xaiInput};
    const done = coordinator.queue({...intent, requestKey: 'done'});
    journal.claim(done.id);
    journal.receipt(done.id, {requestId: 'r1'});
    journal.complete(done.id, {path: 'x.wav', bytes: 2});
    expect(activity(db, done.id)).toEqual([
      'queued',
      'submission_intent',
      'provider_receipt',
      'completed_with_reserved_charge',
    ]);
    expect(journal.get(done.id)).toMatchObject({status: 'completed', charged: null, reserved: 10});
    const lost = coordinator.queue({...intent, requestKey: 'lost'});
    journal.claim(lost.id);
    journal.uncertain(lost.id, 'Lost');
    expect(journal.get(lost.id)?.status).toBe('needs_review');
    expect(journal.claim(lost.id)).toBeNull();
    const cancelled = coordinator.queue({...intent, requestKey: 'cancelled'});
    journal.cancel(cancelled.id);
    expect(() => journal.cancel(lost.id)).toThrow('cannot be cleared');
    // Uncertain work and completed audio need reconciliation, not a silent second request.
    expect(() => coordinator.requestAgain(lost.id, crypto.randomUUID())).toThrow('Uncertain work needs reconciliation');
    expect(() => coordinator.requestAgain(done.id, crypto.randomUUID())).toThrow('Uncertain work needs reconciliation');
    const attempt = crypto.randomUUID(),
      again = coordinator.requestAgain(cancelled.id, attempt);
    expect(again.request_key).toBe('again:' + cancelled.id + ':' + attempt);
    expect(again.status).toBe('queued');
    expect(coordinator.requestAgain(cancelled.id, attempt).id).toBe(again.id);
    expect(coordinator.requestAgain(cancelled.id, crypto.randomUUID()).id).not.toBe(again.id);
    // Exact replay of a request key returns the original task; different content is refused.
    expect(coordinator.queue({...intent, requestKey: 'lost'}).id).toBe(lost.id);
    expect(() => coordinator.queue({...intent, requestKey: 'lost', input: {...xaiInput, text: 'Different.'}})).toThrow(
      'different immutable input',
    );
  } finally {
    db.close();
  }
});

test('restart recovery: each system turns an in-flight submission into needs_review once, on lease adoption, and never resubmits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'char-restart-'));
  let usd = 0;
  const transport = async () => {
    usd++;
    throw new Error('Network is disabled in this test.');
  };
  const first = createService({
    dir,
    token: 'restart',
    ...fakeFish(),
    providerKeys: {xai: 'dummy-only'},
    providerTransport: transport,
  });
  const ep = episode(first);
  first.providerJournal.setLimit('xai', 1000000);
  // Fish job, linked xAI line, free-standing xAI task and a Fish voice operation, all mid-submission.
  const job = first.store.enqueue({text: 'Mid-flight.'}, 'char-restart', 10000);
  first.store.update(job.id, 'submitting');
  const linked = first.provider.jobs.enqueue(ep.id, '1', 'char-linked', 'Hello there.', {
    name: 'Maya',
    provider: 'xai',
    voiceId: 'eve',
    personality: '',
  } as any);
  first.providerJournal.claim(linked.id);
  first.provider.jobs.sync(linked.id);
  expect(first.store.job(linked.id).status).toBe('submitting');
  const task = first.provider.coordinator.queue({
    provider: 'xai',
    operation: 'synthesis',
    requestKey: 'char-task',
    source: {episode: ep.id, revision: 0, clips: ['1']},
    input: xaiInput,
  });
  first.providerJournal.claim(task.id);
  const voice = await first.voices.propose({
    tool: 'design_voice',
    args: {description: 'Synthetic fixture'},
    requestKey: 'char-voice',
  });
  first.voices.approve(voice.id, {speaker: 'Synthetic', rights: true});
  first.store.db.query("UPDATE fish_voice_tasks SET status='submitting' WHERE id=?").run(voice.id);
  await first.closeMcp();
  first.store.db.close(); // Crash: no orderly stop.
  const {calls, fish} = fakeFish(),
    second = createService({
      dir,
      token: 'restart',
      fish,
      providerKeys: {xai: 'dummy-only'},
      providerTransport: transport,
    });
  try {
    // Construction alone recovers nothing.
    expect(second.store.job(job.id).status).toBe('submitting');
    expect(second.providerJournal.get(task.id)?.status).toBe('submitting');
    expect(second.voices.view(voice.id).status).toBe('submitting');
    second.startBackground();
    expect(second.store.job(job.id)).toMatchObject({
      status: 'needs_review',
      error: 'Service restarted during submission. Inspect Fish history before retrying.',
    });
    expect(second.store.job(linked.id)).toMatchObject({
      status: 'needs_review',
      error:
        'Provider submission outcome is uncertain. Inspect the retained task receipt before authorizing another take.',
    });
    for (const id of [linked.id, task.id]) {
      expect(second.providerJournal.get(id)?.status).toBe('needs_review');
      expect(activity(second.store.db, id).at(-1)).toBe('uncertain_restart');
    }
    expect(second.voices.view(voice.id)).toMatchObject({status: 'needs_review'});
    expect(second.voices.view(voice.id).error).toContain('will not resubmit automatically');
    for (let i = 0; i < 2; i++) {
      await second.worker.tick();
      await second.provider.worker.tick();
      await second.voices.tick(() => second.provider.worker.capture());
    }
    expect(calls).toEqual([]);
    expect(usd).toBe(0);
    // Explicit follow-ups refuse to clear or replay uncertain work.
    expect(() => second.provider.jobs.requestAgain(task.id, crypto.randomUUID())).toThrow(
      'Uncertain work needs reconciliation',
    );
    expect(() => second.voices.cancel(voice.id)).toThrow('already dispatched');
    expect(second.providerTasks.view(task.id)).toMatchObject({status: 'needs_review', canRecover: true});
  } finally {
    await second.stopBackground();
    await second.closeMcp();
    second.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 20000);

test('lease takeover: a standby service runs and recovers nothing until the owner stops, then drains every queue exactly once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'char-standby-'));
  let usd = 0;
  const first = createService({dir, token: 'standby', ...fakeFish()}),
    {calls, fish} = fakeFish(name =>
      name === 'design_voice'
        ? {structuredContent: {voice_id: 'designed', verification_required: false}}
        : {structuredContent: {task_id: 'fish-task'}},
    );
  const second = createService({
    dir,
    token: 'standby',
    fish,
    providerKeys: {xai: 'dummy-only'},
    providerTransport: async () => {
      usd++;
      throw new Error('Network is disabled in this test.');
    },
  });
  try {
    first.startBackground();
    const ep = episode(second);
    second.providerJournal.setLimit('xai', 1000000);
    const job = second.store.enqueue({text: 'Queued.'}, 'char-standby', 10000);
    const task = second.provider.coordinator.queue({
      provider: 'xai',
      operation: 'synthesis',
      requestKey: 'char-standby',
      source: {episode: ep.id, revision: 0, clips: ['1']},
      input: xaiInput,
    });
    const voice = await second.voices.propose({
      tool: 'design_voice',
      args: {description: 'Synthetic fixture'},
      requestKey: 'char-standby',
    });
    second.voices.approve(voice.id, {speaker: 'Synthetic', rights: true});
    second.startBackground({standby: true});
    await second.worker.tick().catch(() => {});
    await second.provider.worker.tick();
    await second.voices.tick(() => second.provider.worker.capture());
    expect(calls).toEqual([]);
    expect(usd).toBe(0);
    expect([
      second.store.job(job.id).status,
      second.providerJournal.get(task.id)?.status,
      second.voices.view(voice.id).status,
    ]).toEqual(['queued', 'queued', 'queued']);
    await first.stopBackground();
    await until(
      () =>
        second.store.job(job.id).status === 'waiting' &&
        second.providerJournal.get(task.id)?.status === 'needs_review' &&
        second.voices.view(voice.id).status === 'completed',
    );
    await second.worker.tick();
    await second.provider.worker.tick();
    await second.voices.tick(() => second.provider.worker.capture());
    expect(calls.filter(n => n === 'text_to_speech')).toHaveLength(1);
    expect(calls.filter(n => n === 'design_voice')).toHaveLength(1);
    expect(usd).toBe(1);
    // Receipts and outcomes stay readable.
    expect(second.voices.view(voice.id)).toMatchObject({
      voiceId: 'designed',
      receipt: JSON.stringify({provider: 'fish', tool: 'design_voice', retained: true}),
    });
    expect(second.providerTasks.view(task.id).reason).toContain('No automatic retry');
    expect(second.store.get('job.provider-receipt:' + job.id)).toEqual({structuredContent: {task_id: 'fish-task'}});
  } finally {
    await first.stopBackground();
    await second.stopBackground();
    await first.closeMcp();
    await second.closeMcp();
    first.store.db.close();
    second.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 20000);

test('the background tick keeps running the other systems when one fails, and logs the failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'char-tick-')),
    lines: any[] = [],
    restore = setLogSink(line => lines.push(JSON.parse(line)));
  const {calls, fish} = fakeFish(() => ({structuredContent: {voice_id: 'designed'}})),
    app = createService({dir, token: 'tick', fish});
  try {
    app.worker.tick = async () => {
      throw new Error('Fish lane exploded');
    };
    const voice = await app.voices.propose({
      tool: 'design_voice',
      args: {description: 'Synthetic fixture'},
      requestKey: 'char-tick',
    });
    app.voices.approve(voice.id, {speaker: 'Synthetic', rights: true});
    app.startBackground();
    await until(
      () =>
        app.voices.view(voice.id).status === 'completed' && lines.some(l => l.err?.message === 'Fish lane exploded'),
    );
    expect(calls).toEqual(['design_voice']);
    expect(lines.find(l => l.err?.message === 'Fish lane exploded').level).toMatch(/warn|error/);
  } finally {
    restore();
    await app.stopBackground();
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 20000);

test('stopping the background waits for an in-flight Fish submission and retains its receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'char-stop-'));
  let finish!: (v: unknown) => void;
  const fish = {
      tools: async () => [{name: 'text_to_speech', inputSchema: speechSchema}],
      call: async () =>
        new Promise(resolve => {
          finish = resolve;
        }),
    } as any,
    app = createService({dir, token: 'stop', fish});
  try {
    app.startBackground();
    const job = app.store.enqueue({text: 'Slow.'}, 'char-stop', 10000);
    void app.worker.tick();
    await until(() => app.store.job(job.id).status === 'submitting');
    const stopped = app.stopBackground();
    let done = false;
    void stopped.then(() => {
      done = true;
    });
    await Bun.sleep(20);
    expect(done).toBe(false);
    finish({structuredContent: {task_id: 'slow-task'}});
    await stopped;
    expect(app.store.job(job.id)).toMatchObject({status: 'waiting', task_id: 'slow-task'});
    expect(
      JSON.parse(readFileSync(join(dir, readdirSync(dir).find(n => n.startsWith(job.id + '.receipt-'))!), 'utf8')),
    ).toEqual({structuredContent: {task_id: 'slow-task'}});
  } finally {
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 20000);
