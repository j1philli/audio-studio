import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createService} from './server';
import {contextProject} from './agents';
import {makeProject, openDocument, currentProject} from '../studio/model';
import {acceptProposal, projectIdentity} from '../studio/proposals';
test('external MCP proposals and an exact native-controller acknowledgement share one retained activity trail', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-agent-api-'),
    token = 'agent-api-test-only',
    app = createService({dir, token});
  const show = app.production.saveShow({
    name: 'Signal & Sound',
    cast: [
      {name: 'Maya', voiceId: 'maya', personality: 'Warm'},
      {name: 'Eli', voiceId: 'eli', personality: 'Curious'},
    ],
  });
  const episode = app.production.prepare({
    requestKey: 'provided-script',
    showId: show.id,
    title: 'Maya and Eli',
    script: 'Maya: Welcome.\nEli: Hello.',
  });
  const p = {...makeProject(), src: 'episode:' + episode.id};
  const server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'proposal-agent-test', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  async function post(path: string, value: unknown) {
    const response = await fetch(new URL(path, server.url), {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
      body: JSON.stringify(value),
    });
    expect(response.ok).toBe(true);
    return response.json();
  }
  const tool = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({name, arguments: args});
    return result.structuredContent as any;
  };
  try {
    const context = await post('/v1/agent/contexts', {
      episode: episode.id,
      client: 'native-fixture',
      requestKey: 'context-1',
      project: contextProject(p),
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + token}},
      }),
    );
    expect((await tool('list_episode_contexts', {episodeId: episode.id})).items[0].id).toBe(context.id);
    const intent = {
      contextId: context.id,
      requestKey: 'quieter-1',
      label: 'Quieter welcome',
      explanation: 'Keep the delivery, reduce the level.',
      operations: [{kind: 'gain', clip: '1', gain: 0.5}],
    };
    const first = await tool('create_edit_proposal', intent),
      replay = await tool('create_edit_proposal', intent);
    expect(first.id).toBe(replay.id);
    expect(first.status).toBe('pending');
    expect(p.segments[0].gain).toBe(1);
    const accepted = acceptProposal(openDocument(p), first.proposal),
      state = currentProject(accepted.document);
    await post('/v1/agent/proposals/' + first.id + '/decision', {
      requestKey: 'ack-1',
      choice: 'accepted',
      revision: state.revision,
      result: projectIdentity(state),
    });
    const received = await tool('get_edit_proposal', {proposalId: first.id});
    expect(received.status).toBe('accepted');
    expect(received.acceptedContext).toBeTruthy();
    expect((await tool('get_episode_context', {contextId: received.acceptedContext})).identity).toBe(
      projectIdentity(state),
    );
    const activity = await tool('get_agent_activity', {episodeId: episode.id});
    expect(activity.events.map((e: any) => e.kind)).toEqual([
      'context_saved',
      'proposal_created',
      'proposal_accepted',
      'context_saved',
    ]);
    expect(app.store.list()).toEqual([]);
    expect(app.store.used()).toBe(0);
  } finally {
    await client.close();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('scoped agents cannot raise budgets, manage keys or submit paid work without the granted scope', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-agent-scopes-'),
    app = createService({dir, token: 'scope-owner-test'}),
    issued = app.agentTokens.issue({label: 'Review helper', scopes: ['read', 'propose'], days: 1});
  const server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'limited-agent-test', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  try {
    const response = await fetch(new URL('/v1/providers/settings', server.url), {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + issued.token, 'Content-Type': 'application/json'},
      body: JSON.stringify({expectedRevision: 0, provider: 'openai', key: {action: 'keep'}, cap: 1000000}),
    });
    expect(response.status).toBe(403);
    expect(app.providerJournal.limit('openai')).toBe(0);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + issued.token}},
      }),
    );
    const listed = (await client.listTools()).tools.map(t => t.name);
    for (const legacy of ['trial_status', 'generate_trial', 'fish_generation_schema', 'fish_voice_schema'])
      expect(listed).not.toContain(legacy);
    const hidden = (await client.callTool({name: 'trial_status', arguments: {}})) as any;
    expect(hidden.isError).toBe(true);
    expect(hidden.structuredContent.code).toBe('forbidden');
    expect(hidden.structuredContent.error).toContain('Only the owner');
    const refused = (await client.callTool({
      name: 'generate_trial',
      arguments: {requestKey: 'not-authorized', args: {text: 'Do not generate.'}},
    })) as any;
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.code).toBe('forbidden');
    expect(app.store.list()).toEqual([]);
    app.agentTokens.revoke(issued.connection.id);
    expect(
      (
        await fetch(new URL('/mcp', server.url), {
          method: 'POST',
          headers: {Authorization: 'Bearer ' + issued.token, 'Content-Type': 'application/json'},
          body: '{}',
        })
      ).status,
    ).toBe(401);
  } finally {
    await client.close();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
