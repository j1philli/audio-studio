/** Real local speech files, rather than aliases of one bundled recording. No model calls. */
import {resolve, join} from 'node:path';
import {mkdir, readdir, access, copyFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {makeProject, peakBins, openDocument, currentProject} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
const root = resolve(import.meta.dir, '..'),
  host = process.argv[2],
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0',
  folder = join(root, '.tools/n9-real-audio-inputs'),
  manifest = join(folder, 'recordings.json');
async function run(command: string[]) {
  const p = Bun.spawn(command, {cwd: root, stdout: 'pipe', stderr: 'pipe'}),
    [exit, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  if (exit) throw new Error(command[0] + ': ' + err);
  return out;
}
if (host === 'prepare') {
  await mkdir(folder, {recursive: true});
  const recordings = [];
  for (let i = 0; i < 16; i++) {
    const path = join(folder, 'voice-' + i + '.wav'),
      aiff = join(folder, 'voice-' + i + '.aiff'),
      speaker = i % 2 ? 'Eli' : 'Maya',
      voice = i % 2 ? 'Daniel' : 'Samantha',
      text = `This is recording number ${i + 1}. ${speaker} is testing a distinct source for our audio editor. Listen to the pacing, the beginning, and the final words of this sentence.`;
    if (!(await Bun.file(path).exists())) {
      await run(['/usr/bin/say', '-v', voice, '-r', '180', '-o', aiff, text]);
      await run([
        '/opt/homebrew/bin/ffmpeg',
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-i',
        aiff,
        '-ar',
        '44100',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        path,
      ]);
    }
    const metadata = JSON.parse(await run(['python3', 'tools/audio_metadata.py', path])),
      hash = createHash('sha256')
        .update(new Uint8Array(await Bun.file(path).arrayBuffer()))
        .digest('hex');
    if (metadata.duration < 5.2) throw new Error('Reference sentence too short');
    recordings.push({path, speaker, voice, text, hash, ...metadata});
  }
  if (new Set(recordings.map(r => r.hash)).size !== 16) throw new Error('Recordings must have distinct bytes');
  await Bun.write(manifest, JSON.stringify(recordings));
  console.log(
    JSON.stringify({recordings: 16, distinctHashes: 16, systemVoices: ['Samantha', 'Daniel'], paidProviderCalls: 0}),
  );
  process.exit(0);
}
if (!['macos', 'ios'].includes(host)) throw new Error('prepare|macos|ios required');
const recordings = await Bun.file(manifest).json(),
  label = 'n9-real-hour-' + host + '-' + crypto.randomUUID().slice(0, 8),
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
  const prefix = host === 'macos' ? ['resize 1320 900'] : [],
    p = Bun.spawn([...base, ...prefix, ...ops], {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'}),
    [exit, text, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Real recording drive failed ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(s => JSON.parse(s))
    .slice(prefix.length);
}
await drive(['clock data', 'clock settle'], '.init');
let data = join(process.env.HOME!, 'Library/Caches/exact/com.audiostudio.trial/agent', label, 'data');
if (host === 'ios') {
  data = '';
  for (const name of await readdir(
    join(process.env.HOME!, 'Library/Developer/CoreSimulator/Devices', sim, 'data/Containers/Data/Application'),
  )) {
    const candidate = join(
      process.env.HOME!,
      'Library/Developer/CoreSimulator/Devices',
      sim,
      'data/Containers/Data/Application',
      name,
      'Library/Caches/exact/com.audiostudio.trial/agent',
      label,
      'data',
    );
    try {
      await access(candidate);
      data = candidate;
      break;
    } catch {}
  }
  if (!data) throw new Error('Owned device profile missing');
}
await mkdir(join(data, 'recordings'), {recursive: true});
const assets: {id: string; src: string; duration: number; bins: ReturnType<typeof peakBins>}[] = [];
for (let i = 0; i < recordings.length; i++) {
  const record = recordings[i],
    id = crypto.randomUUID(),
    src = 'app:/data/recordings/' + id + '.wav';
  await copyFile(record.path, join(data, 'recordings', id + '.wav'));
  assets.push({id, src, duration: record.duration, bins: peakBins(record.peaks, record.duration)});
}
const segments = Array.from({length: 400}, (_, i) => {
    const start = i * 5.25 - (i % 21 === 20 ? 0.6 : 0),
      record = recordings[i % 16];
    return {
      id: String(i + 1),
      speaker: record.speaker,
      text: 'Distinct recording passage ' + (i + 1) + '. ' + record.text,
      start,
      end: start + 5,
      gain: 0.75,
      assetId: assets[i % 16].id,
      sourceStart: 0,
      sourceEnd: 5,
    };
  }),
  duration = segments.at(-1)!.end,
  p = {
    ...makeProject(),
    showId: '1',
    src: 'fixture:real-audio-hour',
    title: 'Maya & Eli',
    episode: '35-minute distinct recording session',
    provenance: 'Local system voices; 16 actual distinct PCM recordings; no model calls',
    assets,
    segments,
    duration,
    muted: [],
  };
await Bun.write(join(data, 'project.json'), JSON.stringify(packDocument(openDocument(p))));
const settle = ['clock data', 'clock settle'];
const ops = [
    ...settle,
    'tap catalog-audio:' + p.src,
    ...settle,
    'state workspace.clips.length',
    'state project.duration',
    'type score-query "Distinct recording passage 200."',
    'type score-query key Enter',
    ...settle,
    'tap clip-200',
    ...settle,
    'tap passage-mix',
    ...settle,
    'type gain-slider "0.6"',
    ...settle,
    'state project.revision',
    'state nav.tabs.0.stack.length',
    ...(host === 'ios' ? ['back', ...settle] : []),
    'tap undo',
    ...settle,
    'state project.revision',
    'tap redo',
    ...settle,
    'state project.revision',
    'tap play',
    'clock +1500 real',
    ...settle,
    'state at',
    'tap play',
    'tap praise-marker',
    ...settle,
    'state workspace.markers.length',
    'state hatches',
    'clock +1000',
    ...settle,
    'screenshot ' +
      join(root, 'docs/ui-audit/evidence/navigation-n9-real-hour-' + host + '.png') +
      (host === 'macos' ? ' window' : ''),
  ],
  start = performance.now(),
  result = await drive(ops, '.edit'),
  state = (name: string) => ops.flatMap((op, i) => (op === 'state ' + name ? [result[i]] : []));
if (
  state('workspace.clips.length')[0] !== 400 ||
  state('project.duration')[0] !== duration ||
  JSON.stringify(state('project.revision')) !== '[1,0,1]' ||
  state('workspace.markers.length')[0] !== 1 ||
  !(Number(state('at')[0]) > 0)
)
  throw new Error('Long-form edit, playback or review state did not match');
const saved = currentProject(unpackDocument(await Bun.file(join(data, 'project.json')).json()));
if (saved.segments.find(c => c.id === '200')?.gain !== 0.6 || saved.assets.length !== 16)
  throw new Error('Saved edit differs');
const quality = await drive(
  [
    ...settle,
    'tap section-review',
    'clock settle',
    'tap open-quality',
    ...settle,
    'tap quality-run',
    ...settle,
    'state qualityError',
    'state qualityStatus.current',
    'state qualityStatus.rmsDBFS',
  ],
  '.quality',
);
if (quality.at(-3) !== '' || quality.at(-2) !== true || !(Number(quality.at(-1)) > -80))
  throw new Error('Whole-session audio measurement failed');
const measured = await Bun.file(join(data, 'quality-' + encodeURIComponent(p.src) + '.json')).json();
if (measured.check.frames !== Math.round(duration * 44100))
  throw new Error('Native measurement did not reach the final PCM frame');
const summary = {
  host,
  storage: label,
  seconds: duration,
  clips: 400,
  actualRecordings: 16,
  distinctHashes: new Set(recordings.map((r: any) => r.hash)).size,
  systemVoices: true,
  paidProviderCalls: 0,
  offline: true,
  playbackAdvanced: true,
  undoRedo: true,
  note: true,
  measuredFrames: measured.check.frames,
  wholeSessionMeasured: true,
  workflowMs: performance.now() - start,
};
await Bun.write(out + '.result.json', JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary));
