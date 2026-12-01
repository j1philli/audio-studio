import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createService} from './server';
test('a current external MCP client uses stateless discovery and the same durable app tools', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-modern-mcp-'),
    app = createService({dir, token: 'modern-test-only'}),
    seen: {method: string; version?: string; name: string | null}[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === 'POST') {
        const body = await req.clone().json();
        seen.push({
          method: body.method,
          version: body.params?._meta?.['io.modelcontextprotocol/protocolVersion'],
          name: req.headers.get('Mcp-Name'),
        });
      }
      return app.fetch(req);
    },
  });
  const client = new Client(
    {name: 'modern-audio-agent-test', version: '1'},
    {versionNegotiation: {mode: {pin: '2026-07-28'}}},
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer modern-test-only'}},
      }),
    );
    const tools = await client.listTools();
    expect(tools.tools.some(t => t.name === 'prepare_episode')).toBe(true);
    expect(tools.tools.map(t => t.name)).toEqual(
      tools.tools
        .map(t => t.name)
        .slice()
        .sort((a, b) => a.localeCompare(b)),
    );
    const result = await client.callTool({name: 'trial_status', arguments: {}});
    expect(result.structuredContent).toEqual({budget: 10000, jobs: []});
    expect(seen.some(r => r.method === 'server/discover')).toBe(true);
    expect(seen.some(r => r.method === 'tools/list' && r.version === '2026-07-28')).toBe(true);
    expect(seen.some(r => r.method === 'tools/call' && r.name === 'trial_status')).toBe(true);
    expect(app.store.list().length).toBe(0);
  } finally {
    await client.close();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('a hostile Host or browser Origin cannot dispatch authenticated MCP work', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-mcp-origin-'),
    app = createService({dir, token: 'host-test-only', origin: 'https://audio.example.invalid'});
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  try {
    const headers = {
      Authorization: 'Bearer host-test-only',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Mcp-Method': 'tools/list',
      'MCP-Protocol-Version': '2026-07-28',
    };
    expect(
      (
        await app.fetch(
          new Request('https://audio.example.invalid/mcp', {
            method: 'POST',
            headers: {...headers, Host: 'foreign.invalid'},
            body,
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.fetch(
          new Request('https://audio.example.invalid/mcp', {
            method: 'POST',
            headers: {...headers, Host: 'audio.example.invalid', Origin: 'https://foreign.invalid'},
            body,
          }),
        )
      ).status,
    ).toBe(403);
    expect(app.store.list().length).toBe(0);
  } finally {
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('external agents can submit the retake options advertised by MCP without changing the recurring cast', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-mcp-options-'),
    app = createService({
      dir,
      token: 'options-only',
      fish: {
        tools: async () => [
          {
            name: 'text_to_speech',
            inputSchema: {
              type: 'object',
              properties: {
                text: {type: 'string'},
                voice_id: {type: 'string'},
                temperature: {type: 'number', minimum: 0, maximum: 1},
              },
              required: ['text', 'voice_id'],
              additionalProperties: false,
            },
          },
        ],
      } as any,
    }),
    server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'retake-options', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  try {
    const show = app.production.saveShow({
        name: 'MCP cast',
        cast: [{name: 'Maya', voiceId: 'voice-maya', personality: ''}],
      }),
      ep = app.production.prepare({requestKey: 'options', showId: show.id, title: 'Options', script: 'Maya: Hello.'});
    await app.production.generate(ep.id, 1);
    const original = app.production.episode(ep.id).lines[0].jobId!;
    app.store.db.query("UPDATE jobs SET status='failed' WHERE id=?").run(original);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer options-only'}},
      }),
    );
    const result = await client.callTool({
      name: 'request_line_retake',
      arguments: {
        episodeId: ep.id,
        lineId: '1',
        requestKey: 'option-once',
        text: 'Hello again.',
        options: {temperature: 0.4},
      },
    });
    expect(result.isError).not.toBe(true);
    const take = app.production.takes.list(ep.id, '1', 0).takes.find(t => t.requestKey === 'option-once')!;
    expect(take).toBeDefined();
    expect(take.options).toEqual({temperature: 0.4});
    expect(app.production.episode(ep.id).show.cast[0].options).toBeUndefined();
    const conflict = (await client.callTool({
      name: 'request_line_retake',
      arguments: {
        episodeId: ep.id,
        lineId: '1',
        requestKey: 'option-once',
        text: 'Hello again.',
        options: {temperature: 0.8},
      },
    })) as any;
    expect(conflict.isError).toBe(true);
    expect(conflict.content[0].text).toContain('different content');
    expect(conflict.structuredContent.code).toBe('request_failed');
    expect(app.store.list()).toHaveLength(2);
  } finally {
    await client.close();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
test('a scoped agent cannot bypass owner authorization after an uncertain candidate, but can recover its exact request', async () => {
  const dir = mkdtempSync(tmpdir() + '/studio-mcp-uncertain-'),
    fish = {
      tools: async () => [
        {
          name: 'text_to_speech',
          inputSchema: {
            type: 'object',
            properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
            required: ['text', 'voice_id'],
            additionalProperties: false,
          },
        },
      ],
      call: async () => {
        throw new Error('This authorization fixture never dispatches providers');
      },
    },
    app = createService({dir, token: 'uncertain-owner', fish: fish as any});
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'uncertain-agent', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  try {
    const show = app.production.saveShow({name: 'Guard', cast: [{name: 'Maya', voiceId: 'voice', personality: ''}]}),
      ep = app.production.prepare({requestKey: 'base', showId: show.id, title: 'Guard', script: 'Maya: Original.'});
    await app.production.generate(ep.id, 1);
    app.store.update(app.production.episode(ep.id).lines[0].jobId, 'failed');
    const request = {lineId: '1', requestKey: 'uncertain-once', text: 'A candidate.'},
      first = await app.production.takes.request(ep.id, request),
      candidate = first.takes.find(v => v.requestKey === request.requestKey)!;
    app.store.update(candidate.id, 'needs_review');
    const agent = app.agentTokens.issue({label: 'Generate helper', scopes: ['read', 'generate'], days: 1});
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + agent.token}},
      }),
    );
    const before = app.store.used(),
      args = {episodeId: ep.id, ...request, requestKey: 'separate-attempt'};
    const refused = (await client.callTool({name: 'request_line_retake', arguments: args})) as any;
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain('owner');
    const unconfirmed = (await client.callTool({
      name: 'request_line_retake',
      arguments: {...args, confirmUncertain: true},
    })) as any;
    expect(unconfirmed.isError).toBe(true);
    expect(unconfirmed.content[0].text).toContain('owner');
    expect(unconfirmed.structuredContent.code).toBe('forbidden');
    expect(
      (await client.callTool({name: 'request_line_retake', arguments: {episodeId: ep.id, ...request}})).isError,
    ).not.toBe(true);
    expect(app.store.used()).toBe(before);
    const send = (token: string, confirmUncertain: boolean) =>
      fetch(new URL('/v1/episodes/' + ep.id + '/retake', server.url), {
        method: 'POST',
        headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
        body: JSON.stringify({...request, requestKey: 'owner-separate', confirmUncertain}),
      });
    expect((await send(agent.token, true)).status).toBe(403);
    expect((await send('uncertain-owner', false)).status).toBe(400);
    expect(app.store.used()).toBe(before);
    expect((await send('uncertain-owner', true)).status).toBe(202);
    expect(app.store.list()).toHaveLength(3);
  } finally {
    await client.close();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
