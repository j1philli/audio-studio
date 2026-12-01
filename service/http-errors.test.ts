/** One error model across HTTP routes, sync/creative APIs and MCP tool results (ARCH-2, ARCH-3, SEC-2, SEC-4). */
import {test, expect} from 'bun:test';
import {existsSync, mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {Client as LegacyClient} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport as LegacyTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createService} from './server';
import {INTERNAL_MESSAGE} from './errors';
import {loadEnv} from './env';
import {setLogSink} from './log';

const owner = 'errors-owner-test',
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
  ],
  call: offline,
  begin: offline,
  finish: offline,
};
function service() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-errors-')),
    app = createService({
      dir,
      token: owner,
      fish: fish as any,
      providerKeys: {},
      providerTransport: offline,
      musicTransport: offline,
      musicDownload: offline,
    });
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  return {
    app,
    dir,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
const request = (app: ReturnType<typeof createService>, path: string, init: RequestInit = {}) =>
  app.fetch(
    new Request('http://127.0.0.1:4318' + path, {
      ...init,
      headers: {Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json', ...init.headers},
    }),
  );
function captureLogs() {
  const lines: any[] = [];
  const restore = setLogSink(line => lines.push(JSON.parse(line)));
  return {lines, restore};
}

test('typed failures keep their status and return {error, code, requestId} with a matching header', async () => {
  const {app, close} = service();
  try {
    const missing = await request(app, '/v1/provider-tasks/' + crypto.randomUUID());
    const body = await missing.json();
    expect(missing.status).toBe(404);
    expect(body).toMatchObject({error: 'Provider task was not found.', code: 'not_found'});
    expect(body.requestId).toBeString();
    expect(missing.headers.get('X-Request-Id')).toBe(body.requestId);
    expect(missing.headers.get('Cache-Control')).toBe('no-store');
    const invalid = await request(app, '/v1/provider-tasks', {
        method: 'POST',
        body: JSON.stringify({provider: 'nope'}),
      }),
      issues = await invalid.json();
    expect(invalid.status).toBe(400);
    expect(issues.code).toBe('invalid');
    expect(issues.issues.map((i: any) => i.path)).toContain('provider');
    const malformed = await request(app, '/v1/shows', {method: 'POST', body: '{'});
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).code).toBe('invalid');
    const mismatch = await request(app, '/v1/jobs', {
      method: 'POST',
      body: JSON.stringify({requestKey: 'k', args: {voice: 1}}),
    });
    expect(mismatch.status).toBe(422);
    expect(app.store.list()).toEqual([]);
    expect((await request(app, '/v1/latest')).status).toBe(404);
    // Untyped domain failures keep the transitional 400 with their message.
    const unknown = await request(app, '/v1/episodes/' + crypto.randomUUID());
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({error: 'Episode not found.', code: 'request_failed'});
  } finally {
    await close();
  }
});

test('internal failure messages are replaced on every surface and logged with the same request id', async () => {
  const {app, close} = service(),
    log = captureLogs();
  const leak = () => {
    throw new Error('SQLITE_BUSY: database is locked at /data/studio.sqlite');
  };
  app.production.shows = leak as any;
  app.sync.versions.list = leak as any;
  app.creative.resources.read = leak as any;
  const server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'errors-test', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  try {
    const http = await request(app, '/v1/library'),
      body = await http.json();
    expect(http.status).toBe(400);
    expect(body.error).toBe(INTERNAL_MESSAGE);
    expect(JSON.stringify(body)).not.toContain('/data/');
    const sync = await request(app, '/v1/sync/episodes/' + crypto.randomUUID()),
      syncBody = await sync.json();
    expect(syncBody).toMatchObject({error: INTERNAL_MESSAGE, code: 'sync_rejected'});
    const creative = await request(app, '/v1/shows/' + crypto.randomUUID() + '/pronunciations'),
      creativeBody = await creative.json();
    expect(creativeBody.error).toBe(INTERNAL_MESSAGE);
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + owner}},
      }),
    );
    const tool = (await client.callTool({name: 'list_shows', arguments: {}})) as any;
    expect(tool.isError).toBe(true);
    expect(tool.content[0].text).toBe(INTERNAL_MESSAGE);
    expect(JSON.stringify(tool)).not.toContain('studio.sqlite');
    for (const id of [body.requestId, syncBody.requestId, creativeBody.requestId, tool.structuredContent.requestId]) {
      const line = log.lines.find(l => l.requestId === id);
      expect(line).toBeDefined();
      expect(line.err.message).toContain('[path]/studio.sqlite');
      expect(JSON.stringify(line)).not.toContain('/data/');
    }
  } finally {
    log.restore();
    await client.close();
    server.stop(true);
    await close();
  }
});

