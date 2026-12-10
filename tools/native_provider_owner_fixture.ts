/** Native owner recovery and verified billing on an unfinished episode; no real provider calls. */
import {resolve, join} from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {makeProject} from '../studio/model';
import {contextProject} from '../studio/proposals';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const label = 'n7-owner-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools/' + label),
  dir = await mkdtemp(join(tmpdir(), 'native-owner-'));
let calls = 0,
  lost = true;
const app = createService({
  dir,
  token: 'owner-fixture-only',
  providerKeys: {openai: 'dummy-fixture-only'},
  providerTransport: async () => {
    calls++;
    return Response.json({
      id: 'fixture-complete-reply',
      status: 'completed',
      usage: {input_tokens: 20, output_tokens: 5},
      output: [
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: JSON.stringify({
                label: 'Keep the performance',
                message: 'No edit is needed. Keep this version.',
                operations: [],
              }),
            },
          ],
        },
      ],
    });
  },
});
const show = app.production.saveShow({name: 'Owner test', cast: [{name: 'Maya', voiceId: 'fixture', personality: ''}]}),
  ep = app.production.prepare({
    requestKey: 'provided',
    showId: show.id,
    title: 'Unfinished owner episode',
    script: 'Maya: Welcome.',
  }),
  project = {...makeProject(), src: 'episode:' + ep.id},
  context = app.agents.saveContext({
    episode: ep.id,
    client: 'fixture',
    requestKey: 'context',
    project: contextProject(project),
  });
app.providerJournal.setLimit('openai', 1000000);
const original = app.provider.coordinator.queue({
  provider: 'openai',
  operation: 'assistant',
  requestKey: 'original',
  source: {episode: ep.id, revision: 0, clips: ['1']},
  input: {context: context.id, prompt: 'Does this need an edit?'},
});
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  async fetch(req) {
    const r = await app.fetch(req);
    if (req.url.endsWith('/again') && r.ok && lost) {
      lost = false;
      return Response.json({error: 'Reply lost after durable queue'}, {status: 503});
    }
    return r;
  },
});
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
  const p = Bun.spawn([...base, ...ops], {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'});
  const [exit, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  await Bun.write(out + suffix + '.log', stdout);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Owner native drive failed ' + suffix);
  return stdout
    .trim()
    .split('\n')
    .map(s => JSON.parse(s));
}
const check = (a: unknown, b: unknown, label: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b))
    throw new Error(label + ': ' + JSON.stringify(a) + ' != ' + JSON.stringify(b));
};
const settled = ['clock data', 'clock settle'];
const url = (id: string) => '/connection/providers/episodes/' + ep.id + '/tasks/' + id;
try {
  await drive(
    [
      ...settled,
      'tap library-settings',
      ...settled,
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "owner-fixture-only"',
      'type token key Escape',
      'tap download',
      ...settled,
      'tap provider-settings',
      ...settled,
      'tap provider-background-work',
      ...settled,
      'tap background-task-' + original.id,
      ...settled,
      'tap cancel-provider-task',
      ...settled,
      'state providerTask.status',
      'state project.src',
    ],
    '.cancel',
  ).then(r => {
    check(r.at(-2), 'cancelled', 'Native cancellation');
    check(r.at(-1), 'assets/trial.wav', 'Unfinished episode does not replace listening project');
  });
  check(calls, 0, 'Cancelled before any provider submission');
  let r = await drive(
    [
      '--url',
      url(original.id),
      ...settled,
      'tap request-provider-again',
      ...settled,
      'state requestAgainError',
      'state taskId',
      'tap request-provider-again',
      ...settled,
      'state taskId',
      'state providerTask.status',
      'state project.src',
    ],
    '.again',
  );
  if (!r.some(v => typeof v === 'string' && v.includes('Reply lost'))) throw new Error('Lost reply not surfaced');
  const next = app.providerJournal.list(ep.id).items.find(t => t.id !== original.id)!;
  if (!next) throw new Error('No new attempt');
  check(r.at(-3), next.id, 'Lost reply retries same new task');
  check(r.at(-2), 'queued', 'New attempt queued');
  check(r.at(-1), 'assets/trial.wav', 'Retry leaves project unchanged');
  check(app.providerJournal.list(ep.id).items.length, 2, 'Exactly two attempts retained');
  app.startBackground();
  await app.provider.worker.tick();
  check(calls, 1, 'One explicit mocked request');
  r = await drive(
    [
      '--url',
      url(next.id),
      ...settled,
      ...(host === 'macos' ? ['resize 1100 780'] : []),
      'clock +1500 real', // a live change, no button
      ...settled,
      'state providerTask.status',
      'state providerTask.message',
      'tap verify-billing',
      'type billing-amount "0.000050"',
      'type billing-reference "Fixture provider history complete-reply"',
      ...(host === 'ios' ? ['tap dismiss-keyboard'] : ['type billing-reference key Tab']),
      'tap settle-provider-task',
      ...settled,
      'state providerTask.charged',
      'state providerTask.held',
      'state providerTask.canSettle',
      'state project.src',
      'clock +500 real',
      'screenshot ' +
        join(root, 'docs/ui-audit/evidence/navigation-n7-owner-' + host + '.png') +
        (host === 'macos' ? ' window' : ''),
      'state hatches',
    ],
    '.billing',
  );
  check(app.providerJournal.totals('openai'), {charged: 50, reserved: 0}, 'Unused reservation released');
  check(app.providerJournal.get(next.id)?.status, 'completed', 'Settlement does not change execution');
  check(app.agents.proposals(ep.id).items.length, 0, 'Completed no-op is an answer, not an uncertain proposal');
  const hatch = r.at(-1);
  for (const key of ['limited', 'dropped', 'abandoned', 'rejected', 'refused']) check(hatch[key], 0, key);
  check(hatch.unhandled, [], 'Unhandled');
  check(hatch.platform, [], 'Platform');
  server.stop(true);
  r = await drive(
    [
      '--url',
      url(next.id),
      ...settled,
      'state providerTask.message',
      'state providerTask.charged',
      'state providerTask.held',
      'state providerTask.canSettle',
      'state project.src',
    ],
    '.offline',
  );
  check(
    r.slice(-5),
    ['No edit is needed. Keep this version.', '$0.000050', 0, false, 'assets/trial.wav'],
    'Offline owner receipt',
  );
  check(calls, 1, 'No replay on offline reopen');
  const result = {
    host,
    storage: label,
    tasks: 2,
    mockedProviderCalls: calls,
    realProviderCalls: 0,
    charge: 50,
    held: 0,
    offline: true,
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
