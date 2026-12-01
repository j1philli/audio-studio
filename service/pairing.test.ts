/** Device pairing (docs/pairing/API.md): codes, device credentials, rate limits, revocation and migration v3. */
import {afterAll, expect, test} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createService} from './server';
import {loadEnv} from './env';
import {log, redact, setLogSink} from './log';
import {migrate, migrations, schemaVersion} from './migrations';
import {Store} from './store';
import {
  CLIENT_FAILURES,
  GLOBAL_FAILURES,
  MAX_ONE_TIME_CODES,
  ONE_TIME_CODE_MS,
  Pairing,
  RATE_WINDOW_MS,
  SETUP_CODE_MS,
} from './pairing';

const master = 'pairing-master-test',
  base = 'http://127.0.0.1:4318',
  dirs: string[] = [];
const captured: string[] = [];
const restoreLog = setLogSink(line => captured.push(line));
afterAll(() => {
  restoreLog();
  for (const dir of dirs) rmSync(dir, {recursive: true, force: true});
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-pairing-'));
  dirs.push(dir);
  return dir;
};
const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
const fish = {tools: async () => [], call: offline, begin: offline, finish: offline};
const open = (dir = tempDir(), env: Record<string, string> = {}) =>
  createService({dir, token: master, env: loadEnv(env), fish: fish as any, providerKeys: {}});
type App = ReturnType<typeof open>;
const peer = (address: string) => ({requestIP: () => ({address})});
const call = (
  app: App,
  method: string,
  path: string,
  {
    token,
    body,
    ip = '10.0.0.1',
    headers = {},
  }: {token?: string; body?: unknown; ip?: string; headers?: Record<string, string>} = {},
) =>
  app.fetch(
    new Request(base + path, {
      method,
      headers: {
        ...(token ? {Authorization: 'Bearer ' + token} : {}),
        ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    peer(ip),
  );
const redeem = (app: App, code: string, deviceName = 'Josh’s Mac', ip?: string) =>
  call(app, 'POST', '/v1/pairing/redeem', {body: {code, deviceName}, ip});
/** Starts pairing like the service entry point and returns the setup code from its log line (or null). */
const startAndReadSetupCode = (app: App) => {
  const from = captured.length;
  app.pairing.start();
  const line = captured.slice(from).find(l => l.includes('Pair your first device'));
  return line ? (JSON.parse(line) as {msg: string; setupCode: string; expiresAt: number}) : null;
};
const close = async (app: App) => {
  await app.closeMcp();
  app.store.db.close();
};

test('the setup code pairs the first device once, is logged unredacted, then disappears', async () => {
  const dir = tempDir(),
    app = open(dir);
  {
    const logged = startAndReadSetupCode(app)!;
    expect(logged.msg).toBe('Pair your first device');
    expect(logged.setupCode).toMatch(/^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTVWXYZ23456789]{4}$/);
    expect(logged.expiresAt).toBeGreaterThan(Date.now() + SETUP_CODE_MS - 60_000);
    expect(redact(logged.setupCode)).toBe(logged.setupCode);
    expect(await (await call(app, 'GET', '/v1/pairing/status')).json()).toEqual({setupAvailable: true});

    // Case-insensitive; spaces and hyphens ignored.
    const typed = ' ' + logged.setupCode.toLowerCase().replace('-', ' ') + ' ',
      paired = await redeem(app, typed);
    expect(paired.status).toBe(200);
    const device = (await paired.json()) as {deviceId: string; deviceName: string; token: string};
    expect(device.deviceName).toBe('Josh’s Mac');
    expect(device.token).toMatch(/^dev_[A-Za-z0-9_-]{43}$/);
    const stored = app.store.db.query('SELECT token_hash FROM owner_devices').get() as {token_hash: string};
    expect(stored.token_hash).toBe(new Bun.CryptoHasher('sha256').update(device.token).digest('hex'));
    expect(JSON.stringify(app.store.db.query('SELECT * FROM pairing_codes').all())).not.toContain(
      logged.setupCode.replace('-', ''),
    );
    expect(captured.join('\n')).not.toContain(device.token);

    // Single use, and no setup code exists once a device is paired.
    const again = await redeem(app, logged.setupCode);
    expect(again.status).toBe(401);
    expect(((await again.json()) as {code: string}).code).toBe('pairing_code_invalid');
    expect(await (await call(app, 'GET', '/v1/pairing/status')).json()).toEqual({setupAvailable: false});
    app.pairing.ensureSetupCode();
    expect(app.store.db.query("SELECT * FROM pairing_codes WHERE kind='setup'").all()).toEqual([]);
    await close(app);

    // A restart with a paired device prints no setup code.
    const restarted = open(dir);
    expect(startAndReadSetupCode(restarted)).toBeNull();
    expect(await (await call(restarted, 'GET', '/v1/pairing/status')).json()).toEqual({setupAvailable: false});
    // Revoking every device does not reopen setup until the next restart.
    expect(
      (await call(restarted, 'DELETE', `/v1/pairing/devices/${device.deviceId}`, {token: device.token})).status,
    ).toBe(200);
    expect(await (await call(restarted, 'GET', '/v1/pairing/status')).json()).toEqual({setupAvailable: false});
    await close(restarted);

    const reopened = open(dir),
      fresh = startAndReadSetupCode(reopened)!;
    expect(fresh.setupCode).not.toBe(logged.setupCode);
    expect(await (await call(reopened, 'GET', '/v1/pairing/status')).json()).toEqual({setupAvailable: true});
    expect((await redeem(reopened, fresh.setupCode, 'Phone')).status).toBe(200);
    await close(reopened);
  }
});

test('owners create single-use one-time codes; at most five are outstanding', async () => {
  const app = open();
  try {
    startAndReadSetupCode(app);
    expect((await call(app, 'POST', '/v1/pairing/codes', {body: {}})).status).toBe(401);
    const created = await call(app, 'POST', '/v1/pairing/codes', {token: master, body: {}});
    expect(created.status).toBe(200);
    const {code, expiresAt} = (await created.json()) as {code: string; expiresAt: number};
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(expiresAt).toBeGreaterThan(Date.now() + ONE_TIME_CODE_MS - 60_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + ONE_TIME_CODE_MS);
    // One-time codes are never logged.
    expect(captured.join('\n')).not.toContain(code);

    const first = (await (await redeem(app, code, 'iPad')).json()) as {token: string};
    expect((await redeem(app, code, 'Second')).status).toBe(401);
    // Pairing any device closes the setup code.
    expect(await (await call(app, 'GET', '/v1/pairing/status')).json()).toEqual({setupAvailable: false});

    // A paired device can create codes too; a sixth invalidates the oldest.
    const codes: string[] = [];
    for (let i = 0; i <= MAX_ONE_TIME_CODES; i++)
      codes.push(
        ((await (await call(app, 'POST', '/v1/pairing/codes', {token: first.token})).json()) as {code: string}).code,
      );
    expect(
      (
        app.store.db.query("SELECT COUNT(*) AS n FROM pairing_codes WHERE kind='once' AND used_at IS NULL").get() as {
          n: number;
        }
      ).n,
    ).toBe(MAX_ONE_TIME_CODES);
    expect((await redeem(app, codes[0], 'Evicted')).status).toBe(401);
    expect((await redeem(app, codes[MAX_ONE_TIME_CODES], 'Newest')).status).toBe(200);

    const invalid = await call(app, 'POST', '/v1/pairing/redeem', {body: {code: codes[1], deviceName: ''}});
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as {code: string}).code).toBe('invalid');
    expect((await redeem(app, codes[1], 'x'.repeat(81))).status).toBe(400);
  } finally {
    await close(app);
  }
});

test('codes expire: one-time after 10 minutes, the setup code after 24 hours and is then regenerated', () => {
  const store = new Store(tempDir());
  let now = 1_000_000_000_000;
  const pairing = new Pairing(store.db, () => now);
  try {
    const from = captured.length;
    pairing.start();
    const setup = JSON.parse(captured[from]).setupCode as string;
    const once = pairing.createCode();
    now += ONE_TIME_CODE_MS;
    expect(() => pairing.redeem({code: once.code, deviceName: 'Late'}, 'a')).toThrow('wrong, already used or expired');
    now += SETUP_CODE_MS;
    expect(() => pairing.redeem({code: setup, deviceName: 'Late'}, 'b')).toThrow('wrong, already used or expired');
    expect(pairing.status()).toEqual({setupAvailable: true});
    const lines = captured.slice(from).filter(l => l.includes('Pair your first device'));
    expect(lines).toHaveLength(2);
    const renewed = JSON.parse(lines[1]) as {setupCode: string; expiresAt: number};
    expect(renewed.setupCode).not.toBe(setup);
    expect(renewed.expiresAt).toBe(now + SETUP_CODE_MS);
    // A still-valid setup code is not replaced.
    pairing.ensureSetupCode();
    expect(captured.slice(from).filter(l => l.includes('Pair your first device'))).toHaveLength(2);
    expect(pairing.redeem({code: renewed.setupCode, deviceName: 'On time'}, 'c').deviceName).toBe('On time');
  } finally {
    store.db.close();
  }
});

test('redeem failures are rate limited per client address and globally', async () => {
  const store = new Store(tempDir());
  let now = 2_000_000_000_000;
  const pairing = new Pairing(store.db, () => now);
  try {
    const good = pairing.createCode().code;
    for (let i = 0; i < CLIENT_FAILURES; i++)
      expect(() => pairing.redeem({code: 'AAAA-AAAA', deviceName: 'Guess'}, 'attacker')).toThrow('wrong');
    // Locked out even with a correct code; other clients are unaffected.
    expect(() => pairing.redeem({code: good, deviceName: 'Guess'}, 'attacker')).toThrow('Too many wrong pairing codes');
    expect(pairing.redeem({code: good, deviceName: 'Owner'}, 'owner').deviceName).toBe('Owner');
    now += RATE_WINDOW_MS;
    expect(() => pairing.redeem({code: 'AAAA-AAAA', deviceName: 'Guess'}, 'attacker')).toThrow('wrong');

    // 30 failures across many addresses close redemption for everyone for the window.
    for (let i = 1; i < GLOBAL_FAILURES; i++)
      expect(() => pairing.redeem({code: 'not a code', deviceName: 'Guess'}, `spray-${i}`)).toThrow('wrong');
    const next = pairing.createCode().code;
    expect(() => pairing.redeem({code: next, deviceName: 'Owner'}, 'new-client')).toThrow('Too many');
    now += RATE_WINDOW_MS;
    expect(pairing.redeem({code: pairing.createCode().code, deviceName: 'Owner'}, 'new-client').deviceName).toBe(
      'Owner',
    );
  } finally {
    store.db.close();
  }

  // Over HTTP the key is the socket peer: a forged X-Forwarded-For does not bypass it...
  const app = open();
  try {
    for (let i = 0; i < CLIENT_FAILURES; i++)
      expect(
        (
          await call(app, 'POST', '/v1/pairing/redeem', {
            body: {code: 'BBBB-BBBB', deviceName: 'Guess'},
            ip: '198.51.100.7',
            headers: {'X-Forwarded-For': `203.0.113.${i}`},
          })
        ).status,
      ).toBe(401);
    const limited = await call(app, 'POST', '/v1/pairing/redeem', {
      body: {code: 'BBBB-BBBB', deviceName: 'Guess'},
      ip: '198.51.100.7',
      headers: {'X-Forwarded-For': '203.0.113.99'},
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    const body = (await limited.json()) as {code: string; requestId: string; error: string};
    expect(body.code).toBe('pairing_rate_limited');
    expect(body.requestId).toBeString();
    expect((await redeem(app, 'BBBB-BBBB', 'Other', '198.51.100.8')).status).toBe(401);
  } finally {
    await close(app);
  }
  // ...unless TRUST_PROXY says a proxy appends the client address.
  const proxied = open(tempDir(), {TRUST_PROXY: '1'});
  try {
    const attempt = (forwarded: string) =>
      call(proxied, 'POST', '/v1/pairing/redeem', {
        body: {code: 'CCCC-CCCC', deviceName: 'Guess'},
        ip: '10.0.0.2',
        headers: {'X-Forwarded-For': forwarded},
      });
    for (let i = 0; i < CLIENT_FAILURES; i++) expect((await attempt(`1.1.1.${i}, 192.0.2.10`)).status).toBe(401);
    expect((await attempt('9.9.9.9, 192.0.2.10')).status).toBe(429);
    expect((await attempt('192.0.2.11')).status).toBe(401);
  } finally {
    await close(proxied);
  }
});

test('a device token is an owner credential on HTTP and MCP; me/devices mark the caller; revocation is immediate', async () => {
  const app = open(),
    server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'pairing-device-test', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  try {
    const setup = startAndReadSetupCode(app)!.setupCode;
    const mac = (await (await redeem(app, setup, 'Mac')).json()) as {deviceId: string; token: string};
    const code = ((await (await call(app, 'POST', '/v1/pairing/codes', {token: mac.token})).json()) as {code: string})
      .code;
    const phone = (await (await redeem(app, code, 'Phone')).json()) as {deviceId: string; token: string};

    // Owner routes: status and creating an MCP agent credential (the original goal).
    expect((await call(app, 'GET', '/v1/status', {token: mac.token})).status).toBe(200);
    const issued = await call(app, 'POST', '/v1/agent-connections', {
      token: mac.token,
      body: {label: 'Claude', scopes: ['read'], days: 1},
    });
    expect(issued.status).toBe(201);

    expect(await (await call(app, 'GET', '/v1/pairing/me', {token: mac.token})).json()).toEqual({
      device: {id: mac.deviceId, name: 'Mac'},
    });
    expect(await (await call(app, 'GET', '/v1/pairing/me', {token: master})).json()).toEqual({device: null});
    const listed = (await (await call(app, 'GET', '/v1/pairing/devices', {token: phone.token})).json()) as {
      devices: {id: string; name: string; createdAt: number; lastSeenAt: number | null; current: boolean}[];
    };
    expect(listed.devices.map(d => [d.name, d.current])).toEqual([
      ['Mac', false],
      ['Phone', true],
    ]);
    expect(listed.devices[0].createdAt).toBeNumber();
    expect(listed.devices[0].lastSeenAt).toBeNumber();
    const byMaster = (await (await call(app, 'GET', '/v1/pairing/devices', {token: master})).json()) as {
      devices: {current: boolean}[];
    };
    expect(byMaster.devices.every(d => !d.current)).toBe(true);

    // Agent tokens cannot reach pairing management.
    const agent = app.agentTokens.issue({label: 'Agent', scopes: ['read'], days: 1});
    expect((await call(app, 'GET', '/v1/pairing/devices', {token: agent.token})).status).toBe(403);
    expect((await call(app, 'POST', '/v1/pairing/codes', {token: agent.token})).status).toBe(403);

    // MCP owner-only tools.
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + mac.token}},
      }),
    );
    expect((await client.listTools()).tools.map(t => t.name)).toContain('trial_status');
    const status = (await client.callTool({name: 'trial_status', arguments: {}})) as {isError?: boolean};
    expect(status.isError).toBeFalsy();

    // Sync (principal route) accepts the device as owner.
    const sync = await call(app, 'GET', `/v1/sync/episodes/${crypto.randomUUID()}`, {token: mac.token});
    expect(sync.status).not.toBe(401);
    expect(sync.status).not.toBe(403);

    // A console session opened with a device token ends with the device.
    const session = await call(app, 'POST', '/session', {body: {token: mac.token}});
    expect(session.status).toBe(204);
    const cookie = session.headers.get('set-cookie')!.split(';')[0];
    expect((await call(app, 'GET', '/v1/status', {headers: {Cookie: cookie}})).status).toBe(200);
    expect(await (await call(app, 'GET', '/v1/pairing/me', {headers: {Cookie: cookie}})).json()).toEqual({
      device: null,
    });

    // Revocation (here by another device) takes effect on the next request, HTTP and MCP alike.
    expect(
      await (await call(app, 'DELETE', `/v1/pairing/devices/${mac.deviceId}`, {token: phone.token})).json(),
    ).toEqual({revoked: true});
    const refused = await call(app, 'GET', '/v1/status', {token: mac.token});
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as {code: string}).code).toBe('pairing_required');
    expect((await call(app, 'GET', '/v1/status', {headers: {Cookie: cookie}})).status).toBe(401);
    const mcp = await fetch(new URL('/mcp', server.url), {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + mac.token, 'Content-Type': 'application/json'},
      body: '{}',
    });
    expect(mcp.status).toBe(401);
    expect((await call(app, 'DELETE', `/v1/pairing/devices/${mac.deviceId}`, {token: phone.token})).status).toBe(404);

    // Revoking your own device is allowed; the master token keeps working.
    expect((await call(app, 'DELETE', `/v1/pairing/devices/${phone.deviceId}`, {token: phone.token})).status).toBe(200);
    expect((await call(app, 'GET', '/v1/pairing/me', {token: phone.token})).status).toBe(401);
    expect((await call(app, 'GET', '/v1/status', {token: master})).status).toBe(200);
    expect(await (await call(app, 'GET', '/v1/pairing/devices', {token: master})).json()).toEqual({devices: []});
  } finally {
    await client.close();
    server.stop(true);
    await close(app);
  }
});

