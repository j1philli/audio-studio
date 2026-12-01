import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
test('external MCP client discovers tools and a durable job finishes without native apps', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-mcp-`);
  let paidCalls = 0;
  const fixture = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  // The fake models a queued provider response; no Fish credits are spent.
  const fish = {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text'],
          properties: {text: {type: 'string'}},
          additionalProperties: false,
        },
      },
    ],
    call: async (name: string) => {
      if (name === 'text_to_speech') {
        paidCalls++;
        return {structuredContent: {task_id: 'provider-job'}};
      }
      return {
        structuredContent: {
          status: 'completed',
          audio_url: 'https://audio.test/trial.wav',
        },
      };
    },
  } as any;
  const app = createService({dir, token: 'integration', fish});
  app.worker.download = async () => new Response(fixture);
  const server = Bun.serve({port: 0, fetch: app.fetch});
  const client = new Client({name: 'external-agent-test', version: '1'});
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer integration'}},
      }),
    );
    expect((await client.listTools()).tools.map(t => t.name)).toContain('generate_trial');
    const request = {
      name: 'generate_trial',
      arguments: {
        requestKey: 'stable',
        args: {text: 'A short conversation.'},
      },
    };
    const first = await client.callTool(request),
      second = await client.callTool(request);
    const a = JSON.parse((first.content as any)[0].text),
      b = JSON.parse((second.content as any)[0].text);
    expect(a.id).toBe(b.id);
    await app.worker.tick();
    await app.worker.tick();
    expect(paidCalls).toBe(1);
    expect(app.store.job(a.id).status).toBe('succeeded');
    const latest = await app.fetch(
      new Request(new URL('/v1/latest', server.url), {
        headers: {Authorization: 'Bearer integration'},
      }),
    );
    expect((await latest.json()).project.duration).toBeGreaterThan(20);
    expect(await Bun.file(`${dir}/${a.id}.wav`).exists()).toBe(true);
    expect(app.store.job(a.id).task_id).toBe('provider-job');
    expect(fixture.byteLength).toBeGreaterThan(1000);
  } finally {
    await client.close();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('browser sessions use expiring nonces instead of the MCP pairing credential', async () => {
  const dir = mkdtempSync(`${tmpdir()}/audio-session-`),
    token = 'session-test-only';
  const app = createService({dir, token});
  try {
    const login = await app.fetch(
      new Request('http://127.0.0.1:4318/session', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({token}),
      }),
    );
    expect(login.status).toBe(204);
    const cookie = login.headers.get('Set-Cookie')!;
    expect(cookie).not.toContain(token);
    expect(cookie).toContain('HttpOnly');
    const actual = cookie.split(';')[0];
    expect((await app.fetch(new Request('http://127.0.0.1:4318/v1/status', {headers: {Cookie: actual}}))).status).toBe(
      200,
    );
    expect(
      (await app.fetch(new Request('http://127.0.0.1:4318/v1/status', {headers: {Cookie: `studio=${token}`}}))).status,
    ).toBe(401);
    const restarted = createService({dir, token});
    try {
      expect(
        (await restarted.fetch(new Request('http://127.0.0.1:4318/v1/status', {headers: {Cookie: actual}}))).status,
      ).toBe(401);
    } finally {
      restarted.store.db.close();
    }
  } finally {
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
