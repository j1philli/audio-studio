/** Closed-app external MCP proposal -> native A/B -> durable local receipt -> lost-reply recovery.
 * Isolated Exact agent storage, bundled system-voice audio, no paid provider calls. */
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {resolve, join} from 'node:path';
import {readdir, access, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {makeProject, openDocument, currentProject} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = process.env.EXACT_SIM || '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('Usage: bun tools/native_agent_fixture.ts macos|ios');
const label = 'n7-agent-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools/' + label),
  dir = await mkdtemp(join(tmpdir(), 'studio-native-agent-'));
const app = createService({
    dir,
    token: 'native-agent-fixture-only',
    providerKeys: {},
    providerTransport: async () =>
      Response.json({
        id: 'resp-native-fixture',
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [
              {
                type: 'output_text',
                text: JSON.stringify({
                  label: 'Give Eli some headroom',
                  message: 'Keep Eli’s words and reduce the level.',
                  operations: [{kind: 'gain', clip: '2', gain: 0.7}],
                }),
              },
            ],
          },
        ],
      }),
  }),
  issued = app.agentTokens.issue({label: 'External review fixture', scopes: ['read', 'propose'], days: 1});
const show = app.production.saveShow({
  name: 'Signal & Sound',
  cast: [
    {name: 'Maya', voiceId: 'synthetic', personality: 'Warm'},
    {name: 'Eli', voiceId: 'synthetic', personality: 'Curious'},
  ],
});
const episode = app.production.prepare({
  requestKey: 'provided-script',
  showId: show.id,
  title: 'Maya & Eli proposal review',
  script: 'Maya: Welcome.\nEli: Let us listen.',
});
let lost = false,
  decisions = 0;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  async fetch(req) {
    const copy = req.clone();
    const response = await app.fetch(req);
    if (req.url.endsWith('/decision') && response.ok && req.method === 'POST') {
      const decision = await copy.json().catch(() => null);
      if (decision?.choice === 'rejected') return response;
      decisions++;
      if (!lost) {
        lost = true;
        return Response.json({error: 'Fixture lost the reply after storage'}, {status: 503});
      }
    }
    return response;
  },
});
app.startBackground();
const client = new Client(
  {name: 'native-proposal-fixture', version: '1'},
  {versionNegotiation: {mode: {pin: '2026-07-28'}}},
);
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
async function drive(ops: string[], suffix: string, launch = '') {
  const p = Bun.spawn([...base, ...(launch ? ['--url', launch] : []), ...ops], {
    cwd: root,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exit, text, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit) throw new Error('Native drive failed ' + suffix);
  if (/Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr)) throw new Error('Native runtime refused ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
}
const check = (actual: unknown, expected: unknown, label: string) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(label + ': ' + JSON.stringify(actual) + ' != ' + JSON.stringify(expected));
};
try {
  await drive(
    [
      'clock data',
      'clock settle',
      'tap library-settings',
      'clock settle',
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "native-agent-fixture-only"',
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
    if (!data) throw new Error('Owned storage not found');
  }
  const project = {
    ...makeProject(),
    showId: '1',
    src: 'episode:' + episode.id,
    episode: 'Maya & Eli proposal review',
    provenance: 'Bundled system-voice fixture · no provider calls',
  };
  await Bun.write(join(data, 'project.json'), JSON.stringify(packDocument(openDocument(project))));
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
      'state agentSynced',
      'clock +1000',
      'clock data',
      'clock settle',
    ],
    '.context',
  );
  // The native app is closed between drives. A real external MCP client authors the proposal.
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
      requestInit: {headers: {Authorization: 'Bearer ' + issued.token}},
    }),
  );
  const invoke = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({name, arguments: args})).structuredContent as any;
  const contexts = await invoke('list_episode_contexts', {episodeId: episode.id});
  if (!contexts.items.length) throw new Error('Native context was not shared');
  const moved = await invoke('create_edit_proposal', {
    contextId: contexts.items[0].id,
    requestKey: 'distant-destination',
    label: 'Hear the delayed welcome',
    explanation: 'Review the new destination before accepting.',
    operations: [
      {
        kind: 'timing',
        clip: '1',
        start: 55,
        sourceStart: project.segments[0].sourceStart,
        sourceEnd: project.segments[0].sourceEnd,
      },
    ],
  });
  const wholeOps = [
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'tap proposal-' + moved.id,
    'clock data',
    'clock settle',
    'tap proposal-scope-whole',
    'tap proposal-after',
    'clock data',
    'clock settle',
    'state auditionDuration',
    'state auditionKind',
    'type proposal-seek 56',
    'clock data',
    'clock settle',
    'state auditionAt',
    'tap proposal-before',
    'clock data',
    'clock settle',
    'state auditionAt',
    'state auditionDuration',
    'state auditionKind',
    'tap proposal-return',
    'clock data',
    'clock settle',
    'state project.revision',
    'state workspace.stateCount',
    'tap reject-proposal',
    'clock data',
    'clock settle',
    'back',
    'clock data',
    'clock settle',
  ];
  const wholeReplies = await drive(wholeOps, '.whole'),
    wholeState = (name: string) => wholeOps.flatMap((op, i) => (op === 'state ' + name ? [wholeReplies[i]] : []));
  if (wholeState('auditionDuration').some(v => v < 59)) throw new Error('Whole comparison omits distant destination');
  check(wholeState('auditionKind'), ['proposal-whole', 'proposal-before-whole'], 'Whole comparison ownership');
  if (wholeState('auditionAt').some(v => v < 55 || v > 59)) throw new Error('Whole A/B loses destination position');
  check(wholeState('project.revision'), [0], 'Audition leaves original revision');
  check(wholeState('workspace.stateCount'), [1], 'Audition adds no edit');
  const proposal = await invoke('create_edit_proposal', {
    contextId: contexts.items[0].id,
    requestKey: 'quieter-welcome',
    label: 'A little more room for Maya',
    explanation: 'Keep the performance and words. Lower the welcome to leave headroom.',
    operations: [{kind: 'gain', clip: '1', gain: 0.4}],
  });
  const ops = [
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'tap proposal-' + proposal.id,
    'clock data',
    'clock settle',
    'tap proposal-before',
    'clock data',
    'clock settle',
    'state auditionActive',
    'state auditionKind',
    'tap proposal-after',
    'clock data',
    'clock settle',
    'state auditionActive',
    'state auditionKind',
    'clock +500 real',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n7-proposal-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
    'tap proposal-return',
    'clock data',
    'clock settle',
    'state paused',
    'tap accept-proposal',
    'clock data',
    'clock settle',
    'state workspace.stateCount',
    'state agentInbox.items',
    'state agentInbox.items',
    'state project.revision',
    'clock +1000',
    'clock data',
    'clock settle',
    'state hatches',
  ];
  const replies = await drive(ops, '.compare'),
    states = (name: string) => ops.flatMap((op, i) => (op === 'state ' + name ? [replies[i]] : []));
  check(states('auditionActive'), [true, true], 'A/B audition active');
  check(states('auditionKind'), ['proposal-before', 'proposal'], 'A/B owner');
  check(states('paused'), [true], 'Return paused');
  check(states('workspace.stateCount'), [2], 'One retained edit');
  check(
    states('agentInbox.items').map(items => items.find((p: any) => p.id === proposal.id)?.status),
    ['accepted', 'accepted'],
    'Local accepted',
  );
  check(
    states('agentInbox.items').map(items => items.find((p: any) => p.id === proposal.id)?.ackPending),
    [true, true],
    'Lost reply pending',
  );
  check(states('project.revision'), [1], 'Accepted revision');
  const retryOps = [
      'clock data',
      'clock settle',
      'tap retry-proposal-decision',
      'clock data',
      'clock settle',
      'state workspace.stateCount',
      'state agentInbox.items',
      'back',
      'clock data',
      'clock settle',
      'tap section-edit',
      'clock data',
      'clock settle',
      'tap undo',
      'clock data',
      'clock settle',
      'state project.revision',
      'tap redo',
      'clock data',
      'clock settle',
      'state project.revision',
      'state hatches',
    ],
    retries = await drive(retryOps, '.recover');
  check(retries[retryOps.indexOf('state workspace.stateCount')], 2, 'Retry does not add history');
  check(
    retries[retryOps.indexOf('state agentInbox.items')].find((p: any) => p.id === proposal.id)?.ackPending,
    false,
    'Acknowledged',
  );
  check(retries[retryOps.indexOf('state project.revision')], 0, 'Undo');
  check(retries[retryOps.lastIndexOf('state project.revision')], 1, 'Redo');
  for (const result of [replies.at(-1), retries.at(-1)]) {
    for (const key of ['limited', 'dropped', 'abandoned', 'rejected', 'refused']) check(result[key], 0, 'Hatch ' + key);
    check(result.unhandled, [], 'Unhandled');
    check(result.platform, [], 'Platform');
  }
  const saved = unpackDocument(await Bun.file(join(data, 'project.json')).json());
  check(currentProject(saved).segments[0].gain, 0.4, 'Saved gain');
  check(decisions, 2, 'One delivery and one idempotent retry');
  check(app.store.used(), 0, 'No Fish spend');
  check(app.providerJournal.used('openai'), 0, 'No OpenAI spend');
  check((await invoke('get_edit_proposal', {proposalId: proposal.id})).status, 'accepted', 'Service decision');
  const configure = [
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'back',
    'clock settle',
    'back',
    'clock settle',
    'tap library-settings',
    'clock data',
    'clock settle',
    'tap provider-settings',
    'clock data',
    'clock settle',
    // Fish Audio is the default provider; the key and dollar limit are OpenAI's.
    'type provider-choice openai',
    'clock data',
    'clock settle',
    'type provider-key "dummy-native-key"',
    'type provider-key key Escape',
    'tap save-provider',
    'clock data',
    'clock settle',
    'state providerSettings.revision',
    'state providerKey',
    'back',
    'clock data',
    'clock settle',
    'back',
    'clock data',
    'clock settle',
    'tap catalog-episode:' + episode.id,
    'clock data',
    'clock settle',
    'tap section-agents',
    'clock data',
    'clock settle',
    'type assistant-prompt "Give Eli a little more headroom."',
    'type assistant-prompt key Escape',
    'tap ask-assistant',
    'clock data',
    'clock settle',
    'state assistantError',
  ];
  const configured = await drive(configure, '.settings-zero', `/shows/1/episodes/${encodeURIComponent(project.src)}`);
  check(configured[configure.indexOf('state providerSettings.revision')], 1, 'Provider settings saved');
  check(configured[configure.indexOf('state providerKey')], '', 'Key cleared from editor');
  if (!String(configured.at(-1)).includes('disabled')) throw new Error('Zero budget did not block native assistant');
  const enable = [
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'back',
    'clock settle',
    'back',
    'clock settle',
    'tap library-settings',
    'clock data',
    'clock settle',
    'tap provider-settings',
    'clock data',
    'clock settle',
    'type provider-choice openai',
    'clock data',
    'clock settle',
    'type provider-cap "1.000000"',
    'type provider-cap key Escape',
    'tap save-provider',
    'clock data',
    'clock settle',
    'state providerSettings.revision',
    'clock +500 real',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n7-provider-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
    'back',
    'clock data',
    'clock settle',
    'back',
    'clock data',
    'clock settle',
    'tap catalog-episode:' + episode.id,
    'clock data',
    'clock settle',
    'tap section-agents',
    'clock data',
    'clock settle',
    'tap ask-assistant',
    'clock data',
    'clock settle',
    'clock +1500 real', // a live change, no button
    'clock data',
    'clock settle',
    'state assistantInbox.items.0.status',
    'state project.revision',
    'clock +1000',
    'clock data',
    'clock settle',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n7-assistant-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
  ];
  const enabled = await drive(enable, '.assistant', `/shows/1/episodes/${encodeURIComponent(project.src)}`);
  check(enabled[enable.indexOf('state providerSettings.revision')], 2, 'Dummy budget saved');
  check(enabled[enable.indexOf('state assistantInbox.items.0.status')], 'completed', 'Native assistant completed');
  check(enabled[enable.indexOf('state project.revision')], 1, 'Assistant did not apply its proposal');
  const tasks = app.providerJournal.list(episode.id).items;
  check(tasks.length, 1, 'Only one assistant task');
  const assistant = JSON.parse(app.providerJournal.get(tasks[0].id)!.result!);
  check(app.agents.proposal(assistant.proposalId).status, 'pending', 'Assistant awaits review');
  const result = {
    host,
    storage: label,
    proposal: proposal.id,
    revision: currentProject(saved).revision,
    states: saved.states.length,
    decisions,
    providerCalls: 0,
    mockedAssistantCalls: 1,
    synthetic: true,
  };
  await Bun.write(out + '.result.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await client.close();
  await app.stopBackground();
  await app.closeMcp();
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
