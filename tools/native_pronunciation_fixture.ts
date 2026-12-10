/** Mocked cited research -> owner choice -> conflicting show choice -> offline notebook. */
import {resolve, join} from 'node:path';
import {readdir, access, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createService} from '../service/server';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
const host = process.argv[2],
  root = resolve(import.meta.dir, '..'),
  sim = '40D0E63C-09FD-4AA5-A054-367C7AECBEC0';
if (!['macos', 'ios'].includes(host)) throw new Error('macos|ios required');
const label = 'n9-pronunciation-' + host + '-' + crypto.randomUUID().slice(0, 8),
  out = join(root, '.tools', label),
  dir = await mkdtemp(join(tmpdir(), 'native-pronunciation-'));
let calls = 0,
  referenceDownloads = 0;
const app = createService({
  dir,
  token: 'native-pronunciation-only',
  musicDownload: async () => {
    referenceDownloads++;
    return new Response(Bun.file(join(root, 'studio/assets/trial.wav')));
  },
  providerKeys: {openai: 'mock-research-key'},
  providerTransport: async () => {
    calls++;
    return Response.json({
      id: 'mock-pronunciation-result',
      status: 'completed',
      output: [
        {type: 'web_search_call', action: {sources: [{url: 'https://reference.example/maya'}]}},
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: JSON.stringify({
                summary: 'Two retained regional possibilities for this fixture.',
                alternatives: [
                  {
                    rendering: 'MY-ah',
                    notation: 'respelling',
                    note: 'First regional option',
                    sources: [
                      {
                        url: 'https://reference.example/maya',
                        title: 'Mock dictionary evidence',
                        summary: 'A retained fixture summary.',
                        kind: 'dictionary',
                      },
                    ],
                  },
                  {
                    rendering: 'MAY-ah',
                    notation: 'respelling',
                    note: 'Second regional option',
                    sources: [
                      {
                        url: 'https://reference.example/maya',
                        title: 'Mock dictionary evidence',
                        summary: 'A second regional fixture summary.',
                        kind: 'dictionary',
                      },
                    ],
                  },
                ],
              }),
            },
          ],
        },
      ],
    });
  },
});
app.providerJournal.setLimit('openai', 1000000);
const show = app.production.saveShow({
    name: 'Notebook fixture',
    cast: [{name: 'Maya', voiceId: 'mock', personality: 'Warm'}],
  }),
  episode = app.production.prepare({
    requestKey: 'notebook',
    showId: show.id,
    title: 'Maya pronunciation review',
    script: 'Maya: Welcome, Maya.',
  }),
  server = Bun.serve({hostname: '127.0.0.1', port: 4318, fetch: app.fetch});
