/** Imported original -> private verified source archive -> mocked STT -> lexical check -> offline listen. */
import {resolve, join} from 'node:path';
import {readdir, access, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const label = 'n9-transcription-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools', label),
  dir = await mkdtemp(join(tmpdir(), 'native-transcription-'));
let calls = 0;
const app = createService({
  dir,
  token: 'native-transcription-only',
  providerKeys: {xai: 'mock-stt-key'},
  providerTransport: async () => {
    calls++;
    return Response.json(
      {
        text: 'Welcome Maya Hello Eli',
        words: [
          {text: 'Welcome', start: 0, end: 0.4},
          {text: 'Maya', start: 0.5, end: 0.9},
          {text: 'Hello', start: 1, end: 1.3},
          {text: 'Eli', start: 1.4, end: 1.7},
        ],
      },
      {headers: {'x-request-id': 'mock-native-stt'}},
    );
  },
});
app.providerJournal.setLimit('xai', 1000000);
const show = app.production.saveShow({
    name: 'Transcription fixture',
    cast: [{name: 'Maya', voiceId: 'mock', personality: 'Warm'}],
  }),
  episode = app.production.prepare({
    requestKey: 'imported',
    showId: show.id,
    title: 'Imported audio word review',
    script: 'Maya: Welcome Maya. Hello Eli.',
  }),
  server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch});
app.startBackground();
const base = [
  join(root, 'tools/native.sh'),
  'agent',
  host,
  '--json',
  '--chrome',
  'platform',
  ...(host === 'ios' ? ['--sim', sim] : []),
  '--storage',
  label,
];
async function drive(ops: string[], suffix: string) {
  const prefix = host === 'macos' ? ['resize 1100 780'] : [],
    p = Bun.spawn([...base, ...prefix, ...ops], {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'}),
    [exit, text, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Native transcription drive failed ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .slice(prefix.length);
}
const check = (value: unknown, expected: unknown, label: string) => {
  if (JSON.stringify(value) !== JSON.stringify(expected)) throw new Error(label + ': ' + JSON.stringify(value));
};
try {
  await drive(
    [
      'clock data',
      'clock settle',
      'tap library-settings',
      'clock data',
      'clock settle',
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "native-transcription-only"',
      'type token key Escape',
      'tap download',
      'clock data',
      'clock settle',
      'back',
      'clock data',
      'clock settle',
    ],
    '.init',
  );
  let data = join(process.env.HOME!, 'Library/Caches/exact/com.audiostudio.trial/agent', label, 'data');
  if (host === 'ios') {
    data = '';
    const containers = join(
      process.env.HOME!,
      'Library/Developer/CoreSimulator/Devices',
      sim,
      'data/Containers/Data/Application',
    );
    for (const name of await readdir(containers)) {
      const candidate = join(containers, name, 'Library/Caches/exact/com.audiostudio.trial/agent', label, 'data');
      try {
        await access(candidate);
        data = candidate;
        break;
      } catch {}
    }
    if (!data) throw new Error('Owned fixture storage not found');
  }
  const filename = crypto.randomUUID() + '.wav',
    project = {...makeProject(), src: 'episode:' + episode.id, showId: '1'};
  project.assets = [{...project.assets[0], src: 'app:/data/' + filename}];
  await Bun.write(join(data, filename), Bun.file(join(root, 'studio/assets/trial.wav')));
  await Bun.write(join(data, 'project.json'), JSON.stringify(packDocument(openDocument(project))));
  await drive(
    [
      'clock data',
      'clock settle',
      'tap catalog-episode:' + episode.id,
      'clock data',
      'clock settle',
      'tap section-review',
      'clock settle',
      'tap open-transcription',
      'clock data',
      'clock settle',
      'type transcription-provider xai',
      'type transcription-reference "Welcome Maya Hello Eli"',
      'type transcription-reference key Enter',
      'tap transcribe-original',
      'clock data',
      'clock settle',
      'state transcriptionError',
      'clock +1000',
      'clock data',
      'clock settle',
    ],
    '.request',
  );
  await app.provider.worker.tick();
  const ops = [
      'clock data',
      'clock settle',
      'tap transcription-refresh',
      'clock data',
      'clock settle',
      'state transcriptionStatus.complete',
      'state transcriptionStatus.agreement',
      'state transcriptionStatus.alignment',
      'state transcriptionStatus.hash',
      'tap transcription-listen-0',
      'clock data',
      'clock settle',
      'state auditionKind',
      'state auditionActive',
      'tap return-episode',
      'clock data',
      'clock settle',
      'state project.revision',
      'clock +1000',
      'clock data',
      'clock settle',
      'screenshot ' +
        join(root, 'docs/ui-audit/evidence/navigation-n9-transcription-' + host + '.png') +
        (host === 'macos' ? ' window' : ''),
    ],
    result = await drive(ops, '.result'),
    state = (name: string) => result[ops.indexOf('state ' + name)];
  check(state('transcriptionStatus.complete'), true, 'Whole recording complete');
  check(state('transcriptionStatus.agreement'), 1, 'Lexical comparison');
  check(state('transcriptionStatus.alignment'), 'provider-words', 'Actual mock word intervals');
  if (!/^[a-f0-9]{64}$/.test(String(state('transcriptionStatus.hash')))) throw new Error('Missing source hash');
  check(state('auditionKind'), 'transcription', 'One source audition');
  check(state('auditionActive'), true, 'Source plays');
  check(state('project.revision'), 0, 'Listening does not edit');
  check(calls, 1, 'One mocked STT submission');
  check(app.sync.versions.head(episode.id), null, 'Source retention does not publish');
  server.stop(true);
  const offline = await drive(
    [
      'clock data',
      'clock settle',
      'state transcriptionStatus.complete',
      'state transcriptionStatus.text',
      'tap transcription-listen-0',
      'clock data',
      'clock settle',
      'state auditionKind',
    ],
    '.offline',
  );
  check(offline[2], true, 'Offline complete result');
  check(offline[3], 'Welcome Maya Hello Eli', 'Offline transcript');
  check(offline.at(-1), 'transcription', 'Offline source listening');
  check(calls, 1, 'No repeat paid request');
  console.log(
    JSON.stringify({
      host,
      storage: label,
      mockedSTTCalls: calls,
      paidProviderCalls: 0,
      imported: true,
      offline: true,
      headUnpublished: true,
    }),
  );
} finally {
  await app.stopBackground();
  await app.closeMcp();
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
