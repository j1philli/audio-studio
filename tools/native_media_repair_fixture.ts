/** Native local recovery regressions; owned agent storage and bundled audio only. */
import {resolve, join} from 'node:path';
import {readdir, access, rm} from 'node:fs/promises';
import {makeProject, openDocument, commit, editGain, currentProject, removeClip} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {capture, emptyReview} from '../studio/review';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host))
  throw new Error('Usage: bun tools/native_media_repair_fixture.ts macos|ios [label] [--history] [--wide]');
const history = process.argv.includes('--history'),
  wide = process.argv.includes('--wide');
if (wide && host !== 'macos') throw new Error('--wide requires macos');
const label = process.argv[3]?.startsWith('--') ? 'n6-media-repair' : process.argv[3] || 'n6-media-repair';
if (!/^[a-z0-9-]{1,60}$/.test(label)) throw new Error('Invalid fixture label');
const proof = Bun.spawnSync(
  [
    'python3',
    join(root, 'tools/source_fingerprint.py'),
    ...(process.env.EXACT_SOURCE_MANIFEST ? ['--manifest', process.env.EXACT_SOURCE_MANIFEST] : []),
  ],
  {cwd: root},
);
if (proof.exitCode) throw new Error(new TextDecoder().decode(proof.stderr));
const manifest = /source sha256 ([a-f0-9]{64})/.exec(new TextDecoder().decode(proof.stdout))![1];
const storage = label + '-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools/' + label + '-' + host),
  base = [
    join(root, 'tools/native.sh'),
    'agent',
    host,
    '--chrome',
    'platform',
    ...(host === 'ios' ? ['--sim', sim] : []),
    '--storage',
    storage,
  ];
