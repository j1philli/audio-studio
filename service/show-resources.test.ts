import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {ShowResources} from './show-resources';
import {stableJSON} from '../studio/stable-json';
import {createService} from './server';
const show = crypto.randomUUID();
const memory = () => new ShowResources(new Database(':memory:'), () => {});
const source = (over: Record<string, unknown> = {}) => ({
  url: 'https://dictionary.example/ajani',
  title: 'Dictionary',
  excerpt: 'Stress on the second syllable.',
  retrieved: 1,
  kind: 'dictionary',
  ...over,
});
const alternative = (rendering = 'uh-JAH-nee', sources: unknown[] = [source()]) => ({
  id: crypto.randomUUID(),
  rendering,
  notation: 'respelling',
  note: '',
  sources,
});
const entry = (term: string, alternatives: unknown[] = [], over: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  term,
  locale: 'en-US',
  meaning: 'MTG Lore name',
  alternatives,
  chosen: null,
  revision: 0,
  ...over,
});

test('owner, speaker and internal evidence need no public link; linked kinds still require HTTPS', () => {
  const r = memory();
  const internal = source({url: undefined, kind: 'internal', reference: 'mtglore.db › pronunciations', title: 'Guide'});
  delete (internal as any).url;
  const owner = {title: 'Josh, by ear', excerpt: 'BELL-er-en', retrieved: 2, kind: 'owner'},
    speaker = {title: 'Author interview notes', excerpt: 'Said “BELL-er-en”.', retrieved: 3, kind: 'speaker'};
  const saved = r.remember(
    {
      show,
      expectedRevision: 0,
      requestKey: 'a',
      entry: entry('Beleren', [alternative('BELL-er-en', [owner, speaker, internal])]),
    },
    false,
  );
  expect(saved.pronunciations[0].alternatives[0].sources.map(s => s.kind)).toEqual(['owner', 'speaker', 'internal']);
  expect(saved.pronunciations[0].alternatives[0].sources[2].reference).toBe('mtglore.db › pronunciations');
  const noLink = {...source(), kind: 'dictionary'};
  delete (noLink as any).url;
  expect(() =>
    r.remember(
      {show, expectedRevision: 1, requestKey: 'b', entry: entry('Jolrael', [alternative('x', [noLink])])},
      false,
    ),
  ).toThrow('needs a public HTTPS source link');
  for (const kind of ['article', 'internal'])
    expect(() =>
      r.remember(
        {
          show,
          expectedRevision: 1,
          requestKey: 'c-' + kind,
          entry: entry('Jolrael', [alternative('x', [source({kind, url: 'file:///Users/me/mtglore.db'})])]),
        },
        false,
      ),
    ).toThrow('Use a public HTTPS source link');
});

test('entries carry pending, researched or chosen status, agents can mark pending, and reads filter by it', () => {
  const r = memory(),
    pending = entry('Urza'),
    researched = entry('Ajani', [alternative()]),
    flagged = entry('Jolrael', [alternative('JOLE-rail')], {status: 'pending'}),
    claimed = entry('Teferi', [alternative('tuh-FAIR-ee')], {status: 'chosen'});
  const m = r.rememberMany(
    {show, expectedRevision: 0, requestKey: 'load', entries: [pending, researched, flagged, claimed]},
    false,
  );
  expect(m.entries.map(e => e.status)).toEqual(['pending', 'researched', 'pending', 'researched']);
  const ajani = r.read(show).pronunciations.find(e => e.term === 'Ajani')!;
  // The agent marks a researched entry as still needing research; status is not an owner-only field.
  r.remember({show, expectedRevision: 1, requestKey: 'flag', entry: {...ajani, status: 'pending'}}, false);
  const now = r.read(show);
  r.remember(
    {
      show,
      expectedRevision: 2,
      requestKey: 'choose',
      entry: {...now.pronunciations.find(e => e.term === 'Ajani')!, chosen: ajani.alternatives[0].id},
    },
    true,
  );
  expect(
    r
      .read(show, {status: 'pending'})
      .pronunciations.map(e => e.term)
      .sort(),
  ).toEqual(['Jolrael', 'Urza']);
  expect(r.read(show, {status: 'researched'}).pronunciations.map(e => e.term)).toEqual(['Teferi']);
  expect(r.read(show, {status: 'chosen'}).pronunciations.map(e => e.term)).toEqual(['Ajani']);
  expect(r.read(show, {status: 'chosen'}).revision).toBe(3);
  // Legacy rows without a stored status are derived on read.
  r.db.query('UPDATE show_resources SET data=? WHERE show=?').run(JSON.stringify([{...pending, revision: 1}]), show);
  expect(r.read(show).pronunciations[0].status).toBe('pending');
});

