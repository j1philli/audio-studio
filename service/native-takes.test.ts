import {savedProject} from './test-project';
import {test, expect} from 'bun:test';
import {answer} from '../studio/app';
import type {Storage, Store} from '../studio/app.contract.d.ts';
import {createService} from './server';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
function memory() {
  const files = new Map<string, Uint8Array>(),
    secrets = new Map<string, string>();
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const bytes = files.get(p);
        if (!bytes) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => {
        files.set(p, b.slice());
      },
      flock: async () => ({unlock: async () => {}}),
    },
  } as unknown as Storage;
  const store = {
    get: (k: string) => secrets.get(k) || null,
    set: (k: string, v: string) => secrets.set(k, v),
  } as unknown as Store;
  return {files, storage, store};
}
test('local demo takes preview and adopt offline, preserve gain, ripple explicitly, and undo exactly', async () => {
  const m = memory();
  await answer('setGain', [(await savedProject(m.store, m.storage)).src, '2', 0.5], m.store, m.storage);
  const before = await savedProject(m.store, m.storage);
  const panel = await answer('takePanel', [before.src, before.revision, '1', 3], m.store, m.storage);
  expect(panel.demo).toBe(true);
  expect(panel.takes).toHaveLength(2);
  const preview = await answer(
    'buildAudition',
    [before.src, before.revision, '1', 'demo-alternate', 'candidate', false, false, '', '', '', 1],
    m.store,
    m.storage,
  );
  expect(JSON.parse(preview.spec).clips[0].src).toBe('assets/maya-alternate.wav');
  expect(JSON.parse(preview.spec).clips[0].sourceEnd).toBeGreaterThan(4);
  expect(
    (
      await answer(
        'adoptLocalTake',
        [before.src, before.revision, '1', 'demo-alternate', true, '', ''],
        m.store,
        m.storage,
      )
    ).ok,
  ).toBe(true);
  const adopted = await savedProject(m.store, m.storage);
  expect(adopted.segments[0].assetId).toBe('demo@alternate');
  expect(adopted.segments[0].start).toBe(0);
  expect(adopted.segments[1].gain).toBe(0.5);
  expect(adopted.segments[1].start).toBeLessThan(before.segments[1].start);
  await answer('historyStep', [(await savedProject(m.store, m.storage)).src, 'undo'], m.store, m.storage);
  expect(await savedProject(m.store, m.storage)).toEqual(before);
  const quote = await answer('quoteRetake', ['你好', '[excited]', '', 'fish', ''], m.store, m.storage);
  expect(quote.credits).toBe(Buffer.byteLength('[excited]\n你好') * 2);
});
test('lost retake responses are idempotent, local adoption stays local, cloud conflicts preserve edits, and cached previews work offline', async () => {
  const dir = mkdtempSync(`${tmpdir()}/native-takes-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  let paid = 0,
    loseReply = true;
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
      paid++;
      return {structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  } as any;
  const app = createService({dir, token: 'native-takes', fish});
  app.worker.download = async () => new Response(audio);
  const server = Bun.serve({
    port: 0,
    fetch: async (req: Request) => {
      const response = await app.fetch(req);
      if (new URL(req.url).pathname.endsWith('/retake') && loseReply) {
        loseReply = false;
        return Response.json({error: 'Simulated lost reply'}, {status: 503});
      }
      return response;
    },
  });
  const endpoint = server.url.origin,
    m = memory();
  m.store.set('trial.service', 'native-takes');
  try {
    const show = app.production.saveShow({
      name: 'Show',
      cast: [{name: 'Maya', voiceId: 'voice-maya', personality: 'Warm'}],
    });
    const episode = app.production.prepare({
      requestKey: 'native-takes',
      showId: show.id,
      title: 'Episode',
      script: 'Maya: The original line.',
      pause: 0,
    });
    await app.production.generate(episode.id, 1);
    await app.worker.tick();
    await app.worker.tick();
    expect((await answer('openProduction', [endpoint, '', episode.id, '', 0, 1], m.store, m.storage)).ok).toBe(true);
    const original = await savedProject(m.store, m.storage);
    expect((await answer('refreshTakes', [original.src, '1', endpoint, '', false], m.store, m.storage)).ok).toBe(true);
    const args = [original.src, '1', 'The replacement line.', '[excited]', 'client-takes', endpoint, ''] as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    expect((await answer('requestRetake', args, m.store, m.storage)).ok).toBe(false);
    const changed = await answer(
      'requestRetake',
      [...args.slice(0, 2), 'Changed before recovery', ...args.slice(3)] as typeof args,
      m.store,
      m.storage,
    );
    expect(changed.ok).toBe(false);
    expect(changed.error).toContain('unresolved');
    expect(app.store.list()).toHaveLength(2);
    expect((await answer('requestRetake', args, m.store, m.storage)).ok).toBe(true);
    await app.worker.tick();
    await app.worker.tick();
    expect(paid).toBe(2);
    expect(app.store.list()).toHaveLength(2);
    await answer('refreshTakes', [original.src, '1', endpoint, '', false], m.store, m.storage);
    const panel = await answer('takePanel', [original.src, original.revision, '1', 0], m.store, m.storage);
    const next = panel.takes.find(t => !t.current)!;
    const preview = await answer(
      'buildAudition',
      [
        original.src,
        (await savedProject(m.store, m.storage)).revision,
        '1',
        next.id,
        'candidate',
        false,
        false,
        '',
        endpoint,
        '',
        1,
      ],
      m.store,
      m.storage,
    );
    expect(preview.ok).toBe(true);
    expect(
      (
        await answer(
          'adoptLocalTake',
          [original.src, original.revision, '1', next.id, false, endpoint, ''],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    expect(app.production.episode(episode.id).lines[0].jobId).not.toBe(next.id);
    expect((await answer('publishTake', [original.src, '1', endpoint, ''], m.store, m.storage)).ok).toBe(true);
    const first = app.production.takes.list(episode.id, '1', 0).takes.find(t => t.id !== next.id)!;
    const fresh = memory();
    fresh.store.set('trial.service', 'native-takes');
    expect((await answer('openProduction', [endpoint, '', episode.id, '', 0, 2], fresh.store, fresh.storage)).ok).toBe(
      true,
    );
    const freshProject = await savedProject(fresh.store, fresh.storage);
    const auditionArgs = [freshProject.src, 0, '1', 'original', 'original', false, false, '', endpoint, '', 9] as [
      string,
      number,
      string,
      string,
      string,
      boolean,
      boolean,
      string,
      string,
      string,
      number,
    ];
    const missing = await answer('buildAudition', auditionArgs, fresh.store, fresh.storage);
    expect(missing.ok).toBe(true);
    expect(JSON.parse(missing.spec).clips[0].src).toBe(`app:/data/${first.id}.wav`);
    expect(freshProject.assets[0].src).toBe(`app:/data/${next.id}.wav`);
    await answer('refreshTakes', [freshProject.src, '1', endpoint, '', false], fresh.store, fresh.storage);
    expect((await answer('buildAudition', auditionArgs, fresh.store, fresh.storage)).ok).toBe(true);
    const originalDownload = await answer(
      'buildAudition',
      [freshProject.src, 0, '1', first.id, 'candidate', false, false, '', endpoint, '', 10],
      fresh.store,
      fresh.storage,
    );
    expect(originalDownload.ok).toBe(true);
    const trueOriginal = await answer('buildAudition', auditionArgs, fresh.store, fresh.storage);
    expect(paid).toBe(2);
    expect(trueOriginal.ok).toBe(true);
    expect(JSON.parse(trueOriginal.spec).clips[0].src).toBe(`app:/data/${first.id}.wav`);
    expect((await savedProject(fresh.store, fresh.storage)).assets[0].src).toBe(`app:/data/${next.id}.wav`);
    app.production.takes.adopt(episode.id, {lineId: '1', takeId: first.id, expectedAudioRevision: 1});
    const conflict = await answer('publishTake', [original.src, '1', endpoint, ''], m.store, m.storage);
    expect(conflict.ok).toBe(false);
    expect(conflict.error).toContain('conflict');
    expect((await savedProject(m.store, m.storage)).segments[0].assetId).toBe(`1@${next.id}`);
    // DEV-44: a live-editing service (its library says so) gets no take counter: this device's choice is the newer
    // edit, and it lands.
    expect((await answer('refreshProduction', [endpoint, '', '3'], m.store, m.storage)).ok).toBe(true);
    expect((await answer('publishTake', [original.src, '1', endpoint, ''], m.store, m.storage)).ok).toBe(true);
    expect(app.production.episode(episode.id).lines[0].jobId).toBe(next.id);
    server.stop(true);
    expect((await answer('buildAudition', auditionArgs, fresh.store, fresh.storage)).ok).toBe(true);
    expect(
      (
        await answer(
          'buildAudition',
          [
            original.src,
            (await savedProject(m.store, m.storage)).revision,
            '1',
            next.id,
            'candidate',
            false,
            false,
            '',
            endpoint,
            '',
            1,
          ],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
  } finally {
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