test('last_seen_at moves at most once a minute and device tokens are redacted from logs', () => {
  const store = new Store(tempDir());
  let now = 3_000_000_000_000;
  const pairing = new Pairing(store.db, () => now);
  try {
    const {token, deviceId} = pairing.redeem({code: pairing.createCode().code, deviceName: 'Mac'}, 'x');
    const seen = () =>
      (store.db.query('SELECT last_seen_at FROM owner_devices WHERE id=?').get(deviceId) as {last_seen_at: number})
        .last_seen_at;
    now += 30_000;
    expect(pairing.verify(token)?.id).toBe(deviceId);
    expect(seen()).toBe(now - 30_000);
    now += 30_000;
    pairing.verify(token);
    expect(seen()).toBe(now);
    expect(pairing.verify(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))).toBeNull();
    expect(pairing.verify('mcp_' + token.slice(4))).toBeNull();
    const from = captured.length;
    log.info('leak test', {note: `token ${token}`, header: `Bearer ${token}`});
    expect(captured.slice(from).join('\n')).not.toContain(token.slice(4));
  } finally {
    store.db.close();
  }
});

test('migration v3 upgrades a v2 database with data intact and adds the pairing tables', () => {
  const dir = tempDir(),
    path = join(dir, 'studio.sqlite');
  const v2 = new Database(path, {create: true});
  migrate(v2, migrations.slice(0, 2));
  expect(schemaVersion(v2)).toBe(2);
  v2.query("INSERT INTO settings VALUES ('kept','1')").run();
  expect(v2.query("SELECT name FROM sqlite_master WHERE name IN ('owner_devices','pairing_codes')").all()).toEqual([]);
  v2.close();

  const store = new Store(dir);
  try {
    expect(schemaVersion(store.db)).toBe(migrations.at(-1)!.version);
    expect(store.get('kept')).toBe(1);
    const columns = (table: string) =>
      (store.db.query(`PRAGMA table_info(${table})`).all() as {name: string}[]).map(c => c.name);
    expect(columns('owner_devices')).toEqual(['id', 'name', 'token_hash', 'created_at', 'last_seen_at', 'revoked_at']);
    expect(columns('pairing_codes')).toEqual(['id', 'kind', 'code_hash', 'created_at', 'expires_at', 'used_at']);
    expect(() => store.db.query("INSERT INTO pairing_codes VALUES ('x','other','h',1,2,NULL)").run()).toThrow();
    // An upgraded service with no devices offers setup.
    expect(new Pairing(store.db).status()).toEqual({setupAvailable: true});
  } finally {
    store.db.close();
  }
});
