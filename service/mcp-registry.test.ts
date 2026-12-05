/** Snapshots of the MCP tool surface and the HTTP route inventory (Stage 1, step 1). Any diff must be deliberate. */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createService} from './server';
import type {AgentScope} from './agent-tokens';

const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
const fakeFish = {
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
  begin: async () => 'https://fish.invalid/authorize',
  finish: offline,
  disconnect: () => {},
};
function service(prefix: string) {
  const dir = mkdtempSync(tmpdir() + '/' + prefix),
    app = createService({
      dir,
      token: 'registry-owner-test',
      origin: 'http://127.0.0.1:4318',
      fish: fakeFish as any,
      providerKeys: {},
      providerTransport: offline,
      musicTransport: async () => Response.json({page: 1, page_count: 0, result_count: 0, results: []}),
      musicDownload: offline,
      voiceUpload: offline,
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
/** Stable, key-sorted JSON so the snapshot does not depend on property insertion order. */
const canonical = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canonical)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map(k => [k, canonical((v as Record<string, unknown>)[k])]),
        )
      : v;

test('tools/list is stable for the owner and every agent scope combination', async () => {
  const {app, close} = service('studio-registry-tools-'),
    server = Bun.serve({port: 0, fetch: app.fetch});
  const list = async (token: string) => {
    const client = new Client(
      {name: 'registry-snapshot', version: '1'},
      {versionNegotiation: {mode: {pin: '2026-07-28'}}},
    );
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
          requestInit: {headers: {Authorization: 'Bearer ' + token}},
        }),
      );
      return (await client.listTools()).tools;
    } finally {
      await client.close();
    }
  };
  try {
    const owner = await list('registry-owner-test');
    expect(canonical(owner)).toMatchSnapshot('owner tools');
    const combos: AgentScope[][] = [
      ['read'],
      ['propose'],
      ['generate'],
      ['read', 'propose'],
      ['read', 'generate'],
      ['propose', 'generate'],
      ['read', 'propose', 'generate'],
    ];
    const names: Record<string, string[]> = {owner: owner.map(t => t.name)};
    for (const scopes of combos) {
      const issued = app.agentTokens.issue({label: 'Snapshot ' + scopes.join('+'), scopes, days: 1});
      names[scopes.join('+')] = (await list(issued.token)).map(t => t.name);
    }
    expect(names).toMatchSnapshot('tool names by principal');
    expect(Object.fromEntries(app.registry.names.map(name => [name, app.registry.access(name)]))).toMatchSnapshot(
      'tool access',
    );
    // DEV-43: every write tool's archived-episode rule (refused | allowed | none) is pinned here.
    expect(
      Object.fromEntries(
        app.registry.names.flatMap(name => {
          const rule = app.registry.archivedRule(name);
          return rule ? [[name, rule]] : [];
        }),
      ),
    ).toMatchSnapshot('archived rules');
  } finally {
    server.stop(true);
    await close();
  }
});

const id = '00000000-0000-4000-8000-000000000000',
  hash = 'a'.repeat(64);
