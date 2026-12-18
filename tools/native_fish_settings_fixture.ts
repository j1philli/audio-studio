/** Settings › Providers & limits for Fish Audio (docs/providers/FISH-SETTINGS.md) in the native app,
 * against a stand-in service on the granted 127.0.0.1:4318: not connected, Connect then approval
 * noticed by the 3 s check, the account and Refresh, the credit limit, Usage, Disconnect, and the
 * check giving up after 3 minutes. The stand-in answers only the routes these screens read; it needs
 * nothing from service/ and calls neither the deployed service nor Fish. Connect calls openURL, which
 * the iOS simulator's agent journals but the Mac host hands to the owner's real browser, so the
 * Connect flow (fish-settings-connect.test.contract.in) runs on iOS only; on macOS the stand-in
 * starts connected and nothing taps Connect or Reconnect. Never drive Connect on the Mac host.
 * Usage: bun tools/native_fish_settings_fixture.ts macos|ios [--sim <udid>] [--serve] */
import {resolve, join} from 'node:path';
import {rm} from 'node:fs/promises';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  simAt = process.argv.indexOf('--sim'),
  sim = simAt > 0 ? process.argv[simAt + 1] : process.env.EXACT_SIM || '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host))
  throw new Error('Usage: bun tools/native_fish_settings_fixture.ts macos|ios [--sim <udid>] [--serve]');

const TOKEN = 'fish-settings-fixture-only';
const refuse = (status: number, code: string, error: string) =>
  Response.json({error, code, requestId: crypto.randomUUID()}, {status});
// The service's Fish state. The first Connect is approved on fish.audio by the second status
// check after it; a later Connect is never approved, so the app's 3-minute check gives up.
const fish = {
  connected: false,
  approved: false,
  connects: 0,
  checksSinceConnect: 0,
  // null is No limit (saved as cap "unlimited"): cap, available and budget then read null.
  cap: 10000 as number | null,
  used: 1200,
  reserved: 300,
  revision: 1,
  account: null as null | {plan: string; remaining: number; perCallTextLimit: number; checkedAt: number},
  accountError: '',
  refreshes: 0,
  disconnects: 0,
  limitChangedAt: null as number | null,
  limitChangedBy: null as string | null,
};
const saves: unknown[] = [];
const providers = () => ({
  revision: fish.revision,
  providers: [
    {
      provider: 'fish',
      configured: fish.connected,
      error: '',
      managedKey: false,
      unit: 'credits',
      cap: fish.cap,
      used: fish.used,
      reserved: fish.reserved,
      charged: fish.used,
      available: fish.cap === null ? null : Math.max(0, fish.cap - fish.used - fish.reserved),
      limitChangedAt: fish.limitChangedAt,
      limitChangedBy: fish.limitChangedBy,
      account: fish.connected ? fish.account : null,
      accountError: fish.connected ? fish.accountError : '',
    },
    {
      provider: 'openai',
      configured: false,
      error: '',
      managedKey: false,
      unit: 'usd_micros',
      cap: 0,
      used: 0,
      reserved: 0,
      charged: 0,
      available: 0,
    },
    {
      provider: 'xai',
      configured: false,
      error: '',
      managedKey: false,
      unit: 'usd_micros',
      cap: 0,
      used: 0,
      reserved: 0,
      charged: 0,
      available: 0,
    },
  ],
});

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  async fetch(req) {
    const url = new URL(req.url),
      path = url.pathname;
    if (req.method === 'GET' && path === '/v1/pairing/status') return Response.json({setupAvailable: false});
    // Screenshot drives (--serve) set the state they show.
    if (req.method === 'POST' && path === '/__fixture') {
      Object.assign(fish, await req.json());
      return Response.json(fish);
    }
    if ((req.headers.get('authorization') || '') !== `Bearer ${TOKEN}`)
      return refuse(401, 'unauthorized', 'Unauthorized.');
    if (req.method === 'GET' && path === '/v1/pairing/me') return Response.json({device: null});
    if (req.method === 'GET' && path === '/v1/library')
      return Response.json({
        shows: [{id: 'show-fixture', revision: 1, name: 'Signal & Sound', cast: []}],
        episodes: [],
      });
    if (req.method === 'GET' && path === '/v1/status') {
      if (fish.connects === 1 && !fish.approved && ++fish.checksSinceConnect >= 2) {
        fish.approved = true;
        fish.connected = true;
        fish.account = {plan: 'Plus', remaining: 182345, perCallTextLimit: 2000, checkedAt: Date.now() - 150000};
      }
      return Response.json({
        connected: fish.connected,
        budget: fish.cap,
        reserved: fish.used + fish.reserved,
        jobs: [],
      });
    }
    if (req.method === 'GET' && path === '/v1/providers') {
      if (url.searchParams.get('refresh') === 'fish') {
        fish.refreshes++;
        // The first Refresh reads a new balance; the second finds Fish not answering and keeps it.
        if (fish.refreshes === 1 && fish.account)
          fish.account = {...fish.account, remaining: 181900, checkedAt: Date.now()};
        else fish.accountError = 'Fish Audio didn’t answer, so this is the last balance it gave.';
      }
      return Response.json(providers());
    }
    if (req.method === 'POST' && path === '/v1/providers/settings') {
      const body = await req.json().catch(() => ({}));
      saves.push(body);
      if (body.expectedRevision !== fish.revision)
        return refuse(409, 'revision_conflict', 'Provider settings changed. Review them and try again.');
      if (body.provider !== 'fish' || body.key?.action !== 'keep')
        return refuse(400, 'invalid_request', 'Fish Audio has no key to change.');
      if (body.cap !== 'unlimited' && (!Number.isSafeInteger(body.cap) || body.cap < 0 || body.cap > 1_000_000_000))
        return refuse(400, 'invalid_request', 'The limit must be between 0 and 1,000,000,000 credits.');
      const cap = body.cap === 'unlimited' ? null : body.cap;
      if (fish.cap !== cap) Object.assign(fish, {limitChangedAt: Date.now(), limitChangedBy: 'Josh’s Mac'});
      fish.cap = cap;
      fish.revision++;
      return Response.json(providers());
    }
    if (req.method === 'POST' && path === '/connect') {
      fish.connects++;
      fish.checksSinceConnect = 0;
      return Response.json({url: 'https://fish.audio/oauth/authorize?client_id=fixture&state=fixture'});
    }
    if (req.method === 'POST' && path === '/v1/fish/disconnect') {
      fish.disconnects++;
      fish.connected = false;
      fish.account = null;
      fish.accountError = '';
      return Response.json({connected: false});
    }
    if (req.method === 'GET' && path === '/v1/agent-connections') return Response.json({connections: []});
    if (req.method === 'GET' && path === '/v1/provider-tasks') return Response.json({items: [], next: null});
    return refuse(404, 'not_found', 'Not found.');
  },
});