test('bulk save writes 172 terms with one revision bump and refuses a bad batch without partial writes', () => {
  const r = memory(),
    terms = Array.from({length: 172}, (_, i) => entry('Term ' + i, i < 124 ? [alternative('TERM-' + i)] : []));
  const result = r.rememberMany({show, expectedRevision: 0, requestKey: 'bulk-1', entries: terms}, false);
  expect(result.revision).toBe(1);
  expect(result.saved).toBe(172);
  expect(r.read(show).pronunciations).toHaveLength(172);
  expect(r.read(show, {status: 'pending'}).pronunciations).toHaveLength(48);
  const before = r.read(show);
  const bad = [
    entry('Fine'),
    entry('Chosen by agent', [alternative()], {chosen: null}),
    {...entry('Broken'), locale: ''},
    {...before.pronunciations[0], meaning: 'Rewritten by agent'},
    entry('Fine'),
  ];
  (bad[1] as any).chosen = (bad[1] as any).alternatives[0].id;
  (bad[4] as any).id = (bad[0] as any).id;
  let error: any;
  try {
    r.rememberMany({show, expectedRevision: 1, requestKey: 'bulk-2', entries: bad}, false);
  } catch (e) {
    error = e;
  }
  expect(error.code).toBe('bulk_refused');
  expect(error.details.itemErrors.map((e: any) => e.index)).toEqual([1, 2, 3, 4]);
  expect(error.details.itemErrors[3].message).toContain('more than once');
  expect(r.read(show)).toEqual(before);
  // The refused key was not consumed: the corrected batch can reuse it.
  expect(r.rememberMany({show, expectedRevision: 1, requestKey: 'bulk-2', entries: [bad[0]]}, false).revision).toBe(2);
  expect(() =>
    r.rememberMany(
      {show, expectedRevision: 2, requestKey: 'too-many', entries: Array.from({length: 201}, (_, i) => entry('T' + i))},
      false,
    ),
  ).toThrow();
});

test('regression: replaying the same requestKey with a newer expectedRevision returns the original result', () => {
  const r = memory(),
    ajani = entry('Ajani', [alternative()]);
  const first = r.remember({show, expectedRevision: 0, requestKey: 'ajani', entry: ajani}, false);
  r.remember({show, expectedRevision: 1, requestKey: 'other', entry: entry('Urza')}, false);
  // Lost reply: the agent re-reads (revision 2), and re-sends with fresh `retrieved` times and entry revision.
  const resent = {
    ...ajani,
    revision: 7,
    alternatives: ajani.alternatives.map((a: any) => ({
      ...a,
      sources: a.sources.map((s: any) => ({...s, retrieved: 999})),
    })),
  };
  expect(r.remember({show, expectedRevision: 2, requestKey: 'ajani', entry: resent}, false)).toEqual(first);
  expect(r.read(show).revision).toBe(2);
  expect(() =>
    r.remember({show, expectedRevision: 2, requestKey: 'ajani', entry: {...ajani, meaning: 'Different'}}, false),
  ).toThrow('already saved different evidence');
  // Bulk replays the same way.
  const batch = [entry('Jace'), entry('Liliana')],
    bulk = r.rememberMany({show, expectedRevision: 2, requestKey: 'bulk', entries: batch}, false);
  expect(r.rememberMany({show, expectedRevision: 3, requestKey: 'bulk', entries: batch}, false)).toEqual(bulk);
  // Keys saved before this fix (fingerprint included expectedRevision) still replay exactly.
  const legacy = entry('Gideon'),
    request = {show, expectedRevision: 3, requestKey: 'legacy', entry: legacy},
    stored = {show, revision: 3, pronunciations: []};
  r.db
    .query('INSERT INTO show_resource_requests VALUES(?,?,?,?)')
    .run(show, 'legacy', stableJSON([false, request]), JSON.stringify(stored));
  expect(r.remember(request, false)).toEqual(stored);
});

