/** Device pairing (docs/pairing/API.md) in native Settings, against a stand-in pairing service on the
 * granted 127.0.0.1:4318: redeem refusals and success, the paired state, Pair another device's code,
 * Paired devices and revoking, Agent connections once paired. The stand-in answers only the routes
 * these screens read; it needs nothing from service/. No provider calls.
 * Usage: bun tools/native_pairing_fixture.ts macos|ios [--sim <udid>] [--serve] */
import {resolve, join} from 'node:path';
import {rm} from 'node:fs/promises';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  simAt = process.argv.indexOf('--sim'),
  sim = simAt > 0 ? process.argv[simAt + 1] : process.env.EXACT_SIM || '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host))
  throw new Error('Usage: bun tools/native_pairing_fixture.ts macos|ios [--sim <udid>] [--serve]');

const MASTER = 'pairing-fixture-master';
// The setup code works while no device is paired; the others stand for codes a paired device made.
const SETUP = 'HJKM2345',
  codes = new Set(['ABCD2345', 'BCDE2345']),
  issued = ['NPQR2345', 'NPQR2346', 'NPQR2347', 'NPQR2348', 'NPQR2349'];
type Device = {id: string; name: string; token: string; createdAt: number; lastSeenAt: number; revoked: boolean};
const devices: Device[] = [],
  redeemed: {code: string; deviceName: string}[] = [];
let setupUsed = false,
  made = 0;
const live = () => devices.filter(d => !d.revoked);
const refuse = (status: number, code: string, error: string) =>
  Response.json({error, code, requestId: crypto.randomUUID()}, {status});
const caller = (req: Request) => {
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (bearer === MASTER) return {device: null as Device | null};
  const device = live().find(d => d.token === bearer);
  if (!device) return undefined;
  device.lastSeenAt = Date.now();
  return {device};
};

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  async fetch(req) {
    const url = new URL(req.url),
      path = url.pathname;
    if (req.method === 'GET' && path === '/v1/pairing/status')
      return Response.json({setupAvailable: live().length === 0});
    if (req.method === 'POST' && path === '/v1/pairing/redeem') {
      const body = await req.json().catch(() => ({}));
      const code = String(body.code || '')
        .toUpperCase()
        .replace(/[\s-]+/g, '');
      if (code === 'MANYTRYS') return refuse(429, 'pairing_rate_limited', 'Too many pairing attempts.');
      const setup = code === SETUP && !setupUsed && live().length === 0;
      if (!setup && !codes.has(code)) return refuse(401, 'pairing_code_invalid', 'Invalid pairing code.');
      if (setup) setupUsed = true;
      else codes.delete(code);
      const name = String(body.deviceName || '').slice(0, 80);
      redeemed.push({code, deviceName: name});
      const device = {
        id: 'dev-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        name,
        token: 'dev_' + crypto.randomUUID(),
        createdAt: Date.now(),
        lastSeenAt: Date.now() - 3 * 3600000,
        revoked: false,
      };
      devices.push(device);
      return Response.json({deviceId: device.id, deviceName: device.name, token: device.token});
    }
    const who = caller(req);
    if (!who) return refuse(401, 'unauthorized', 'Unauthorized.');
    if (req.method === 'GET' && path === '/v1/pairing/me')
      return Response.json({device: who.device ? {id: who.device.id, name: who.device.name} : null});
    if (req.method === 'POST' && path === '/v1/pairing/codes') {
      const code = issued[made++ % issued.length];
      codes.add(code);
      return Response.json({code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt: Date.now() + 10 * 60000});
    }
    if (req.method === 'GET' && path === '/v1/pairing/devices')
      return Response.json({
        devices: live().map(d => ({
          id: d.id,
          name: d.name,
          createdAt: d.createdAt,
          lastSeenAt: d.lastSeenAt,
          current: d.id === who.device?.id,
        })),
      });
    const revoke = /^\/v1\/pairing\/devices\/([^/]+)$/.exec(path);
    if (req.method === 'DELETE' && revoke) {
      const device = live().find(d => d.id === revoke[1]);
      if (!device) return refuse(404, 'not_found', 'No such device.');
      device.revoked = true;
      return Response.json({revoked: true});
    }
    if (req.method === 'GET' && path === '/v1/library')
      return Response.json({
        shows: [{id: 'show-fixture', revision: 1, name: 'Signal & Sound', cast: []}],
        episodes: [],
      });
    if (req.method === 'GET' && path === '/v1/status') return Response.json({connected: true, budget: 0, reserved: 0});
    if (req.method === 'GET' && path === '/v1/providers') return Response.json({providers: []});
    if (req.method === 'GET' && path === '/v1/agent-connections') return Response.json({connections: []});
    return refuse(404, 'not_found', 'Not found.');
  },
});

const plan = join(root, 'studio/tools/pairing.test.contract');
await Bun.write(plan, await Bun.file(join(root, 'tools/pairing.test.contract.in')).text());
const stop = async () => {
  server.stop(true);
  await rm(plan, {force: true});
};
if (process.argv.includes('--serve')) {
  console.log(JSON.stringify({ready: true, setupCode: 'HJKM-2345', codes: [...codes]}));
  process.once('SIGINT', () => stop().then(() => process.exit(0)));
  process.once('SIGTERM', () => stop().then(() => process.exit(0)));
  await new Promise(() => {});
}
try {
  const p = Bun.spawn(
    [
      join(root, 'tools/native.sh'),
      'test',
      host,
      'tools/pairing.test.contract',
      ...(host === 'ios' ? ['--sim', sim] : []),
    ],
    {cwd: root, env: process.env, stdout: 'inherit', stderr: 'inherit'},
  );
  if (await p.exited) throw new Error('pairing.test.contract failed on ' + host);
  const names = redeemed.map(r => r.deviceName),
    revoked = devices.filter(d => d.revoked).map(d => d.id);
  if (JSON.stringify(names) !== JSON.stringify(['First iPhone', 'Kitchen Mac', 'Test Phone']))
    throw new Error('Redeemed device names: ' + JSON.stringify(names));
  if (JSON.stringify(revoked) !== JSON.stringify(['dev-first-iphone', 'dev-test-phone']))
    throw new Error('Revoked devices: ' + JSON.stringify(revoked));
  console.log(JSON.stringify({host, passed: true, redeemed: names.length, revoked: revoked.length, providerCalls: 0}));
} finally {
  await stop();
}
