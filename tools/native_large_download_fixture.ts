import {createService} from '../service/server';
import {mkdtemp, open, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
const dir = await mkdtemp(tmpdir() + '/n6-large-native-'),
  duration = 1500,
  bytes = duration * 24000 * 2;
const app = createService({dir, token: 'fixture-test-only'}),
  job = app.store.enqueue({text: 'Local silent WAV boundary test'}, 'large-native', 10000);
const wav = dir + '/' + job.id + '.wav',
  file = await open(wav, 'w'),
  header = Buffer.alloc(44);
header.write('RIFF');
header.writeUInt32LE(bytes + 36, 4);
header.write('WAVEfmt ', 8);
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20);
header.writeUInt16LE(1, 22);
header.writeUInt32LE(24000, 24);
header.writeUInt32LE(48000, 28);
header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34);
header.write('data', 36);
header.writeUInt32LE(bytes, 40);
await file.write(header);
await file.truncate(bytes + 44);
await file.close();
app.store.update(job.id, 'succeeded', {
  result: {
    project: {
      duration,
      peaks: Array(480).fill(0),
      title: 'Local file streaming fixture',
      episode: '72 MB silent WAV',
      provenance: 'Synthetic silence; no provider calls',
      segments: [
        {
          id: '1',
          speaker: 'Fixture',
          text: 'Synthetic 25-minute silence for native download verification.',
          start: 0,
          end: duration,
          gain: 1,
        },
      ],
    },
  },
});
let audioRequests = 0;
const interrupt = process.argv.includes('--interrupt');
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  fetch: async (req: Request) => {
    if (new URL(req.url).pathname.startsWith('/v1/audio/')) {
      audioRequests++;
      if (interrupt && audioRequests === 1)
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(header);
              c.enqueue(new Uint8Array(65536));
              setTimeout(() => c.error(new Error('Simulated body interruption')), 50);
            },
          }),
          {headers: {'Content-Type': 'audio/wav', 'Content-Length': String(bytes + 44)}},
        );
    }
    return app.fetch(req);
  },
});
const recovery = interrupt
  ? '  expect state project.src == "assets/trial.wav"\n  tap "download"\n  clock data\n  clock settle\n'
  : '';
const test = `test "native file streaming opens a WAV above 64 MiB without buffering it in JavaScript"
  size 402x874
  at "/shows/1/episodes/assets%2Ftrial.wav"
  clock data
  clock settle
  back
  clock settle
  back
  clock settle
  tap "library-settings"
  clock settle
  type "endpoint" "http://127.0.0.1:4318"
  tap "use-token"
  type "token" "fixture-test-only"
  type "token" key "Enter"
  clock settle
  tap "download"
  clock data
  clock settle
${recovery}  expect state project.src == "app:/data/${job.id}.wav"
  expect state project.duration == ${duration}
  expect no failures
`;
await Bun.write('studio/tools/n6-large-download.test.contract', test);
console.log(JSON.stringify({ready: true, bytes: bytes + 44, duration, interrupt, synthetic: true, providerCalls: 0}));
const stop = async () => {
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
  await rm('studio/tools/n6-large-download.test.contract', {force: true});
  console.log('Fixture stopped; audio requests ' + audioRequests);
  process.exit(0);
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
