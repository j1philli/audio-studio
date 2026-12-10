/** Native archive boundary, pre-network refusal, and exact lost-publication recovery. No provider calls. */
import {resolve, join} from 'node:path';
import {mkdtemp, readdir, access, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {SYNC_ARCHIVE_BYTES, SYNC_RESPONSE_BYTES, syncArchiveLimitMessage} from '../studio/sync-limits';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('Expected macos|ios');
const name = 'n8-limit-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools', name),
  dir = await mkdtemp(join(tmpdir(), 'native-sync-limit-'));
let lose = false,
  publishRequests = 0;
const app = createService({dir, token: 'sync-limit-only', providerKeys: {}}),
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 4318,
    async fetch(r) {
      if (r.url.endsWith('/publish')) publishRequests++;
      const response = await app.fetch(r);
      if (lose && r.url.endsWith('/publish') && response.ok) {
        lose = false;
        return Response.json({error: 'Lost reply after saved publication'}, {status: 503});
      }
      return response;
    },
  });
async function drive(ops: string[], suffix: string) {
  const p = Bun.spawn(
      [
        join(root, 'tools/native.sh'),
        'agent',
        host,
        '--json',
        '--chrome',
        'platform',
        ...(host === 'ios' ? ['--sim', sim] : []),
        '--storage',
        name,
        ...(host === 'macos' ? ['resize 1100 780'] : []),
        ...ops,
      ],
      {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'},
    ),
    [exit, text, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap|LLVM ERROR|asked again|reply was refused|over the [0-9]+ ms budget/.test(stderr))
    throw new Error('Native boundary drive failed ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(v => JSON.parse(v))
    .slice(host === 'macos' ? 1 : 0);
}
try {
  const show = app.production.saveShow({name: 'Signal & Sound', cast: [{name: 'Maya', voiceId: '', personality: ''}]}),
    ep = app.production.prepare({
      requestKey: 'limit',
      showId: show.id,
      title: 'Archive boundary',
      script: 'Maya: Boundary check.',
    }),
    source = 'episode:' + ep.id,
    project = {...makeProject(), src: source, showId: '1'},
    doc = openDocument(project),
    input = join(dir, 'input.wav');
  await Bun.write(input, Bun.file(join(root, 'studio/assets/trial.wav')));
  const audio = await app.sync.audio.registerFile(input, project.assets[0].duration),
    snapshot = (review = emptyReview()) => ({
      format: 1,
      document: packDocument(doc),
      review,
      media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
    }),
    seed = app.sync.publish(
      {episode: ep.id, device: crypto.randomUUID(), requestKey: 'seed', base: null, snapshot: snapshot()},
      true,
    );
  await drive(
    [
      'clock data',
      'clock settle',
      'tap library-settings',
      'clock settle',
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "sync-limit-only"',
      'type token key Escape',
      'tap download',
      'clock data',
      'clock settle',
    ],
    '.init',
  );
  let data = join(process.env.HOME!, 'Library/Caches/exact/com.audiostudio.trial/agent', name, 'data');
  if (host === 'ios') {
    data = '';
    for (const item of await readdir(
      join(process.env.HOME!, 'Library/Developer/CoreSimulator/Devices', sim, 'data/Containers/Data/Application'),
    )) {
      const p = join(
        process.env.HOME!,
        'Library/Developer/CoreSimulator/Devices',
        sim,
        'data/Containers/Data/Application',
        item,
        'Library/Caches/exact/com.audiostudio.trial/agent',
        name,
        'data',
      );
      try {
        await access(p);
        data = p;
        break;
      } catch {}
    }
    if (!data) throw new Error('Owned store missing');
  }
  await Bun.write(join(data, 'project.json'), JSON.stringify(packDocument(doc)));
  await drive(
    [
      'clock data',
      'clock settle',
      'tap catalog-' + source,
      'clock data',
      'clock settle',
      'tap section-review',
      'clock settle',
      'tap open-sync',
      'clock data',
      'clock settle',
      'clock +1500 real', // a live change, no button
      'clock data',
      'clock settle',
      'clock +1000',
      'clock data',
      'clock settle',
    ],
    '.base',
  );
  function sized(target: number) {
    const review = emptyReview();
    let bytes = Buffer.byteLength(JSON.stringify(snapshot(review))),
      i = 0;
    while (target - bytes > 4050) {
      review.directions['boundary_' + i++] = 'x'.repeat(4000);
      bytes += Buffer.byteLength(JSON.stringify('boundary_' + (i - 1))) + 4003;
    }
    bytes = Buffer.byteLength(JSON.stringify(snapshot(review)));
    review.directions.tail = '';
    bytes = Buffer.byteLength(JSON.stringify(snapshot(review)));
    review.directions.tail = 'x'.repeat(Math.max(0, target - bytes));
    return review;
  }
  const tooLarge = sized(SYNC_ARCHIVE_BYTES + 1);
  await Bun.write(join(data, 'review.json'), JSON.stringify({projects: {[source]: tooLarge}}));
  const rejectedOps = [
    'clock data',
    'clock settle',
    'tap sync-share',
    'clock until state syncError != "" within 60000',
    'clock data',
    'clock settle',
    'state syncError',
    'state syncStatus.pending',
    'state hatches',
  ];
  // The clock's equality primitive is intentional: wait for the known owner-visible limit message.
  rejectedOps[3] = 'clock until state syncError == ' + JSON.stringify(syncArchiveLimitMessage) + ' within 60000';
  const rejected = await drive(rejectedOps, '.rejected');
  if (
    !String(rejected[6]).includes('4 MiB') ||
    rejected[7] !== false ||
    publishRequests !== 0 ||
    app.sync.versions.head(ep.id) !== seed.version
  )
    throw new Error('Oversized edit was not refused before publication');
  const small = sized(SYNC_ARCHIVE_BYTES - 65536);
  await Bun.write(join(data, 'review.json'), JSON.stringify({projects: {[source]: small}}));
  lose = true;
  const lost = await drive(
    [
      'clock data',
      'clock settle',
      'tap sync-share',
      'clock until state syncError == "Lost reply after saved publication" within 120000',
      'clock data',
      'clock settle',
      'state syncStatus.attempted',
      'state syncStatus.pending',
      'state syncError',
      'state hatches',
    ],
    '.lost',
  );
  if (lost[6] !== true || lost[7] !== true) throw new Error('Lost publication not retained');
  const version = app.sync.versions.head(ep.id);
  if (version === seed.version) throw new Error('Near-limit publication never arrived');
  const saved = app.sync.versions.get(version!),
    replyBytes = Buffer.byteLength(JSON.stringify(saved));
  if (replyBytes >= SYNC_RESPONSE_BYTES || saved.snapshot.review.directions.tail !== small.directions.tail)
    throw new Error('Boundary content changed');
  const recovered = await drive(
    [
      'clock data',
      'clock settle',
      'tap sync-check',
      'clock until state syncStatus.pending == false within 120000',
      'clock data',
      'clock settle',
      'state syncError',
      'state syncStatus.pending',
      'state hatches',
    ],
    '.recovered',
  );
  if (
    recovered[6] !== '' ||
    recovered[7] !== false ||
    (publishRequests as number) !== 1 ||
    app.sync.versions.head(ep.id) !== version
  )
    throw new Error('Boundary recovery changed or resubmitted publication');
  for (const h of [rejected.at(-1), lost.at(-1), recovered.at(-1)])
    for (const key of ['limited', 'dropped', 'abandoned', 'rejected', 'refused'])
      if (h[key] !== 0) throw new Error('Boundary hatch ' + key);
  const result = {
    host,
    archiveLimit: SYNC_ARCHIVE_BYTES,
    archiveBytes: Buffer.byteLength(JSON.stringify(saved.snapshot)),
    replyBytes,
    preNetworkRefusal: true,
    lostReplyRecovered: true,
    publishRequests,
    providerCalls: 0,
  };
  await Bun.write(out + '.result.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
} finally {
  server.stop(true);
  await app.closeMcp();
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