test('MCP failures are isError results on both transports; unknown tools are invalid-params protocol errors', async () => {
  const {app, close} = service(),
    server = Bun.serve({port: 0, fetch: app.fetch});
  const modern = new Client({name: 'errors-modern', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}}),
    legacy = new LegacyClient({name: 'errors-legacy', version: '1'});
  try {
    await modern.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + owner}},
      }),
    );
    await legacy.connect(
      new LegacyTransport(new URL('/mcp', server.url), {requestInit: {headers: {Authorization: 'Bearer ' + owner}}}),
    );
    for (const client of [modern, legacy] as any[]) {
      const missing = await client.callTool({name: 'get_provider_task', arguments: {taskId: crypto.randomUUID()}});
      expect(missing.isError).toBe(true);
      expect(missing.structuredContent).toMatchObject({code: 'not_found', error: 'Provider task was not found.'});
      const invalid = await client.callTool({
        name: 'create_edit_proposal',
        arguments: {
          contextId: 'not-a-uuid',
          requestKey: 'k',
          label: 'l',
          explanation: '',
          operations: [{kind: 'gain', clip: '1', gain: 0.5}],
        },
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.structuredContent.code).toBe('invalid');
      expect(invalid.structuredContent.issues[0].path).toBe('contextId');
      const extra = await client.callTool({
        name: 'generate_trial',
        arguments: {requestKey: 'k', args: {text: 'Hi'}, surprise: true},
      });
      expect(extra.isError).toBe(true);
      expect(extra.structuredContent.code).toBe('invalid');
      let code: unknown;
      try {
        await client.callTool({name: 'no_such_tool', arguments: {}});
      } catch (error) {
        code = (error as {code?: unknown}).code;
      }
      expect(code).toBe(-32602);
    }
    expect(app.store.list()).toEqual([]);
  } finally {
    await modern.close();
    await legacy.close();
    server.stop(true);
    await close();
  }
});

test('background kicks log failures instead of swallowing them', async () => {
  const {app, close} = service(),
    log = captureLogs();
  app.worker.tick = async () => {
    throw new Error('tick exploded at /app/service/worker.ts');
  };
  try {
    const queued = await request(app, '/v1/jobs', {
      method: 'POST',
      body: JSON.stringify({requestKey: 'kick-log', args: {text: 'Queued but never sent.'}}),
    });
    expect(queued.status).toBe(202);
    await Bun.sleep(5);
    const line = log.lines.find(l => l.task === 'jobs');
    expect(line).toMatchObject({level: 'warn', msg: 'Fish job tick failed.'});
    expect(line.err.message).toBe('tick exploded at [path]/worker.ts');
  } finally {
    log.restore();
    await close();
  }
});

test('an environment owner token is used without being written to the data directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-env-token-')),
    token = 'e'.repeat(43),
    path = join(dir, 'pairing-token');
  writeFileSync(path, token, {mode: 0o600});
  const restore = setLogSink(() => {}),
    app = createService({dir, env: loadEnv({STUDIO_TOKEN: token}), fish: fish as any, providerKeys: {}});
  try {
    expect(app.tokenSource).toBe('environment');
    expect(existsSync(path)).toBe(false);
    expect(
      (await app.fetch(new Request('http://127.0.0.1:4318/v1/status', {headers: {Authorization: 'Bearer ' + token}})))
        .status,
    ).toBe(200);
    expect(() => loadEnv({STUDIO_TOKEN: 'x'})).toThrow('STUDIO_TOKEN must be at least 32 base64url characters');
  } finally {
    restore();
    await app.closeMcp();
    app.store.db.close();
  }
  const generated = createService({dir, env: loadEnv({}), fish: fish as any, providerKeys: {}});
  try {
    expect(generated.tokenSource).toBe('generated');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  } finally {
    await generated.closeMcp();
    generated.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
