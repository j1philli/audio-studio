import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync, copyFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {makeProject} from '../studio/model';
import {contextProject} from '../studio/proposals';
import {cacheProviderTask, providerTaskView} from '../studio/provider-tasks';
test('complete retained speech repairs locally, incomplete PCM stays uncertain, and task lists omit transcript payloads', async () => {
  const dir = mkdtempSync(tmpdir() + '/provider-recovery-');
  let calls = 0;
  const app = createService({
    dir,
    token: 'recovery-only',
    providerTransport: async () => {
      calls++;
      throw new Error('No paid transport in recovery');
    },
  });
  const request = (path: string, body?: unknown) =>
    app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer recovery-only', 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
  try {
    const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'test', personality: ''}]}),
      ep = app.production.prepare({requestKey: 'script', showId: show.id, title: 'Recover', script: 'Maya: Welcome.'}),
      source = {episode: ep.id, revision: 0, clips: ['1']};
    app.providerJournal.setLimit('xai', 1000000);
    app.providerJournal.setLimit('openai', 1000000);
    const task = app.providerJournal.queue({
      provider: 'xai',
      operation: 'synthesis',
      requestKey: 'retained',
      source,
      input: {text: 'Welcome.', voiceId: 'eve'},
      reservation: 100,
    });
    app.providerJournal.claim(task.id);
    copyFileSync('studio/assets/trial.wav', dir + '/provider-' + task.id + '.raw');
    const bytes = Bun.file(dir + '/provider-' + task.id + '.raw').size;
    app.providerJournal.receipt(task.id, {provider: 'xai', requestId: 'request-kept', artifact: 'raw', bytes});
    app.providerJournal.uncertain(task.id, 'Local normalization was interrupted.');
    app.startBackground();
    expect((await request('/v1/provider-tasks/' + task.id + '/recover', {})).status).toBe(200);
    const recovered = await (await request('/v1/provider-tasks/' + task.id)).json();
    expect(recovered.status).toBe('completed');
    expect(recovered.charged).toBeNull();
    expect(recovered.receipt.requestId).toBe('request-kept');
    expect(recovered.result.url).toContain(task.id);
    expect(JSON.stringify(recovered)).not.toContain(dir);
    expect(calls).toBe(0);
    expect(app.providerJournal.used('xai')).toBe(100);
    expect((await request('/v1/provider-tasks/' + task.id + '/recover', {})).status).toBe(400);
    const partial = app.providerJournal.queue({
      provider: 'openai',
      operation: 'synthesis',
      requestKey: 'partial',
      source,
      input: {text: 'Welcome.', voice: 'marin'},
      reservation: 200,
    });
    app.providerJournal.claim(partial.id);
    writeFileSync(dir + '/provider-' + partial.id + '.pcm', Buffer.alloc(4800));
    app.providerJournal.receipt(partial.id, {status: 'uncertain', bytes: 4800, responseId: 'retained-response'});
    app.providerJournal.uncertain(partial.id, 'Connection interrupted');
    expect((await request('/v1/provider-tasks/' + partial.id + '/recover', {})).status).toBe(400);
    expect(app.providerJournal.get(partial.id)?.status).toBe('needs_review');
    expect(calls).toBe(0);
    const transcript = app.providerJournal.queue({
      provider: 'openai',
      operation: 'transcription',
      requestKey: 'transcript',
      source,
      input: {},
      reservation: 100,
    });
    app.providerJournal.claim(transcript.id);
    app.providerJournal.receipt(transcript.id, {requestId: 'stt-kept'});
    app.providerJournal.complete(transcript.id, {
      type: 'transcription',
      text: 'Read all words. '.repeat(2000),
      alignment: 'none',
      words: [],
      duration: 10,
    });
    const list = await (await request('/v1/episodes/' + ep.id + '/provider-tasks')).json();
    expect(JSON.stringify(list).length).toBeLessThan(5000);
    expect(list.items[0].result.characters).toBe(32000);
    const detail = await (await request('/v1/provider-tasks/' + transcript.id)).json(),
      files = new Map<string, Uint8Array>(),
      storage = {
        fs: {
          readFile: async (p: string) => files.get(p)!.buffer as ArrayBuffer,
          atomicWriteFile: async (p: string, b: Uint8Array) => {
            files.set(p, b);
          },
          flock: async () => ({unlock: async () => {}}),
        },
      };
    await cacheProviderTask(storage, 'episode:' + ep.id, transcript.id, detail);
    const first = await providerTaskView(storage, 'episode:' + ep.id, transcript.id, 0),
      last = await providerTaskView(storage, 'episode:' + ep.id, transcript.id, 100);
    expect(first.pages).toBe(8);
    expect(first.text.length).toBe(4000);
    expect(last.page).toBe(7);
    expect(last.receipt).toContain('stt-kept');
    expect((await providerTaskView(storage, 'episode:' + crypto.randomUUID(), transcript.id, 0)).available).toBe(false);
    await expect(cacheProviderTask(storage, 'episode:' + crypto.randomUUID(), transcript.id, detail)).rejects.toThrow(
      'another episode',
    );
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
