import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {InMemoryTransport} from '@modelcontextprotocol/client';
import {Server} from '@modelcontextprotocol/server';
import {Store} from './store';
import {Fish} from './fish';
import {Credentials, isEnvelope} from './credentials';

const KEY = Buffer.alloc(32, 9).toString('base64');
function setup() {
  const dir = mkdtempSync(`${tmpdir()}/studio-fish-`);
  const store = new Store(dir);
  const credentials = new Credentials({dir, key: KEY});
  return {
    dir,
    store,
    credentials,
    close() {
      store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('changing the service hostname requires a matching Fish OAuth registration', async () => {
  const t = setup();
  const store = t.store;
  try {
    const previous = 'https://old.example';
    store.set('oauth.client', {
      client_id: 'previous',
      redirect_uris: [previous + '/oauth/callback'],
    });
    store.set('oauth.tokens', {
      access_token: 'old-test-token',
      token_type: 'Bearer',
    });
    const old = new Fish(store, previous, {credentials: t.credentials});
    expect((await old.provider.clientInformation())?.client_id).toBe('previous');
    expect(await old.provider.tokens()).toBeDefined();
    const moved = new Fish(store, 'https://audio.example', {
      credentials: t.credentials,
    });
    expect(await moved.provider.clientInformation()).toBeUndefined();
    expect(await moved.provider.tokens()).toBeUndefined();
    await moved.provider.saveClientInformation!({
      client_id: 'new',
      redirect_uris: ['https://audio.example/oauth/callback'],
    });
    expect((await moved.provider.clientInformation())?.client_id).toBe('new');
    expect(await moved.provider.tokens()).toBeUndefined();
    await moved.provider.saveTokens({
      access_token: 'new-test-token',
      token_type: 'Bearer',
    });
    expect((await moved.provider.tokens())?.access_token).toBe('new-test-token');
  } finally {
    t.close();
  }
});

test('plaintext Fish OAuth tokens, verifier and client are sealed on first read and stay readable', async () => {
  const t = setup();
  try {
    const origin = 'https://audio.example';
    t.store.set('oauth.client', {
      client_id: 'legacy-client',
      redirect_uris: [origin + '/oauth/callback'],
    });
    t.store.set('oauth.tokens', {
      access_token: 'legacy-access',
      refresh_token: 'legacy-refresh',
      token_type: 'Bearer',
    });
    t.store.set('oauth.verifier', 'legacy-verifier');
    const fish = new Fish(t.store, origin, {credentials: t.credentials});
    expect(fish.connected()).toBe(true);
    expect((await fish.provider.tokens())?.refresh_token).toBe('legacy-refresh');
    expect(await fish.provider.codeVerifier()).toBe('legacy-verifier');
    for (const key of ['oauth.tokens', 'oauth.verifier', 'oauth.client']) {
      const stored = t.store.get<any>(key);
      expect(isEnvelope(stored)).toBe(true);
      expect(stored.v).toBe(2);
      expect(JSON.stringify(stored)).not.toContain('legacy');
    }
    const reopened = new Fish(t.store, origin, {credentials: t.credentials});
    expect((await reopened.provider.tokens())?.access_token).toBe('legacy-access');
    expect((await reopened.provider.clientInformation())?.client_id).toBe('legacy-client');
    await reopened.provider.saveCodeVerifier('fresh-verifier');
    expect(JSON.stringify(t.store.get('oauth.verifier'))).not.toContain('fresh-verifier');
    // A sealed token moved into the verifier slot fails its purpose binding.
    t.store.set('oauth.verifier', t.store.get('oauth.tokens'));
    expect(() => reopened.provider.codeVerifier()).toThrow('No pending authorization');
    // A different key cannot open them; Fish treats the account as disconnected.
    const other = new Fish(t.store, origin, {
      credentials: new Credentials({
        dir: t.dir,
        key: Buffer.alloc(32, 1).toString('hex'),
      }),
    });
    expect(await other.provider.tokens()).toBeUndefined();
  } finally {
    t.close();
  }
});

function fakeFish(counts: {list: number; call: number; connect: number}) {
  let schema: Record<string, unknown> = {
    type: 'object',
    properties: {text: {type: 'string'}},
  };
  const factory = () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = new Server({name: 'fake-fish', version: '1.0.0'}, {capabilities: {tools: {}}});
    mcp.setRequestHandler('tools/list', async () => {
      counts.list++;
      return {
        tools: [{name: 'text_to_speech', inputSchema: schema as any}],
      };
    });
    mcp.setRequestHandler('tools/call', async request => {
      counts.call++;
      if (request.params.arguments?.fail) return {isError: true, content: [{type: 'text', text: 'schema'}]};
      return {
        content: [],
        structuredContent: {audio_url: 'https://audio.test/take.wav'},
      };
    });
    counts.connect++;
    void mcp.connect(server);
    return client;
  };
  return {
    factory,
    setSchema(next: Record<string, unknown>) {
      schema = next;
    },
  };
}

test('Fish tool discovery is cached for its TTL, shared by concurrent callers and invalidated by tool errors', async () => {
  const t = setup();
  try {
    let now = 1_000;
    const counts = {list: 0, call: 0, connect: 0};
    const remote = fakeFish(counts);
    const fish = new Fish(t.store, 'https://audio.example', {
      credentials: t.credentials,
      transport: remote.factory,
      toolsTtlMs: 60_000,
      now: () => now,
    });
    expect(fish.knownTools()).toBeUndefined();
    const [a, b] = await Promise.all([fish.tools(), fish.tools()]);
    expect(a).toBe(b);
    expect(a.map(tool => tool.name)).toEqual(['text_to_speech']);
    expect(counts.list).toBe(1);
    await fish.tools();
    expect(counts.list).toBe(1);
    now += 60_001;
    remote.setSchema({
      type: 'object',
      properties: {text: {type: 'string'}, speed: {type: 'number'}},
    });
    const refreshed = await fish.tools();
    expect(counts.list).toBe(2);
    expect(Object.keys((refreshed[0].inputSchema as any).properties)).toEqual(['text', 'speed']);
    const ok = await fish.call('text_to_speech', {text: 'Hello.'});
    expect((ok.structuredContent as any).audio_url).toBe('https://audio.test/take.wav');
    await fish.tools();
    expect(counts.list).toBe(2);
    const failed = await fish.call('text_to_speech', {text: 'x', fail: true});
    expect(failed.isError).toBe(true);
    // Offline validation still sees the last discovered list after invalidation, without a network call.
    expect(Object.keys((fish.knownTools()![0].inputSchema as any).properties)).toEqual(['text', 'speed']);
    expect(counts.list).toBe(2);
    await fish.tools();
    expect(counts.list).toBe(3);
    expect(counts.call).toBe(2);
  } finally {
    t.close();
  }
});
