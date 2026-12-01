import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createService} from './server';
test('scoped MCP research preserves owner pronunciation choice and direct native REST uses revision checks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'creative-api-')),
    app = createService({dir, token: 'creative-only', providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    show = app.production.saveShow({name: 'Research show', cast: [{name: 'Maya', voiceId: '', personality: ''}]}),
    agent = app.agentTokens.issue({label: 'Researcher', scopes: ['read', 'propose']}),
    client = new Client(
      {name: 'creative-mcp-test', version: '0.9.0'},
      {versionNegotiation: {mode: {pin: '2026-07-28'}}},
    );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + agent.token}},
      }),
    );
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain('get_show_pronunciations');
    expect(names).toContain('save_pronunciation_evidence');
    expect(names).toContain('find_music_sources');
    expect(names).not.toContain('select_show_pronunciation');
    expect(names).not.toContain('import_music_source');
    const alternative = {
        id: crypto.randomUUID(),
        rendering: 'AS-truh',
        notation: 'respelling',
        note: 'A sourced regional option.',
        sources: [
          {
            url: 'https://dictionary.example/astra',
            title: 'Dictionary evidence',
            excerpt: 'A retained summary.',
            retrieved: 1,
            kind: 'dictionary',
          },
        ],
      },
      entry = {
        id: crypto.randomUUID(),
        term: 'Astra',
        locale: 'en-US',
        meaning: 'Show character',
        alternatives: [alternative],
        chosen: null,
        revision: 0,
      };
    const saved = await client.callTool({
      name: 'save_pronunciation_evidence',
      arguments: {show: show.id, expectedRevision: 0, requestKey: 'research', entry},
    });
    expect(saved.isError).not.toBe(true);
    const get = () =>
      app.fetch(
        new Request(new URL('/v1/shows/' + show.id + '/pronunciations', server.url), {
          headers: {Authorization: 'Bearer creative-only'},
        }),
      );
    const before = await (await get()).json();
    expect(before.revision).toBe(1);
    const chosen = {...before.pronunciations[0], chosen: alternative.id},
      response = await app.fetch(
        new Request(new URL('/v1/shows/' + show.id + '/pronunciations', server.url), {
          method: 'POST',
          headers: {Authorization: 'Bearer creative-only', 'Content-Type': 'application/json'},
          body: JSON.stringify({expectedRevision: 1, requestKey: 'owner-select', entry: chosen}),
        }),
      );
    expect(response.status).toBe(200);
    expect(
      (
        await client.callTool({
          name: 'save_pronunciation_evidence',
          arguments: {show: show.id, expectedRevision: 2, requestKey: 'rewrite', entry: {...chosen, chosen: null}},
        })
      ).isError,
    ).toBe(true);
    expect((await (await get()).json()).pronunciations[0].chosen).toBe(alternative.id);
    const refused = await app.fetch(
      new Request(new URL('/v1/shows/' + show.id + '/pronunciations', server.url), {
        headers: {Authorization: 'Bearer ' + agent.token},
      }),
    );
    expect(refused.status).toBe(403);
  } finally {
    await client.close();
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 20000);
