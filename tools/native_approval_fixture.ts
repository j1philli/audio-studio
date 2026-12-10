/** Native automatic-level proof: only bundled audio and an isolated mocked service. */
import {resolve, join} from 'node:path';
import {mkdtemp, readdir, access, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {processMedia} from '../service/media';
import {makeProject, openDocument, currentProject} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {contextProject} from '../studio/proposals';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const label = 'n7-auto-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools/' + label),
  dir = await mkdtemp(join(tmpdir(), 'native-auto-')),
  app = createService({
    dir,
    token: 'native-auto-only',
    providerKeys: {openai: 'dummy-fixture-only'},
    providerTransport: async () =>
      Response.json({
        text: 'Welcome to this retained recording. All words remain available offline.',
        duration: metadata.duration,
      }),
  });
const show = app.production.saveShow({
    name: 'Signal & Sound',
    cast: [{name: 'Maya', voiceId: 'fixture', personality: 'Warm'}],
  }),
  episode = app.production.prepare({
    requestKey: 'provided',
    showId: show.id,
    title: 'Verified levels fixture',
    script: 'Maya: Welcome.',
  }),
  recording = crypto.randomUUID(),
  metadata = await processMedia(
    join(root, 'studio/assets/trial.wav'),
    join(dir, recording + '.wav'),
    join(root, 'tools/audio_metadata.py'),
  );
app.store.enqueueExternal(recording, 'xai', {text: 'Bundled fixture only.'}, 'bundled-recording');
app.store.update(recording, 'succeeded', {result: {project: metadata}});
const first = makeProject(),
  project = {
    ...first,
    src: 'episode:' + episode.id,
    episode: 'Verified levels fixture',
    assets: first.assets.map(a => ({...a, src: 'app:/data/' + recording + '.wav', duration: metadata.duration})),
  };
