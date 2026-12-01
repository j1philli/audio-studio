import {afterEach, expect, test} from 'bun:test';
import {answer} from '../app';
import {lastSeen, normalizePairingCode} from '../pairing';

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const secrets = () => {
  const kept = new Map<string, string>();
  return {
    kept,
    store: {
      get: (k: string) => kept.get(k) ?? null,
      set: (k: string, v: string) => void kept.set(k, v),
      forget: (k: string) => void kept.delete(k),
    } as any,
  };
};
const serve = (route: (method: string, path: string, auth: string, body: any) => [number, unknown]) => {
  const seen: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input)),
      method = init.method || 'GET',
      auth = new Headers(init.headers).get('authorization') || '';
    seen.push(`${method} ${url.pathname} ${auth}`);
    const [status, body] = route(method, url.pathname, auth, init.body ? JSON.parse(String(init.body)) : undefined);
    return Response.json(body, {status, headers: {date: new Date(1_000_000_000_000).toUTCString()}});
  }) as typeof fetch;
  return seen;
};
const storage = {} as any;
const E = 'http://127.0.0.1:4318';

test('a code is compared without case, spaces or hyphens', () => {
  expect(normalizePairingCode('abcd-2345')).toBe('ABCD2345');
  expect(normalizePairingCode(' ab cd 23 45 ')).toBe('ABCD2345');
});

test('redeeming stores the device credential under trial.service and sends no credential', async () => {
  const {kept, store} = secrets();
  let sent: any;
  const seen = serve((method, path, _auth, body) => {
    sent = body;
    return method === 'POST' && path === '/v1/pairing/redeem'
      ? [200, {deviceId: 'd1', deviceName: body.deviceName, token: 'dev_secret'}]
      : [404, {}];
  });
  expect(await answer('redeemPairing', [E, 'abcd-2345', ' iPhone '], store, storage)).toEqual({ok: true, error: ''});
  expect(sent).toEqual({code: 'ABCD2345', deviceName: 'iPhone'});
  expect(seen).toEqual(['POST /v1/pairing/redeem ']);
  expect(kept.get('trial.service')).toBe('dev_secret');
});

test('refused codes read in plain words and keep no credential', async () => {
  const {kept, store} = secrets();
  serve(() => [401, {error: 'Invalid', code: 'pairing_code_invalid'}]);
  expect((await answer('redeemPairing', [E, 'ABCD2345', 'Mac'], store, storage)).error).toBe(
    'That code didn’t work. It may be mistyped, already used or expired.',
  );
  serve(() => [429, {error: 'Slow down', code: 'pairing_rate_limited'}]);
  expect((await answer('redeemPairing', [E, 'ABCD2345', 'Mac'], store, storage)).error).toBe(
    'Too many tries. Wait a few minutes.',
  );
  expect((await answer('redeemPairing', [E, 'ABC1', 'Mac'], store, storage)).error).toBe(
    'Enter the 8-character code, like ABCD-2345.',
  );
  globalThis.fetch = (async () => {
    throw new TypeError('Network');
  }) as any;
  expect((await answer('redeemPairing', [E, 'ABCD2345', 'Mac'], store, storage)).error).toBe(
    'Couldn’t reach 127.0.0.1:4318. Check the address and your connection, then try again. (Details: TypeError: Network)',
  );
  expect(kept.has('trial.service')).toBe(false);
});

test('the pairing state names this device, or asks for setup when nothing is stored', async () => {
  const {kept, store} = secrets();
  serve((_m, path) => (path === '/v1/pairing/status' ? [200, {setupAvailable: true}] : [404, {}]));
  expect(await answer('pairingState', [E], store, storage)).toMatchObject({
    paired: false,
    setupKnown: true,
    setupAvailable: true,
  });
  kept.set('trial.service', 'dev_secret');
  const seen = serve((_m, path) =>
    path === '/v1/pairing/me' ? [200, {device: {id: 'd1', name: 'Studio Mac'}}] : [404, {}],
  );
  expect(await answer('pairingState', [E], store, storage)).toMatchObject({
    paired: true,
    deviceName: 'Studio Mac',
    viaToken: false,
  });
  expect(seen).toEqual(['GET /v1/pairing/me Bearer dev_secret']);
  serve(() => [200, {device: null}]);
  expect(await answer('pairingState', [E], store, storage)).toMatchObject({paired: true, viaToken: true});
  serve(() => [401, {}]);
  expect(await answer('pairingState', [E], store, storage)).toMatchObject({
    paired: false,
    notice: 'This device was unpaired. Pair it again to reconnect.',
  });
});

test('a one-time code counts its minutes on the service clock; revoking this device forgets it', async () => {
  const {kept, store} = secrets();
  expect((await answer('createPairingCode', [E, 0], store, storage)).error).toBe('Pair this device in Settings first.');
  kept.set('trial.service', 'dev_secret');
  serve(() => [200, {code: 'NPQR-2345', expiresAt: 1_000_000_000_000 + 600_000}]);
  expect(await answer('createPairingCode', [E, 5], store, storage)).toEqual({
    ok: true,
    error: '',
    code: 'NPQR-2345',
    minutes: 10,
  });
  const seen = serve(() => [200, {revoked: true}]);
  expect(await answer('revokePairedDevice', [E, 'other', false], store, storage)).toEqual({
    ok: true,
    error: '',
    current: false,
  });
  expect(kept.get('trial.service')).toBe('dev_secret');
  expect(await answer('revokePairedDevice', [E, 'mine', true], store, storage)).toEqual({
    ok: true,
    error: '',
    current: true,
  });
  expect(seen).toEqual([
    'DELETE /v1/pairing/devices/other Bearer dev_secret',
    'DELETE /v1/pairing/devices/mine Bearer dev_secret',
  ]);
  expect(kept.has('trial.service')).toBe(false);
});

test('paired devices say when each was last seen', async () => {
  const {kept, store} = secrets();
  kept.set('trial.service', 'dev_secret');
  const now = 1_000_000_000_000;
  serve(() => [
    200,
    {
      devices: [
        {id: 'a', name: 'iPhone', createdAt: now, lastSeenAt: now - 5000, current: true},
        {id: 'b', name: 'Mac', createdAt: now, lastSeenAt: now - 3 * 3600000, current: false},
      ],
    },
  ]);
  expect(await answer('pairedDevices', [E], store, storage)).toEqual({
    ok: true,
    error: '',
    devices: [
      {id: 'a', name: 'iPhone', lastSeen: 'Active now', current: true},
      {id: 'b', name: 'Mac', lastSeen: 'Last seen 3 hours ago', current: false},
    ],
  });
  expect(lastSeen(now - 20 * 60000, now)).toBe('Last seen 20 minutes ago');
  expect(lastSeen(now - 30 * 3600000, now)).toBe('Last seen yesterday');
});
