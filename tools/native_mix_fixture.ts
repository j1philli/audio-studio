/**
 * W10 native check: a generated episode with [GAP], [AD BREAK] and [CHAPTER] cues opens with point
 * markers on the score and the Arrange timeline. A local service on :4318 with a mocked Fish (no real
 * provider request or credit spend); every line's audio is the bundled trial recording.
 *
 *   bun tools/native_mix_fixture.ts macos|ios [--sim <udid>]
 */
import {resolve, join} from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  simAt = process.argv.indexOf('--sim'),
  sim = simAt > 0 ? process.argv[simAt + 1] : (process.env.EXACT_SIM ?? '');
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
if (host === 'ios' && !sim) throw new Error('Pass --sim <udid> for iOS.');
const dir = await mkdtemp(join(tmpdir(), 'native-mix-'));
let syntheses = 0;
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
const app = createService({dir, token: 'w10-mix-fixture-only', fish});
app.worker.download = async () => new Response(Bun.file(join(root, 'studio/assets/trial.wav')));
const show = app.production.saveShow({
  name: 'W10 Mix Fixture',
  cast: [{name: 'Maya', voiceId: 'fixture-local', personality: 'Local system voice fixture'}],
});
const ep = app.production.prepare({
  requestKey: 'w10-native-mix',
  showId: show.id,
  title: 'Gaps and breaks',
  script: '[GAP 3]\n[AD BREAK: Mid-roll 1]\n[CHAPTER: Part one]\nMaya: A local fixture line, not Fish audio. [PAUSE 1]',
  pause: 0.5,
  adBreakGap: 2,
});
await app.production.generate(ep.id, 1);
await app.worker.tick();
await app.worker.tick();
if (app.production.episode(ep.id).status !== 'ready_for_review') throw new Error('Fixture failed to generate.');
const plan = (await Bun.file(join(root, 'tools/native-mix.test.contract.in')).text())
    .replaceAll('EPISODE', ep.id)
    .replaceAll('SHOWID', show.id),
  file = join(root, '.tools', `w10-native-mix-${host}.test.contract`);
await Bun.write(file, plan);
const server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch});
try {
  const label = 'w10-mix-' + host + '-' + crypto.randomUUID().slice(0, 8),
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
        file,
      ],
      {cwd: root, env: process.env, stdout: 'inherit', stderr: 'inherit'},
    ),
    exit = await proc.exited;
  if (exit) throw new Error('Native mix marker check failed.');
  console.log(JSON.stringify({host, syntheses, providerCalls: 'mocked', storage: label}));
} finally {
  await app.closeMcp();
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
  await rm(file, {force: true});
}
