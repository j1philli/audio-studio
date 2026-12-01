import {resolve, join} from 'node:path';
import {readdir, access} from 'node:fs/promises';
import {watch} from 'node:fs';
import {workbenchHistory} from '../studio/workbench-fixture';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {currentProject} from '../studio/model';
const platform = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(platform)) throw new Error('host required');
const label = process.argv[3] || 'structural';
if (!/^[a-z0-9-]{1,60}$/.test(label)) throw new Error('Invalid output label');
const provenance = Bun.spawnSync(
  [
    'python3',
    join(root, 'tools/source_fingerprint.py'),
    ...(process.env.EXACT_SOURCE_MANIFEST ? ['--manifest', process.env.EXACT_SOURCE_MANIFEST] : []),
  ],
  {cwd: root},
);
if (provenance.exitCode) throw new Error(new TextDecoder().decode(provenance.stderr));
const fingerprint = /source sha256 ([a-f0-9]{64})/.exec(new TextDecoder().decode(provenance.stdout))![1];
const storage = label + '-' + platform + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools/' + label + '-' + platform);
const base = [
  join(root, 'tools/native.sh'),
  'agent',
  platform,
  '--json',
  '--chrome',
  'platform',
  ...(platform === 'ios' ? ['--sim', sim] : []),
  '--storage',
  storage,
];
const env = {...process.env};
const init = Bun.spawn([...base, 'clock data', 'clock settle'], {cwd: root, env, stdout: 'pipe', stderr: 'pipe'});
await Promise.all([Bun.write(out + '.init.log', init.stdout), Bun.write(out + '.init.stderr', init.stderr)]);
if (await init.exited) throw new Error('init failed');
let data = join(process.env.HOME!, 'Library/Caches/exact/com.audiostudio.trial/agent', storage, 'data');
if (platform === 'ios') {
  const containers = join(
    process.env.HOME!,
    'Library/Developer/CoreSimulator/Devices',
    sim,
    'data/Containers/Data/Application',
  );
  data = '';
  for (const name of await readdir(containers)) {
    const path = join(containers, name, 'Library/Caches/exact/com.audiostudio.trial/agent', storage, 'data');
    try {
      await access(path);
      data = path;
      break;
    } catch {}
  }
  if (!data) throw new Error('own scratch container missing');
}
const small = process.argv[4] === 'small',
  firstId = small ? 20 : 100;
const doc = small ? workbenchHistory(10, 0, 'gain', 100) : workbenchHistory(60, 450, 'split', 1500),
  seedProject = currentProject(doc),
  seedStates = doc.states.length,
  seedClips = seedProject.segments.length,
  seedRevision = seedProject.revision,
  file = join(data, 'project.json');
await Bun.write(file, JSON.stringify(packDocument(doc)));
const ops = [
  'clock data',
  'clock settle',
  'tap catalog-audio:' + seedProject.src,
  'clock data',
  'clock settle',
  ...(platform === 'macos' ? ['resize 1320 900'] : []),
  'clock data',
  'clock settle',
];
const starts = new Map<number, number>(),
  ends = new Map<number, number>(),
  depths = new Map<number, number>();
for (let i = 0; i < 20; i++) {
  const id = String(firstId + i);
  ops.push(
    'type score-query "Synthetic passage ' + id + '."',
    'type score-query key Enter',
    'clock data',
    'clock settle',
    'tap clip-' + id,
    'clock data',
    'clock settle',
  );
  ops.push('tap passage-arrange', 'clock settle');
  depths.set(ops.length, i);
  ops.push('state nav.tabs.0.stack.length');
  starts.set(ops.length, i);
  ops.push('state project.revision', 'tap remove-clip', 'clock data', 'clock settle', 'clock data');
  ends.set(ops.length, i);
  ops.push('state project.revision');
}
const undoIndex = ops.length + 3,
  redoIndex = ops.length + 7,
  finalDepthIndex = ops.length + 9;
