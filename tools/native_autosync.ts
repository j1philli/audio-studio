/** bun tools/native_autosync.ts <studio.db copy> — two scratch macOS stores, a loopback service and silent audio. */
import {join, resolve} from 'node:path';
import {rm} from 'node:fs/promises';
import {realEpisode} from '../service/testing/real-episode-service';
import {unpackDocument} from '../studio/document-codec';
import {currentProject} from '../studio/model';

if (!process.argv[2]) throw new Error('Pass a copy of studio.db');
const root = resolve(import.meta.dir, '..'),
  name = 'autosync-' + crypto.randomUUID(),
  fixture = await realEpisode(process.argv[2]),
  {app, episode, show, source, token, clips, seed} = fixture,
  head = () => app.sync.versions.head(episode),
  url = '/shows/' + show + '/episodes/' + encodeURIComponent(source),
  settle = ['clock data', 'clock settle'],
  cycle = [
    'clock +3500',
    ...settle,
    'state autoSyncNotice',
    'state autoSynced',
    'state project.revision',
    'state workspace.clips.0.gain',
    'state workspace.clips.1.gain',
    'state hatches',
  ];
// The agent replays its random sequence at launch. Separate seeds keep device and publication UUIDs distinct.
let launchSeed = 0;
let offline = false;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  idleTimeout: 120,
  async fetch(r) {
    if (offline) return Response.json({error: 'Offline'}, {status: 503});
    const result = await app.fetch(r);
    if (result.status >= 400) console.log(result.status, new URL(r.url).pathname);
    return result;
  },
});
async function drive(device: string, step: string, ops: string[], launch = '') {
  const id = name + '-' + device;
  console.log(id, step);
  const p = Bun.spawn(
    [
      join(root, 'tools/native.sh'),
      'agent',
      'macos',
      '--json',
      '--chrome',
      'platform',
      '--seed',
      String(++launchSeed),
      '--storage',
      id,
      ...(launch ? ['--url', launch] : []),
      'resize 1100 780',
      ...ops,
    ],
    {
      cwd: root,
      env: {...process.env, DEVELOPMENT_TEAM: process.env.DEVELOPMENT_TEAM || 'PZYM8XX95Q'},
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [exit, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  const values = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
    .slice(1);
  const states = Object.fromEntries(
    ops.flatMap((op, i) => (op.startsWith('state ') ? [[op.slice(6), values[i]]] : [])),
  );
  const {hatches, ...result} = states;
  console.log(result);
  if (exit || /Overrun|Max heap|LLVM ERROR|asked again|reply was refused|over the [0-9]+ ms budget/i.test(stderr)) {
    console.error(stderr.slice(-3200), stdout.slice(-600));
    throw new Error('Native drive failed: ' + step);
  }
  if (!hatches || ['limited', 'dropped', 'abandoned', 'rejected', 'refused'].some(key => hatches[key] !== 0))
    throw new Error('Native request failed in ' + step + ': ' + JSON.stringify(hatches));
  if (step !== 'open' && (states.autoSynced?.source !== source || states.autoSynced.ok !== !offline))
    throw new Error('Unexpected autoSync reply during ' + step);
  return states;
}
const open = async (device: string) => {
  const states = await drive(device, 'open', [
    ...settle,
    'tap library-settings',
    'clock settle',
    'type endpoint "http://127.0.0.1:4318"',
    'tap use-token',
    'type token "' + token + '"',
    'type token key Escape',
    'tap download',
    ...settle,
    'tap connect-service',
    ...settle,
    'back',
    ...settle,
    'tap show-remote:' + show,
    ...settle,
    'tap catalog-' + source,
    ...settle,
    'clock +10',
    ...settle,
    'state openedError',
    'state project.src',
    'state project.revision',
    'state workspace.clips.0.id',
    'state workspace.clips.1.id',
    'state hatches',
  ]);
  if (states['project.src'] !== source) throw new Error('Open failed');
};
const edit = (device: string, index: number, gain: number) =>
  drive(
    device,
    'edit',
    [
      ...settle,
      'tap section-edit',
      ...settle,
      'tap clip-' + clips[index],
      ...settle,
      'tap passage-mix',
      ...settle,
      'type gain-slider "' + gain + '"',
      ...settle,
      ...cycle,
    ],
    url,
  );
try {
  await open('b');
  offline = true;
  const local = await edit('b', 1, 0.4);
  if (local['workspace.clips.1.gain'] !== 0.4 || head() !== seed) throw new Error('Offline edit was not held locally');
  offline = false;
  await open('a');
  await edit('a', 0, 0.5);
  const shared = head();
  if (!shared || shared === seed) throw new Error('No automatic share');
  const result = await drive('b', 'merge', [...settle, ...cycle], url);
  if (result['workspace.clips.0.gain'] !== 0.5 || result['workspace.clips.1.gain'] !== 0.4)
    throw new Error('Second store did not install both edits');
  const merged = head();
  if (!merged || merged === shared) throw new Error('No automatic merge');
  const project = currentProject(unpackDocument(app.sync.versions.get(merged).snapshot.document));
  if (project.segments[0].gain !== 0.5 || project.segments[1].gain !== 0.4)
    throw new Error('Lost an edit in the merge');
  for (const step of ['fast-forward', 'idle']) {
    const states = await drive('a', step, [...settle, ...cycle], url);
    if (
      states['workspace.clips.0.gain'] !== 0.5 ||
      states['workspace.clips.1.gain'] !== 0.4 ||
      states.autoSyncNotice !== '' ||
      head() !== merged
    )
      throw new Error('Did not retain the merged version: ' + step);
  }
  console.log('Native autoSync passed');
} finally {
  app.store.live.close();
  server.stop(true);
  await fixture.close();
  for (const device of ['a', 'b'])
    await rm(join(process.env.HOME!, 'Library/Caches/exact/com.audiostudio.trial/agent', name + '-' + device), {
      recursive: true,
      force: true,
    });
}
