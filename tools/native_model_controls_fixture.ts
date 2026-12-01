/** Live-schema native forms, isolated mocked Fish catalog; no generation or provider call. */
import {resolve, join} from 'node:path';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const label = 'n7-model-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools/' + label),
  dir = await mkdtemp(join(tmpdir(), 'native-model-'));
let generationCalls = 0;
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        required: ['text', 'voice_id'],
        properties: {
          text: {type: 'string'},
          voice_id: {type: 'string'},
          instructions: {type: 'string'},
          temperature: {type: 'number', minimum: 0, maximum: 1, default: 0.7},
          format: {type: 'string', enum: ['wav', 'mp3'], default: 'wav'},
          normalize: {type: 'boolean', default: true},
          references: {type: 'array', items: {type: 'string'}},
        },
        additionalProperties: false,
      },
    },
  ],
  call: async () => {
    generationCalls++;
    throw new Error('Generation is forbidden in this fixture');
  },
} as any;
const app = createService({dir, token: 'native-model-only', fish}),
  server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch}),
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
  const p = Bun.spawn([...base, '--url', '/shows', ...ops], {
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
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Native model drive failed ' + suffix);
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
      'type token "native-model-only"',
      'type token key Escape',
      'tap download',
      'clock data',
      'clock settle',
      'back',
      'clock data',
      'clock settle',
      'tap show-1',
      'clock settle',
      'tap catalog-draft:1:1',
      'clock data',
      'clock settle',
      'tap production-cast',
      'tap advanced-model-controls',
      'tap refresh-model-controls',
      'clock data',
      'clock settle',
    ],
    '.init',
  );
  const ops = [
    'clock data',
    'clock settle',
    ...(host === 'macos' ? ['resize 1100 780'] : []),
    'tap show-1',
    'clock settle',
    'tap catalog-draft:1:1',
    'clock data',
    'clock settle',
    'tap production-cast',
    'tap advanced-model-controls',
    'clock data',
    'clock settle',
    'type model-Maya-temperature "2"',
    'clock data',
    'clock settle',
    'state productionSaveError',
    'type model-Maya-temperature "0.4"',
    'clock data',
    'clock settle',
    'type model-Maya-format ' + JSON.stringify(JSON.stringify('mp3')),
    'clock data',
    'clock settle',
    'type model-Maya-normalize "false"',
    'clock data',
    'clock settle',
    'type model-Maya-references ' + JSON.stringify('["fixture-reference"]'),
    'clock data',
    'clock settle',
    ...(host === 'ios' ? ['tap dismiss-keyboard'] : []),
    'state production.cast.0.optionsText',
    'state production.cast.1.optionsText',
    'state productionSaveError',
    'clock +500 real',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n7-model-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
    'state hatches',
  ];
  const result = await drive(ops, '.controls');
  if (!String(result[ops.indexOf('state productionSaveError')]).includes('between'))
    throw new Error('Invalid numeric override was not rejected');
  const states = (name: string) => ops.flatMap((op, i) => (op === 'state ' + name ? [result[i]] : []));
  check(
    JSON.parse(String(states('production.cast.0.optionsText')[0])),
    {temperature: 0.4, format: 'mp3', normalize: false, references: ['fixture-reference']},
    'Maya controls saved',
  );
  check(JSON.parse(String(states('production.cast.1.optionsText')[0])), {}, 'Eli controls untouched');
  check(states('productionSaveError').at(-1), '', 'Error cleared after valid override');
  const hatches = result.at(-1);
  for (const key of ['limited', 'dropped', 'abandoned', 'rejected', 'refused']) check(hatches[key], 0, key);
  check(hatches.unhandled, [], 'unhandled');
  check(hatches.platform, [], 'platform');
  check(generationCalls, 0, 'No generation');
  const offline = await drive(
    [
      'clock data',
      'clock settle',
      'tap show-1',
      'clock settle',
      'tap catalog-draft:1:1',
      'clock data',
      'clock settle',
      'tap production-cast',
      'tap advanced-model-controls',
      'clock data',
      'clock settle',
      'state production.cast.0.optionsText',
      'state modelControls.groups.0.fields.0.value',
    ],
    '.reopen',
  );
  check(
    JSON.parse(String(offline.at(-2))),
    {temperature: 0.4, format: 'mp3', normalize: false, references: ['fixture-reference']},
    'Reopened controls',
  );
  check(offline.at(-1), '0.4', 'Reopened model field');
  const passageOps = [
      'clock data',
      'clock settle',
      ...(host === 'macos' ? ['resize 1100 780'] : []),
      'tap catalog-audio:assets/trial.wav',
      'clock data',
      'clock settle',
      'tap section-produce',
      'clock settle',
      'tap open-generation-controls',
      'clock data',
      'clock settle',
      'tap passage-refresh-controls',
      'clock data',
      'clock settle',
      'type model-Passage-temperature "0.3"',
      'type model-Passage-temperature key Enter',
      'clock data',
      'clock settle',
      'state passageControlError',
      'state passageControls.fields.0.value',
      'state project.revision',
      'clock +1000',
      'clock data',
      'clock settle',
    ],
    passage = await drive(passageOps, '.passage');
  check(passage[passageOps.indexOf('state passageControlError')], '', 'Passage controls saved');
  check(passage[passageOps.indexOf('state passageControls.fields.0.value')], '0.3', 'Passage override isolated');
  check(passage[passageOps.indexOf('state project.revision')], 0, 'Generation settings do not rewrite audio');
  check(generationCalls, 0, 'No generation from controls');
  console.log(
    JSON.stringify({host, storage: label, generationCalls, controls: 4, passageControls: true, isolated: true}),
  );
} finally {
  await app.closeMcp();
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
