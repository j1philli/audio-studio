import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {answer} from '../studio/app';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {contextProject} from '../studio/proposals';
import type {Storage, Store} from '../studio/app.contract.d.ts';
function memory() {
  const files = new Map<string, Uint8Array>(),
    secrets = new Map<string, string>();
  return {
    files,
    store: {
      get: (k: string) => secrets.get(k) || null,
      set: (k: string, v: string) => {
        secrets.set(k, v);
      },
    } as unknown as Store,
    storage: {
      fs: {
        readFile: async (p: string) => {
          const b = files.get(p);
          if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b.slice());
        },
        flock: async () => ({unlock: async () => {}}),
      },
    } as unknown as Storage,
  };
}
test('explicit native Request again persists its new attempt across a lost response and does not repeat paid work', async () => {
  const dir = mkdtempSync(tmpdir() + '/request-again-');
  let calls = 0,
    lost = true;
  const app = createService({
      dir,
      token: 'fixture',
      providerKeys: {openai: 'dummy-only'},
      providerTransport: async () => {
        calls++;
        return Response.json({
          id: 'response-once',
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({label: 'No change', message: 'Keep this version.', operations: []}),
                },
              ],
            },
          ],
        });
      },
    }),
    m = memory(),
    server = Bun.serve({
      port: 0,
      fetch: async (req: Request) => {
        const r = await app.fetch(req);
        if (req.url.endsWith('/again') && r.ok && lost) {
          lost = false;
          return Response.json({error: 'Reply lost after queue commit'}, {status: 503});
        }
        return r;
      },
    }),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'fixture', personality: ''}]}),
      ep = app.production.prepare({requestKey: 'script', showId: show.id, title: 'Retry', script: 'Maya: Welcome.'}),
      p = {...makeProject(), src: 'episode:' + ep.id},
      context = app.agents.saveContext({
        episode: ep.id,
        client: 'native',
        requestKey: 'context',
        project: contextProject(p),
      });
    m.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(packDocument(openDocument(p)))));
    app.providerJournal.setLimit('openai', 1000000);
    const original = app.provider.coordinator.queue({
      provider: 'openai',
      operation: 'assistant',
      requestKey: 'first',
      source: {episode: ep.id, revision: 0, clips: ['1']},
      input: {context: context.id, prompt: 'Keep it?'},
    });
    app.providerJournal.cancel(original.id);
    expect(
      (await answer('refreshProviderTask', [p.src, original.id, endpoint, 'fixture', 'refresh'], m.store, m.storage))
        .ok,
    ).toBe(true);
    expect((await answer('providerTask', [p.src, original.id, 0], m.store, m.storage)).canRequestAgain).toBe(true);
    expect((await answer('requestProviderAgain', [p.src, original.id, endpoint, ''], m.store, m.storage)).ok).toBe(
      false,
    );
    const retried = await answer('requestProviderAgain', [p.src, original.id, endpoint, ''], m.store, m.storage);
    expect(retried.ok).toBe(true);
    expect(retried.next).not.toBe(original.id);
    expect(app.providerJournal.list(ep.id).items).toHaveLength(2);
    expect(calls).toBe(0);
    expect((await answer('requestProviderAgain', [p.src, original.id, endpoint, ''], m.store, m.storage)).next).toBe(
      retried.next,
    );
    app.startBackground();
    await app.provider.worker.tick();
    expect(calls).toBe(1);
    expect(app.providerJournal.get(retried.next)?.status).toBe('completed');
    expect((await answer('project', [], m.store, m.storage)).revision).toBe(0);
    expect(app.providerJournal.get(original.id)?.status).toBe('cancelled');
    expect(app.providerJournal.get(original.id)?.charged).toBe(0);
    const another = app.provider.jobs.requestAgain(retried.next, crypto.randomUUID());
    expect(another.id).not.toBe(retried.next);
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('requesting a cancelled linked speech task again repairs the episode graph and defines its first actual performance', async () => {
  const dir = mkdtempSync(tmpdir() + '/speech-again-'),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  let calls = 0;
  const app = createService({
    dir,
    token: 'fixture',
    providerKeys: {xai: 'dummy-only'},
    providerTransport: async () => {
      calls++;
      return new Response(audio, {headers: {'content-type': 'audio/wav'}});
    },
  });
  try {
    app.providerJournal.setLimit('xai', 1000000);
    const show = app.production.saveShow({
        name: 'Show',
        cast: [{name: 'Maya', provider: 'xai', voiceId: 'eve', personality: ''}],
      }),
      ep = app.production.prepare({
        requestKey: 'provided',
        showId: show.id,
        title: 'Episode',
        script: 'Maya: Welcome.',
      });
    await app.production.generate(ep.id, 1);
    const original = app.production.episode(ep.id).lines[0].jobId;
    app.providerJournal.cancel(original);
    app.provider.jobs.sync(original);
    const attempt = crypto.randomUUID(),
      next = app.provider.jobs.requestAgain(original, attempt);
    expect(app.provider.jobs.requestAgain(original, attempt).id).toBe(next.id);
    expect(app.production.episode(ep.id).lines[0].jobId).toBe(next.id);
    app.startBackground();
    await app.provider.worker.tick();
    const ready = app.production.episode(ep.id);
    expect(ready.status).toBe('ready_for_review');
    expect(ready.lines[0].originalJobId).toBe(next.id);
    expect(app.production.takes.list(ep.id, '1', 0).takes.find(t => t.id === next.id)?.original).toBe(true);
    expect(calls).toBe(1);
    expect(app.store.used()).toBe(0);
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
