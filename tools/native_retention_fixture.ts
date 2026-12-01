/** Owned fixture storage only: Last 3/Everything, protected references and bounded render cache. */
import {resolve, join} from 'node:path';
import {readdir, access, mkdir, utimes, open} from 'node:fs/promises';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const label = 'n9-retention-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools', label),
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
  const prefix = host === 'macos' ? ['resize 1100 780'] : [],
    p = Bun.spawn([...base, ...prefix, ...ops], {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'}),
    [exit, text, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Native retention drive failed ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .slice(prefix.length);
}
const check = (value: unknown, expected: unknown, label: string) => {
  if (JSON.stringify(value) !== JSON.stringify(expected)) throw new Error(label + ': ' + JSON.stringify(value));
};
await drive(['clock data', 'clock settle'], '.init');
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
    const candidate = join(containers, name, 'Library/Caches/exact/com.audiostudio.trial/agent', label, 'data');
    try {
      await access(candidate);
      data = candidate;
      break;
    } catch {}
  }
  if (!data) throw new Error('Owned fixture storage not found');
}
await mkdir(data, {recursive: true});
const project = makeProject(),
  body = JSON.stringify(packDocument(openDocument(project))),
  ids = Array.from({length: 6}, () => crypto.randomUUID()),
  old = new Date(Date.now() - 172800000),
  takes = [];
for (let index = 0; index < ids.length; index++) {
  const id = ids[index],
    src = 'app:/data/' + id + '.wav',
    path = join(data, id + '.wav');
  await Bun.write(path, Bun.file(join(root, 'studio/assets/trial.wav')));
  await utimes(path, old, old);
  takes.push({
    id,
    text: 'Fixture performance ' + (index + 1),
    direction: '',
    status: 'succeeded',
    error: '',
    created: index + 1,
    reserved: 0,
    duration: project.duration,
    adopted: false,
    original: index === 0,
    sourceStart: 0,
    sourceEnd: project.duration,
    asset: {...project.assets[0], id, src},
  });
}
await Bun.write(join(data, 'project.json'), body);
await Bun.write(
  join(data, 'takes.json'),
  JSON.stringify({nextRequest: 1, entries: {fixture: {audioRevision: 0, total: 6, takes}}}),
);
const protectedBody = JSON.stringify({heardReference: 'app:/data/' + ids[1] + '.wav'});
await Bun.write(join(data, 'retained-heard-reference.json'), protectedBody);
await mkdir(join(data, 'mixes'), {recursive: true});
for (const letter of ['a', 'b']) {
  const path = join(data, 'mixes', letter.repeat(64) + '.wav'),
    file = await open(path, 'w');
  await file.truncate(40 * 1024 * 1024);
  await file.close();
  await utimes(path, old, old);
}
const ops = [
    'clock data',
    'clock settle',
    'tap catalog-audio:assets/trial.wav',
    'clock data',
    'clock settle',
    'tap workspace-menu',
    'tap open-storage',
    'clock data',
    'clock settle',
    'state retentionStatus.count',
    'tap storage-last-ten',
    'clock data',
    'clock settle',
    'state retentionKeep',
    'state takeLimit',
    'state retentionStatus.count',
    'tap storage-everything',
    'clock data',
    'clock settle',
    'state retentionStatus.count',
    'tap storage-last-three',
    'clock data',
    'clock settle',
    'tap storage-prune',
    'clock data',
    'clock settle',
    'state retentionResult',
    'state retentionStatus.count',
    'type cache-budget 64',
    'clock data',
    'clock settle',
    'state audioCacheStatus.canFree',
    'tap cache-prune',
    'clock data',
    'clock settle',
    'state audioCacheResult',
    'clock +1000',
    'clock data',
    'clock settle',
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n9-retention-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
  ],
  result = await drive(ops, '.prune'),
  states = (name: string) => ops.flatMap((op, i) => (op === 'state ' + name ? [result[i]] : []));
check(states('retentionStatus.count'), [1, 0, 0, 0], 'Last 3, Last 10 and Everything');
check(states('retentionKeep'), [10], 'Last 10 changes the retention preference');
check(states('takeLimit'), [3], 'Retention does not change the display filter');
if (!String(states('retentionResult')[0]).startsWith('1 unused')) throw new Error('No cleanup receipt');
if (Number(states('audioCacheStatus.canFree')[0]) < 40 * 1024 * 1024)
  throw new Error('Old render cache was not eligible');
if (!String(states('audioCacheResult')[0]).startsWith('40.0'))
  throw new Error('Cache budget did not remove one unused render');
check(await Bun.file(join(data, 'project.json')).text(), body, 'Saved history unchanged');
check(await Bun.file(join(data, 'retained-heard-reference.json')).text(), protectedBody, 'Heard reference unchanged');
for (let index = 0; index < ids.length; index++)
  check(
    await Bun.file(join(data, ids[index] + '.wav')).exists(),
    index !== 2,
    'Original/reference/recent copies protected',
  );
console.log(
  JSON.stringify({
    host,
    storage: label,
    removedDownloads: 1,
    protectedDownloads: 5,
    cacheFreed: 40 * 1024 * 1024,
    projectUnchanged: true,
    paidProviderCalls: 0,
  }),
);
