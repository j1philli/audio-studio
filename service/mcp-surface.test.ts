/** MCP surface v-next (MCP-3, SEC-6): canonical ids with aliases, cursors, output schemas, legacy-tool visibility. */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import Ajv from 'ajv';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {Client as LegacyClient} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport as LegacyTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createService} from './server';
import {contextProject} from './agents';
import {makeProject} from '../studio/model';

const owner = 'surface-owner-test',
  offline = async () => {
    throw new Error('Network is disabled in this test.');
  };
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        properties: {text: {type: 'string'}},
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'search_voices',
      inputSchema: {type: 'object', properties: {query: {type: 'string'}}, additionalProperties: false},
    },
  ],
  call: offline,
  begin: offline,
  finish: offline,
};
function service(providerKeys: {fishApi?: string} = {}) {
  const dir = mkdtempSync(tmpdir() + '/studio-surface-'),
    app = createService({
      dir,
      token: owner,
      fish: fish as any,
      providerKeys,
      fishApiHttp: offline,
      providerTransport: offline,
      musicTransport: async () => Response.json({page: 1, page_count: 0, result_count: 0, results: []}),
      musicDownload: offline,
      voiceUpload: offline,
    });
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const show = (name: string) =>
    app.production.saveShow({
      name,
      cast: [
        {name: 'Maya', voiceId: 'maya', personality: 'Warm'},
        {name: 'Eli', voiceId: 'eli', personality: 'Curious'},
      ],
    });
  const shows = [show('One'), show('Two'), show('Three')];
  const episodes = ['first', 'second'].map(key =>
    app.production.prepare({
      requestKey: key,
      showId: shows[0].id,
      title: 'Episode ' + key,
      script: 'Maya: Welcome.\nEli: Hello.',
    }),
  );
  return {
    app,
    shows,
    episodes,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
const ownerCall = (app: ReturnType<typeof createService>, name: string, args: Record<string, unknown>) =>
  app.registry.call(name, args, {owner: true, principal: null, requestId: 'surface'}) as Promise<any>;

test('every read tool result, success or error, matches its advertised outputSchema', async () => {
  const {app, shows, episodes, close} = service();
  try {
    const tools = app.registry.list(true, null),
      ajv = new Ajv({strict: false});
    const validators = new Map(tools.filter(t => t.outputSchema).map(t => [t.name, ajv.compile(t.outputSchema!)]));
    for (const tool of tools)
      if (
        tool.annotations?.readOnlyHint &&
        !['search_fish_voices', 'fish_voice_schema', 'fish_generation_schema', 'trial_status'].includes(tool.name)
      )
        expect(validators.has(tool.name)).toBe(true);
    const episode = episodes[0].id;
    const context = app.agents.saveContext({
      episode,
      client: 'surface-fixture',
      requestKey: 'c1',
      project: contextProject({...makeProject(), src: 'episode:' + episode}),
    });
    const proposal = await ownerCall(app, 'create_edit_proposal', {
      contextId: context.id,
      requestKey: 'p1',
      label: 'Quieter',
      explanation: 'Lower the welcome.',
      operations: [{kind: 'gain', clip: '1', gain: 0.5}],
    });
    expect(proposal.isError).toBeUndefined();
    const calls: [string, Record<string, unknown>, boolean][] = [
      ['get_provider_capabilities', {provider: 'openai'}, true],
      ['get_provider_capabilities', {provider: 'fish'}, true],
      ['get_fish_voice_capabilities', {}, true],
      ['list_fish_voice_operations', {}, true],
      ['get_fish_voice_operation', {taskId: crypto.randomUUID()}, false],
      ['get_recording_transcription', {taskId: crypto.randomUUID()}, false],
      ['list_provider_tasks', {episodeId: episode}, true],
      ['get_provider_task', {taskId: crypto.randomUUID()}, false],
      ['list_episode_contexts', {episodeId: episode}, true],
      ['get_episode_context', {contextId: context.id}, true],
      ['list_edit_proposals', {episodeId: episode}, true],
      ['get_edit_proposal', {proposalId: proposal.structuredContent.id}, true],
      ['get_agent_activity', {episodeId: episode}, true],
      ['list_line_takes', {episodeId: episode, lineId: episodes[0].lines[0].id}, true],
      ['list_shows', {}, true],
      ['list_episodes', {}, true],
      ['get_episode', {episodeId: episode}, true],
      ['list_sync_versions', {episodeId: episode}, true],
      ['get_sync_version', {version: 'a'.repeat(64)}, false],
      ['get_sync_review_note', {version: 'a'.repeat(64), entity: 'n'}, false],
      ['create_episode_context', {episodeId: episode}, false],
      ['get_show_pronunciations', {showId: shows[0].id}, true],
      ['find_music_sources', {query: 'ambient'}, true],
      ['get_music_import', {requestKey: 'never-sent'}, false],
    ];
    for (const [name, args, ok] of calls) {
      const result = await ownerCall(app, name, args),
        validate = validators.get(name)!;
      expect([name, result.isError === true]).toEqual([name, !ok]);
      expect([name, validate(result.structuredContent), validate.errors]).toEqual([name, true, null]);
      if (ok)
        expect(JSON.parse(result.content[0].text)).toEqual(
          name === 'list_shows' || name === 'list_episodes' ? result.structuredContent.items : result.structuredContent,
        );
    }
    expect((await ownerCall(app, 'get_music_import', {requestKey: 'never-sent'})).structuredContent.code).toBe(
      'not_found',
    );
    expect((await ownerCall(app, 'create_episode_context', {episodeId: episode})).structuredContent.code).toBe(
      'not_ready',
    );
  } finally {
    await close();
  }
});

test('MCP credit results distinguish no limit from zero and respect a show limit on the Fish API path', async () => {
  const {app, shows, episodes, close} = service({fishApi: 'test-only'}),
    server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new LegacyClient({name: 'credit-schema', version: '1'}),
    agent = app.agentTokens.issue({label: 'Credit test', scopes: ['read', 'generate'], days: 1}),
    showId = shows[0].id,
    episodeId = episodes[0].id;
  try {
    await client.connect(
      new LegacyTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + agent.token}},
      }),
    );
    // The SDK checks subsequent structured results against the advertised schemas.
    await client.listTools();
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({name, arguments: args})).structuredContent;
    app.providerConfig.update({
      expectedRevision: 0,
      provider: 'fish',
      key: {action: 'keep'},
      fishProvider: 'api',
      cap: 0,
    });
    expect(await call('get_episode', {episodeId})).toMatchObject({creditLimit: 0, remaining: 0});
    const generate = () => call('generate_episode', {episodeId, revision: 1});
    expect(await generate()).toMatchObject({code: 'insufficient_credits'});
    app.providerConfig.update({expectedRevision: 1, provider: 'fish', key: {action: 'keep'}, cap: 'unlimited'});
    expect(await call('get_fish_credits', {showId})).toMatchObject({
      limit: null,
      available: null,
      show: {limit: null, remaining: null},
    });
    expect(await call('get_episode', {episodeId})).toMatchObject({
      creditLimit: null,
      remaining: null,
      estimateBasis: {source: 'api_bytes'},
    });
    expect(await call('list_line_takes', {episodeId, lineId: episodes[0].lines[0].id})).toMatchObject({
      creditLimit: null,
      remaining: null,
    });
    expect(await call('quote_episode', {episodeId})).toMatchObject({
      creditLimit: null,
      available: null,
      fits: true,
      shortBy: 0,
    });
    app.store.setShowFishLimit(showId, 0);
    expect(await call('get_fish_credits', {showId})).toMatchObject({
      limit: null,
      available: null,
      show: {limit: 0, remaining: 0},
    });
    expect(await call('quote_episode', {episodeId})).toMatchObject({creditLimit: null, available: 0, fits: false});
    expect(await generate()).toMatchObject({code: 'insufficient_credits'});
    app.store.setShowFishLimit(showId, null);
    expect(await generate()).toMatchObject({status: 'generating', creditLimit: null, remaining: null});
    expect(app.store.used()).toBeGreaterThan(0);
  } finally {
    await client.close();
    server.stop(true);
    await close();
  }
});

