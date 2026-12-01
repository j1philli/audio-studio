import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {makeProject} from '../studio/model';
import {contextProject, projectIdentity} from '../studio/proposals';
import {providerBudget} from '../studio/provider-budget';
test('provider API uses owner-configured limits and its fenced background worker produces pending proposals without a native app', async () => {
  const dir = mkdtempSync(tmpdir() + '/provider-api-');
  let calls = 0;
  const app = createService({
    dir,
    token: 'owner-api-test',
    providerTransport: async (_url, init) => {
      calls++;
      expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer dummy-only');
      return Response.json({
        id: 'resp-background',
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: JSON.stringify({
                  label: 'Quieter intro',
                  message: 'Lower the level without regenerating.',
                  operations: [{kind: 'gain', clip: '1', gain: 0.5}],
                }),
              },
            ],
          },
        ],
      });
    },
  });
  async function request(path: string, body?: unknown) {
    return app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer owner-api-test', 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
  }
  try {
    const show = app.production.saveShow({
        name: 'Signal & Sound',
        cast: [{name: 'Maya', voiceId: 'test', personality: 'Warm'}],
      }),
      episode = app.production.prepare({
        requestKey: 'script',
        showId: show.id,
        title: 'Episode',
        script: 'Maya: Welcome.',
      }),
      p = {...makeProject(), src: 'episode:' + episode.id};
    const context = app.agents.saveContext({
        episode: episode.id,
        client: 'native',
        requestKey: 'base',
        project: contextProject(p),
      }),
      intent = {
        context: context.id,
        provider: 'openai',
        operation: 'assistant',
        requestKey: 'one-response',
        input: {prompt: 'Reduce volume.'},
      };
    expect((await request('/v1/provider-tasks', intent)).status).toBe(400);
    expect(calls).toBe(0);
    app.providerConfig.update({
      expectedRevision: 0,
      provider: 'openai',
      key: {action: 'replace', value: 'dummy-only'},
      cap: 1000000,
    });
    const queued = await (await request('/v1/provider-tasks', intent)).json();
    expect(queued.status).toBe('queued');
    expect(calls).toBe(0);
    app.startBackground();
    await app.provider.worker.tick();
    const result = await (await request('/v1/provider-tasks/' + queued.id)).json();
    expect(result.status).toBe('completed');
    expect(result.result.proposalId).toBeTruthy();
    expect(app.agents.proposal(result.result.proposalId).status).toBe('pending');
    expect(calls).toBe(1);
    expect(p.segments[0].gain).toBe(1);
    expect((await (await request('/v1/provider-tasks', intent)).json()).id).toBe(queued.id);
    await app.provider.worker.tick();
    expect(calls).toBe(1);
    expect((await request('/v1/provider-tasks/' + queued.id + '/cancel', {})).status).toBe(400);
    const page = await (await request('/v1/episodes/' + episode.id + '/provider-tasks')).json();
    expect(page.items[0].result.proposalId).toBe(result.result.proposalId);
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('exact decimal limits and device-local show aliases do not corrupt shared audio identities', () => {
  expect(providerBudget('0')).toBe(0);
  expect(providerBudget('1.000001')).toBe(1000001);
  expect(() => providerBudget('1e3')).toThrow();
  expect(() => providerBudget('0.0000001')).toThrow();
  expect(() => providerBudget('1000.000001')).toThrow();
  const p = makeProject();
  expect(projectIdentity({...p, showId: 'device-b-alias'})).toBe(projectIdentity(p));
  expect(projectIdentity({...p, src: 'different-episode'})).not.toBe(projectIdentity(p));
});