test('Fish receives chosen respellings in its sent text; prepare and get_episode report them; script unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fish-pronunciation-')),
    received: Record<string, unknown>[] = [];
  const fish = {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text', 'voice_id'],
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}, model: {type: 'string'}},
          additionalProperties: false,
        },
      },
    ],
    call: async (name: string, args: Record<string, unknown>) => {
      received.push({name, ...args});
      return {structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  } as any;
  const app = createService({dir, token: 'fish-owner', fish}),
    fixture = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  app.worker.download = async () => new Response(fixture);
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    client = new Client(
      {name: 'fish-pronunciation-test', version: '1'},
      {versionNegotiation: {mode: {pin: '2026-07-28'}}},
    );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer fish-owner'}},
      }),
    );
    const call = async (name: string, args: any) => {
      const result = await client.callTool({name, arguments: args});
      if (result.isError) throw new Error(JSON.stringify(result.content));
      return (result.structuredContent ?? JSON.parse((result.content as any)[0].text)) as any;
    };
    const saved = await call('save_show', {
      name: 'MTG Lore',
      cast: [
        {name: 'Narrator', voiceId: 'narrator-voice', personality: '', provider: 'fish', options: {model: 'drama-3'}},
      ],
    });
    const ajani = entry('Ajani', [alternative('uh-JAH-nee')]),
      jolrael = entry('Jolrael', [{...alternative('ˈdʒɒl.reɪl'), notation: 'ipa'}]),
      urza = entry('Urza');
    await call('save_pronunciation_evidence_bulk', {
      showId: saved.id,
      expectedRevision: 0,
      requestKey: 'load',
      entries: [ajani, jolrael, urza],
    });
    const mem = await call('get_show_pronunciations', {showId: saved.id, status: 'researched'});
    expect(mem.pronunciations.map((e: any) => e.term).sort()).toEqual(['Ajani', 'Jolrael']);
    const stored = mem.pronunciations.find((e: any) => e.term === 'Ajani');
    await call('select_show_pronunciation', {
      showId: saved.id,
      expectedRevision: mem.revision,
      requestKey: 'choose-ajani',
      entry: {...stored, chosen: (ajani.alternatives[0] as {id: string}).id},
    });
    const script =
      'Narrator: Ajani’s roar shook the plains.\nNarrator: [quietly] Not every leonin is ajani.\nNarrator: Urza waited.';
    const ep = await call('prepare_episode', {requestKey: 'ep', showId: saved.id, title: 'Ajani', script});
    expect(ep.appliedPronunciations).toEqual([
      {
        id: ajani.id,
        term: 'Ajani',
        rendering: 'uh-JAH-nee',
        notation: 'respelling',
        provider: 'fish',
        method: 'text',
        lines: ['1', '2'],
      },
    ]);
    await call('generate_episode', {episodeId: ep.id, revision: 1});
    for (let i = 0; i < 3; i++) await app.worker.tick();
    expect(received.map(r => r.text).sort()).toEqual(
      ['Uh-JAH-nee’s roar shook the plains.', '[quietly] Not every leonin is uh-JAH-nee.', 'Urza waited.'].sort(),
    );
    expect(
      received.every(r => r.name === 'text_to_speech' && r.voice_id === 'narrator-voice' && r.model === 'drama-3'),
    ).toBe(true);
    const after = await call('get_episode', {episodeId: ep.id});
    expect(after.status).toBe('ready_for_review');
    expect(after.script).toBe(script);
    expect(after.lines.map((l: any) => l.text)).toEqual([
      'Ajani’s roar shook the plains.',
      '[quietly] Not every leonin is ajani.',
      'Urza waited.',
    ]);
    expect(after.appliedPronunciations[0].lines).toEqual(['1', '2']);
  } finally {
    await client.close();
    server.stop(true);
    await app.closeMcp?.();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
