/** Native sourced music workflow; all catalog/download traffic is mocked, no paid providers. */
import {resolve, join} from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const dir = await mkdtemp(join(tmpdir(), 'native-music-')),
  id = '11111111-1111-4111-8111-111111111111';
let downloads = 0,
  catalogCalls = 0;
const item = {
  id,
  title: 'Maya & Eli · test bed',
  creator: 'Fixture musician',
  url: 'https://audio.example/bed.wav',
  foreign_landing_url: 'https://catalog.example/bed',
  license: 'by',
  license_version: '4.0',
  license_url: 'https://creativecommons.org/licenses/by/4.0/',
  attribution: 'Credit Fixture musician',
  duration: 22000,
};
const app = createService({
    dir,
    token: 'native-music-only',
    musicTransport: async url => {
      catalogCalls++;
      return Response.json(String(url).includes('?') ? {page: 1, page_count: 1, results: [item]} : item);
    },
    musicDownload: async () => {
      downloads++;
      return new Response(Bun.file(join(root, 'studio/assets/trial.wav')));
    },
  }),
  server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch});
try {
  const label = 'n9-music-' + host + '-' + crypto.randomUUID().slice(0, 8),
    proc = Bun.spawn(
      [
        join(root, 'tools/native.sh'),
        'agent',
        host,
        '--chrome',
        'platform',
        ...(host === 'ios' ? ['--sim', sim] : []),
        '--storage',
        label,
        '--test',
        join(root, 'tools/native-music.test.contract'),
      ],
      {cwd: root, env: process.env, stdout: 'inherit', stderr: 'inherit'},
    ),
    exit = await proc.exited;
  if (exit) throw new Error('Native music workflow failed.');
  if (downloads !== 1) throw new Error('Repeated placement downloaded the original again.');
  console.log(JSON.stringify({host, downloads, catalogCalls, providerCalls: 0, storage: label}));
} finally {
  await app.closeMcp();
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