test('cursor pagination walks every list, refuses foreign cursors and keeps the deprecated offsets working', async () => {
  const {app, shows, episodes, close} = service();
  try {
    const first = await ownerCall(app, 'list_shows', {limit: 2});
    expect(first.structuredContent.items.map((s: any) => s.name)).toEqual(['Three', 'Two']);
    expect(JSON.parse(first.content[0].text).map((s: any) => s.id)).toEqual([shows[2].id, shows[1].id]);
    expect(JSON.parse(first.content[1].text).nextCursor).toBe(first.structuredContent.nextCursor);
    const second = await ownerCall(app, 'list_shows', {limit: 2, cursor: first.structuredContent.nextCursor});
    expect(second.structuredContent).toEqual({items: [expect.objectContaining({id: shows[0].id})], nextCursor: null});
    expect(second.content).toHaveLength(1);
    const episodePage = await ownerCall(app, 'list_episodes', {limit: 1}),
      episodeNext = await ownerCall(app, 'list_episodes', {limit: 1, cursor: episodePage.structuredContent.nextCursor});
    expect(
      [...episodePage.structuredContent.items, ...episodeNext.structuredContent.items].map((e: any) => e.id),
    ).toEqual([episodes[1].id, episodes[0].id]);
    expect(episodeNext.structuredContent.nextCursor).toBeNull();
    const foreign = await ownerCall(app, 'list_episodes', {cursor: first.structuredContent.nextCursor});
    expect(foreign.isError).toBe(true);
    expect(foreign.structuredContent.code).toBe('invalid_cursor');
    expect(foreign.structuredContent.error).toContain('omit cursor');
    const episode = episodes[0].id;
    for (const n of [1, 2, 3])
      app.agents.saveContext({
        episode,
        client: 'surface-fixture',
        requestKey: 'c' + n,
        project: contextProject({...makeProject(), src: 'episode:' + episode, revision: n}),
      });
    const activity = await ownerCall(app, 'get_agent_activity', {episodeId: episode, limit: 2});
    expect(activity.structuredContent.events).toHaveLength(2);
    expect(activity.structuredContent.hasMore).toBe(true);
    const rest = await ownerCall(app, 'get_agent_activity', {
      episodeId: episode,
      limit: 2,
      cursor: activity.structuredContent.nextCursor,
    });
    expect(rest.structuredContent.events).toHaveLength(1);
    expect(rest.structuredContent.nextCursor).toBeNull();
    app.agents.saveContext({
      episode,
      client: 'surface-fixture',
      requestKey: 'c4',
      project: contextProject({...makeProject(), src: 'episode:' + episode, revision: 4}),
    });
    const polled = await ownerCall(app, 'get_agent_activity', {
      episodeId: episode,
      cursor: rest.structuredContent.pollCursor,
    });
    expect(polled.structuredContent.events.map((e: any) => e.kind)).toEqual(['context_saved']);
    const legacy = await ownerCall(app, 'get_agent_activity', {
      episodeId: episode,
      after: activity.structuredContent.next,
      limit: 2,
    });
    expect(legacy.structuredContent.events.map((e: any) => e.sequence)).toEqual(
      rest.structuredContent.events
        .map((e: any) => e.sequence)
        .concat(polled.structuredContent.events.map((e: any) => e.sequence)),
    );
    const both = await ownerCall(app, 'list_provider_tasks', {
      episodeId: episode,
      before: 5,
      cursor: activity.structuredContent.nextCursor,
    });
    expect(both.isError).toBe(true);
    expect(both.structuredContent.code).toBe('conflicting_arguments');
    expect(
      (await ownerCall(app, 'list_episode_contexts', {episodeId: episode, before: Number.MAX_SAFE_INTEGER}))
        .structuredContent.items,
    ).toHaveLength(4);
  } finally {
    await close();
  }
});

