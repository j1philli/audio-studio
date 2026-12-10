/** Actual native cloud branch comparison, aligned A/B and safe local adoption; no providers. */
import {resolve, join} from 'node:path';
import {mkdtemp, readdir, access, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {makeProject, openDocument, commit, editGain, currentProject, appendAsset, peakBins} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {createHash} from 'node:crypto';
import {emptyReview} from '../studio/review';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = process.env.EXACT_SIM || '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('Expected macos|ios');
let loseReply = false,
  offline = false;
const label = 'n8-sync-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools', label),
  dir = await mkdtemp(join(tmpdir(), 'studio-native-sync-')),
  app = createService({dir, token: 'native-sync-fixture-only', providerKeys: {}}),
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 4318,
    async fetch(r) {
      if (offline) return Response.json({error: 'Fixture is offline'}, {status: 503});
      const response = await app.fetch(r);
      if (loseReply && r.url.endsWith('/publish') && response.ok) {
        loseReply = false;
        return Response.json({error: 'Fixture lost the publication reply'}, {status: 503});
      }
      return response;
    },
  }),
  base = [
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
async function drive(ops: string[], suffix: string, storageName = label, launch = '') {
  const p = Bun.spawn(
    [
      ...base.map(v => (v === label ? storageName : v)),
      ...(launch ? ['--url', launch] : []),
      ...(host === 'macos' ? ['resize 1100 780'] : []),
      ...ops,
    ],
    {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'},
  );
  const [exit, text, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit) throw new Error('Native drive failed ' + suffix);
  if (/Overrun|Max heap size|LLVM ERROR|asked again|reply was refused|over the [0-9]+ ms budget/.test(stderr))
    throw new Error('Native runtime refused ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .slice(host === 'macos' ? 1 : 0);
}
const check = (a: unknown, b: unknown, name: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b))
    throw new Error(name + ': ' + JSON.stringify(a) + ' != ' + JSON.stringify(b));
};
try {
  const show = app.production.saveShow({
      name: 'Signal & Sound',
      cast: [
        {name: 'Maya', voiceId: '', personality: 'Warm'},
        {name: 'Eli', voiceId: '', personality: 'Curious'},
      ],
    }),
    ep = app.production.prepare({
      requestKey: 'sync-fixture',
      showId: show.id,
      title: 'Two devices, one episode',
      script: 'Maya: Welcome.\nEli: Let us compare.',
    }),
    source = 'episode:' + ep.id,
    project = {...makeProject(), showId: '1', src: source, episode: 'Two devices, one episode'},
    doc = openDocument(project),
    audio = await (async () => {
      const file = join(dir, 'fixture-input.wav');
      await Bun.write(file, Bun.file(join(root, 'studio/assets/trial.wav')));
      return app.sync.audio.registerFile(file, project.assets[0].duration);
    })(),
    snapshot = (document = doc, review = emptyReview()) => ({
      format: 1,
      document: packDocument(document),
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
      'type token "native-sync-fixture-only"',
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
      const path = join(containers, name, 'Library/Caches/exact/com.audiostudio.trial/agent', label, 'data');
      try {
        await access(path);
        data = path;
        break;
      } catch {}
    }
    if (!data) throw new Error('Owned storage missing');
  }
  await Bun.write(join(data, 'project.json'), JSON.stringify(packDocument(doc)));
  const ops = [
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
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
    'state syncError',
    'state syncStatus.base',
    'tap sync-share',
    'clock data',
    'clock settle',
    'state syncError',
    'state syncStatus.head',
    'clock +1000',
    'clock data',
    'clock settle',
  ];
  const loaded = await drive(ops, '.seed');
  check(loaded[ops.indexOf('state syncError')], '', 'Refresh');
  check(loaded[ops.indexOf('state syncStatus.base')], seed.version, 'Shared base');
  offline = true;
  const localOps = [
    'clock data',
    'clock settle',
    'back',
    'clock data',
    'clock settle',
    'tap section-edit',
    'clock data',
    'clock settle',
    'tap clip-2',
    'clock data',
    'clock settle',
    'tap passage-mix',
    'clock data',
    'clock settle',
    'type gain-slider "0.6"',
    'clock data',
    'clock settle',
    'state workspace.clips.1.gain',
    ...(host === 'ios' ? ['back', 'clock data', 'clock settle'] : []),
    'tap section-review',
    'clock settle',
    'tap open-sync',
    'clock data',
    'clock settle',
    'clock +1000',
    'clock data',
    'clock settle',
  ];
  const local = await drive(localOps, '.offline-local');
  check(local[localOps.indexOf('state workspace.clips.1.gain')], 0.6, 'Manual offline volume retained');
  offline = false;
  const importedId = crypto.randomUUID(),
    importedSrc = 'app:/data/recordings/' + importedId + '.wav',
    importedFile = join(dir, 'imported-source.wav');
  await Bun.write(importedFile, Bun.file(join(root, 'studio/assets/maya-alternate.wav')));
  const metadataProcess = Bun.spawn(['python3', 'tools/audio_metadata.py', importedFile], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    }),
    metadata = JSON.parse(await new Response(metadataProcess.stdout).text());
  if (await metadataProcess.exited) throw new Error('Import metadata failed');
  const imported = await app.sync.audio.registerFile(importedFile, metadata.duration),
    remoteProject = appendAsset(
      editGain(editGain(project, '1', 0.4), '2', 0.8),
      {
        id: importedId,
        src: importedSrc,
        duration: metadata.duration,
        bins: peakBins(metadata.peaks, metadata.duration),
      },
      'Imported alternate voice',
    );
  const remote = app.sync.publish(
    {
      episode: ep.id,
      device: crypto.randomUUID(),
      requestKey: 'other-device',
      base: seed.version,
      label: 'Maya with more headroom',
      snapshot: {
        ...snapshot(commit(doc, remoteProject, 'Other device volume and imported recording')),
        media: [
          ...snapshot().media,
          {src: importedSrc, hash: imported.hash, bytes: imported.bytes, duration: imported.duration},
        ],
      },
    },
    false,
  );
  const compare = [
    'clock data',
    'clock settle',
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'tap sync-branch-' + remote.version,
    'clock data',
    'clock settle',
    'state syncError',
    'tap sync-local-clip:2:volume',
    'clock data',
    'clock settle',
    'state syncStatus.ready',
    'tap sync-hear-local',
    'clock data',
    'clock settle',
    'state auditionActive',
    'state auditionKind',
    'tap sync-hear-cloud',
    'clock data',
    'clock settle',
    'state auditionActive',
    'state auditionKind',
    'state auditionDuration',
    'clock +500 real',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n8-sync-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
    'tap return-episode',
    'clock data',
    'clock settle',
    'clock +1000',
    'clock data',
    'clock settle',
    'state hatches',
  ];

  const heard = await drive(compare, '.compare');
  check(heard[compare.indexOf('state syncError')], '', 'Comparison');
  check(heard[compare.indexOf('state syncStatus.ready')], true, 'Merge ready');
  for (const i of compare.flatMap((op, i) => (op === 'state auditionActive' ? [i] : [])))
    check(heard[i], true, 'Audition active');
  check(heard[compare.indexOf('state auditionKind')], 'sync-local', 'Local A');
  const errors = compare.flatMap((op, i) => (op === 'state syncError' ? [heard[i]] : []));
  for (const e of errors) check(e, '', 'No sync error');
  offline = true;
  const recompareOps = [
    'clock data',
    'clock settle',
    'tap praise-marker',
    'clock data',
    'clock settle',
    'type root ' + JSON.stringify('/shows/1/episodes/' + encodeURIComponent(source) + '/sync/' + remote.version),
    'clock data',
    'clock settle',
    'state syncStatus.error',
    'tap sync-recompare',
    'clock data',
    'clock settle',
    'state syncError',
    'tap sync-local-clip:2:volume',
    'clock data',
    'clock settle',
    'state syncStatus.ready',
    'clock +1000',
    'clock data',
    'clock settle',
  ];
  const again = await drive(
    recompareOps,
    '.offline-recompare',
    label,
    '/shows/1/episodes/' + encodeURIComponent(source),
  );
  if (!String(again[recompareOps.indexOf('state syncStatus.error')]).includes('Local edits changed'))
    throw new Error('Comment did not invalidate the audible comparison');
  check(again[recompareOps.indexOf('state syncError')], '', 'Offline explicit recompare');
  check(again[recompareOps.indexOf('state syncStatus.ready')], true, 'Offline comparison ready');
  offline = false;
  const beforeHead = app.sync.versions.head(ep.id)!,
    beforeSnapshot = app.sync.versions.get(beforeHead).snapshot,
    beforeDoc = unpackDocument(beforeSnapshot.document),
    beforeAdoption = app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'third-before-adoption',
        base: beforeHead,
        label: 'Unheard edit from another device',
        snapshot: {
          ...beforeSnapshot,
          document: packDocument(
            commit(beforeDoc, editGain(currentProject(beforeDoc), '3', 0.2), 'Unheard third edit'),
          ),
        },
      },
      true,
    );
  check(beforeAdoption.published, true, 'Third publication');
  const adoptOps = [
    'clock data',
    'clock settle',
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'tap sync-adopt-merged',
    'clock data',
    'clock settle',
    'state syncError',
    'state project.revision',
    'state workspace.stateCount',
    'clock +1000',
    'clock data',
    'clock settle',
    'state hatches',
  ];
  const adopted = await drive(adoptOps, '.third-before-adopt');
  check(adopted[adoptOps.indexOf('state syncError')], '', 'Adoption after third arrival');
  const saved = unpackDocument(await Bun.file(join(data, 'project.json')).json()),
    savedReview = (await Bun.file(join(data, 'review.json')).json()).projects[source];
  check(savedReview.markers.length, 1, 'Praise survives adoption');
  check(currentProject(saved).segments[0].gain, 0.4, 'Adopted gain');
  check(currentProject(saved).segments[1].gain, 0.6, 'Explicit local conflict choice');
  if (saved.states.length < 4) throw new Error('Both histories not retained');
  const downloaded = await Bun.file(join(data, 'recordings', importedId + '.wav')).arrayBuffer();
  check(
    createHash('sha256').update(new Uint8Array(downloaded)).digest('hex'),
    imported.hash,
    'Downloaded exact imported WAV',
  );
  loseReply = true;
  const lostOps = [
    'clock data',
    'clock settle',
    'tap sync-share',
    'clock data',
    'clock settle',
    'state syncStatus.pending',
    'state syncStatus.attempted',
    'state syncError',
  ];
  const lost = await drive(lostOps, '.lost');
  check(lost[lostOps.indexOf('state syncStatus.pending')], true, 'Lost response retained outbox');
  check(lost[lostOps.indexOf('state syncStatus.attempted')], true, 'Publication possibly arrived');
  const published = app.sync.versions.head(ep.id)!;
  check(published, beforeAdoption.version, 'Sharing a stale comparison preserves the unheard head');
  const third = app.sync.publish(
    {
      episode: ep.id,
      device: crypto.randomUUID(),
      requestKey: 'third-arrival',
      base: published,
      label: 'A newer independent edit',
      snapshot: {
        ...snapshot(saved, savedReview),
        media: [
          ...snapshot().media,
          {src: importedSrc, hash: imported.hash, bytes: imported.bytes, duration: imported.duration},
        ],
        document: packDocument(
          commit(saved, editGain(editGain(currentProject(saved), '2', 0.7), '3', 0.2), 'Third arrival'),
        ),
      },
    },
    true,
  );
  if (!third.published) throw new Error('Third arrival failed');
  const recoverOps = [
      'clock data',
      'clock settle',
      'tap sync-check',
      'clock data',
      'clock settle',
      'state syncError',
      'state syncStatus.pending',
      'state syncStatus.head',
      'state hatches',
    ],
    recovered = await drive(recoverOps, '.recover');
  check(recovered[recoverOps.indexOf('state syncError')], '', 'Recovery');
  check(recovered[recoverOps.indexOf('state syncStatus.pending')], false, 'Outbox resolved');
  check(recovered[recoverOps.indexOf('state syncStatus.head')], third.version, 'Newer head preserved');
  const second = label + '-second';
  const other = await drive(
    [
      'clock data',
      'clock settle',
      'tap library-settings',
      'clock settle',
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "native-sync-fixture-only"',
      'type token key Escape',
      'tap download',
      'clock data',
      'clock settle',
      'tap connect-service',
      'clock data',
      'clock settle',
      'back',
      'clock data',
      'clock settle',
      'tap show-remote:' + show.id,
      'clock settle',
      'tap catalog-' + source,
      'clock data',
      'clock settle',
      'state openedError',
      'state project.src',
      'state workspace.clips',
      'state hatches',
    ],
    '.other-device',
    second,
  );
  check(other.at(-4), '', 'Fresh store error');
  check(other.at(-3), source, 'Fresh store source');
  const otherClips = other.at(-2);
  check(otherClips.length, 5, 'Fresh imported timeline');
  check(otherClips[1].gain, 0.7, 'Fresh latest cloud gain');
  for (const key of ['limited', 'dropped', 'abandoned', 'rejected', 'refused'])
    check(other.at(-1)[key], 0, 'Fresh hatch ' + key);

  const coldOps = [
      'clock data',
      'clock settle',
      'state project.src',
      'state syncStatus.version',
      'state locationError',
      'state hatches',
    ],
    cold = await drive(
      coldOps,
      '.cold-cloud-link',
      second,
      `/shows/${show.id}/episodes/${encodeURIComponent(source)}/sync/${seed.version}`,
    );
  check(cold[coldOps.indexOf('state project.src')], source, 'Cold cloud source');
  check(cold[coldOps.indexOf('state syncStatus.version')], seed.version, 'Cold link opens its addressed branch');
  check(cold[coldOps.indexOf('state locationError')], '', 'Canonical show link accepted');
  const removalOps = [
    'clock data',
    'clock settle',
    'back',
    'clock data',
    'clock settle',
    'tap section-edit',
    'clock data',
    'clock settle',
    'tap clip-5',
    'clock data',
    'clock settle',
    'tap passage-arrange',
    'clock settle',
    'tap remove-clip',
    'clock data',
    'clock settle',
    'clock +1000',
    'clock data',
    'clock settle',
    'state project.revision',
  ];
  const removed = await drive(removalOps, '.history-remove'),
    removedRevision = removed.at(-1);
  await rm(join(data, 'recordings', importedId + '.wav'));
  const repairOps = [
      'clock data',
      'clock settle',
      'tap workspace-menu',
      'tap menu-repair-audio',
      'clock data',
      'clock settle',
      'state project.revision',
      'state episodeStatus.ok',
      'state hatches',
    ],
    repair = await drive(repairOps, '.history-repair');
  check(repair[repairOps.indexOf('state project.revision')], removedRevision, 'Repair preserves edit revision');
  check(repair[repairOps.indexOf('state episodeStatus.ok')], true, 'History repair available');
  check(
    createHash('sha256')
      .update(new Uint8Array(await Bun.file(join(data, 'recordings', importedId + '.wav')).arrayBuffer()))
      .digest('hex'),
    imported.hash,
    'History-only recording repaired',
  );
  const forkStorage = label + '-fork',
    forkOps = [
      'clock data',
      'clock settle',
      'tap library-settings',
      'clock settle',
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "native-sync-fixture-only"',
      'type token key Escape',
      'tap download',
      'clock data',
      'clock settle',
      'back',
      'clock data',
      'clock settle',
      'tap catalog-audio:assets/trial.wav',
      'clock data',
      'clock settle',
      'tap section-review',
      'clock settle',
      'tap open-sync',
      'clock data',
      'clock settle',
      'tap sync-enable',
      'clock data',
      'clock settle',
      'state openedError',
      'state project.src',
      'tap section-review',
      'clock settle',
      'tap open-sync',
      'clock data',
      'clock settle',
      'tap sync-share',
      'clock data',
      'clock settle',
      'state syncError',
      'state syncStatus.head',
      'clock +1000',
      'clock data',
      'clock settle',
    ];
  const fork = await drive(forkOps, '.fork', forkStorage);
  check(fork[forkOps.indexOf('state openedError')], '', 'Native local fork');
  check(fork[forkOps.indexOf('state syncError')], '', 'Native fork publication');
  const forkSource = fork[forkOps.indexOf('state project.src')];
  if (!forkSource.startsWith('episode:') || !fork[forkOps.indexOf('state syncStatus.head')])
    throw new Error('Native fork not published');
  const forkEpisode = app.production.episode(forkSource.slice(8)),
    originalPersonality = forkEpisode.show.cast[0].personality;
  app.production.saveShow({
    id: forkEpisode.show.id,
    expectedRevision: forkEpisode.show.revision,
    name: forkEpisode.show.name,
    cast: forkEpisode.show.cast.map((c, index) =>
      index === 0 ? {...c, provider: 'openai', voiceId: 'coral', personality: 'Cloud personality variation'} : c,
    ),
  });
  const castOps = [
    'clock data',
    'clock settle',
    'tap show-1',
    'clock settle',
    'tap catalog-draft:1:1',
    'clock data',
    'clock settle',
    'tap production-cast',
    'clock data',
    'clock settle',
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'clock +500 real',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n8-cast-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
    'state castSync',
  ];
  const cast = await drive(castOps, '.cast', forkStorage, '/shows'),
    castPlan = cast.at(-1);
  check(castPlan.changed, true, 'Shared cast conflict');
  if (castPlan.changes.length !== 2) throw new Error('Expected two explicit cast decisions');
  const choices = castPlan.changes.flatMap((c: any) => [
    'tap ' + JSON.stringify((c.label.includes('personality') ? 'cast-local-' : 'cast-cloud-') + c.id),
    'clock data',
    'clock settle',
  ]);
  const resolved = await drive(
    [
      'clock data',
      'clock settle',
      'type root ' + JSON.stringify('/shows/1/drafts/1'),
      'clock data',
      'clock settle',
      'tap production-cast',
      'clock data',
      'clock settle',
      ...choices,
      'tap adopt-cast-merge',
      'clock data',
      'clock settle',
      'state castSyncError',
      'state production.cast.0.voiceId',
      'state production.cast.0.personality',
      'state production.shows.length',
      'state castSync.changed',
      'state hatches',
    ],
    '.cast-resolved',
    forkStorage,
  );
  check(resolved.at(-6), '', 'Cast adoption');
  check(resolved.at(-5), 'coral', 'Cloud voice selected');
  check(resolved.at(-4), originalPersonality, 'Local personality retained');
  check(resolved.at(-3), 2, 'Old show retained');
  check(resolved.at(-2), false, 'Conflict resolved locally');
  await Bun.write(
    out + '.result.json',
    JSON.stringify(
      {
        host,
        storage: label,
        source,
        seed: seed.version,
        remote: remote.version,
        states: saved.states.length,
        gain: currentProject(saved).segments[0].gain,
        importedHash: imported.hash,
        lostReplyRecovered: true,
        thirdHead: third.version,
        secondStorage: second,
        manualOfflineEdit: true,
        offlineExplicitRecompare: true,
        praisePreserved: true,
        explicitConflictChoice: true,
        thirdBeforeAdoptionRetained: true,
        canonicalColdLink: true,
        historyOnlyRepair: true,
        localCloudFork: forkSource,
        castConflictResolved: true,
        providerCalls: 0,
      },
      null,
      2,
    ),
  );
  console.log(await Bun.file(out + '.result.json').text());
} finally {
  server.stop(true);
  await app.closeMcp();
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
