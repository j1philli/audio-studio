/** Agent connection access (SEC-7) in the native New connection sheet, against a local service on the
 * granted 127.0.0.1:4318. No provider keys, no provider requests. `--serve` keeps it running for drives.
 * Usage: bun tools/native_agent_scope_fixture.ts macos|ios [--sim <udid>] [--storage <name>] [--serve] */
import {resolve, join} from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  simAt = process.argv.indexOf('--sim'),
  sim = simAt > 0 ? process.argv[simAt + 1] : process.env.EXACT_SIM || '',
  storageAt = process.argv.indexOf('--storage'),
  storage = storageAt > 0 ? process.argv[storageAt + 1] : '';
if (!['macos', 'ios'].includes(host))
  throw new Error(
    'Usage: bun tools/native_agent_scope_fixture.ts macos|ios [--sim <udid>] [--storage <name>] [--serve]',
  );
const dir = await mkdtemp(join(tmpdir(), 'agent-scope-')),
  app = createService({dir, token: 'agent-scope-fixture-only', providerKeys: {}});
const cast = [{name: 'Maya', voiceId: 'fixture', personality: ''}];
// Fixed ids so the test can name each show's rows; the row is what Production.saveShow writes.
const addShow = (id: string, name: string) => {
  app.store.db.query('INSERT INTO shows VALUES (?,?,?)').run(id, 1, JSON.stringify({id, revision: 1, name, cast}));
  return {id};
};
const signal = addShow('5a1e0000-0000-4000-8000-000000000001', 'Signal & Sound'),
  night = addShow('5a1e0000-0000-4000-8000-000000000002', 'Night Shift');
addShow('5a1e0000-0000-4000-8000-000000000003', 'Retired Pilot');
const ep = (show: string, title: string) =>
  app.production.prepare({requestKey: title, showId: show, title, script: 'Maya: Welcome.'}).id;
const pilot = ep(signal.id, 'Pilot'),
  second = ep(signal.id, 'Second take'),
  late = ep(night.id, 'After hours');
// "Retired Pilot" leaves the service between the sheet loading and Create: the real route then refuses it.
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  async fetch(req) {
    if (req.method === 'POST' && new URL(req.url).pathname === '/v1/agent-connections') {
      const body = await req
        .clone()
        .json()
        .catch(() => null);
      if (body?.resources?.shows?.includes('5a1e0000-0000-4000-8000-000000000003'))
        app.store.db.query('DELETE FROM shows WHERE id=?').run('5a1e0000-0000-4000-8000-000000000003');
    }
    return app.fetch(req);
  },
});
const plan = join(root, 'studio/tools/agent-scopes.test.contract');
await Bun.write(
  plan,
  (await Bun.file(join(root, 'tools/agent-scopes.test.contract.in')).text())
    .replaceAll('EP_PILOT', pilot)
    .replaceAll('EP_SECOND', second)
    .replaceAll('EP_NIGHT', late),
);
const stop = async () => {
  server.stop(true);
  await app.closeMcp();
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
  await rm(plan, {force: true});
};
if (process.argv.includes('--serve')) {
  console.log(JSON.stringify({ready: true, pilot, second, late}));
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
      'tools/agent-scopes.test.contract',
      ...(host === 'ios' && sim ? ['--sim', sim] : []),
      ...(storage ? ['--storage', storage] : []),
    ],
    {cwd: root, env: process.env, stdout: 'inherit', stderr: 'inherit'},
  );
  if (await p.exited) throw new Error('agent-scopes.test.contract failed on ' + host);
  const list = app.agentTokens
    .list()
    .map(c => ({label: c.label, scopes: c.scopes, resources: c.resources, revoked: c.revoked}));
  const expected = [
    {
      label: 'Signal editor',
      scopes: ['generate', 'propose', 'read'],
      resources: {
        shows: ['5a1e0000-0000-4000-8000-000000000002', '5a1e0000-0000-4000-8000-000000000001'],
        episodes: [pilot],
      },
      revoked: false,
    },
    {label: 'Short lived', scopes: ['propose', 'read'], resources: null, revoked: true},
    {label: 'Everywhere', scopes: ['propose', 'read'], resources: null, revoked: false},
  ];
  if (JSON.stringify(list) !== JSON.stringify(expected)) throw new Error('Issued connections: ' + JSON.stringify(list));
  console.log(
    JSON.stringify({host, passed: true, connections: list.length, revoked: 1, refusedRetired: true, providerCalls: 0}),
  );
} finally {
  await stop();
}
