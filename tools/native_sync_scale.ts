/** Native long-form archive acceptance; repeated bundled audio, not live generation. */
import {resolve, join} from 'node:path';
import {mkdtemp, readdir, access, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {workbenchHistory} from '../studio/workbench-fixture';
import {archiveForSync, unpackDocumentForEditing} from '../studio/document-codec';
import {currentProject, commit, editGain} from '../studio/model';
import {emptyReview} from '../studio/review';
import {canonicalHistory} from '../studio/sync-origins';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  bun = join(root, '.tools/bun/bun-darwin-aarch64/bun'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('Expected macos|ios');
const name = 'n8-scale-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools', name),
  dir = await mkdtemp(join(tmpdir(), 'native-sync-scale-')),
  app = createService({dir, token: 'sync-scale-only', providerKeys: {}}),
  server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: r => app.fetch(r)}),
  base = [
    join(root, 'tools/native.sh'),
    'agent',
    host,
    '--json',
    '--chrome',
    'platform',
    ...(host === 'ios' ? ['--sim', sim] : []),
    '--storage',
    name,
  ];
async function drive(ops: string[], suffix: string, url = '') {
  const started = performance.now(),
    p = Bun.spawn([...base, ...(url ? ['--url', url] : []), ...(host === 'macos' ? ['resize 1100 780'] : []), ...ops], {
      cwd: root,
      env: process.env,
      stdout: 'pipe',
      stderr: 'pipe',
    }),
    [exit, text, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap|LLVM ERROR|asked again|reply was refused|over the [0-9]+ ms budget/.test(stderr))
    throw new Error('Native scale drive failed ' + suffix);
  return {
    ms: performance.now() - started,
    values: text
      .trim()
      .split('\n')
      .map(v => JSON.parse(v))
      .slice(host === 'macos' ? 1 : 0),
  };
}
try {
  const show = app.production.saveShow({name: 'Signal & Sound', cast: [{name: 'Maya', voiceId: '', personality: ''}]}),
    ep = app.production.prepare({
      requestKey: 'scale',
      showId: show.id,
      title: 'Synthetic hour sync',
      script: 'Maya: Synthetic archive acceptance.',
    }),
    source = 'episode:' + ep.id,
    raw = archiveForSync(workbenchHistory(60, 500, 'mixed')),
    packed = {...raw, states: raw.states.map(s => ({...s, header: {...s.header, src: source, showId: '1'}}))};
  const document = unpackDocumentForEditing(packed),
    project = currentProject(document),
    review = canonicalHistory(document, emptyReview(), 'scale-host'),
    input = join(dir, 'input.wav');
  await Bun.write(input, Bun.file(join(root, 'studio/assets/trial.wav')));
  const audio = await app.sync.audio.registerFile(input, project.assets[0].duration),
    snapshot = (doc = document) => ({
      format: 1,
      document: archiveForSync(doc),
      review,
      media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
    }),
    seed = app.sync.publish(
      {episode: ep.id, device: crypto.randomUUID(), requestKey: 'seed', base: null, snapshot: snapshot()},
      true,
    ),
    remote = commit(document, editGain(project, '2', 0.321), 'Remote scale change'),
    branch = app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'branch',
        base: seed.version,
        snapshot: snapshot(remote),
      },
      false,
    );
  await drive(
    [
      'clock data',
      'clock settle',
      'tap library-settings',
      'clock settle',
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "sync-scale-only"',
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
    const containers = join(
      process.env.HOME!,
      'Library/Developer/CoreSimulator/Devices',
      sim,
      'data/Containers/Data/Application',
    );
    for (const entry of await readdir(containers)) {
      const p = join(containers, entry, 'Library/Caches/exact/com.audiostudio.trial/agent', name, 'data');
      try {
        await access(p);
        data = p;
        break;
      } catch {}
    }
    if (!data) throw new Error('Owned store missing');
  }
  await Bun.write(join(data, 'project.json'), JSON.stringify(packed));
  await Bun.write(join(data, 'review.json'), JSON.stringify({projects: {[source]: review}}));
  const ops = [
      'clock data',
      'clock settle',
      'state project.src',
      'state workspace.stateCount',
      'tap section-review',
      'clock settle',
      'tap open-sync',
      'clock data',
      'clock settle',
      'clock +1500 real', // a live change, no button
      'clock data',
      'clock settle',
      'state syncError',
      'tap sync-branch-' + branch.version,
      'clock data',
      'clock settle',
      'state syncError',
      'state syncStatus.ready',
      'tap sync-hear-local',
      'clock data',
      'clock settle',
      'state auditionActive',
      'tap sync-hear-cloud',
      'clock data',
      'clock settle',
      'state auditionActive',
      'tap return-episode',
      'clock data',
      'clock settle',
      'tap sync-adopt-cloud',
      'clock until state syncStatus.progress == "Adopted locally · share when ready" within 180000',
      'clock data',
      'clock settle',
      'state syncError',
      'state workspace.stateCount',
      'state workspace.clips.length',
      'state hatches',
    ],
    r = await drive(ops, '.acceptance', `/shows/${show.id}/episodes/${encodeURIComponent(source)}`),
    at = (key: string) => r.values[ops.indexOf(key)];
  for (const i of ops.flatMap((v, i) => (v === 'state syncError' ? [i] : [])))
    if (r.values[i] !== '') throw new Error('Scale sync error ' + r.values[i]);
  if (
    at('state project.src') !== source ||
    at('state workspace.stateCount') !== 501 ||
    at('state syncStatus.ready') !== true ||
    ops.flatMap((v, i) => (v === 'state auditionActive' ? [r.values[i]] : [])).some(v => v !== true)
  )
    throw new Error('Scale acceptance state mismatch');
  const saved = unpackDocumentForEditing(await Bun.file(join(data, 'project.json')).json());
  if (saved.states.length === document.states.length)
    throw new Error('Scale adoption did not finish: ' + saved.states.length + ' states remain');
  if (saved.states.length > 504)
    throw new Error('Scale adoption duplicated history: ' + saved.states.length + ' states');
  const gain = currentProject(saved).segments.find(c => c.id === '2')?.gain;
  if (gain !== 0.321) throw new Error('Scale adoption saved the wrong volume: ' + gain);
  const h = r.values.at(-1);
  for (const key of ['limited', 'dropped', 'abandoned', 'rejected', 'refused'])
    if (h[key] !== 0) throw new Error('Scale hatch ' + key);
  const result = {
    host,
    storage: name,
    synthetic: true,
    repeatedBundledRecording: true,
    clips: project.segments.length,
    statesBefore: document.states.length,
    statesAfter: saved.states.length,
    archiveBytes: JSON.stringify(packed).length,
    wholeWorkflowMs: r.ms,
    timingScope:
      'Cold canonical episode link, refresh, compare, A/B, adoption and resource settlement; includes UI driver overhead',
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