app.approval.update(episode.id, {
  expectedRevision: 0,
  policy: {...app.approval.policy(episode.id).policy, enabled: true},
});
app.providerConfig.update({expectedRevision: 0, provider: 'openai', key: {action: 'keep'}, cap: 1000000});
app.startBackground();
const server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch}),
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
async function drive(ops: string[], suffix: string) {
  const p = Bun.spawn([...base, ...ops], {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'});
  const [exit, text, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Native approval drive failed ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
}
const check = (a: unknown, b: unknown, label: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b))
    throw new Error(label + ': ' + JSON.stringify(a) + ' != ' + JSON.stringify(b));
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
      'type token "native-auto-only"',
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
    const containers = join(
      process.env.HOME!,
      'Library/Developer/CoreSimulator/Devices',
      sim,
      'data/Containers/Data/Application',
    );
    data = '';
    for (const name of await readdir(containers)) {
      const path = join(containers, name, 'Library/Caches/exact/com.audiostudio.trial/agent', label, 'data');
      try {
        await access(path);
        data = path;
        break;
      } catch {}
    }
    if (!data) throw new Error('Owned fixture storage missing');
  }
  await Bun.write(join(data, 'project.json'), JSON.stringify(packDocument(openDocument(project))));
  await Bun.write(join(data, recording + '.wav'), Bun.file(join(dir, recording + '.wav')));
  await drive(
    [
      'clock data',
      'clock settle',
      ...(host === 'macos' ? ['resize 1100 780'] : []),
      'tap catalog-episode:' + episode.id,
      'clock data',
      'clock settle',
      'tap section-agents',
      'clock data',
      'clock settle',
      'clock +1500 real', // a live change, no button
      'clock data',
      'clock settle',
      'clock +1000',
      'clock data',
      'clock settle',
    ],
    '.share',
  );
  const context = app.agents.contexts(episode.id).items[0],
    proposal = app.agents.propose({
      context: context.id,
      requestKey: 'level-proof',
      label: 'A little quieter',
      explanation: 'Only change the welcome level.',
      operations: [{kind: 'gain', clip: '1', gain: 0.75}],
    });
  const ops = [
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'tap section-edit',
    'clock data',
    'clock settle',
    'tap play',
    'clock data',
    'clock settle',
    'clock +250 real',
    'tap section-agents',
    'clock data',
    'clock settle',
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'state project.revision',
    'state paused',
    'tap mini-pause',
    'clock data',
    'clock settle',
    'clock data',
    'clock settle',
    'clock data',
    'clock settle',
    'state project.revision',
    'state workspace.stateCount',
    'state agentInbox.items.0.automatic',
    'state autoBusy',
    'state paused',
    'tap section-edit',
    'clock data',
    'clock settle',
    'tap undo',
    'clock data',
    'clock settle',
    'state project.revision',
    'state workspace.stateCount',
    'state agentInbox.items.0.eligible',
    'tap redo',
    'clock data',
    'clock settle',
    'state project.revision',
    'tap section-agents',
    'clock data',
    'clock settle',
    'tap proposal-' + proposal.id,
    'clock data',
    'clock settle',
    'tree',
    'clock +500 real',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n7-auto-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
    'state hatches',
  ];
  const replies = await drive(ops, '.accept'),
    values = (name: string) => ops.flatMap((op, i) => (op === 'state ' + name ? [replies[i]] : []));
  check(values('project.revision'), [0, 1, 0, 1], 'Automatic apply and Undo/Redo');
  check(values('workspace.stateCount'), [2, 2], 'No reapplication after Undo');
  check(values('agentInbox.items.0.automatic'), [true], 'Retained authorization');
  check(values('agentInbox.items.0.eligible'), [false], 'Consumed eligibility');
  check(values('autoBusy'), [false], 'Audio reconfiguration settled');
  check(values('paused'), [false, true], 'Episode parked');
  if (!JSON.stringify(replies[ops.indexOf('tree')]).includes('automatically-accepted'))
    throw new Error('Automatic receipt is not visible');
  const hatches = replies.at(-1);
  for (const key of ['limited', 'dropped', 'abandoned', 'rejected', 'refused']) check(hatches[key], 0, key);
  check(hatches.unhandled, [], 'unhandled');
  check(hatches.platform, [], 'platform');
  const doc = unpackDocument(await Bun.file(join(data, 'project.json')).json());
  check(doc.states.length, 2, 'Saved history');
  check(app.agents.proposal(proposal.id).status, 'accepted', 'Service acknowledgement');
  const reviewContext = app.agents.saveContext({
    episode: episode.id,
    client: 'owner-native',
    requestKey: 'after-automatic',
    project: contextProject(currentProject(doc)),
  });
  const veto = app.agents.propose({
    context: reviewContext.id,
    requestKey: 'veto',
    label: 'Owner can decline this',
    explanation: 'Do not apply until the owner has reviewed it.',
    operations: [{kind: 'gain', clip: '1', gain: 0.6}],
  });
  app.approval.grant(veto.id, {policyRevision: 1});
  const vetoOps = [
    '--url',
    `/shows/1/episodes/${encodeURIComponent(project.src)}/agent`,
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'tap section-edit',
    'clock data',
    'clock settle',
    'tap play',
    'clock data',
    'clock settle',
    'tap section-agents',
    'clock data',
    'clock settle',
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'tap proposal-' + veto.id,
    'clock data',
    'clock settle',
    'tap reject-proposal',
    'clock data',
    'clock settle',
    'state project.revision',
    'state workspace.stateCount',
  ];
  const vetoReplies = await drive(vetoOps, '.veto');
  check(vetoReplies.slice(-2), [1, 2], 'Declining unused authorization leaves history unchanged');
  check(app.agents.proposal(veto.id).status, 'rejected', 'Owner declined authorized edit');
  check(app.approval.authorization(veto.id), null, 'Unused grant revoked');
  const unused = app.agents.propose({
    context: reviewContext.id,
    requestKey: 'disable-unused',
    label: 'Unused authorization',
    explanation: 'Rules changes must revoke this.',
    operations: [{kind: 'gain', clip: '1', gain: 0.65}],
  });
  app.approval.grant(unused.id, {policyRevision: 1});
  const policyOps = [
    '--url',
    `/shows/1/episodes/${encodeURIComponent(project.src)}/agent/settings/approval`,
    'clock data',
    'clock settle',
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'state approvalPolicy.enabled',
    'type policy-enabled false',
    'type policy-clips "2"',
    'type policy-seconds "5"',
    ...(host === 'ios' ? ['tap dismiss-keyboard'] : []),
    'tap save-approval',
    'clock data',
    'clock settle',
    'clock data',
    'clock settle',
    'state approvalPolicy.revision',
    'state policyEnabled',
    'clock +500 real',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n7-policy-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
  ];
  const policyReplies = await drive(policyOps, '.policy'),
    policyIndex = (op: string) => policyOps.slice(2).indexOf(op);
  check(policyReplies[policyIndex('state approvalPolicy.enabled')], true, 'Show rules loaded');
  check(policyReplies[policyIndex('state approvalPolicy.revision')], 2, 'Owner policy saved');
  check(policyReplies[policyIndex('state policyEnabled')], false, 'Disabled in native form');
  check(app.approval.policy(episode.id).policy.enabled, false, 'Disabled on service');
  check(app.approval.authorization(unused.id), null, 'Rule change revokes unused grant');
  check(app.agents.proposal(unused.id).status, 'pending', 'Revoked edit returns for manual review');
  const sttOps = [
    '--url',
    `/shows/1/episodes/${encodeURIComponent(project.src)}/transcription`,
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'tap transcribe-original',
    'clock data',
    'clock settle',
  ];
  await drive(sttOps, '.transcription-request');
  await app.provider.worker.tick();
  const sttReplies = await drive(
    [
      '--url',
      `/shows/1/episodes/${encodeURIComponent(project.src)}/transcription`,
      'clock data',
      'clock settle',
      'tap transcription-refresh',
      'clock data',
      'clock settle',
      'state transcriptionStatus.complete',
    ],
    '.transcription',
  );
  check(sttReplies.at(-1), true, 'Transcription finished');
  const task = app.providerJournal.list(episode.id).items[0];
  const receiptOps = [
    '--url',
    `/shows/1/episodes/${encodeURIComponent(project.src)}/agent/tasks/${task.id}`,
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'state providerTask.available',
    'state providerTask.text',
    'state project.revision',
    'clock +500 real',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n7-task-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
  ];
  const receiptReplies = await drive(receiptOps, '.receipt'),
    body = receiptOps.slice(2);
  check(receiptReplies[body.indexOf('state providerTask.available')], true, 'Receipt cached');
  check(
    receiptReplies[body.indexOf('state providerTask.text')],
    'Welcome to this retained recording. All words remain available offline.',
    'Transcript visible',
  );
  check(receiptReplies[body.indexOf('state project.revision')], 1, 'Transcription does not edit audio');
  server.stop(true);
  const offline = await drive(
    [
      '--url',
      `/shows/1/episodes/${encodeURIComponent(project.src)}/agent/tasks/${task.id}`,
      'clock data',
      'clock settle',
      'state providerTask.available',
      'state providerTask.text',
    ],
    '.receipt-reopen',
  );
  check(offline.at(-2), true, 'Offline receipt reopens');
  check(
    offline.at(-1),
    'Welcome to this retained recording. All words remain available offline.',
    'Offline transcript',
  );
  const result = {
    host,
    storage: label,
    revision: doc.states[doc.cursor].project.revision,
    states: doc.states.length,
    grant: doc.states[1].agentProposal?.autoApproval?.grantId,
    policyRevision: 2,
    providerCalls: 0,
    mockedTranscriptions: 1,
    synthetic: true,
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
