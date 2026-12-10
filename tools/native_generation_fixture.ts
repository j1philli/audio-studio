/** Native script -> cast -> Generate -> closed-app completion -> cached editor.
 * All speech and downloads are mocked; no real provider request or credit spend. */
import {resolve, join} from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {SAMPLE_SCRIPT, parseScript} from '../studio/script';
const turns = parseScript(SAMPLE_SCRIPT).lines.length;
const root = resolve(import.meta.dir, '..'),
  host = process.argv[2],
  sim = process.env.EXACT_SIM || '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const dir = await mkdtemp(join(tmpdir(), 'native-generation-')),
  label = 'ui-generation-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools', label);
let syntheses = 0,
  downloads = 0;
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        required: ['text', 'voice_id'],
        properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
        additionalProperties: false,
      },
    },
  ],
  call: async () => {
    syntheses++;
    return {structuredContent: {audio_url: 'https://fixture.invalid/local.wav'}};
  },
} as any;
const app = createService({dir, token: 'native-generation-only', fish});
app.store.set('oauth.tokens', {access_token: 'mock-token-never-sent', token_type: 'Bearer'});
app.worker.download = async () => {
  downloads++;
  return new Response(Bun.file(join(root, 'studio/assets/trial.wav')));
};
const server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch});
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
const settled = ['clock data', 'clock settle'];
function check(actual: unknown, expected: unknown, name: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(name + ': ' + JSON.stringify(actual) + ' != ' + JSON.stringify(expected));
}
async function drive(ops: string[], suffix: string) {
  const p = Bun.spawn([...base, '--url', '/shows', ...ops], {
    cwd: root,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exit, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  await Bun.write(out + suffix + '.log', stdout);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Native generation drive failed ' + suffix);
  const replies = stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  const hatches = replies.at(-1);
  for (const key of ['limited', 'dropped', 'abandoned', 'rejected', 'refused']) check(hatches[key], 0, key);
  check(hatches.unhandled, [], 'Unhandled');
  check(hatches.platform, [], 'Platform');
  return replies;
}
try {
  const ops = [
    ...settled,
    'tap library-settings',
    ...settled,
    'type endpoint "http://127.0.0.1:4318"',
    'tap use-token',
    'type token "native-generation-only"',
    'type token key Enter',
    'tap connect-service',
    ...settled,
    'state production.connected',
    'back',
    ...settled,
    'tap show-1',
    ...settled,
    'tap catalog-draft:1:1',
    ...settled,
    'type episode-title "Native generation workflow"',
    'type episode-title key Enter',
    ...settled,
    'type episode-script ' + JSON.stringify(SAMPLE_SCRIPT),
    ...settled,
    ...(host === 'ios' ? ['tap dismiss-keyboard', ...settled] : ['type episode-script key Tab']),
    'tap production-cast',
    ...settled,
    'type voice-Maya "fixture-maya"',
    'type voice-Maya key Enter',
    ...settled,
    'type voice-Eli "fixture-eli"',
    'type voice-Eli key Enter',
    ...settled,
    'tap production-generate',
    ...settled,
    'clock +1500 real', // a live change, no button
    ...settled,
    'state production.generationReady',
    'tap prepare-episode',
    ...settled,
    'state production.episodeId',
    'tap generate-episode',
    ...settled,
    'state productionTab',
    'state project.src',
    'state hatches',
  ];
  const first = await drive(ops, '.queue'),
    episode = String(first[ops.indexOf('state production.episodeId')]);
  check(first[ops.indexOf('state production.connected')], true, 'Service pairing refreshes readiness immediately');
  check(first[ops.indexOf('state production.generationReady')], true, 'Connected mocked provider');
  check(first[ops.indexOf('state productionTab')], 'generate', 'Generate keeps its stage');
  check(first[ops.indexOf('state project.src')], 'assets/trial.wav', 'Queue does not replace editor');
  const queued = app.production.episode(episode);
  check(queued.lines.length, turns, 'Provided Maya/Eli turns');
  const jobOps = [
    ...settled,
    'tap show-1',
    ...settled,
    'tap catalog-episode:' + episode,
    ...settled,
    'state catalogWorkEpisode',
    'state catalogWorkItem.0.kind',
    'state hatches',
  ];
  const job = await drive(jobOps, '.job');
  check(job[jobOps.indexOf('state catalogWorkEpisode')], episode, 'Catalog opens the selected work');
  check(job[jobOps.indexOf('state catalogWorkItem.0.kind')], 'job', 'Queued work stays separate from playable audio');
  // Every drive closes the native client. Finish its durable queued work while both apps are closed.
  for (let n = 0; n < 8 && app.production.episode(episode).status !== 'ready_for_review'; n++) await app.worker.tick();
  check(app.production.episode(episode).status, 'ready_for_review', 'Closed-app completion');
  check(syntheses, turns, 'Exactly one mocked synthesis per turn');
  check(downloads, turns, 'Each recording retained once');
  const openOps = [
    ...settled,
    'tap library-settings',
    ...settled,
    'tap connect-service',
    ...settled,
    'back',
    ...settled,
    'tap show-1',
    ...settled,
    'tap catalog-episode:' + episode,
    ...settled,
    'state project.src',
    'state workspace.clips.length',
    'state workspace.tracks.length',
    'tap clip-2',
    ...settled,
    'state focusedClip',
    'state workspace.clips.1.speaker',
    'state hatches',
  ];
  const opened = await drive(openOps, '.open');
  check(opened[openOps.indexOf('state project.src')], 'episode:' + episode, 'Ready audio opens its episode');
  check(opened[openOps.indexOf('state workspace.clips.length')], turns, 'One editable recording per turn');
  check(opened[openOps.indexOf('state workspace.tracks.length')], 2, 'Separate recurring speakers');
  check(opened[openOps.indexOf('state focusedClip')], '2', 'Second clip addressed');
  check(opened[openOps.indexOf('state workspace.clips.1.speaker')], 'Eli', 'Eli owns the selected clip');
  server.stop(true);
  const offlineOps = [
    ...settled,
    'tap show-1',
    ...settled,
    'tap catalog-episode:' + episode,
    ...settled,
    'state project.src',
    'state workspace.clips.length',
    'state hatches',
  ];
  const offline = await drive(offlineOps, '.offline');
  check(offline[offlineOps.indexOf('state project.src')], 'episode:' + episode, 'Cached episode opens offline');
  check(offline[offlineOps.indexOf('state workspace.clips.length')], turns, 'Offline recordings retained');
  check(syntheses, turns, 'Reopening never generates again');
  const result = {
    host,
    storage: label,
    episode,
    mockedSyntheses: syntheses,
    downloads,
    closedAppCompletion: true,
    offline: true,
    paidProviderCalls: 0,
  };
  await Bun.write(out + '.result.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await app.stopBackground();
  await app.closeMcp();
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