// Connect calls openURL: on the Mac host that opens the owner's real browser, so the Connect flow
// runs on the iOS simulator only (the agent journals the URL there). The rest starts connected.
const plans = ['fish-settings-connect', 'fish-settings'].map(name => join(root, `studio/tools/${name}.test.contract`));
for (const plan of plans)
  await Bun.write(plan, await Bun.file(join(root, 'tools', plan.split('/').pop() + '.in')).text());
const stop = async () => {
  server.stop(true);
  for (const plan of plans) await rm(plan, {force: true});
};
/** The service as if fish.audio had approved Connect: signed in, with a balance read 2.5 minutes ago. */
const connectedState = () =>
  Object.assign(fish, {
    connected: true,
    approved: true,
    account: {plan: 'Plus', remaining: 182345, perCallTextLimit: 2000, checkedAt: Date.now() - 150000},
    accountError: '',
  });
if (process.argv.includes('--serve')) {
  console.log(JSON.stringify({ready: true, token: TOKEN}));
  process.once('SIGINT', () => stop().then(() => process.exit(0)));
  process.once('SIGTERM', () => stop().then(() => process.exit(0)));
  await new Promise(() => {});
}
const run = async (file: string) => {
  const p = Bun.spawn(
    [
      join(root, 'tools/native.sh'),
      'test',
      host,
      `tools/${file}.test.contract`,
      ...(host === 'ios' ? ['--sim', sim] : []),
    ],
    {cwd: root, env: process.env, stdout: 'inherit', stderr: 'inherit'},
  );
  if (await p.exited) throw new Error(`${file}.test.contract failed on ${host}`);
};
try {
  const check = (a: unknown, b: unknown, label: string) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
      throw new Error(label + ': ' + JSON.stringify(a) + ' != ' + JSON.stringify(b));
  };
  if (host === 'ios') {
    await run('fish-settings-connect');
    check(fish.connects, 2, 'Connect asked for a fish.audio address twice');
    check(fish.disconnects, 1, 'The give-up test disconnected first');
  }
  const disconnectsBefore = fish.disconnects;
  connectedState();
  await run('fish-settings');
  check(
    saves,
    [
      {expectedRevision: 1, provider: 'fish', key: {action: 'keep'}, cap: 25000},
      {expectedRevision: 2, provider: 'fish', key: {action: 'keep'}, cap: 'unlimited'},
      {expectedRevision: 3, provider: 'fish', key: {action: 'keep'}, cap: 30000},
    ],
    'Three credit-limit saves (a limit, No limit, a limit again), each with the key kept',
  );
  check(
    fish.connects,
    host === 'ios' ? 2 : 0,
    host === 'ios' ? 'No Connect outside the Connect file' : 'No Connect (openURL) on the Mac',
  );
  check(fish.disconnects - disconnectsBefore, 1, 'Disconnect after confirming only');
  check(fish.refreshes, 2, 'Refresh asked for a fresh balance twice');
  console.log(
    JSON.stringify({host, passed: true, saves: saves.length, connects: fish.connects, fishCalls: 0, providerCalls: 0}),
  );
} finally {
  await stop();
}
