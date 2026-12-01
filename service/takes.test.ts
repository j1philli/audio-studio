import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
const cast = [{name: 'Maya', voiceId: 'maya-voice', personality: 'Warm'}];
const schema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  additionalProperties: false,
};
async function setup() {
  const dir = mkdtempSync(`${tmpdir()}/studio-takes-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  let calls = 0;
  const fish = {
    tools: async () => [{name: 'text_to_speech', inputSchema: schema}],
    call: async () => {
      calls++;
      return {structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  } as any;
  const app = createService({dir, token: 'takes-test', fish});
  app.worker.download = async () => new Response(audio);
  const show = app.production.saveShow({name: 'Take show', cast}),
    episode = app.production.prepare({
      requestKey: 'initial',
      showId: show.id,
      title: 'Take trial',
      script: 'Maya: Welcome back.',
      pause: 0.3,
    });
  await app.production.generate(episode.id, 1);
  await app.worker.tick();
  await app.worker.tick();
  return {
    app,
    id: episode.id,
    calls: () => calls,
    close: () => {
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
test('retakes preserve the adopted recording, reuse request keys, include delivery text in the cap, and adopt for free', async () => {
  const t = await setup();
  try {
    const first = t.app.production.episode(t.id).lines[0].jobId;
    const request = {lineId: '1', requestKey: 'retake-one', text: 'Welcome back, everyone.', direction: '[excited]'};
    const queued = await t.app.production.takes.request(t.id, request);
    expect(t.app.production.episode(t.id).lines[0].jobId).toBe(first);
    const reserved = t.app.store.used();
    await t.app.production.takes.request(t.id, request);
    expect(t.app.store.used()).toBe(reserved);
    await expect(t.app.production.takes.request(t.id, {...request, text: 'Different'})).rejects.toThrow(
      'different content',
    );
    const next = queued.takes.find(take => take.id !== first)!;
    // Inline tags travel in `text`, so they are billed: bytes × 1 + the 16-credit margin.
    expect(t.app.store.job(next.id).reserved).toBe(Buffer.byteLength('[excited]\nWelcome back, everyone.') + 16);
    await t.app.worker.tick();
    expect(t.calls()).toBe(2);
    const adopted = t.app.production.takes.adopt(t.id, {lineId: '1', takeId: next.id, expectedAudioRevision: 0});
    expect(adopted.audioRevision).toBe(1);
    expect(t.calls()).toBe(2);
    expect(t.app.production.episode(t.id).lines[0].text).toBe('Welcome back, everyone.');
    expect(t.app.production.episode(t.id).lines[0].originalText).toBe('Welcome back.');
    expect(
      t.app.production.takes.adopt(t.id, {lineId: '1', takeId: next.id, expectedAudioRevision: 0}).audioRevision,
    ).toBe(1);
    expect(() => t.app.production.takes.adopt(t.id, {lineId: '1', takeId: first, expectedAudioRevision: 0})).toThrow(
      'conflict',
    );
    expect(
      t.app.production.takes.adopt(t.id, {lineId: '1', takeId: first, expectedAudioRevision: 1}).audioRevision,
    ).toBe(2);
  } finally {
    t.close();
  }
}, 30000);
test('uncompleted, unrelated, unsupported-direction, and over-budget takes cannot replace or charge the original', async () => {
  const t = await setup();
  try {
    const original = t.app.production.episode(t.id).lines[0].jobId;
    await expect(
      t.app.production.takes.request(t.id, {
        lineId: '1',
        requestKey: 'words',
        text: 'Hello.',
        direction: 'Warmer and slower.',
      }),
    ).rejects.toThrow('No generation');
    expect(t.calls()).toBe(1);
    await expect(
      t.app.production.takes.request(t.id, {lineId: '1', requestKey: 'large', text: 'x'.repeat(9990)}),
    ).rejects.toThrow('Fish credit limit');
    const queued = await t.app.production.takes.request(t.id, {lineId: '1', requestKey: 'pending', text: 'New words.'});
    const next = queued.takes.find(take => take.id !== original)!;
    expect(() => t.app.production.takes.adopt(t.id, {lineId: '1', takeId: next.id, expectedAudioRevision: 0})).toThrow(
      'completed',
    );
    expect(() => t.app.production.takes.adopt(t.id, {lineId: '2', takeId: original, expectedAudioRevision: 0})).toThrow(
      'not found',
    );
    expect(t.app.production.episode(t.id).lines[0].jobId).toBe(original);
  } finally {
    t.close();
  }
}, 30000);

test('concurrent reuse of a retake key rejects different content without reserving a second job', async () => {
  const t = await setup();
  try {
    const results = await Promise.allSettled([
      t.app.production.takes.request(t.id, {lineId: '1', requestKey: 'concurrent', text: 'First candidate.'}),
      t.app.production.takes.request(t.id, {lineId: '1', requestKey: 'concurrent', text: 'Other candidate.'}),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect(t.app.store.list()).toHaveLength(2);
  } finally {
    t.close();
  }
}, 30000);

test('passage controls are pinned to a take request and never rewrite the recurring cast', async () => {
  const t = await setup();
  try {
    t.app.production.fish.tools = async () =>
      [
        {
          name: 'text_to_speech',
          inputSchema: {
            ...schema,
            properties: {
              ...schema.properties,
              temperature: {type: 'number', minimum: 0, maximum: 1},
              emotion: {type: 'string', enum: ['calm', 'bright']},
            },
          },
        },
      ] as any;
    const request = {
        lineId: '1',
        requestKey: 'passage-controls',
        text: 'Welcome back.',
        options: {temperature: 0.4, emotion: 'calm'},
      },
      before = t.app.production.episode(t.id).show.cast;
    const result = await t.app.production.takes.request(t.id, request),
      take = result.takes.find(t => !t.original)!;
    expect(take.options).toEqual(request.options);
    expect(JSON.parse(t.app.store.job(take.id).args).temperature).toBe(0.4);
    const used = t.app.store.used();
    await t.app.production.takes.request(t.id, request);
    expect(t.app.store.used()).toBe(used);
    await expect(
      t.app.production.takes.request(t.id, {...request, options: {temperature: 0.8, emotion: 'calm'}}),
    ).rejects.toThrow('different content');
    await expect(
      t.app.production.takes.request(t.id, {
        ...request,
        requestKey: 'fake-control',
        options: {invented_emotion: 'happy'},
      }),
    ).rejects.toThrow('does not expose');
    expect(t.app.store.used()).toBe(used);
    expect(t.app.production.episode(t.id).show.cast).toEqual(before);
  } finally {
    t.close();
  }
});

test('negative delivery recovery fences a delayed retake before permitting separate work', async () => {
  const t = await setup();
  try {
    const before = t.app.store.used(),
      resolved = t.app.production.takes.resolve(t.id, {lineId: '1', requestKey: 'late-request'});
    expect(resolved.fenced).toBe(true);
    await expect(
      t.app.production.takes.request(t.id, {lineId: '1', requestKey: 'late-request', text: 'Late words.'}),
    ).rejects.toThrow('fenced');
    expect(t.app.store.used()).toBe(before);
    const request = {lineId: '1', requestKey: 'accepted-request', text: 'Accepted words.'};
    await t.app.production.takes.request(t.id, request);
    const found = t.app.production.takes.resolve(t.id, {lineId: '1', requestKey: 'accepted-request'});
    expect(found.delivered).toBe(true);
    expect(found.fenced).toBe(false);
  } finally {
    t.close();
  }
});

test('uncertain candidate jobs require separate owner authorization while immutable retries remain free', async () => {
  const t = await setup();
  try {
    const input = {lineId: '1', requestKey: 'uncertain-candidate', text: 'An uncertain alternative.'},
      first = await t.app.production.takes.request(t.id, input),
      candidate = first.takes.find(v => v.requestKey === input.requestKey)!;
    t.app.store.update(candidate.id, 'needs_review');
    expect(t.app.production.episode(t.id).lines[0].status).toBe('succeeded');
    const before = t.app.store.used();
    await expect(t.app.production.takes.request(t.id, {...input, requestKey: 'unconfirmed-new'})).rejects.toThrow(
      'only the owner',
    );
    expect(t.app.store.used()).toBe(before);
    await t.app.production.takes.request(t.id, input);
    expect(t.app.store.used()).toBe(before);
    const approved = await t.app.production.takes.request(t.id, {
      ...input,
      requestKey: 'owner-approved',
      confirmUncertain: true,
    });
    expect(approved.takes).toHaveLength(3);
    expect(t.app.store.used()).toBeGreaterThan(before);
  } finally {
    t.close();
  }
});
test('uncertainty discovered during schema lookup is checked again inside the enqueue transaction', async () => {
  const t = await setup();
  try {
    const first = await t.app.production.takes.request(t.id, {
        lineId: '1',
        requestKey: 'earlier',
        text: 'Earlier alternative.',
      }),
      candidate = first.takes.find(v => v.requestKey === 'earlier')!;
    t.app.production.fish.tools = async () => {
      t.app.store.update(candidate.id, 'needs_review');
      return [{name: 'text_to_speech', inputSchema: schema}] as any;
    };
    const before = t.app.store.used();
    await expect(
      t.app.production.takes.request(t.id, {lineId: '1', requestKey: 'racing', text: 'Separate alternative.'}),
    ).rejects.toThrow('only the owner');
    expect(t.app.store.used()).toBe(before);
    expect(t.app.store.list()).toHaveLength(2);
  } finally {
    t.close();
  }
});
test('dollar-provider candidate uncertainty is guarded before a second task or reservation is created', async () => {
  const dir = mkdtempSync(tmpdir() + '/dollar-retake-guard-'),
    app = createService({
      dir,
      token: 'fixture',
      providerKeys: {xai: 'dummy-only'},
      providerTransport: async () => {
        throw new Error('No provider transport should run');
      },
    });
  try {
    app.providerJournal.setLimit('xai', 1000000);
    const show = app.production.saveShow({
        name: 'USD show',
        cast: [{name: 'Maya', provider: 'xai', voiceId: 'eve', personality: ''}],
      }),
      ep = app.production.prepare({requestKey: 'base', showId: show.id, title: 'USD', script: 'Maya: Original.'});
    await app.production.generate(ep.id, 1);
    const original = app.production.episode(ep.id).lines[0].jobId;
    app.store.update(original, 'failed');
    const input = {lineId: '1', requestKey: 'lost-usd', text: 'Alternative.'},
      first = await app.production.takes.request(ep.id, input),
      candidate = first.takes.find(v => v.requestKey === 'lost-usd')!;
    app.store.update(candidate.id, 'needs_review');
    const before = app.providerJournal.used('xai');
    await expect(app.production.takes.request(ep.id, {...input, requestKey: 'blocked-usd'})).rejects.toThrow(
      'only the owner',
    );
    expect(app.providerJournal.used('xai')).toBe(before);
    await app.production.takes.request(ep.id, input);
    expect(app.providerJournal.used('xai')).toBe(before);
    await app.production.takes.request(ep.id, {...input, requestKey: 'owner-usd', confirmUncertain: true});
    expect(app.providerJournal.used('xai')).toBeGreaterThan(before);
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test("retakes reuse the compiled live schema and still report each request's own mismatch", async () => {
  const {default: Ajv} = await import('ajv');
  const {FISH_CREDIT_CAP} = await import('./limits');
  const live = {
    ...schema,
    $comment: 'takes-' + crypto.randomUUID(),
    properties: {...schema.properties, text: {type: 'string', maxLength: 40}},
  };
  const dir = mkdtempSync(`${tmpdir()}/studio-takes-ajv-`),
    fish = {
      tools: async () => [{name: 'text_to_speech', inputSchema: live}],
      call: async () => {
        throw new Error('No provider calls in this test.');
      },
    } as any;
  const app = createService({dir, token: 'takes-ajv-test', fish});
  const compile = Ajv.prototype.compile;
  let compiled = 0;
  Ajv.prototype.compile = function (this: any, ...args: any[]) {
    compiled++;
    return (compile as any).apply(this, args);
  } as any;
  try {
    const show = app.production.saveShow({name: 'Take show', cast}),
      episode = app.production.prepare({
        requestKey: 'initial',
        showId: show.id,
        title: 'Take trial',
        script: 'Maya: Welcome back.',
        pause: 0.3,
      });
    await app.production.generate(episode.id, 1);
    app.store.update(app.production.episode(episode.id).lines[0].jobId, 'succeeded', {
      result: {project: {duration: 1}},
    });
    const one = await app.production.takes.request(episode.id, {
      lineId: '1',
      requestKey: 'r1',
      text: 'Welcome back, everyone.',
    });
    await app.production.takes.request(episode.id, {lineId: '1', requestKey: 'r2', text: 'Welcome back, friends.'});
    await expect(
      app.production.takes.request(episode.id, {lineId: '1', requestKey: 'r3', text: 'x'.repeat(41)}),
    ).rejects.toThrow('must NOT have more than 40 characters');
    expect(compiled).toBe(1);
    expect(one.remaining).toBe(
      FISH_CREDIT_CAP - (Buffer.byteLength('Welcome back.') + 16) - (Buffer.byteLength('Welcome back, everyone.') + 16),
    );
  } finally {
    Ajv.prototype.compile = compile;
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