// A term still needing research and one backed only by the owner's by-ear call (no public link).
app.creative.resources.rememberMany(
  {
    show: show.id,
    expectedRevision: 0,
    requestKey: 'seed-status-and-owner-evidence',
    entries: [
      {
        id: crypto.randomUUID(),
        term: 'Jolrael',
        locale: 'en-US',
        meaning: 'Pending: no reliable source yet.',
        alternatives: [],
        chosen: null,
        revision: 0,
      },
      {
        id: crypto.randomUUID(),
        term: 'Urza',
        locale: 'en-US',
        meaning: 'Planeswalker',
        alternatives: [
          {
            id: crypto.randomUUID(),
            rendering: 'ER-zuh',
            notation: 'respelling',
            note: 'How the show says it.',
            sources: [
              {
                title: 'Host call, by ear',
                excerpt: 'ER-zuh, stress on the first syllable.',
                retrieved: 1,
                kind: 'owner',
                reference: 'Owner pronunciation guide, Nov 19',
              },
            ],
          },
        ],
        chosen: null,
        revision: 0,
      },
    ],
  },
  false,
);
app.startBackground();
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
  const prefix = host === 'macos' ? ['resize 1100 780'] : [],
    p = Bun.spawn([...base, ...prefix, ...ops], {cwd: root, env: process.env, stdout: 'pipe', stderr: 'pipe'}),
    [exit, text, stderr] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await Bun.write(out + suffix + '.log', text);
  await Bun.write(out + suffix + '.stderr', stderr);
  if (exit || /Overrun|Max heap size|LLVM ERROR|asked again/.test(stderr))
    throw new Error('Native notebook drive failed ' + suffix);
  return text
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .slice(prefix.length);
}
const check = (value: unknown, expected: unknown, label: string) => {
  if (JSON.stringify(value) !== JSON.stringify(expected)) throw new Error(label + ': ' + JSON.stringify(value));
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
      'type token "native-pronunciation-only"',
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
  await Bun.write(
    join(data, 'project.json'),
    JSON.stringify(packDocument(openDocument({...makeProject(), src: 'episode:' + episode.id, showId: '1'}))),
  );
  await drive(
    [
      'clock data',
      'clock settle',
      ...(host === 'macos' ? ['resize 1100 780'] : []),
      'tap catalog-episode:' + episode.id,
      'clock data',
      'clock settle',
      'tap section-produce',
      'clock settle',
      'tap open-pronunciations',
      'clock data',
      'clock settle',
      'tap pronunciation-refresh',
      'clock data',
      'clock settle',
      'type pronunciation-term "Maya"',
      'type pronunciation-term key Enter',
      'tap pronunciation-research',
      'clock data',
      'clock settle',
      'clock +1000',
      'clock data',
      'clock settle',
    ],
    '.research',
  );
  await app.provider.worker.tick();
  const task = app.providerJournal.list(episode.id).items[0];
  check(task.status, 'completed', 'Research completed');
  check(calls, 1, 'One mocked research call');
  await drive(
    [
      'clock data',
      'clock settle',
      'tap pronunciation-tasks',
      'clock data',
      'clock settle',
      'clock +1500 real', // a live change, no button
      'clock data',
      'clock settle',
      'tap provider-receipt-' + task.id,
      'clock data',
      'clock settle',
      'clock +1500 real', // a live change, no button
      'clock data',
      'clock settle',
      'tap retain-pronunciation',
      'clock data',
      'clock settle',
      'back',
      'clock data',
      'clock settle',
      'tap section-produce',
      'clock data',
      'clock settle',
      'tap open-pronunciations',
      'clock data',
      'clock settle',
      'tap pronunciation-refresh',
      'clock data',
      'clock settle',
    ],
    '.retain',
  );
  const statusOps = [
      'clock data',
      'clock settle',
      'state pronunciations.needsResearch',
      'state pronunciations.researched',
      'state pronunciations.entries.0.status',
      'state pronunciations.entries.0.statusLabel',
      'state pronunciations.entries.1.alternatives.0.sources.0.kindLabel',
      'state pronunciations.entries.1.alternatives.0.sources.0.url',
      'state pronunciations.entries.1.alternatives.0.sources.0.reference',
      'state pronunciations.entries.2.status',
      'screenshot ' +
        join(root, 'docs/podbot-feedback-2026-11-19/w3-pronunciation-' + host + '.png') +
        (host === 'macos' ? ' window' : ''),
    ],
    statuses = await drive(statusOps, '.status');
  const stated = (op: string) => statuses[statusOps.indexOf(op)];
  check(stated('state pronunciations.needsResearch'), 1, 'One term needs research');
  check(stated('state pronunciations.researched'), 2, 'Two researched terms without a choice');
  check(stated('state pronunciations.entries.0.status'), 'pending', 'Pending status');
  check(stated('state pronunciations.entries.0.statusLabel'), 'Needs research', 'Pending label');
  check(
    stated('state pronunciations.entries.1.alternatives.0.sources.0.kindLabel'),
    'Owner’s call (by ear)',
    'Owner evidence label',
  );
  check(stated('state pronunciations.entries.1.alternatives.0.sources.0.url'), '', 'Owner evidence has no link');
  check(
    stated('state pronunciations.entries.1.alternatives.0.sources.0.reference'),
    'Owner pronunciation guide, Nov 19',
    'Owner evidence reference',
  );
  check(stated('state pronunciations.entries.2.status'), 'researched', 'Researched status');
  const maya = (m: ReturnType<typeof app.creative.resources.read>) => m.pronunciations.find(e => e.term === 'Maya')!;
  let memory = app.creative.resources.read(show.id),
    entry = maya(memory);
  if (!entry) throw new Error('Research was not retained');
  const first = entry.alternatives[0].id,
    second = entry.alternatives[1].id;
  const audioOps = [
      'clock data',
      'clock settle',
      'tap pronunciation-audio-edit-' + first + '-0',
      'type pronunciation-audio-url-' + first + '-0 "https://reference.example/maya.wav"',
      'type pronunciation-audio-url-' + first + '-0 key Enter',
      'tap pronunciation-audio-save-' + first + '-0',
      'clock data',
      'clock settle',
      'state pronunciationError',
      'tap pronunciation-audio-' + first + '-0',
      'clock data',
      'clock settle',
      'state pronunciationAudioError',
      'state auditionKind',
      'tap pronunciation-current',
      'clock data',
      'clock settle',
      'state auditionKind',
      'state project.revision',
    ],
    audioResult = await drive(audioOps, '.audio');
  check(audioResult[audioOps.indexOf('state pronunciationError')], '', 'Audio evidence attached');
  check(audioResult[audioOps.indexOf('state pronunciationAudioError')], '', 'Audio reference retained');
  check(audioResult[audioOps.indexOf('state auditionKind')], 'pronunciation-reference', 'Reference B listening');
  check(
    audioResult[audioOps.lastIndexOf('state auditionKind')],
    'pronunciation-current',
    'Selected passage A listening',
  );
  check(audioResult.at(-1), 0, 'Listening leaves episode unchanged');
  check(referenceDownloads, 1, 'One reference download');
  memory = app.creative.resources.read(show.id);
  entry = maya(memory);

  const ops = [
    'clock data',
    'clock settle',
    'tap pronunciation-choose-' + first,
    'clock data',
    'clock settle',
    'tap pronunciation-share-' + entry.id,
    'clock data',
    'clock settle',
    'state pronunciations.pending',
    'tap pronunciation-choose-' + first,
    'clock data',
    'clock settle',
  ];
  const chosen = await drive(ops, '.choose');
  check(chosen[ops.indexOf('state pronunciations.pending')], 0, 'Choice shared');
  memory = app.creative.resources.read(show.id);
  check(maya(memory).chosen, first, 'Owner choice retained');
  app.creative.resources.remember(
    {
      show: show.id,
      expectedRevision: memory.revision,
      requestKey: 'other-device',
      entry: {...maya(memory), chosen: second},
    },
    true,
  );
  const conflictOps = [
      'clock data',
      'clock settle',
      'tap pronunciation-refresh',
      'clock data',
      'clock settle',
      'state pronunciations.entries.2.conflict',
      'state pronunciations.entries.2.cloudChoice',
      'clock +1000',
      'clock data',
      'clock settle',
      'screenshot ' +
        join(root, 'docs/ui-audit/evidence/navigation-n9-pronunciation-' + host + '.png') +
        (host === 'macos' ? ' window' : ''),
    ],
    conflict = await drive(conflictOps, '.conflict');
  check(conflict[conflictOps.indexOf('state pronunciations.entries.2.conflict')], true, 'Conflict visible');
  check(
    conflict[conflictOps.indexOf('state pronunciations.entries.2.cloudChoice')],
    'MAY-ah',
    'Competing choice named',
  );
  server.stop(true);
  const offline = await drive(
    ['clock data', 'clock settle', 'state pronunciations.entries.2.conflict', 'state pronunciations.pending'],
    '.offline',
  );
  check(offline.at(-2), true, 'Offline evidence retained');
  check(offline.at(-1), 1, 'Offline choice retained');
  const audioOffline = await drive(
    [
      'clock data',
      'clock settle',
      'tap pronunciation-audio-' + first + '-0',
      'clock data',
      'clock settle',
      'state pronunciationAudioError',
      'state auditionKind',
    ],
    '.audio-offline',
  );
  check(audioOffline.at(-2), '', 'Offline reference ready');
  check(audioOffline.at(-1), 'pronunciation-reference', 'Offline B listening');
  check(referenceDownloads, 1, 'No reference redownload');
  check(calls, 1, 'No resubmission');
  console.log(
    JSON.stringify({
      host,
      storage: label,
      mockedResearchCalls: calls,
      paidProviderCalls: 0,
      referenceDownloads,
      referenceAB: true,
      offline: true,
      conflict: true,
    }),
  );
} finally {
  await app.stopBackground();
  await app.closeMcp();
  server.stop(true);
  app.store.db.close();
  await rm(dir, {recursive: true, force: true});
}
