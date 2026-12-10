import {savedProject} from './test-project';
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {answer} from '../studio/app';
import type {Storage, Store} from '../studio/app.contract.d.ts';
function memory() {
  const files = new Map<string, Uint8Array>(),
    secrets = new Map<string, string>();
  return {
    store: {
      get: (key: string) => secrets.get(key) || null,
      set: (key: string, value: string) => {
        secrets.set(key, value);
      },
    } as unknown as Store,
    storage: {
      fs: {
        readFile: async (path: string) => {
          const b = files.get(path);
          if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
        atomicWriteFile: async (path: string, b: Uint8Array) => {
          files.set(path, b.slice());
        },
        flock: async () => ({unlock: async () => {}}),
      },
    } as unknown as Storage,
  };
}
test('mixed-provider episodes reserve separate budgets atomically and USD recordings use native takes, audition and history', async () => {
  const dir = mkdtempSync(tmpdir() + '/provider-production-'),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  let fishCalls = 0,
    usdCalls = 0;
  const fish = {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text', 'voice_id'],
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
          additionalProperties: false,
        },
      },
    ],
    call: async () => {
      fishCalls++;
      return {structuredContent: {audio_url: 'https://fixture.invalid/one.wav'}};
    },
  } as any;
  const app = createService({
    dir,
    token: 'mixed-provider-test',
    fish,
    providerKeys: {xai: 'dummy-xai-key'},
    providerTransport: async (_url, init) => {
      usdCalls++;
      const body = JSON.parse(String(init?.body));
      expect(body.voice_id).toBe('eve');
      expect(body.speed).toBe(0.8);
      return new Response(audio, {headers: {'Content-Type': 'audio/wav', 'x-request-id': 'usd-' + usdCalls}});
    },
  });
  app.worker.download = async () => new Response(audio);
  const server = Bun.serve({port: 0, fetch: app.fetch}),
    endpoint = server.url.toString().replace(/\/$/, ''),
    m = memory();
  try {
    const show = app.production.saveShow({
        name: 'Signal & Sound',
        cast: [
          {name: 'Maya', voiceId: 'fish-voice', personality: 'Warm'},
          {name: 'Eli', provider: 'xai', voiceId: 'eve', personality: 'Thoughtful', language: 'en', speed: 0.8},
        ],
      }),
      ep = app.production.prepare({
        requestKey: 'mixed-script',
        showId: show.id,
        title: 'Provided script',
        script: 'Maya: Welcome.\nEli: Let us begin.',
      });
    await expect(app.production.generate(ep.id, 1)).rejects.toThrow('disabled');
    expect(app.store.list()).toHaveLength(0);
    expect(app.providerJournal.list(ep.id).items).toHaveLength(0);
    expect(fishCalls + usdCalls).toBe(0);
    app.providerConfig.update({expectedRevision: 0, provider: 'xai', key: {action: 'keep'}, cap: 1000000});
    await app.production.generate(ep.id, 1);
    // One Fish line: UTF-8 text bytes × 1 + the 16-credit margin.
    expect(app.store.used()).toBe(new TextEncoder().encode('Welcome.').length + 16);
    expect(app.providerJournal.used('xai')).toBeGreaterThan(0);
    app.startBackground();
    await Promise.all([app.worker.tick(), app.provider.worker.tick()]);
    const ready = app.production.episode(ep.id);
    expect(ready.status).toBe('ready_for_review');
    expect(fishCalls).toBe(1);
    expect(usdCalls).toBe(1);
    expect(
      (await answer('openProduction', [endpoint, 'mixed-provider-test', ep.id, '', 0, 1], m.store, m.storage)).ok,
    ).toBe(true);
    let project = await savedProject(m.store, m.storage);
    expect(project.provenance).toContain('xAI');
    expect(project.segments.map(c => c.speaker)).toEqual(['Maya', 'Eli']);
    let panel = await answer('takePanel', [project.src, project.revision, '2', 3], m.store, m.storage);
    expect(panel.provider).toBe('xai');
    expect(panel.personality).toBe('Thoughtful');
    expect(
      (await answer('quoteRetake', ['A replacement.', '[whispering]', 'Thoughtful', 'xai', ''], m.store, m.storage))
        .credits,
    ).toBe(0);
    expect(
      (
        await answer(
          'requestRetake',
          [project.src, '2', 'A replacement.', '[whispering]', 'native-test', endpoint, ''],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    await app.provider.worker.tick();
    await answer('refreshTakes', [project.src, '2', endpoint, '', false], m.store, m.storage);
    const remote = app.production.takes.list(ep.id, '2', 0),
      take = remote.takes.find(t => !t.original)!;
    expect(take.status).toBe('succeeded');
    expect(usdCalls).toBe(2);
    expect(fishCalls).toBe(1);
    const planned = await answer(
      'buildAudition',
      [project.src, project.revision, '2', take.id, 'candidate', true, true, '', endpoint, '', 1],
      m.store,
      m.storage,
    );
    expect(planned.ok).toBe(true);
    expect(planned.spec).toContain(take.id);
    expect(
      (
        await answer(
          'adoptLocalTake',
          [project.src, project.revision, '2', take.id, true, endpoint, ''],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    project = await savedProject(m.store, m.storage);
    expect(project.revision).toBe(1);
    expect(project.segments[1].text).toBe('A replacement.');
    await answer('historyStep', [project.src, 'undo'], m.store, m.storage);
    project = await savedProject(m.store, m.storage);
    expect(project.segments[1].text).toBe('Let us begin.');
    // One Fish line: UTF-8 text bytes × 1 + the 16-credit margin.
    expect(app.store.used()).toBe(new TextEncoder().encode('Welcome.').length + 16);
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
