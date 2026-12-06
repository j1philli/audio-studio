import {createService} from '../service/server';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
const dir = mkdtempSync(`${tmpdir()}/n5-native-review-`),
  audio = await Bun.file('studio/assets/trial.wav').arrayBuffer();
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
  call: async () => ({structuredContent: {audio_url: 'https://fixture.invalid/local.wav'}}),
} as any;
const app = createService({dir, token: 'fixture-test-only', fish});
app.worker.download = async () => new Response(audio);
const show = app.production.saveShow({
  name: 'Native Review Fixture',
  cast: [{name: 'Maya', voiceId: 'fixture-local', personality: 'Local system voice fixture'}],
});
const ep = app.production.prepare({
  requestKey: 'native-review-fixture',
  showId: show.id,
  title: 'Local Notes Sync Fixture',
  // Two spoken turns, so line labels (L1, L2) and an L-number search have something to tell apart.
  script: 'Maya: This is a local native review test, not Fish-generated audio.\n\nMaya: A second line, still local.',
  pause: 0,
});
await app.production.generate(ep.id, 1);
for (let i = 0; i < 10 && app.production.episode(ep.id).status !== 'ready_for_review'; i++) await app.worker.tick();
if (app.production.episode(ep.id).status !== 'ready_for_review') throw new Error('Fixture failed');
if (process.argv.includes('--uncertain-take')) {
  const input = {
      lineId: '1',
      requestKey: 'unknown-candidate',
      text: 'A separate candidate with an unknown provider outcome.',
    },
    panel = await app.production.takes.request(ep.id, input),
    candidate = panel.takes.find(t => t.requestKey === input.requestKey)!;
  app.store.update(candidate.id, 'needs_review');
}
await Bun.write('.tools/n5-native-fixture.json', JSON.stringify({show: show.id, episode: ep.id, dir}));
const lostReply = process.argv.includes('--lost-reply');
// A lost reply leaves the package possibly delivered; the 15 s retry resolves it with the service (no Send, no tap).
const recovery = lostReply
  ? `  expect state workspace.pendingAttempted == true
  clock +15000
  clock data
  clock settle`
  : '';
const plan = (
  await Bun.file(
    process.argv.includes('--uncertain-take')
      ? 'tools/native-uncertain.test.contract.in'
      : 'tools/native-review.test.contract.in',
  ).text()
)
  .replaceAll('EPISODE', ep.id)
  .replaceAll('SHOWID', show.id)
  .replaceAll('RECOVER_UNCERTAIN', recovery);
await Bun.write('studio/tools/n5-native-preflight.test.contract', plan);
const lost = new Set<string>();
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  fetch: async (req: Request) => {
    const payload = req.url.endsWith('/feedback') ? await req.clone().json() : null;
    const response = await app.fetch(req);
    const key = payload ? `${payload.clientId}/${payload.deliveryId}` : '';
    if (payload && response.ok && lostReply && !lost.has(key)) {
      lost.add(key);
      return Response.json({error: 'Simulated lost reply'}, {status: 503});
    }
    return response;
  },
});
console.log('Local mocked service ready; no provider calls.');

const stop = () => {
  server.stop(true);
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync('studio/tools/n5-native-preflight.test.contract', {force: true});
  process.exit(0);
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
