import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {answer} from '../studio/app';
import {makeProject, openDocument, currentProject} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import type {Storage, Store} from '../studio/app.contract.d.ts';
import {createService} from './server';
import {storedDocument} from './testing/stored-reviews';
function memory() {
  const files = new Map<string, Uint8Array>(),
    secrets = new Map<string, string>();
  return {
    files,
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
test('native data controller shares context, accepts offline first, and reconciles a lost reply without reverting later work', async () => {
  const dir = mkdtempSync(tmpdir() + '/native-agent-'),
    app = createService({dir, token: 'controller-test'}),
    m = memory();
  let lost = false,
    decisions = 0;
  const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const response = await app.fetch(req);
        if (req.url.endsWith('/decision') && response.ok) {
          decisions++;
          if (!lost) {
            lost = true;
            return Response.json({error: 'Lost reply'}, {status: 503});
          }
        }
        return response;
      },
    }),
    endpoint = server.url.toString().replace(/\/$/, '');
  try {
    const show = app.production.saveShow({
      name: 'Signal & Sound',
      cast: [{name: 'Maya', voiceId: 'sample', personality: 'Warm'}],
    });
    const ep = app.production.prepare({
      requestKey: 'provided',
      showId: show.id,
      title: 'Provided script',
      script: 'Maya: Welcome.',
    });
    const p = {...makeProject(), src: 'episode:' + ep.id};
    m.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(packDocument(openDocument(p)))));
    expect(
      (
        await answer(
          'syncAgentInbox',
          [p.src, endpoint, 'controller-test', 'native-controller-client', false],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    const context = app.agents.contexts(ep.id).items[0];
    expect(app.agents.context(context.id).client).toBe('native-controller-client');
    const proposal = app.agents.propose({
      context: context.id,
      requestKey: 'quieter',
      label: 'Quieter welcome',
      explanation: 'Keep the delivery.',
      operations: [{kind: 'gain', clip: '1', gain: 0.4}],
    });
    await answer(
      'syncAgentInbox',
      [p.src, endpoint, '', 'later-stamp-must-not-change-client', false],
      m.store,
      m.storage,
    );
    let inbox = await answer('agentInbox', [p.src], m.store, m.storage);
    expect(inbox.items[0].status).toBe('pending');
    const result = await answer(
      'decideAgentProposal',
      [p.src, proposal.id, 'accepted', endpoint, ''],
      m.store,
      m.storage,
    );
    expect(result.ok).toBe(true);
    expect(result.error).toContain('acknowledgement is pending');
    inbox = await answer('agentInbox', [p.src], m.store, m.storage);
    expect(inbox.items[0].ackPending).toBe(true);
    expect(inbox.items[0].status).toBe('accepted');
    await answer('setGain', [p.src, '2', 0.6], m.store, m.storage);
    let doc = await storedDocument(m.storage);
    expect(doc.states).toHaveLength(3);
    expect(
      (await answer('decideAgentProposal', [p.src, proposal.id, 'accepted', endpoint, ''], m.store, m.storage)).error,
    ).toBe('');
    doc = await storedDocument(m.storage);
    expect(doc.states).toHaveLength(3);
    expect(currentProject(doc).segments[1].gain).toBe(0.6);
    expect(decisions).toBe(2);
    expect((await answer('agentInbox', [p.src], m.store, m.storage)).items[0].ackPending).toBe(false);
    expect(app.agents.proposal(proposal.id).status).toBe('accepted');
    expect(app.store.used()).toBe(0);
    const wrong = await answer(
      'decideAgentProposal',
      ['other-episode', proposal.id, 'accepted', endpoint, ''],
      m.store,
      m.storage,
    );
    expect(wrong.ok).toBe(false);
    expect(wrong.error).toContain('another episode');
  } finally {
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('archive validation rejects a null proposal receipt instead of treating it as absent', () => {
  const packed = packDocument(openDocument()) as any;
  packed.states[0].agentProposal = null;
  expect(() => unpackDocument(packed)).toThrow();
});