ops.push(
  'tap undo',
  'clock data',
  'clock settle',
  'state project.revision',
  'tap redo',
  'clock data',
  'clock settle',
  'state project.revision',
  'state workspace.stateCount',
  'state nav.tabs.0.stack.length',
  'state hatches',
);
let undoRevision: number | undefined, redoRevision: number | undefined, finalDepth: number | undefined;
const times: {
  edit: number;
  clip: string;
  start?: number;
  publishedMs?: number;
  settledMs?: number;
  revision?: number;
  depth?: number;
}[] = Array.from({length: 20}, (_, i) => ({edit: i + 1, clip: String(firstId + i)}));
let active = -1;
const observer = watch(data, (_, name) => {
  if (
    String(name) === 'project.json' &&
    active >= 0 &&
    times[active].start !== undefined &&
    times[active].publishedMs === undefined
  )
    times[active].publishedMs = performance.now() - times[active].start!;
});
const child = Bun.spawn([...base, ...ops], {cwd: root, env, stdout: 'pipe', stderr: 'pipe'}),
  decoder = new TextDecoder();
let pending = '',
  index = 0,
  log = '';
const stdout = (async () => {
  for await (const chunk of child.stdout) {
    pending += decoder.decode(chunk, {stream: true});
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (!line.trim()) continue;
      log += line + '\n';
      const now = performance.now();
      const value = JSON.parse(line);
      if (depths.has(index)) times[depths.get(index)!].depth = value;
      if (index === finalDepthIndex) finalDepth = value;
      if (index === undoIndex) undoRevision = value;
      if (index === redoIndex) redoRevision = value;
      if (starts.has(index)) {
        active = starts.get(index)!;
        times[active].start = now;
      }
      if (ends.has(index)) {
        const t = times[ends.get(index)!];
        t.settledMs = now - t.start!;
        t.revision = JSON.parse(line);
        active = -1;
      }
      index++;
    }
  }
})();
let exit: number;
try {
  [exit] = await Promise.all([child.exited, stdout, Bun.write(out + '.stderr', child.stderr)]);
} finally {
  observer.close();
  await Bun.write(out + '.log', log + pending);
  if (child.exitCode === null) child.kill();
}
const body = await Bun.file(file).text(),
  saved = unpackDocument(JSON.parse(body)),
  project = currentProject(saved),
  errors: string[] = [];
if (exit) errors.push('native drive exit ' + exit);
if (saved.states.length !== seedStates + 20 || project.segments.length !== seedClips - 20)
  errors.push('wrong final state or clip count');
if (project.segments.some(c => Number(c.id) >= firstId && Number(c.id) < firstId + 20))
  errors.push('removed clip remains');
if (
  times.some((t, i) => t.revision !== seedRevision + 1 + i || t.publishedMs === undefined || t.settledMs === undefined)
)
  errors.push('incomplete edit timing or revisions');
if (finalDepth !== 3 || times.some(t => t.depth !== 4)) errors.push('unexpected navigation stack depth');
if (undoRevision !== seedRevision + 19 || redoRevision !== seedRevision + 20)
  errors.push('wrong undo or redo revision');
const stderr = await Bun.file(out + '.stderr').text();
if (/Overrun|asked again|Max heap size|LLVM ERROR/.test(log + stderr))
  errors.push('native budget or refusal diagnostic');
const values = times.flatMap(t => (typeof t.settledMs === 'number' ? [t.settledMs] : [])).sort((a, b) => a - b),
  result = {
    platform,
    storage,
    manifest: fingerprint,
    seed: {clips: seedClips, states: seedStates, structuralSplits: small ? 0 : 450},
    undoRevision,
    redoRevision,
    finalDepth,
    actualRemoves: 20,
    clips: project.segments.length,
    states: saved.states.length,
    archiveBytes: body.length,
    timingScope:
      'host-observed control-before-tap to atomic project-file publication and full resource settlement; includes IPC/view refresh, not isolated codec CPU',
    completedTimings: values.length,
    medianSettledMs: values.length ? values[Math.floor(values.length / 2)] : null,
    maxSettledMs: values.length ? values.at(-1) : null,
    times: times.map(({start, ...v}) => v),
    errors,
    synthetic: true,
    providerCalls: 0,
  };
await Bun.write(out + '.result.json', JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
if (errors.length) process.exit(1);