test('canonical ids are advertised, deprecated aliases still work, and both together are refused', async () => {
  const {app, shows, episodes, close} = service();
  try {
    const tools = new Map(app.registry.list(true, null).map(t => [t.name, t]));
    expect(Object.keys(tools.get('list_sync_versions')!.inputSchema.properties!)).toEqual(['episodeId', 'cursor']);
    expect(tools.get('list_sync_versions')!.description).toContain('`episode` → use `episodeId`');
    const episode = episodes[0].id,
      canonical = await ownerCall(app, 'list_sync_versions', {episodeId: episode}),
      aliased = await ownerCall(app, 'list_sync_versions', {episode});
    expect(aliased.structuredContent).toEqual(canonical.structuredContent);
    expect(canonical.structuredContent.head).toBeNull();
    const conflict = await ownerCall(app, 'list_sync_versions', {episode, episodeId: episode});
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent.code).toBe('conflicting_arguments');
    expect((await ownerCall(app, 'get_show_pronunciations', {show: shows[0].id})).structuredContent.show).toBe(
      shows[0].id,
    );
    const renamed = await ownerCall(app, 'save_show', {
      id: shows[1].id,
      expectedRevision: shows[1].revision,
      name: 'Two renamed',
      cast: shows[1].cast,
    });
    expect(renamed.structuredContent.id).toBe(shows[1].id);
    expect(app.production.show(shows[1].id).name).toBe('Two renamed');
    const missing = await ownerCall(app, 'get_recording_transcription', {id: crypto.randomUUID()});
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent.code).not.toBe('invalid');
  } finally {
    await close();
  }
});

