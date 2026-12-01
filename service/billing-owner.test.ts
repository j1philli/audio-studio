import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {answer} from '../studio/app';
import {makeProject} from '../studio/model';
import {contextProject} from '../studio/proposals';
import type {Storage, Store} from '../studio/app.contract.d.ts';
function memory() {
  const files = new Map<string, Uint8Array>(),
    secrets = new Map<string, string>();
  return {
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
test('owner can reconcile a retained task from global offline receipts without changing execution or the current episode', async () => {
  const dir = mkdtempSync(tmpdir() + '/billing-owner-'),
    m = memory();
  let calls = 0;
  const app = createService({
      dir,
      token: 'billing-test',
      providerKeys: {openai: 'dummy-only'},
      providerTransport: async () => {
        calls++;
        return Response.json({
          id: 'known-refusal',
          status: 'completed',
          usage: {input_tokens: 20, output_tokens: 3},
          output: [{type: 'message', content: [{type: 'refusal', refusal: 'Please clarify the desired edit.'}]}],
        });
      },
    }),
    server = Bun.serve({port: 0, fetch: app.fetch}),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'fixture', personality: ''}]}),
      ep = app.production.prepare({
        requestKey: 'script',
        showId: show.id,
        title: 'Unfinished episode',
        script: 'Maya: Welcome.',
      }),
      p = {...makeProject(), src: 'episode:' + ep.id},
      context = app.agents.saveContext({
        episode: ep.id,
        client: 'fixture',
        requestKey: 'base',
        project: contextProject(p),
      });
    app.providerJournal.setLimit('openai', 1000000);
    const task = app.provider.coordinator.queue({
      provider: 'openai',
      operation: 'assistant',
      requestKey: 'one',
      source: {episode: ep.id, revision: 0, clips: ['1']},
      input: {context: context.id, prompt: 'What should change?'},
    });
    app.startBackground();
    await app.provider.worker.tick();
    expect(app.providerJournal.get(task.id)?.status).toBe('completed');
    expect(JSON.parse(app.providerJournal.get(task.id)!.result!).classification).toBe('refused');
    expect(app.agents.proposals(ep.id).items).toHaveLength(0);
    expect((await answer('refreshProviderWork', [endpoint, 'billing-test', false], m.store, m.storage)).ok).toBe(true);
    const work = await answer('providerWork', [endpoint], m.store, m.storage);
    expect(work.items[0].id).toBe(task.id);
    expect(work.items[0].title).toBe('Unfinished episode');
    expect((await answer('project', [], m.store, m.storage)).src).toBe('assets/trial.wav');
    expect(
      (await answer('refreshProviderTask', [p.src, task.id, endpoint, '', 'refresh'], m.store, m.storage)).ok,
    ).toBe(true);
    expect((await answer('providerTask', [p.src, task.id, 0], m.store, m.storage)).canSettle).toBe(true);
    const settle = [p.src, task.id, endpoint, '', '0.000050', 'Provider billing request known-refusal'] as const;
    expect((await answer('settleProviderTask', [...settle], m.store, m.storage)).ok).toBe(true);
    expect(app.providerJournal.used('openai')).toBe(50);
    expect(app.providerJournal.totals('openai')).toEqual({charged: 50, reserved: 0});
    expect(app.providerJournal.get(task.id)?.status).toBe('completed');
    expect((await answer('settleProviderTask', [...settle], m.store, m.storage)).ok).toBe(true);
    expect(
      (await answer('settleProviderTask', [p.src, task.id, endpoint, '', '0.000020', settle[5]], m.store, m.storage))
        .ok,
    ).toBe(false);
    expect(calls).toBe(1);
    const agent = app.agentTokens.issue({label: 'Read only', scopes: ['read'], days: 1});
    const denied = await app.fetch(
      new Request(endpoint + '/v1/provider-tasks/' + task.id + '/settle', {
        method: 'POST',
        headers: {Authorization: 'Bearer ' + agent.token, 'Content-Type': 'application/json'},
        body: JSON.stringify({charged: 0, reference: 'Agent cannot reconcile'}),
      }),
    );
    expect(denied.status).toBe(403);
    const receipt = await answer('providerTask', [p.src, task.id, 0], m.store, m.storage);
    expect(receipt.canSettle).toBe(false);
    expect(receipt.billingReference).toContain('known-refusal');
    expect((await answer('project', [], m.store, m.storage)).src).toBe('assets/trial.wav');
    const unknown = app.providerJournal.queue({
      provider: 'openai',
      operation: 'assistant',
      requestKey: 'uncertain',
      source: {episode: ep.id, revision: 0, clips: ['1']},
      input: {},
      reservation: 100,
    });
    app.providerJournal.claim(unknown.id);
    app.providerJournal.receipt(unknown.id, {requestId: 'uncertain-provider'});
    app.providerJournal.uncertain(unknown.id, 'Receipt retained, output not confirmed');
    app.providerJournal.settleOwner(unknown.id, 0, 'Provider confirmed no charge');
    expect(app.providerJournal.get(unknown.id)?.status).toBe('needs_review');
    expect(() => app.provider.jobs.requestAgain(unknown.id, crypto.randomUUID())).toThrow('Uncertain');
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
