/** Native owner authorization after an uncertain candidate; isolated mocked provider only. */
import {resolve, join} from 'node:path';
const root = resolve(import.meta.dir, '..'),
  bun = join(root, '.tools/bun/bun-darwin-aarch64/bun'),
  host = process.argv[2],
  sim = process.env.EXACT_SIM || '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const label = 'n9-uncertain-' + host + '-' + crypto.randomUUID().slice(0, 8),
  server = Bun.spawn([bun, 'tools/native_review_fixture.ts', '--uncertain-take'], {
    cwd: root,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  }),
  errors = new Response(server.stderr).text();
try {
  const reader = server.stdout.getReader(),
    first = await reader.read();
  reader.releaseLock();
  if (first.done || !new TextDecoder().decode(first.value).includes('Local mocked service ready'))
    throw new Error('Mock service did not become ready');
  const child = Bun.spawn(
      [
        'tools/native.sh',
        'agent',
        host,
        '--chrome',
        'platform',
        ...(host === 'ios' ? ['--sim', sim] : []),
        '--storage',
        label,
        '--test',
        'tools/n5-native-preflight.test.contract',
      ],
      {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'},
    ),
    [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
  await Bun.write(join(root, '.tools', label + '.log'), out);
  await Bun.write(join(root, '.tools', label + '.stderr'), err);
  if (exit) throw new Error('Native uncertain-candidate authorization failed');
  console.log(JSON.stringify({host, storage: label, passed: true, paidProviderCalls: 0}));
} finally {
  server.kill('SIGTERM');
  await server.exited;
  await Bun.write(join(root, '.tools', label + '-server.stderr'), await errors);
}
