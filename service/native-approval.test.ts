import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {processMedia} from './media';
import {answer} from '../studio/app';
import {makeProject, openDocument} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import type {Storage, Store, NativeModule} from '../studio/app.contract.d.ts';
import {wroteBehind} from './testing/external-write';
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
test('native automatic acceptance parks the audio owner, retains the exact policy grant, and never reapplies after Undo', async () => {
  const dir = mkdtempSync(tmpdir() + '/native-approval-'),
    app = createService({dir, token: 'native-auto-test'}),
    m = memory(),
    server = Bun.serve({port: 0, fetch: app.fetch}),
    endpoint = server.url.toString().replace(/\/$/, '');
  let pauses = 0;
  try {
    const show = app.production.saveShow({
        name: 'Signal & Sound',
        cast: [{name: 'Maya', voiceId: 'test', personality: 'Warm'}],
      }),
      ep = app.production.prepare({
        requestKey: 'script',
        showId: show.id,
        title: 'Automatic levels',
        script: 'Maya: Welcome.',
      }),
      job = app.store.enqueue({text: 'Synthetic recording.'}, 'local-audio', 10000),
      metadata = await processMedia('studio/assets/trial.wav', dir + '/' + job.id + '.wav', 'tools/audio_metadata.py');
    app.store.update(job.id, 'succeeded', {result: {project: metadata}});
    const initial = makeProject(),
      p = {
        ...initial,
        src: 'episode:' + ep.id,
        assets: initial.assets.map(a => ({...a, src: 'app:/data/' + job.id + '.wav', duration: metadata.duration})),
      };
    m.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(packDocument(openDocument(p)))));
    wroteBehind(m.storage, 'app:/data/project.json');
    m.files.set('app:/data/' + job.id + '.wav', readFileSync(dir + '/' + job.id + '.wav'));
    const rules = app.approval.policy(ep.id);
    app.approval.update(ep.id, {expectedRevision: 0, policy: {...rules.policy, enabled: true}});
    await answer('syncAgentInbox', [p.src, endpoint, 'native-auto-test', 'native-client', false], m.store, m.storage);
    const context = app.agents.contexts(ep.id).items[0];
    const proposal = app.agents.propose({
      context: context.id,
      requestKey: 'levels',
      label: 'Small level adjustment',
      explanation: 'Keep all words.',
      operations: [{kind: 'gain', clip: '1', gain: 0.75}],
    });
    await answer('syncAgentInbox', [p.src, endpoint, '', 'native-client', false], m.store, m.storage);
    expect((await answer('agentInbox', [p.src], m.store, m.storage)).items[0].eligible).toBe(true);
    const native = {
      available: true,
      later: async (command: any) => {
        pauses++;
        expect(command.command).toBe('pause');
        expect(command.source).toBe(p.src);
        return {ok: true, source: p.src, playing: false, at: 2.25};
      },
    } as unknown as NativeModule;
    const sibling = app.production.prepare({
      requestKey: 'sibling',
      showId: show.id,
      title: 'Same show, another episode',
      script: 'Maya: A sibling episode.',
    });
    expect((await answer('approvalPolicy', ['episode:' + sibling.id, endpoint], m.store, m.storage)).enabled).toBe(
      true,
    );
    expect(
      (
        await answer(
          'saveApprovalPolicy',
          ['episode:' + sibling.id, endpoint, '', 1, false, '100', '3', '6', false],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    const blocked = await answer(
      'applyAutomaticProposal',
      [p.src, proposal.id, endpoint, '', 6],
      m.store,
      m.storage,
      native,
    );
    expect(blocked.ok).toBe(false);
    expect(pauses).toBe(0);
    expect((await answer('project', [], m.store, m.storage)).revision).toBe(0);
    expect(
      (
        await answer(
          'saveApprovalPolicy',
          ['episode:' + sibling.id, endpoint, '', 2, true, '100', '3', '6', false],
          m.store,
          m.storage,
        )
      ).ok,
    ).toBe(true);
    expect((await answer('syncAgentInbox', [p.src, endpoint, '', 'native-client', false], m.store, m.storage)).ok).toBe(
      true,
    );
    const transport = globalThis.fetch;
    let applied: {ok: boolean; parked: boolean; at: number};
    globalThis.fetch = Object.assign(
      async () => {
        throw new Error('Offline after authorization');
      },
      {preconnect: transport.preconnect},
    );
    try {
      applied = await answer(
        'applyAutomaticProposal',
        [p.src, proposal.id, endpoint, '', 7],
        m.store,
        m.storage,
        native,
      );
    } finally {
      globalThis.fetch = transport;
    }
    expect(applied.ok).toBe(true);
    expect(applied.parked).toBe(true);
    expect(applied.at).toBe(2.25);
    expect(pauses).toBe(1);
    const archived = await storedDocument(m.storage);
    expect(archived.states[1].label).toContain('Auto-approved');
    expect(archived.states[1].agentProposal?.autoApproval?.grantId).toBeTruthy();
    expect(app.agents.proposal(proposal.id).status).toBe('authorized'); // Local publication finishes before the separate acknowledgement.
    const retained = m.files.get('app:/data/project.json')!;
    m.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(packDocument(openDocument()))));
    wroteBehind(m.storage, 'app:/data/project.json');
    expect((await answer('acknowledgeAgentProposal', [p.src, proposal.id, endpoint, ''], m.store, m.storage)).ok).toBe(
      true,
    );
    expect((await answer('project', [], m.store, m.storage)).src).toBe('assets/trial.wav');
    m.files.set('app:/data/project.json', retained);
    wroteBehind(m.storage, 'app:/data/project.json');
    expect(app.agents.proposal(proposal.id).decision.autoApproval.grantId).toBe(
      archived.states[1].agentProposal!.autoApproval!.grantId,
    );
    await answer('historyStep', [p.src, 'undo'], m.store, m.storage);
    expect((await answer('project', [], m.store, m.storage)).revision).toBe(0);
    expect((await answer('agentInbox', [p.src], m.store, m.storage)).items[0].eligible).toBe(false);
    const repeated = await answer(
      'applyAutomaticProposal',
      [p.src, proposal.id, endpoint, '', 8],
      m.store,
      m.storage,
      native,
    );
    expect(repeated.ok).toBe(false);
    expect(pauses).toBe(1);
    expect((await answer('workspace', [false], m.store, m.storage)).clips[0].gain).toBe(1);
  } finally {
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