test('legacy trial tools stay with the owner, explicit context creation is the only declared write, and both SDK clients accept typed errors', async () => {
  const {app, episodes, close} = service(),
    server = Bun.serve({port: 0, fetch: app.fetch});
  const agent = app.agentTokens.issue({label: 'Surface agent', scopes: ['read', 'propose', 'generate'], days: 1});
  const modern = new Client({name: 'surface-modern', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}}),
    legacy = new LegacyClient({name: 'surface-legacy', version: '1'});
  try {
    await modern.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + agent.token}},
      }),
    );
    await legacy.connect(
      new LegacyTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + agent.token}},
      }),
    );
    for (const client of [modern, legacy] as any[]) {
      const tools = (await client.listTools()).tools as {name: string; annotations?: {readOnlyHint?: boolean}}[],
        names = tools.map(t => t.name);
      for (const name of ['trial_status', 'generate_trial', 'fish_generation_schema', 'fish_voice_schema'])
        expect(names).not.toContain(name);
      expect(tools.find(t => t.name === 'create_episode_context')!.annotations?.readOnlyHint).toBe(false);
      const missing = await client.callTool({name: 'get_provider_task', arguments: {taskId: crypto.randomUUID()}});
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent.code).toBe('not_found');
      const page = await client.callTool({name: 'list_shows', arguments: {limit: 1}});
      expect(page.isError).not.toBe(true);
      expect(typeof page.structuredContent.nextCursor).toBe('string');
      const refused = await client.callTool({name: 'trial_status', arguments: {}});
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent.code).toBe('forbidden');
    }
    const caps = (await modern.callTool({name: 'get_provider_capabilities', arguments: {provider: 'fish'}})) as any;
    expect(caps.structuredContent.operations.find((o: any) => o.name === 'text_to_speech').editorTool).toBe(
      'generate_episode',
    );
    const notReady = (await modern.callTool({
      name: 'create_episode_context',
      arguments: {episodeId: episodes[0].id},
    })) as any;
    expect(notReady.isError).toBe(true);
    expect(notReady.structuredContent.code).toBe('not_ready');
    expect(notReady.structuredContent.error).toContain('generate_episode');
  } finally {
    await modern.close();
    await legacy.close();
    server.stop(true);
    await close();
  }
});