async function drive(args: string[], path: string) {
  const p = Bun.spawn([...base, ...args], {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'});
  const [exit] = await Promise.all([p.exited, Bun.write(path, p.stdout), Bun.write(path + '.stderr', p.stderr)]);
  if (exit) throw new Error('Native repair fixture failed: ' + path);
}
const episode = '11111111-1111-4111-8111-111111111111',
  job = '22222222-2222-4222-8222-222222222222',
  alternate = '33333333-3333-4333-8333-333333333333';
let requests = 0,
  lookups = 0,
  data = '';
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.headers.get('authorization') !== 'Bearer repair-fixture-only') return new Response(null, {status: 401});
    if (path === '/v1/latest') {
      // The first lookup persists the dummy credential. The second simulates cache
      // loss while the same native drive stays live; no app recovery state is touched.
      if (++lookups === 2 && !history) await rm(join(data, job + '.wav'), {force: true});
      return Response.json({error: 'No completed local fixture yet'}, {status: 404});
    }
    if (![job, alternate].some(id => path === '/v1/audio/' + id)) return new Response(null, {status: 404});
    requests++;
    return new Response(Bun.file(join(root, 'studio/assets/trial.wav')), {headers: {'Content-Type': 'audio/wav'}});
  },
});
try {
  await drive(
    [
      'clock data',
      'clock settle',
      'tap library-settings',
      'clock settle',
      'type endpoint "http://127.0.0.1:4318"',
      'tap use-token',
      'type token "repair-fixture-only"',
      'type token key Escape',
      'tap download',
      'clock data',
      'clock settle',
      'back',
      'clock data',
      'clock settle',
    ],
    out + '.init.log',
  );
  data = join(process.env.HOME!, 'Library/Caches/exact/com.audiostudio.trial/agent', storage, 'data');
  if (host === 'ios') {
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
    if (!data) throw new Error('Owned native scratch store was not found');
  }
  const original = makeProject(),
    first = {...original.assets[0], id: '1', src: 'app:/data/' + job + '.wav'},
    second = {...original.assets[0], id: '2', src: 'app:/data/' + alternate + '.wav'};
  const project = {
    ...original,
    src: 'episode:' + episode,
    episode: 'Local audio repair fixture',
    provenance: 'Bundled recording; no provider calls',
    assets: history ? [first, second] : [first],
    segments: history
      ? original.segments.slice(0, 2).map((c, i) => ({...c, assetId: String(i + 1)}))
      : original.segments.map(c => ({...c, assetId: '1'})),
  };
  const doc = history
      ? commit(openDocument(project), removeClip(project, '1'), 'Remove first passage')
      : commit(openDocument(project), editGain(project, '1', 0.25), 'Quieter'),
    p = currentProject(doc);
  const review = {
    ...emptyReview(),
    markers: [
      {
        ...capture(history ? project : p, 0, 0, 0, 'fix', false, false, ''),
        id: '1',
        comment: 'Keep this edit while repairing its audio.',
      },
    ],
  };
  const fields = {
    status: 'succeeded',
    error: '',
    created: 0,
    reserved: 0,
    sourceStart: 0,
    sourceEnd: original.segments[0].sourceEnd,
    duration: original.segments[0].sourceEnd,
    direction: '',
  };
  await Bun.write(join(data, 'project.json'), JSON.stringify(packDocument(doc)));
  await Bun.write(join(data, 'review.json'), JSON.stringify({projects: {[p.src]: review}}));
  if (history) await Bun.write(join(data, alternate + '.wav'), Bun.file(join(root, 'studio/assets/trial.wav')));
  else
    await Bun.write(
      join(data, 'takes.json'),
      JSON.stringify({
        nextRequest: 1,
        entries: {
          [p.src + ':1']: {
            audioRevision: 0,
            total: 2,
            takes: [
              {...fields, id: job, original: true, adopted: true, text: original.segments[0].text, asset: first},
              {
                ...fields,
                id: alternate,
                original: false,
                adopted: false,
                text: 'Another locally cached candidate.',
                asset: {...first, id: '1@' + alternate, src: 'app:/data/' + alternate + '.wav'},
              },
            ],
          },
        },
      }),
    );
  const before = await Bun.file(join(data, 'project.json')).text(),
    notes = await Bun.file(join(data, 'review.json')).text();
  // --test intentionally isolates storage. Execute the permanent plan against the
  // seeded owned store and check every state/tree assertion plus hatch failures.
  const plan = await Bun.file(
    join(root, 'studio/tools/' + (history ? 'media-history-repair' : 'media-repair') + '.test.contract'),
  ).text();
  let entryURL = '';
  const ops: string[] = host === 'macos' ? ['resize ' + (wide ? '1320 900' : '402 874')] : [],
    checks: {index: number; kind: 'state' | 'tree'; expected: unknown; line: number}[] = [];
  for (const [index, raw] of plan.split('\n').entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('test ') || line.startsWith('size ') || line === 'expect no failures') continue;
    const entry = /^at "([^"]+)"$/.exec(line),
      navigate = /^type "root" ("[^"]+")$/.exec(line);
    if (entry) {
      entryURL = entry[1];
      continue;
    }
    if (navigate) {
      ops.push('type root ' + navigate[1]);
      continue;
    }
    const state = /^expect state (.+?) == (.+)$/.exec(line),
      tree = /^expect tree has "([^"]+)"$/.exec(line),
      tap = /^tap "([^"]+)"$/.exec(line);
    if (state) {
      checks.push({index: ops.length, kind: 'state', expected: JSON.parse(state[2]), line: index + 1});
      ops.push('state ' + state[1].replace(/\s+/g, ''));
    } else if (tree) {
      checks.push({index: ops.length, kind: 'tree', expected: tree[1], line: index + 1});
      ops.push('tree');
    } else if (tap) ops.push('tap ' + tap[1]);
    else if (line.startsWith('clock ') || line === 'back') ops.push(line);
    else throw new Error('Unsupported native repair plan instruction at line ' + (index + 1));
  }
  ops.push('state hatches');
  if (!entryURL) throw new Error('The repair fixture needs an explicit seeded episode URL');
  await drive(['--json', '--url', entryURL, ...ops], out + '.log');
  const outputs = (await Bun.file(out + '.log').text())
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  if (outputs.length !== ops.length) throw new Error('Native repair output count differs from its plan');
  for (const check of checks) {
    const actual = outputs[check.index];
    if (
      check.kind === 'state'
        ? JSON.stringify(actual) !== JSON.stringify(check.expected)
        : !JSON.stringify(actual).includes(JSON.stringify(check.expected))
    )
      throw new Error(
        'Native repair plan failed at line ' +
          check.line +
          ': expected ' +
          JSON.stringify(check.expected) +
          ', received ' +
          JSON.stringify(actual),
      );
  }
  const hatches = outputs.at(-1),
    failureCounts = ['limited', 'dropped', 'abandoned', 'rejected', 'refused'];
  if (
    failureCounts.some(key => hatches[key] !== 0) ||
    !Array.isArray(hatches.platform) ||
    hatches.platform.length ||
    !Array.isArray(hatches.unhandled) ||
    hatches.unhandled.length
  )
    throw new Error('Native repair drive has hatch failures: ' + JSON.stringify(hatches));
  const diagnostics = await Bun.file(out + '.log.stderr').text();
  if (/Overrun|asked again|Max heap size|LLVM ERROR/.test(diagnostics))
    throw new Error('Native repair drive reported a runtime refusal or budget failure');
  const sameProject = (await Bun.file(join(data, 'project.json')).text()) === before,
    sameNotes = (await Bun.file(join(data, 'review.json')).text()) === notes;
  const errors = [];
  if (!sameProject || !sameNotes) errors.push('Repair modified the project or review file');
  if (requests !== (history ? 1 : 3)) errors.push('Unexpected recording request count ' + requests);
  const result = {
    host,
    storage,
    manifest,
    history,
    wide,
    checks: checks.length,
    requests,
    sameProject,
    sameNotes,
    errors,
    synthetic: true,
    providerCalls: 0,
  };
  await Bun.write(out + '.result.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  if (errors.length) process.exitCode = 1;
} finally {
  server.stop(true);
}
