/** Real native commands in one process; synthetic bundled sources, never providers. */
import {resolve, join} from 'node:path';
import {mkdir, readdir, access} from 'node:fs/promises';
import {workbenchHistory} from '../studio/workbench-fixture';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {currentProject, peakBins} from '../studio/model';
import alternate from '../studio/take-fixture.json';
const platform = process.argv[2],
  mode = process.argv[3] || 'ripple',
  cycles = Number(process.argv[4] || 20),
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (
  !['macos', 'ios'].includes(platform) ||
  !['ripple', 'split'].includes(mode) ||
  !Number.isInteger(cycles) ||
  cycles < 1 ||
  cycles > 100
)
  throw new Error('Usage: bun tools/native_stress.ts macos|ios ripple|split [1..100 cycles]');
const storage = 'n6-sustained-' + mode + '-' + platform + '-' + crypto.randomUUID().slice(0, 8),
  log = join(root, '.tools/n6-sustained-' + mode + '-' + platform + '.log');
const base = [
  'agent',
  platform,
  '--chrome',
  'platform',
  ...(platform === 'ios' ? ['--sim', sim] : []),
  '--storage',
  storage,
];
async function drive(ops: string[], path: string) {
  const child = Bun.spawn([join(root, 'tools/native.sh'), ...base, ...ops], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [exit] = await Promise.all([
    child.exited,
    Bun.write(path, child.stdout),
    Bun.write(path + '.stderr', child.stderr),
  ]);
  const stderr = await Bun.file(path + '.stderr').text();
  await Bun.write(path, stderr + (await Bun.file(path).text()));
  if (exit !== 0) throw new Error('Native drive failed; see ' + path);
}
await drive(['clock data', 'clock settle'], log + '.init');
let data: string;
if (platform === 'macos')
  data = join(process.env.HOME!, 'Library/Caches/exact/com.audiostudio.trial/agent', storage, 'data');
else {
  const containers = join(
    process.env.HOME!,
    'Library/Developer/CoreSimulator/Devices',
    sim,
    'data/Containers/Data/Application',
  );
  let found = '';
  for (const name of await readdir(containers)) {
    const path = join(containers, name, 'Library/Caches/exact/com.audiostudio.trial/agent', storage, 'data');
    try {
      await access(path);
      found = path;
      break;
    } catch {}
  }
  if (!found) throw new Error('Own app scratch storage not found.');
  data = found;
}
let doc = workbenchHistory(
  60,
  mode === 'split' ? 450 : 500,
  mode === 'split' ? 'split' : 'gain',
  mode === 'split' ? 1500 : 600,
);
const episode = '22222222-2222-4222-8222-222222222222',
  candidate = '33333333-3333-4333-8333-333333333333';
if (mode === 'ripple') {
  const original = doc.states[0].project.assets[0],
    voice = {...original, id: '1'};
  doc = {
    ...doc,
    states: doc.states.map(s => ({
      ...s,
      project: {
        ...s.project,
        src: 'episode:' + episode,
        assets: [original, voice],
        segments: s.project.segments.map(c => (c.id === '1' ? {...c, assetId: '1'} : c)),
      },
    })),
  };
  const clip = currentProject(doc).segments[0],
    key = 'episode:' + episode + ':1';
  const fields = {direction: '', status: 'succeeded', error: '', created: 0, reserved: 0, adopted: false};
  const takes = [
    {
      ...fields,
      id: 'trial',
      original: true,
      text: clip.text,
      duration: clip.end - clip.start,
      sourceStart: clip.sourceStart,
      sourceEnd: clip.sourceEnd,
      asset: voice,
    },
    {
      ...fields,
      id: candidate,
      original: false,
      text: alternate.text,
      duration: alternate.duration,
      sourceStart: 0,
      sourceEnd: alternate.duration,
      asset: {
        id: '1@' + candidate,
        src: 'assets/maya-alternate.wav',
        duration: alternate.duration,
        bins: peakBins(alternate.peaks, alternate.duration),
      },
    },
  ];
  await Bun.write(
    join(data, 'takes.json'),
    JSON.stringify({nextRequest: 1, entries: {[key]: {audioRevision: 0, total: 2, takes}}}),
  );
}
await mkdir(data, {recursive: true});
await Bun.write(join(data, 'project.json'), JSON.stringify(packDocument(doc)));
const before = doc.states.length,
  ops = [
    'clock data',
    'clock settle',
    'tap catalog-' + (mode === 'ripple' ? 'episode:' + episode : 'audio:' + currentProject(doc).src),
    'clock data',
    'clock settle',
    ...(platform === 'macos' ? ['resize 1320 900'] : []),
    'type score-query "Synthetic passage ' + (mode === 'split' ? '2' : '1') + '."',
    'type score-query key Enter',
    'clock settle',
    'tap clip-' + (mode === 'split' ? '2' : '1'),
    'clock data',
    'clock settle',
  ];
let edits = 0;
if (mode === 'ripple') {
  ops.push('tap compare-takes', 'clock data', 'clock settle', 'tap ripple-take', 'clock data', 'clock settle');
  for (let i = 0; i < cycles; i++) {
    for (const action of ['tap use-' + candidate, 'tap quieter', 'tap use-trial', 'tap medium']) {
      ops.push(
        action.startsWith('tap use-') ? 'tap passage-listen' : 'tap passage-mix',
        'clock settle',
        action,
        'clock data',
        'clock settle',
      );
      edits++;
    }
    if (i % 5 === 4) {
      ops.push(
        'tap passage-arrange',
        'clock settle',
        'type clip-position "' + ((i + 1) / 5) * 0.25 + '"',
        'tap apply-timing',
        'clock data',
        'clock settle',
      );
      edits++;
    }
  }
} else {
  ops.push('tap passage-mix', 'clock settle', 'tap quieter', 'clock data', 'clock settle');
  edits++;
}
if (mode === 'ripple') {
  ops.push('tap passage-listen', 'clock settle');
  const direction = 'Warm, calm and clear.';
  for (let i = 1; i <= direction.length; i++) ops.push('type direction "' + direction.slice(0, i) + '"');
  ops.push(
    'type direction key Escape',
    'clock data',
    'clock settle',
    'tap praise-marker',
    'clock data',
    'clock settle',
  );
  const comment = 'Keep this delivery.';
  for (let i = 1; i <= comment.length; i++) ops.push('type marker-comment "' + comment.slice(0, i) + '"');
  ops.push('type marker-comment key Escape', 'clock data', 'clock settle', 'tap section-edit', 'clock settle');
}
ops.push(
  'tap undo',
  'clock data',
  'clock settle',
  'tap redo',
  'clock data',
  'clock settle',
  'state project.revision',
  'state workspace.stateCount',
  'state workspace.clips.0',
  'state hatches',
);
await drive(ops, log);
const body = await Bun.file(join(data, 'project.json')).text(),
  after = unpackDocument(JSON.parse(body)),
  project = currentProject(after),
  errors = [];
if (after.states.length !== before + edits)
  errors.push('Wrong state count ' + after.states.length + ' expected ' + (before + edits));
if (
  mode === 'ripple' &&
  (project.segments[0].gain !== 0.75 ||
    project.segments[0].assetId !== '1' ||
    Math.abs(project.segments[0].start - Math.floor(cycles / 5) * 0.25) > 2 / 44100)
)
  errors.push('Final gain, take or position differs');
if (mode === 'split' && (project.segments.length !== 1950 || project.segments.find(c => c.id === '2')?.gain !== 0.5))
  errors.push('Large split fixture edit differs');
const output = await Bun.file(log).text();
if (/Overrun|asked again|Max heap size|LLVM ERROR|op \d+\/\d+.*no view/.test(output))
  errors.push('Native budget/refusal diagnostic');
if (mode === 'ripple') {
  const review = JSON.parse(await Bun.file(join(data, 'review.json')).text()).projects[project.src];
  if (review?.directions?.['1'] !== 'Warm, calm and clear.' || review.markers?.[0]?.comment !== 'Keep this delivery.')
    errors.push('Typing did not save the final input');
}
const result = {
  platform,
  mode,
  storage,
  cycles,
  actualEdits: edits,
  states: after.states.length,
  clips: project.segments.length,
  archiveBytes: body.length,
  errors,
  synthetic: true,
  providerCalls: 0,
};
await Bun.write(log + '.result.json', JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
if (errors.length) process.exit(1);