/** Every HTTP route the service answers, probed with an owner credential and inputs that cannot reach a provider. */
const probes: [string, string, unknown?][] = [
  ['GET', '/health'],
  ['GET', '/'],
  ['POST', '/connect'],
  ['POST', '/v1/fish/disconnect'],
  ['GET', '/v1/provider-capabilities?provider=openai'],
  ['GET', '/v1/provider-capabilities?provider=fish'],
  ['GET', '/v1/provider-capabilities?provider=nope'],
  ['GET', '/v1/providers'],
  ['POST', '/v1/providers/settings', {}],
  ['GET', '/v1/agent-connections'],
  ['POST', '/v1/agent-connections', {}],
  ['POST', `/v1/agent-connections/${id}/revoke`],
  ['POST', `/v1/agent-connections/${id}/settings`, {autoApply: false}],
  ['GET', '/v1/status'],
  ['GET', '/v1/library'],
  ['POST', '/v1/shows', {}],
  ['GET', '/v1/shows'],
  ['POST', '/v1/episodes', {}],
  ['POST', `/v1/episodes/${id}/feedback/resolve`, {}],
  ['GET', `/v1/episodes/${id}`],
  ['POST', `/v1/episodes/${id}/generate`, {revision: 1}],
  ['POST', `/v1/episodes/${id}/generate`, {}],
  ['POST', `/v1/episodes/${id}/resume`],
  ['POST', `/v1/episodes/${id}/feedback`, {deliveryId: 'd'}],
  ['POST', `/v1/episodes/${id}/retake/resolve`, {}],
  ['GET', `/v1/episodes/${id}/takes?lineId=1`],
  ['POST', `/v1/episodes/${id}/retake`, {}],
  ['POST', `/v1/episodes/${id}/adopt`, {}],
  ['GET', '/v1/provider-tasks'],
  ['POST', '/v1/provider-tasks', {}],
  ['GET', '/v1/fish/voice-capabilities'],
  ['POST', '/v1/fish/voice-references', {}],
  ['GET', '/v1/fish/voice-operations'],
  ['POST', '/v1/fish/voice-operations', {}],
  ['GET', `/v1/fish/voice-operations/${id}`],
  ['POST', `/v1/fish/voice-operations/${id}/approve`, {speaker: 'Maya', rights: true}],
  ['POST', `/v1/fish/voice-operations/${id}/cancel`],
  ['POST', '/v1/transcriptions', {}],
  ['GET', `/v1/transcriptions/${id}`],
  ['POST', `/v1/transcriptions/${id}/retry`, {task: id, attempt: id}],
  ['POST', `/v1/provider-tasks/${id}/retain-pronunciation`],
  ['GET', `/v1/episodes/${id}/provider-tasks`],
  ['GET', `/v1/provider-tasks/${id}`],
  ['GET', '/v1/provider-tasks/not-a-task'],
  ['POST', `/v1/provider-tasks/${id}/cancel`],
  ['POST', `/v1/provider-tasks/${id}/recover`],
  ['POST', `/v1/provider-tasks/${id}/again`, {attempt: id}],
  ['POST', `/v1/provider-tasks/${id}/settle`, {charged: 1, reference: 'r'}],
  ['GET', `/v1/provider-audio/${id}`],
  ['GET', `/v1/episodes/${id}/approval`],
  ['POST', `/v1/episodes/${id}/approval`, {}],
  ['POST', `/v1/agent/proposals/${id}/auto-grant`, {}],
  ['GET', `/v1/agent/proposals/${id}/assessment`],
  ['POST', '/v1/agent/contexts', {}],
  ['GET', `/v1/agent/contexts/${id}`],
  ['GET', `/v1/episodes/${id}/contexts`],
  ['GET', `/v1/episodes/${id}/proposals`],
  ['GET', `/v1/episodes/${id}/activity`],
  ['POST', '/v1/agent/proposals', {}],
  ['GET', `/v1/agent/proposals/${id}`],
  ['POST', `/v1/agent/proposals/${id}/decision`, {}],
  ['GET', '/v1/tools'],
  ['POST', '/v1/jobs', {requestKey: '', args: {}}],
  ['POST', '/v1/jobs', {requestKey: 'episode:x', args: {}}],
  ['POST', '/v1/jobs', {requestKey: 'snapshot', args: {nope: 1}}],
  ['GET', '/v1/latest'],
  ['GET', `/v1/audio/${id}`],
  ['POST', `/v1/jobs/${id}/refetch`],
  ['GET', `/v1/jobs/${id}`],
  ['POST', '/v1/pronunciation/audio', {}],
  ['GET', `/v1/shows/${id}/pronunciations`],
  ['POST', `/v1/shows/${id}/pronunciations`, {}],
  ['GET', '/v1/music/search?q=ambient'],
  ['POST', '/v1/music/import', {}],
  ['GET', '/v1/music/imports/missing'],
  ['GET', '/v1/music/unknown'],
  ['POST', '/v1/sync/uploads', {}],
  ['GET', `/v1/sync/audio/${hash}`],
  ['POST', `/v1/sync/audio/${hash}/repair`],
  ['GET', `/v1/sync/drafts/${id}`],
  ['POST', '/v1/sync/sessions', {}],
  ['GET', `/v1/sync/episodes/${id}`],
  ['POST', `/v1/sync/episodes/${id}/ancestor`, {local: hash, remote: hash}],
  ['GET', `/v1/sync/episodes/${id}/history`],
  ['GET', `/v1/sync/episodes/${id}/pending`],
  ['POST', `/v1/sync/episodes/${id}/apply`, {}],
  ['POST', `/v1/sync/episodes/${id}/revert`, {}],
  ['POST', `/v1/sync/episodes/${id}/dismiss`, {}],
  ['GET', `/v1/sync/versions/${hash}`],
  ['GET', '/v1/sync/unknown'],
  ['GET', '/v1/unknown'],
  ['DELETE', '/v1/status'],
];
async function probe(
  app: ReturnType<typeof createService>,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {Authorization: 'Bearer registry-owner-test'},
) {
  const response = await app.fetch(
    new Request('http://127.0.0.1:4318' + path, {
      method,
      headers: {...headers, ...(body === undefined ? {} : {'Content-Type': 'application/json'})},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const type = response.headers.get('content-type') ?? '',
    value = type.includes('json') ? ((await response.json()) as Record<string, unknown>) : null;
  return response.ok
    ? {status: response.status}
    : {
        status: response.status,
        ...(value && typeof value === 'object' && !Array.isArray(value) ? {code: value.code, error: value.error} : {}),
      };
}

test('the HTTP route inventory answers with stable statuses and error codes', async () => {
  const {app, close} = service('studio-registry-http-');
  try {
    const owner: Record<string, unknown> = {};
    for (const [method, path, body] of probes) {
      let key = `${method} ${path}`;
      for (let n = 2; Object.hasOwn(owner, key); n++) key = `${method} ${path} #${n}`;
      owner[key] = await probe(app, method, path, body);
    }
    expect(owner).toMatchSnapshot('owner route statuses');
    const agent = app.agentTokens.issue({label: 'Route probe', scopes: ['read'], days: 1}),
      auth = {Authorization: 'Bearer ' + agent.token};
    const other = {
      'POST /session (wrong token)': await probe(app, 'POST', '/session', {token: 'wrong'}, {}),
      'GET /oauth/callback (no code)': await probe(app, 'GET', '/oauth/callback', undefined, {}),
      'GET /v1/status (no credential)': await probe(app, 'GET', '/v1/status', undefined, {}),
      'GET /v1/status (foreign origin)': await probe(app, 'GET', '/v1/status', undefined, {
        Authorization: 'Bearer registry-owner-test',
        Origin: 'https://foreign.invalid',
      }),
      'GET /v1/status (agent)': await probe(app, 'GET', '/v1/status', undefined, auth),
      'GET /v1/unknown (agent)': await probe(app, 'GET', '/v1/unknown', undefined, auth),
      'GET /v1/sync/episodes/:id (agent read)': await probe(app, 'GET', `/v1/sync/episodes/${id}`, undefined, auth),
      'POST /v1/sync/uploads (agent read)': await probe(app, 'POST', '/v1/sync/uploads', {}, auth),
      'GET /v1/sync/audio/:hash (agent read)': await probe(app, 'GET', `/v1/sync/audio/${hash}`, undefined, auth),
      'GET /v1/audio/:id (agent read)': await probe(app, 'GET', `/v1/audio/${id}`, undefined, auth),
      'POST /v1/audio/:id (agent read)': await probe(app, 'POST', `/v1/audio/${id}`, {}, auth),
    };
    expect(other).toMatchSnapshot('principal and public route statuses');
    expect(app.router.inventory()).toMatchSnapshot('route table');
  } finally {
    await close();
  }
});
