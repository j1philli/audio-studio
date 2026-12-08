// DEV-42: Fish's HTTP text-to-speech API as an alternative path to the Fish MCP connection. Every request goes
// to a recording fake `fetch`; nothing here reaches the network, and the key is a fixed test string that is
// compared, never printed. The MCP connection is a recording fixture too, so a test can prove it was not used.
import {test, expect} from 'bun:test';
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {createService} from './server';
import {setLogSink} from './log';
import type {FishAccount} from './fish-account';
import {FISH_API_TTS_SCHEMA, FISH_TTS_URL, FishApi, fishApiKey, fishApiRequest} from './fish-api';
import {speechArguments} from '../studio/script';
import {VOICE_RATE} from './voice-format';
import {LEGACY_LINE_RECORD, VOICE_RATE_RECORD} from './worker';

const KEY = 'test-fish-api-key-0001';
const MTG = {id: '5fc5fd398b0943cba3a0b9f7244dd666', version: '3edd6300ea474c89a765b7257e88b392'};
// The 23 keys of the published MTG Lore v1 (docs/podbot-feedback-2026-11-19/dev-42/fish-dictionary.md).
const COVERED = [
  'Teferi',
  'Zhalfir',
  'Zhalfirin',
  'Zhalfirins',
  'Jamuraa',
  'Kaervek',
  'Subira',
  'Akosa',
  'Jhoira',
  'Jeska',
  'Ugin',
  'Serra',
  'Maket',
  'Sewa',
  'Tehfairee',
  'zhalFEER',
  'juhMOORuh',
  'KAIRvek',
  'sooBEERuh',
  'ahKOHsuh',
  'JOYruh',
  'OO-gin',
  'OOgin',
];
const DICT = {...MTG, covered: COVERED, label: 'MTG Lore'};
const source = {title: 'Official trailer', excerpt: 'Said aloud.', retrieved: 1, kind: 'owner' as const};

type Sent = {url: string; init: RequestInit; headers: Record<string, string>; body: Record<string, any>};
type Answer = (sent: Sent) => Response | Promise<Response>;
const audio = (bytes = 64, type = 'audio/mpeg') =>
  new Response(new Uint8Array(bytes).fill(7), {status: 200, headers: {'content-type': type}});
const refusal = (status: number, message = 'Refused', reason = 'test') =>
  new Response(JSON.stringify({status, message, reason}), {status, headers: {'content-type': 'application/json'}});

function setup(options: {envKey?: string; mcpDictionary?: boolean} = {}) {
  const dir = mkdtempSync(`${tmpdir()}/studio-fish-api-`),
    mcpCalls: Record<string, any>[] = [],
    sent: Sent[] = [],
    answers: Answer[] = [];
  const properties: Record<string, unknown> = {
    text: {type: 'string'},
    voice_id: {type: 'string'},
    dry_run: {type: 'boolean'},
    latency: {type: 'string', enum: ['low', 'normal', 'balanced']},
  };
  if (options.mcpDictionary)
    properties.pronunciation_dictionary = {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        required: ['id', 'version'],
        properties: {id: {type: 'string'}, version: {type: 'string'}},
        additionalProperties: false,
      },
    };
  const tools = [
    {
      name: 'text_to_speech',
      inputSchema: {type: 'object', required: ['text', 'voice_id'], properties, additionalProperties: false},
    },
  ];
  const fish = {
    tools: async () => tools,
    knownTools: () => tools,
    call: async (name: string, args: Record<string, any>) => {
      if (name !== 'text_to_speech') throw new Error('Unexpected Fish tool ' + name);
      mcpCalls.push(structuredClone(args));
      return args.dry_run
        ? {content: [], structuredContent: {credits: Buffer.byteLength(args.text)}}
        : {content: [], structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  };
  const http = async (url: string, init: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries()),
      record = {url, init, headers, body: JSON.parse(String(init.body))};
    sent.push(record);
    const answer = answers.shift() ?? (() => audio());
    return await answer(record);
  };
  const app = createService({
    dir,
    token: 'api-owner',
    origin: 'http://127.0.0.1:4330',
    fish: fish as any,
    providerKeys: options.envKey ? {fishApi: options.envKey} : {},
    recognizer: null,
    fishApiHttp: http,
  });
  app.worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  app.worker.download = async () => new Response('fixture audio');
  (app.production as any).loudness.measure = async () => ({integrated: -20, truePeak: -1, lra: 1});
  const owner = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'api'})) as any;
  const ok = async (name: string, args: Record<string, unknown>) => {
    const r = await owner(name, args);
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.structuredContent ?? r.content)}`);
    return r.structuredContent;
  };
  const refused = async (name: string, args: Record<string, unknown>) => {
    const r = await owner(name, args);
    if (!r.isError) throw new Error(`${name} was not refused`);
    return r.structuredContent;
  };
  const request = async (path: string, body?: unknown, token = 'api-owner') => {
    const response = await app.fetch(
      new Request('http://127.0.0.1:4330' + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
    );
    return {status: response.status, body: (await response.json()) as any};
  };
  const fishEntry = async () => (await request('/v1/providers')).body.providers.find((p: any) => p.provider === 'fish');
  /** Saves the owner's Fish settings (global path and/or API key), keeping the current limit. */
  const settings = async (change: {fishProvider?: 'mcp' | 'api'; key?: Record<string, unknown>}) => {
    const current = await fishEntry(),
      saved = await request('/v1/providers/settings', {
        expectedRevision: app.providerConfig.revision(),
        provider: 'fish',
        key: change.key ?? {action: 'keep'},
        cap: current.cap,
        ...(change.fishProvider ? {fishProvider: change.fishProvider} : {}),
      });
    if (saved.status !== 200) throw new Error('settings: ' + JSON.stringify(saved.body));
    return saved.body;
  };
  const jobs = () =>
    app.store.db.query('SELECT id,status,reserved,charged,args,error FROM jobs ORDER BY created').all() as {
      id: string;
      status: string;
      reserved: number;
      charged: number | null;
      args: string;
      error: string;
    }[];
  const drain = async () => {
    for (let i = 0; i < 500; i++) {
      const open = app.store.db
        .query(
          "SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','submitting','waiting','downloading') AND next_attempt<=?",
        )
        .get(Date.now()) as {n: number};
      if (!open.n) return;
      await app.worker.tick();
    }
    throw new Error('Jobs did not settle.');
  };
  const pick = async (showId: string, term: string, rendering: string) => {
    const m = await ok('get_show_pronunciations', {showId}),
      alternatives = [{id: crypto.randomUUID(), rendering, notation: 'respelling', note: '', sources: [source]}];
    return await ok('select_show_pronunciation', {
      showId,
      expectedRevision: m.revision,
      requestKey: crypto.randomUUID(),
      entry: {
        id: crypto.randomUUID(),
        term,
        locale: 'en-US',
        meaning: '',
        alternatives,
        chosen: alternatives[0].id,
        revision: 0,
      },
    });
  };
  const show = (extra: Record<string, unknown> = {}) =>
    ok('save_show', {
      name: 'MTG Lore',
      cast: [{name: 'Narrator', voiceId: '6176f2a6031141c2a0764649b56ab644', personality: ''}],
      ...extra,
    });
  const resave = async (s: {id: string}, extra: Record<string, unknown>) => {
    const current = (await ok('list_shows', {})).items.find((x: any) => x.id === s.id);
    return ok('save_show', {
      showId: s.id,
      expectedRevision: current.revision,
      name: current.name,
      cast: current.cast,
      ...extra,
    });
  };
  const episode = (showId: string, script = 'Narrator: Teferi waits for Jace.\nNarrator: The sea is calm.') =>
    ok('prepare_episode', {requestKey: crypto.randomUUID(), showId, title: 'One', script, pause: 0});
  return {
    app,
    dir,
    mcpCalls,
    sent,
    answers,
    ok,
    refused,
    request,
    fishEntry,
    settings,
    jobs,
    drain,
    pick,
    show,
    resave,
    episode,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
type T = ReturnType<typeof setup>;
/** An API show with the MTG Lore dictionary and a Teferi pick, and a two-line episode on it. */
async function apiEpisode(t: T, script?: string) {
  const s = await t.show({fishProvider: 'api', fishDictionary: DICT, fishLatency: 'balanced'});
  await t.pick(s.id, 'Teferi', 'Tehfairee');
  await t.pick(s.id, 'Jace', 'Jayss');
  return {show: s, episode: await t.episode(s.id, script)};
}
const generate = async (t: T, ep: {id: string; revision: number}) =>
  t.ok('generate_episode', {episodeId: ep.id, revision: ep.revision});

test('the path resolves from the show, else the owner’s global setting, else MCP; null clears an override', async () => {
  const t = setup({envKey: KEY});
  try {
    const s = await t.show();
    expect(s.fishProvider ?? null).toBeNull();
    expect(s.fishProviderEffective).toBe('mcp');
    expect((await t.fishEntry()).fishProvider).toBe('mcp');
    expect((await t.ok('get_provider_capabilities', {provider: 'fish'})).fishProvider).toBe('mcp');

    await t.settings({fishProvider: 'api'});
    expect((await t.fishEntry()).fishProvider).toBe('api');
    expect((await t.ok('list_shows', {})).items.find((x: any) => x.id === s.id).fishProviderEffective).toBe('api');

    const pinned = await t.resave(s, {fishProvider: 'mcp'});
    expect(pinned.fishProvider).toBe('mcp');
    expect(pinned.fishProviderEffective).toBe('mcp');
    const cleared = await t.resave(s, {fishProvider: null});
    expect(cleared.fishProvider ?? null).toBeNull();
    expect(cleared.fishProviderEffective).toBe('api');
    const listed = (await t.ok('list_shows', {})).items.find((x: any) => x.id === s.id);
    expect(listed.fishProviderEffective).toBe('api');

    // An episode's show snapshot never keeps the path: it is read from the show when lines go out.
    const ep = await t.episode(s.id);
    const stored = JSON.parse((t.app.store.db.query('SELECT data FROM episodes WHERE id=?').get(ep.id) as any).data);
    expect(stored.show.fishProvider).toBeUndefined();
    expect((await t.ok('get_episode', {episodeId: ep.id})).fishProvider).toBe('api');
  } finally {
    await t.close();
  }
}, 30000);

test('without a key an API show refuses quote, generate and retake before anything is reserved or sent', async () => {
  const t = setup();
  try {
    const s = await t.show({fishProvider: 'api'});
    const ep = await t.episode(s.id);
    const caps = await t.ok('get_provider_capabilities', {provider: 'fish'});
    const fishCaps = JSON.stringify(caps);
    expect(fishCaps).toContain('"apiKeyConfigured":false');
    for (const [name, args] of [
      ['quote_episode', {episodeId: ep.id}],
      ['generate_episode', {episodeId: ep.id, revision: ep.revision}],
    ] as const) {
      const r = await t.refused(name, args);
      expect(r.code).toBe('fish_api_key_missing');
    }
    expect(t.jobs()).toHaveLength(0);
    expect(t.mcpCalls).toHaveLength(0);
    expect(t.sent).toHaveLength(0);
    expect(t.app.store.used()).toBe(0);

    // A line generated on MCP, then the show moved to API without a key: the retake is refused the same way.
    const mcp = await t.show();
    const mep = await t.episode(mcp.id, 'Narrator: Hello there.');
    await generate(t, mep);
    await t.drain();
    const before = t.jobs().length,
      calls = t.mcpCalls.length;
    await t.resave(mcp, {fishProvider: 'api'});
    const r = await t.refused('request_line_retake', {
      episodeId: mep.id,
      lineId: '1',
      requestKey: 'k1',
      text: 'Hello there.',
    });
    expect(r.code).toBe('fish_api_key_missing');
    expect(t.jobs()).toHaveLength(before);
    expect(t.mcpCalls).toHaveLength(calls);
    expect(t.sent).toHaveLength(0);
  } finally {
    await t.close();
  }
}, 30000);

test('an API line sends exactly the documented request: Bearer key, model header, reference_id, dictionary', async () => {
  const t = setup({envKey: KEY});
  try {
    const {episode: ep} = await apiEpisode(t, 'Narrator: Teferi’s ship waits for Jace.\nNarrator: The sea is calm.');
    const quote = await t.ok('quote_episode', {episodeId: ep.id});
    expect(quote.fishProvider).toBe('api');
    expect(quote.quoted).toBe(false);
    expect(quote.unit).toContain('UTF-8 bytes');
    expect(t.sent).toHaveLength(0);
    await generate(t, ep);
    await t.drain();
    expect(t.mcpCalls).toHaveLength(0);
    expect(t.sent).toHaveLength(2);
    for (const r of t.sent) {
      expect(r.url).toBe(FISH_TTS_URL);
      expect(r.init.method).toBe('POST');
      expect(r.init.redirect).toBe('manual');
      expect(r.headers.authorization === `Bearer ${KEY}`).toBe(true);
      expect(r.headers.model).toBe('drama-3');
      expect(r.headers['content-type']).toBe('application/json');
      expect(Object.keys(r.body).sort()).toEqual([
        'format',
        'latency',
        'pronunciation_dictionary',
        'reference_id',
        'sample_rate',
        'text',
      ]);
      expect(r.body.reference_id).toBe('6176f2a6031141c2a0764649b56ab644');
      expect(r.body.pronunciation_dictionary).toEqual([MTG]);
      expect(r.body.latency).toBe('balanced');
      // DEV-48: lossless audio at the stored voice rate (before: mp3 at Fish's default rate).
      expect([r.body.format, r.body.sample_rate]).toEqual(['wav', 44100]);
    }
    // Teferi is covered (sent as written, possessive included); Jace is not (its pick still respells it).
    expect(t.sent.map(r => r.body.text)).toEqual(['Teferi’s ship waits for Jayss.', 'The sea is calm.']);
    // The job keeps MCP argument names plus the path marker; the marker never reaches Fish.
    const args = JSON.parse(t.jobs()[0].args);
    expect(args.fish_path).toBe('api');
    expect(args.model).toBe('drama-3');
    expect(args.voice_id).toBe('6176f2a6031141c2a0764649b56ab644');
    expect(fishApiRequest(args).body.fish_path).toBeUndefined();
  } finally {
    await t.close();
  }
}, 30000);

test('a successful API line stores the take and settles at the billed bytes', async () => {
  const t = setup({envKey: KEY});
  try {
    const {episode: ep} = await apiEpisode(t);
    await generate(t, ep);
    const reserved = t.jobs().map(j => j.reserved);
    await t.drain();
    const done = t.jobs();
    expect(done.map(j => j.status)).toEqual(['succeeded', 'succeeded']);
    // Settled at the UTF-8 bytes of the text sent (no margin); the reservation was the estimate plus a margin.
    for (const [i, j] of done.entries()) {
      expect(j.charged).toBe(Buffer.byteLength(t.sent[i].body.text));
      expect(reserved[i]).toBeGreaterThanOrEqual(j.charged!);
      expect(existsSync(resolve(t.dir, `${j.id}.wav`))).toBe(true);
      expect(existsSync(resolve(t.dir, `${j.id}.download`))).toBe(false);
      // DEV-48: Fish's own file is kept beside the line.
      expect(existsSync(resolve(t.dir, `${j.id}.original`))).toBe(true);
    }
    const read = await t.ok('get_episode', {episodeId: ep.id});
    expect(read.lines.map((l: any) => l.fishProvider)).toEqual(['api', 'api']);
    expect(read.lines[0].fishDictionary).toMatchObject({...MTG, verified: false});
    const takes = await t.ok('list_line_takes', {episodeId: ep.id, lineId: '1'});
    expect(takes.fishProvider).toBe('api');
    expect(takes.takes[0].fishProvider).toBe('api');
    expect(t.app.store.used()).toBe(done.reduce((s, j) => s + j.charged!, 0));
  } finally {
    await t.close();
  }
}, 30000);

test('401, 402, 403 and 429 fail the line and release its reservation; nothing is resent', async () => {
  for (const status of [401, 402, 403, 429]) {
    const t = setup({envKey: KEY});
    try {
      const {episode: ep} = await apiEpisode(t, 'Narrator: The sea is calm.');
      t.answers.push(() => refusal(status, 'No', 'refused'));
      await generate(t, ep);
      await t.drain();
      const [job] = t.jobs();
      expect(job.status).toBe('failed');
      expect(job.charged).toBe(0);
      expect(job.error).toContain(`HTTP ${status}`);
      expect(t.sent).toHaveLength(1);
      expect(t.app.store.used()).toBe(0);
      const takes = await t.ok('list_line_takes', {episodeId: ep.id, lineId: '1'});
      expect(takes.takes[0].providerError).toMatchObject({status});
    } finally {
      await t.close();
    }
  }
}, 60000);

test('uncertain answers go to needs_review with the reservation kept, and are never resent', async () => {
  const cases: [string, Answer][] = [
    ['500', () => refusal(500, 'Internal')],
    ['503', () => refusal(503, 'Busy')],
    ['400', () => refusal(400, 'Bad')],
    ['redirect', () => new Response(null, {status: 307, headers: {location: 'https://elsewhere.test/'}})],
    ['timeout', () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))],
    ['connection drop', () => Promise.reject(new TypeError('fetch failed'))],
    ['non-audio 200', () => new Response('<html>hi</html>', {status: 200, headers: {'content-type': 'text/html'}})],
    ['empty 200', () => new Response(new Uint8Array(0), {status: 200, headers: {'content-type': 'audio/mpeg'}})],
    [
      'broken stream',
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([1, 2, 3]));
              c.error(new Error('socket hang up'));
            },
          }),
          {status: 200, headers: {'content-type': 'audio/mpeg'}},
        ),
    ],
  ];
  for (const [name, answer] of cases) {
    const t = setup({envKey: KEY});
    try {
      const {episode: ep} = await apiEpisode(t, 'Narrator: The sea is calm.\nNarrator: Teferi waits.');
      t.answers.push(answer);
      await generate(t, ep);
      await t.drain();
      const [first, second] = t.jobs();
      expect([name, first.status]).toEqual([name, 'needs_review']);
      expect(first.charged).toBeNull();
      expect(first.reserved).toBeGreaterThan(0);
      // The sibling line is held, not sent: one request in all.
      expect([name, second.status]).toEqual([name, 'held']);
      expect([name, t.sent.length]).toEqual([name, 1]);
      expect(existsSync(resolve(t.dir, `${first.id}.download`))).toBe(false);
      // More ticks never send it again.
      for (let i = 0; i < 5; i++) await t.app.worker.tick();
      expect(t.sent).toHaveLength(1);
      expect(t.mcpCalls).toHaveLength(0);
    } finally {
      await t.close();
    }
  }
}, 120000);

test('a restart while a request is in flight leaves the line for review, never resent', async () => {
  const t = setup({envKey: KEY});
  try {
    const {episode: ep} = await apiEpisode(t, 'Narrator: The tide turns.');
    t.answers.push(() => new Promise<Response>(() => {}));
    await generate(t, ep);
    void t.app.worker.tick();
    const job = () => t.jobs()[0];
    for (let i = 0; i < 100 && job().status !== 'submitting'; i++) await Bun.sleep(5);
    expect(job().status).toBe('submitting');
    expect(t.sent).toHaveLength(1);
    // The lane recovery a restarted service runs: the POST may have been billed, so a person decides.
    expect(t.app.worker.recoverInFlight()).toBe(1);
    expect(job().status).toBe('needs_review');
    expect(job().charged).toBeNull();
    expect(job().reserved).toBeGreaterThan(0);
    expect(t.sent).toHaveLength(1);
  } finally {
    t.app.store.db.close();
    rmSync(t.dir, {recursive: true, force: true});
  }
}, 30000);

test('a stored download that fails processing is retried locally, then published and settled, with one request', async () => {
  const t = setup({envKey: KEY});
  try {
    const {episode: ep} = await apiEpisode(t, 'Narrator: Waves.');
    let failures = 1;
    const process = t.app.worker.processAudio;
    t.app.worker.processAudio = async (raw, staged) => {
      if (failures-- > 0) throw new Error('ffmpeg crashed');
      return process(raw, staged);
    };
    await generate(t, ep);
    await t.app.worker.tick();
    const job = () => t.jobs()[0];
    expect(job().status).toBe('downloading');
    expect(job().error).toContain('ffmpeg crashed');
    expect(existsSync(resolve(t.dir, `${job().id}.download`))).toBe(true);
    t.app.store.db.query('UPDATE jobs SET next_attempt=0').run();
    await t.app.worker.tick();
    expect(job().status).toBe('succeeded');
    expect(job().charged).toBe(Buffer.byteLength('Waves.'));
    expect(t.sent).toHaveLength(1);
  } finally {
    await t.close();
  }
}, 30000);

test('download repair on an API line reprocesses the retained file and never sends a request', async () => {
  const t = setup({envKey: KEY});
  try {
    const {episode: ep} = await apiEpisode(t, 'Narrator: The sea is calm.');
    t.app.worker.processAudio = async () => {
      throw new Error('ffmpeg crashed');
    };
    await generate(t, ep);
    for (let i = 0; i < 10; i++) {
      t.app.store.db.query('UPDATE jobs SET next_attempt=0').run();
      await t.app.worker.tick();
    }
    const [job] = t.jobs();
    expect(job.status).toBe('needs_review');
    expect(job.charged).toBeNull();
    expect(existsSync(resolve(t.dir, `${job.id}.download`))).toBe(true);
    const rates: (number | undefined)[] = [];
    t.app.worker.processAudio = async (raw, staged, rate) => {
      rates.push(rate);
      await Bun.write(staged, Bun.file(raw));
      return {duration: 1, peaks: [0, 1]} as any;
    };
    expect(t.app.worker.repairDownload(job.id).status).toBe('downloading');
    await t.app.worker.tick();
    expect(t.jobs()[0].status).toBe('succeeded');
    expect(t.sent).toHaveLength(1);
    // DEV-48: the kept original repairs a lost line again, still without a request, at the line's own rate.
    const wav = resolve(t.dir, `${job.id}.wav`),
      record = VOICE_RATE_RECORD + job.id;
    expect(existsSync(resolve(t.dir, `${job.id}.original`))).toBe(true);
    expect(t.app.store.get(record)).toBe(VOICE_RATE);
    expect(t.app.store.get(LEGACY_LINE_RECORD + job.id)).toBeUndefined();
    t.app.store.set(record, 32000);
    rmSync(wav);
    expect(t.app.worker.repairDownload(job.id).status).toBe('downloading');
    await t.app.worker.tick();
    expect(t.jobs()[0].status).toBe('succeeded');
    expect(existsSync(wav)).toBe(true);
    expect(existsSync(resolve(t.dir, `${job.id}.original`))).toBe(true);
    // A line stored before DEV-48 (no record) is repaired at 24 kHz, whatever VOICE_RATE is now.
    t.app.store.remove(record);
    rmSync(wav);
    expect(t.app.worker.repairDownload(job.id).status).toBe('downloading');
    await t.app.worker.tick();
    expect(t.jobs()[0].status).toBe('succeeded');
    expect(rates).toEqual([VOICE_RATE, 32000, 24000]);
    expect(t.app.store.get(record)).toBe(24000);
    expect(t.app.store.get(LEGACY_LINE_RECORD + job.id)).toBe(true);
    expect(t.sent).toHaveLength(1);
  } finally {
    await t.close();
  }
}, 30000);

test('save_show takes the dictionary on API and refuses it on MCP; a save can switch and pin at once', async () => {
  const t = setup({envKey: KEY});
  try {
    const mcp = await t.show();
    const refused = await t.refused('save_show', {
      showId: mcp.id,
      expectedRevision: mcp.revision,
      name: mcp.name,
      cast: mcp.cast,
      fishDictionary: DICT,
    });
    expect(String(refused.code)).toContain('fish_');
    // One save that moves the show to the API and pins the dictionary.
    const both = await t.resave(mcp, {fishProvider: 'api', fishDictionary: DICT, fishLatency: 'low'});
    expect(both.fishDictionary).toEqual(DICT);
    expect(both.fishLatency).toBe('low');
    expect(both.fishProviderEffective).toBe('api');
    // Moving back to MCP (no dictionary field there) is refused while the pin stays; clearing it in the same save works.
    const back = await t.refused('save_show', {
      showId: mcp.id,
      expectedRevision: both.revision,
      name: both.name,
      cast: both.cast,
      fishProvider: 'mcp',
    });
    expect(String(back.code)).toContain('fish_');
    const cleared = await t.resave(mcp, {fishProvider: 'mcp', fishDictionary: null, fishLatency: null});
    expect(cleared.fishProviderEffective).toBe('mcp');
    expect(cleared.fishDictionary ?? null).toBeNull();
  } finally {
    await t.close();
  }
}, 30000);

test('MCP lines are unchanged: no path marker, and a take on one path is never reused on the other', async () => {
  const t = setup({envKey: KEY});
  try {
    const s = await t.show();
    const script = 'Narrator: The sea is calm.';
    const ep = await t.episode(s.id, script);
    await t.ok('quote_episode', {episodeId: ep.id});
    await generate(t, ep);
    await t.drain();
    for (const c of t.mcpCalls)
      expect(Object.keys(c).sort()).toEqual(c.dry_run ? ['dry_run', 'text', 'voice_id'] : ['text', 'voice_id']);
    expect(JSON.parse(t.jobs()[0].args).fish_path).toBeUndefined();
    expect((await t.ok('get_episode', {episodeId: ep.id})).lines[0].fishProvider).toBe('mcp');

    // The same line on an API show: the MCP take is not reused, so the API is called.
    await t.resave(s, {fishProvider: 'api'});
    const again = await t.episode(s.id, script);
    const quote = await t.ok('quote_episode', {episodeId: again.id});
    expect(quote.reuse.lines).toBe(0);
    await generate(t, again);
    await t.drain();
    expect(t.sent).toHaveLength(1);
    // And an API take is reused by a later API episode with the same line (no new request).
    const third = await t.episode(s.id, script);
    expect((await t.ok('quote_episode', {episodeId: third.id})).reuse.lines).toBe(1);
    await generate(t, third);
    await t.drain();
    expect(t.sent).toHaveLength(1);
  } finally {
    await t.close();
  }
}, 30000);

test('a retake on an API show goes over the API with the dictionary; an earlier MCP take keeps its path', async () => {
  const t = setup({envKey: KEY, mcpDictionary: true});
  try {
    const s = await t.show();
    const ep = await t.episode(s.id, 'Narrator: Teferi waits.');
    await generate(t, ep);
    await t.drain();
    const mcpCalls = t.mcpCalls.length;
    await t.resave(s, {fishProvider: 'api', fishDictionary: DICT});
    await t.ok('request_line_retake', {episodeId: ep.id, lineId: '1', requestKey: 'r1', text: 'Teferi waits.'});
    await t.drain();
    expect(t.mcpCalls).toHaveLength(mcpCalls);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].body.pronunciation_dictionary).toEqual([MTG]);
    expect(t.sent[0].body.text).toBe('Teferi waits.');
    const takes = await t.ok('list_line_takes', {episodeId: ep.id, lineId: '1'});
    expect(takes.takes.map((x: any) => x.fishProvider).sort()).toEqual(['api', 'mcp']);
  } finally {
    await t.close();
  }
}, 30000);

test('the owner saves the API key sealed; it wins over the environment, is never returned, and can be removed', async () => {
  const t = setup({envKey: KEY});
  try {
    let fish = await t.fishEntry();
    expect(fish.apiKeyConfigured).toBe(true);
    expect(fish.apiKeySource).toBe('env');
    const saved = await t.settings({key: {action: 'replace', value: 'test-fish-api-key-0002'}});
    expect(JSON.stringify(saved)).not.toContain('test-fish-api-key');
    fish = await t.fishEntry();
    expect(fish.apiKeySource).toBe('ui');
    expect(JSON.stringify(fish)).not.toContain('test-fish-api-key');
    // Sealed at rest: the settings row holds no plain key.
    const rows = t.app.store.db.query('SELECT * FROM settings').all();
    expect(JSON.stringify(rows)).not.toContain('test-fish-api-key-0002');
    const caps = JSON.stringify(await t.ok('get_provider_capabilities', {provider: 'fish'}));
    expect(caps).toContain('"apiKeyConfigured":true');
    expect(caps).not.toContain('test-fish-api-key');

    // The saved key is the one sent.
    const {episode: ep} = await apiEpisode(t, 'Narrator: The sea is calm.');
    await generate(t, ep);
    await t.drain();
    expect(t.sent[0].headers.authorization === 'Bearer test-fish-api-key-0002').toBe(true);

    // Removing it falls back to the environment's key.
    await t.settings({key: {action: 'remove'}});
    fish = await t.fishEntry();
    expect(fish.apiKeySource).toBe('env');
    expect(fish.apiKeyConfigured).toBe(true);
  } finally {
    await t.close();
  }
}, 30000);

test('with no key anywhere, the API path is reported unconfigured without any Fish call', async () => {
  const t = setup();
  try {
    const fish = await t.fishEntry();
    expect(fish.apiKeyConfigured).toBe(false);
    expect(fish.apiKeySource).toBeNull();
    await t.settings({fishProvider: 'api'});
    expect((await t.fishEntry()).fishProvider).toBe('api');
    expect(t.sent).toHaveLength(0);
    // A key with whitespace is refused as input.
    const bad = await t.request('/v1/providers/settings', {
      expectedRevision: t.app.providerConfig.revision(),
      provider: 'fish',
      key: {action: 'replace', value: 'two words'},
      cap: fish.cap,
    });
    expect(bad.status).toBe(400);
  } finally {
    await t.close();
  }
}, 30000);

/** Everything the service keeps: the database, receipts and other files in its directory. */
function retained(t: T) {
  const rows = ['jobs', 'settings'].map(table => JSON.stringify(t.app.store.db.query(`SELECT * FROM ${table}`).all()));
  const files = readdirSync(t.dir)
    .filter(name => name.endsWith('.json'))
    .map(name => readFileSync(resolve(t.dir, name), 'utf8'));
  return [...rows, ...files].join('\n');
}

test('an upstream that echoes the key never gets it into a receipt, job error or take diagnostics', async () => {
  const echoes: [string, Answer][] = [
    ['401 body', () => refusal(401, `Bad key Bearer ${KEY}`, KEY)],
    [
      'header and 500 body',
      () =>
        new Response(`upstream said ${KEY}`, {
          status: 500,
          headers: {'content-type': 'text/plain', 'x-request-id': `id-${KEY}`},
        }),
    ],
    ['transport error', () => Promise.reject(new TypeError(`connect failed for Authorization: Bearer ${KEY}`))],
    [
      'key across the header and detail cuts',
      () =>
        new Response(`${'m'.repeat(290)}${KEY}`, {
          status: 503,
          headers: {'content-type': 'text/plain', 'x-request-id': `${'r'.repeat(190)}${KEY}`},
        }),
    ],
    [
      'key across the 4 KB read cut',
      () =>
        new Response(`${'b'.repeat(4096 - 8)}${KEY}${'c'.repeat(5000)}`, {
          status: 500,
          headers: {'content-type': 'text/plain'},
        }),
    ],
    ['non-audio 200', () => new Response(`<p>${KEY}</p>`, {status: 200, headers: {'content-type': `text/${KEY}`}})],
  ];
  for (const [name, answer] of echoes) {
    const t = setup({envKey: KEY});
    try {
      const {episode: ep} = await apiEpisode(t, 'Narrator: The sea is calm.');
      t.answers.push(answer);
      await generate(t, ep);
      await t.drain();
      expect([name, t.sent.length]).toEqual([name, 1]);
      expect([name, retained(t).includes(KEY)]).toEqual([name, false]);
      // Nor any cut piece of it long enough to matter.
      expect([name, retained(t).includes(KEY.slice(0, 10))]).toEqual([name, false]);
      const takes = JSON.stringify(await t.ok('list_line_takes', {episodeId: ep.id, lineId: '1'}));
      expect([name, takes.includes(KEY)]).toEqual([name, false]);
      expect([name, JSON.stringify(await t.ok('get_episode', {episodeId: ep.id})).includes(KEY)]).toEqual([
        name,
        false,
      ]);
    } finally {
      await t.close();
    }
  }
}, 60000);

test('an endless error body is read only up to its bound, and the refusal still releases', async () => {
  const t = setup({envKey: KEY});
  try {
    const {episode: ep} = await apiEpisode(t, 'Narrator: The sea is calm.');
    let cancelled = false,
      pulled = 0;
    t.answers.push(
      () =>
        new Response(
          new ReadableStream({
            pull(c) {
              pulled++;
              c.enqueue(new TextEncoder().encode('x'.repeat(1024)));
            },
            cancel() {
              cancelled = true;
            },
          }),
          {status: 402, headers: {'content-type': 'application/json'}},
        ),
    );
    await generate(t, ep);
    await t.drain();
    const [job] = t.jobs();
    expect(job.status).toBe('failed');
    expect(job.charged).toBe(0);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(20);
  } finally {
    await t.close();
  }
}, 30000);

test('a line settles on the basis it was reserved with, never above its reservation', async () => {
  const t = setup({envKey: KEY});
  try {
    const {episode: ep} = await apiEpisode(t, 'Narrator: The sea is calm.');
    await generate(t, ep);
    const [queued] = t.jobs();
    // An MCP quote elsewhere now learns this voice is a foreign clone, after the line was reserved.
    t.app.store.rememberFishVoice('6176f2a6031141c2a0764649b56ab644', true);
    await t.drain();
    const [done] = t.jobs();
    expect(done.status).toBe('succeeded');
    expect(done.charged).toBe(Buffer.byteLength('The sea is calm.'));
    expect(done.charged!).toBeLessThanOrEqual(queued.reserved);
    // A line reserved as a clone settles at twice its bytes, even if the voice is later reclassified.
    const again = await t.episode((await apiEpisode(t, 'Narrator: Waves.')).show.id, 'Narrator: Waves again.');
    await generate(t, again);
    const clone = t.jobs().find(j => JSON.parse(j.args).text === 'Waves again.')!;
    t.app.store.rememberFishVoice('6176f2a6031141c2a0764649b56ab644', false);
    await t.drain();
    const settled = t.jobs().find(j => j.id === clone.id)!;
    expect(settled.status).toBe('succeeded');
    expect(settled.charged).toBe(2 * Buffer.byteLength('Waves again.'));
    expect(settled.charged!).toBeLessThanOrEqual(clone.reserved);
  } finally {
    await t.close();
  }
}, 30000);

test('the MCP account’s per-call text limit binds MCP shows only', async () => {
  const t = setup({envKey: KEY});
  try {
    (t.app.production as any).perCallTextLimit = () => 10;
    const text = 'Narrator: The sea is calm tonight.';
    const mcp = await t.show();
    const mep = await t.episode(mcp.id, text);
    expect((await t.refused('generate_episode', {episodeId: mep.id, revision: mep.revision})).error).toContain(
      'Line 1',
    );
    const {episode: ep} = await apiEpisode(t, text);
    await generate(t, ep);
    await t.drain();
    expect(t.sent).toHaveLength(1);
  } finally {
    await t.close();
  }
}, 30000);

test('a show that inherited the API path and pins a dictionary cannot be moved to MCP keeping the pin', async () => {
  const t = setup({envKey: KEY});
  try {
    await t.settings({fishProvider: 'api'});
    const s = await t.show({fishDictionary: DICT});
    expect(s.fishProviderEffective).toBe('api');
    expect(s.fishDictionary).toEqual(DICT);
    const moved = await t.refused('save_show', {
      showId: s.id,
      expectedRevision: s.revision,
      name: s.name,
      cast: s.cast,
      fishProvider: 'mcp',
    });
    expect(String(moved.code)).toBe('fish_dictionary_unsupported');
    const cleared = await t.resave(s, {fishProvider: 'mcp', fishDictionary: null});
    expect(cleared.fishProviderEffective).toBe('mcp');
  } finally {
    await t.close();
  }
}, 30000);

test('a range with no Fish lines is not refused for a missing Fish API key', async () => {
  const t = setup();
  try {
    const s = await t.show({
      fishProvider: 'api',
      cast: [
        {name: 'Narrator', voiceId: '6176f2a6031141c2a0764649b56ab644', personality: ''},
        {name: 'Guest', voiceId: 'alloy', personality: '', provider: 'openai'},
      ],
    });
    const ep = await t.episode(s.id, 'Narrator: The sea is calm.\nGuest: Hello.');
    const all = await t.refused('generate_episode', {episodeId: ep.id, revision: ep.revision});
    expect(all.code).toBe('fish_api_key_missing');
    const guestOnly = await t.app.registry.call(
      'generate_episode',
      {episodeId: ep.id, revision: ep.revision, lines: {from: 2, to: 2}},
      {owner: true, principal: null, requestId: 'api'},
    );
    expect((guestOnly as any).structuredContent?.code).not.toBe('fish_api_key_missing');
    expect(t.sent).toHaveLength(0);
  } finally {
    await t.close();
  }
}, 30000);

test('a key that is not printable ASCII is refused when saved, and never reaches a send', async () => {
  for (const bad of ['zero​width', '“smart”', 'tab\there', 'émoji', 'two words'])
    expect(fishApiKey.safeParse(bad).success).toBe(false);
  expect(fishApiKey.safeParse('  sk_live-0123.abc~!  ').success).toBe(true);
  const api = new FishApi(() => undefined);
  const args = {fish_path: 'api', text: 'Hi.', voice_id: 'v', model: 'drama-3'};
  expect(() => api.request(args, 'zero​width')).toThrow('not a valid header value');
  expect(api.request(args, KEY).headers.get('model')).toBe('drama-3');

  // A bad environment key: reported (without the value), and an API line is refused before anything is sent.
  const t = setup({envKey: `${KEY}​`});
  try {
    const fish = await t.fishEntry();
    expect(fish.apiKeyConfigured).toBe(false);
    expect(fish.apiKeyError).toContain('AUDIO_STUDIO_FISH_API_KEY is not a valid key');
    expect(JSON.stringify(fish)).not.toContain(KEY);
    const s = await t.show({fishProvider: 'api'});
    const ep = await t.episode(s.id, 'Narrator: The sea is calm.');
    expect((await t.refused('generate_episode', {episodeId: ep.id, revision: ep.revision})).code).toBe(
      'fish_api_key_missing',
    );
    const r = await t.request('/v1/providers/settings', {
      expectedRevision: t.app.providerConfig.revision(),
      provider: 'fish',
      key: {action: 'replace', value: 'zero​width'},
      cap: fish.cap,
    });
    expect(r.status).toBe(400);
    expect(t.sent).toHaveLength(0);
  } finally {
    await t.close();
  }
}, 30000);

test('the path is the show’s setting: a voice or take option cannot set fish_path', () => {
  const member = {name: 'Narrator', voiceId: 'v', personality: '', options: {fish_path: 'mcp'}} as any;
  expect(() => speechArguments('Hi.', member, FISH_API_TTS_SCHEMA, [], null)).toThrow('save_show fishProvider');
});

test('the Settings key is write-only, sealed at rest, owner-only, and never in a response, log or error', async () => {
  const FAKE = 'test-fake-key-not-real',
    ENV = 'test-fake-env-key-not-real',
    lines: string[] = [];
  const restore = setLogSink(line => lines.push(line));
  const t = setup({envKey: ENV});
  const everywhere = (text: string) => [text, retained(t), lines.join('\n')].join('\n');
  try {
    const seen: string[] = [];
    const save = async (body: Record<string, unknown>, token?: string) => {
      const fish = await t.fishEntry();
      const r = await t.request(
        '/v1/providers/settings',
        {expectedRevision: t.app.providerConfig.revision(), provider: 'fish', cap: fish.cap, ...body},
        token,
      );
      seen.push(JSON.stringify(r.body));
      return r;
    };
    // Env only: the env key is in use.
    expect((await t.fishEntry()).apiKeySource).toBe('env');

    // Owner saves a key: sealed (the settings row holds an envelope, not the key), and it wins over env.
    expect((await save({key: {action: 'replace', value: FAKE}})).status).toBe(200);
    const fish = await t.fishEntry();
    seen.push(JSON.stringify(fish));
    expect(fish).toMatchObject({apiKeyConfigured: true, apiKeySource: 'ui', apiKeyError: ''});
    const sealed = t.app.store.db
      .query("SELECT value FROM settings WHERE key='provider.credential:fish-api'")
      .get() as {
      value: string;
    };
    expect(sealed.value).toBeTruthy();
    expect(sealed.value.includes(FAKE)).toBe(false);
    expect(t.app.providerConfig.fishApiKey()).toBe(FAKE);
    const caps = await t.ok('get_provider_capabilities', {provider: 'fish'});
    seen.push(JSON.stringify(caps));
    expect(caps).toMatchObject({apiKeyConfigured: true, apiKeySource: 'ui'});

    // An agent can't change it (or the path), and nothing it can call returns it.
    const agent = t.app.agentTokens.issue({label: 'Pod Bot', scopes: ['read', 'propose', 'generate'], days: 1});
    expect((await save({key: {action: 'replace', value: 'test-fake-agent-key'}}, agent.token)).status).toBe(403);
    expect((await save({key: {action: 'keep'}, fishProvider: 'api'}, agent.token)).status).toBe(403);
    expect((await t.request('/v1/providers', undefined, agent.token)).status).toBe(403);
    // Check key (`account=cached`) answers without reading the Fish account; a plain read still reads it.
    const account = t.app.providerConfig.fishAccount as FishAccount,
      read = account.read.bind(account);
    let reads = 0;
    account.read = (async (...a: Parameters<typeof read>) => {
      reads++;
      return read(...a);
    }) as typeof account.read;
    const cached = await t.request('/v1/providers?account=cached');
    expect(cached.body.providers.find((p: any) => p.provider === 'fish')).toMatchObject({apiKeySource: 'ui'});
    expect(reads).toBe(0);
    await t.request('/v1/providers');
    expect(reads).toBe(1);
    account.read = read;
    expect(t.app.providerConfig.fishApiKey()).toBe(FAKE);
    expect((await t.fishEntry()).fishProvider).toBe('mcp');

    // A malformed replacement is refused without echoing it, and the saved key stays.
    const bad = await save({key: {action: 'replace', value: `${FAKE} with space`}});
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body).includes(FAKE)).toBe(false);
    expect(t.app.providerConfig.fishApiKey()).toBe(FAKE);

    // Replace, then remove: removal falls back to the env key.
    expect((await save({key: {action: 'replace', value: `${FAKE}-2`}})).status).toBe(200);
    expect(t.app.providerConfig.fishApiKey()).toBe(`${FAKE}-2`);
    expect((await save({key: {action: 'remove'}})).status).toBe(200);
    expect(t.app.providerConfig.fishApiKey()).toBe(ENV);
    expect((await t.fishEntry()).apiKeySource).toBe('env');

    // Never anywhere: responses, the database and files, or the log.
    const all = everywhere(seen.join('\n'));
    for (const key of [FAKE, `${FAKE}-2`, ENV]) expect([key, all.includes(key)]).toEqual([key, false]);
  } finally {
    restore();
    await t.close();
  }
}, 30000);

// ---- DEV-42 follow-up (Dec 4): API takes are served like MCP takes; quote_episode can price retakes. ----

/** A raw request (bytes, not JSON), with an optional bearer credential. */
async function fetchRaw(t: T, path: string, token: string | null, method = 'GET') {
  const response = await t.app.fetch(
    new Request(path.startsWith('http') ? path : 'http://127.0.0.1:4330' + path, {
      method,
      headers: token ? {Authorization: `Bearer ${token}`} : {},
    }),
  );
  return {
    status: response.status,
    type: response.headers.get('content-type'),
    cache: response.headers.get('cache-control'),
    bytes: method === 'HEAD' ? null : Buffer.from(await response.arrayBuffer()),
  };
}
/** Holds the next Fish HTTP answer until `release` (a take that stays in flight meanwhile). */
function holdNextAnswer(t: T) {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  t.answers.push(async () => {
    await gate;
    return refusal(429);
  });
  return release;
}
/** An API show and an MCP show, each with a generated one-line episode. */
async function bothPaths(t: T) {
  const api = await apiEpisode(t, 'Narrator: Teferi waits.'),
    mcpShow = await t.show({name: 'Plain MCP'}),
    mcp = {show: mcpShow, episode: await t.episode(mcpShow.id, 'Narrator: The sea is calm.')};
  await generate(t, api.episode);
  await generate(t, mcp.episode);
  await t.drain();
  const take = async (ep: {id: string}) => (await t.ok('list_line_takes', {episodeId: ep.id, lineId: '1'})).takes[0];
  return {api, mcp, apiTake: await take(api.episode), mcpTake: await take(mcp.episode)};
}

test('an API take is stored and served like an MCP take: same store, audioUrl, agent GET with read scope', async () => {
  const t = setup({envKey: KEY});
  try {
    const {api, mcp, apiTake, mcpTake} = await bothPaths(t);
    expect([apiTake.fishProvider, mcpTake.fishProvider]).toEqual(['api', 'mcp']);
    for (const take of [apiTake, mcpTake]) {
      // The same store: <id>.wav in the service directory, a succeeded job with a project, no leftover download.
      expect(take.status).toBe('succeeded');
      expect(existsSync(resolve(t.dir, `${take.id}.wav`))).toBe(true);
      expect(existsSync(resolve(t.dir, `${take.id}.download`))).toBe(false);
      // DEV-48: on both paths the provider's own file is kept as <id>.original.
      expect(existsSync(resolve(t.dir, `${take.id}.original`))).toBe(true);
      expect(take.audioPath).toBe(`/v1/audio/${take.id}`);
      expect(take.audioUrl).toBe(`http://127.0.0.1:4330/v1/audio/${take.id}`);
    }
    // get_take_response: the API receipt has no provider audio_url (the API answers with the bytes), but the
    // studio's audioUrl is there for both paths, the regression Pod Bot hit on 71562777.
    const apiResponse = await t.ok('get_take_response', {episodeId: api.episode.id, takeId: apiTake.id}),
      mcpResponse = await t.ok('get_take_response', {episodeId: mcp.episode.id, takeId: mcpTake.id});
    expect(apiResponse.response).toMatchObject({path: 'api', status: 200});
    expect(JSON.stringify(apiResponse.response).includes('audio_url')).toBe(false);
    expect(apiResponse.audioUrl).toBe(apiTake.audioUrl);
    expect(mcpResponse.audioUrl).toBe(mcpTake.audioUrl);
    expect(mcpResponse.response.structuredContent.audio_url).toBe('https://audio.test/take.wav');

    // A read-only agent downloads either take's WAV from audioUrl; owner reads are unchanged.
    const agent = t.app.agentTokens.issue({label: 'Pod Bot', scopes: ['read'], days: 1});
    for (const take of [apiTake, mcpTake]) {
      const file = readFileSync(resolve(t.dir, `${take.id}.wav`));
      for (const token of [agent.token, 'api-owner']) {
        const got = await fetchRaw(t, take.audioUrl, token);
        expect([got.status, got.type]).toEqual([200, 'audio/wav']);
        // The owner's (app) caching is unchanged; an agent's copy is never cached past its access.
        expect(got.cache).toBe(token === agent.token ? 'private, no-store' : 'private, max-age=31536000');
        expect(got.bytes!.equals(file)).toBe(true);
      }
      const head = await t.app.fetch(
        new Request('http://127.0.0.1:4330' + take.audioPath, {
          method: 'HEAD',
          headers: {Authorization: `Bearer ${agent.token}`},
        }),
      );
      expect([head.status, head.headers.get('content-type'), head.headers.get('content-length')]).toEqual([
        200,
        'audio/wav',
        String(file.length),
      ]);
      expect((await head.arrayBuffer()).byteLength).toBe(0);
      expect((await fetchRaw(t, take.audioPath, 'api-owner', 'HEAD')).status).toBe(200);
      // Refused: no credential, an unknown credential, and any write method for an agent.
      expect((await fetchRaw(t, take.audioPath, null)).status).toBe(401);
      expect((await fetchRaw(t, take.audioPath, 'mcp_not-a-real-token')).status).toBe(401);
      expect((await fetchRaw(t, take.audioPath, agent.token, 'POST')).status).toBe(403);
    }
    // Revoked credentials are refused.
    t.app.agentTokens.revoke(agent.connection.id);
    expect((await fetchRaw(t, apiTake.audioPath, agent.token)).status).toBe(401);
  } finally {
    await t.close();
  }
}, 30000);

test('take audio for agents is limited to their shows, to episode takes, and to succeeded takes', async () => {
  const t = setup({envKey: KEY});
  try {
    const {api, mcp, apiTake, mcpTake} = await bothPaths(t);
    // A credential limited to the MCP show reads its take, not the API show's (out_of_scope, not revealed).
    const scoped = t.app.agentTokens.issue({
      label: 'One show',
      scopes: ['read'],
      days: 1,
      resources: {shows: [mcp.show.id]},
    });
    expect((await fetchRaw(t, mcpTake.audioPath, scoped.token)).status).toBe(200);
    const outside = await t.app.fetch(
      new Request('http://127.0.0.1:4330' + apiTake.audioPath, {headers: {Authorization: `Bearer ${scoped.token}`}}),
    );
    expect(outside.status).toBe(403);
    expect(((await outside.json()) as any).code).toBe('out_of_scope');
    // Limited to one episode of the API show: that episode's take only.
    const narrowed = t.app.agentTokens.issue({
      label: 'One episode',
      scopes: ['read'],
      days: 1,
      resources: {shows: [api.show.id], episodes: [api.episode.id]},
    });
    expect((await fetchRaw(t, apiTake.audioPath, narrowed.token)).status).toBe(200);
    expect((await fetchRaw(t, mcpTake.audioPath, narrowed.token)).status).toBe(403);

    // A succeeded job of no episode (the original Fish trial) stays owner-only; unknown ids are not found.
    const trial = t.app.store.enqueue({text: 'Trial line.', voice_id: 'v'}, 'trial:one');
    t.app.store.update(trial.id, 'succeeded', {result: {project: {duration: 1}}});
    await Bun.write(resolve(t.dir, `${trial.id}.wav`), 'trial audio');
    const agent = t.app.agentTokens.issue({label: 'All shows', scopes: ['read'], days: 1});
    expect((await fetchRaw(t, `/v1/audio/${trial.id}`, 'api-owner')).status).toBe(200);
    expect((await fetchRaw(t, `/v1/audio/${trial.id}`, agent.token)).status).toBe(404);
    expect((await fetchRaw(t, `/v1/audio/${crypto.randomUUID()}`, agent.token)).status).toBe(404);
    expect((await fetchRaw(t, `/v1/audio/${crypto.randomUUID()}`, scoped.token)).status).toBe(403);

    // A take that has not succeeded has no audioUrl and is not served.
    const release = holdNextAnswer(t);
    await t.ok('request_line_retake', {
      episodeId: api.episode.id,
      lineId: '1',
      text: 'Teferi waits.',
      requestKey: 'pending-retake',
    });
    const pending = (await t.ok('list_line_takes', {episodeId: api.episode.id, lineId: '1'})).takes[0];
    expect(['queued', 'submitting']).toContain(pending.status);
    expect([pending.audioPath, pending.audioUrl]).toEqual([null, null]);
    expect((await fetchRaw(t, `/v1/audio/${pending.id}`, agent.token)).status).toBe(404);
    release();
    await t.drain();

    // A succeeded take whose WAV is gone is not found for agents (with a repair hint), never an error.
    const wav = resolve(t.dir, `${apiTake.id}.wav`),
      kept = readFileSync(wav);
    rmSync(wav);
    const gone = await t.app.fetch(
      new Request('http://127.0.0.1:4330' + apiTake.audioPath, {headers: {Authorization: `Bearer ${agent.token}`}}),
    );
    expect(gone.status).toBe(404);
    expect(((await gone.json()) as any).error).toContain('repair_job_audio');
    await Bun.write(wav, kept);
    expect((await fetchRaw(t, apiTake.audioPath, agent.token)).status).toBe(200);

    // A deleted episode keeps its audio for audit (the owner can still read it), but agents no longer can.
    await t.ok('delete_episode', {episodeId: mcp.episode.id});
    for (const token of [agent.token, scoped.token])
      for (const method of ['GET', 'HEAD'])
        expect([token === agent.token, method, (await fetchRaw(t, mcpTake.audioPath, token, method)).status]).toEqual([
          token === agent.token,
          method,
          404,
        ]);
    expect((await fetchRaw(t, mcpTake.audioPath, 'api-owner')).status).toBe(200);
  } finally {
    await t.close();
  }
}, 30000);

test('quote_episode prices already-generated lines only with includeGenerated, as byte estimates, with no Fish call', async () => {
  const t = setup({envKey: KEY});
  try {
    const script = 'Narrator: Teferi waits for Jace.\nNarrator: <slow>The sea</slow> is calm.';
    const {episode: ep} = await apiEpisode(t, script);
    await generate(t, ep);
    await t.drain();
    const sentBytes = t.sent.map(s => Buffer.byteLength(s.body.text)),
      httpBefore = t.sent.length,
      mcpBefore = t.mcpCalls.length;
    expect(t.sent[1].body.text).toContain('<slow>');

    // Default, reuseTakes true and reuseTakes false: generated lines are skipped (today's behavior, unchanged).
    for (const extra of [{}, {reuseTakes: true}, {reuseTakes: false}]) {
      const quote = await t.ok('quote_episode', {episodeId: ep.id, ...extra});
      expect(quote).toMatchObject({
        total: 0,
        reserved: 0,
        quotedLines: 0,
        alreadyGenerated: 2,
        includeGenerated: false,
        lines: [],
      });
      expect(quote.retakes).toBeUndefined();
    }

    // includeGenerated: each line at the UTF-8 bytes a retake would send (tags included), labelled for the API.
    const quote = await t.ok('quote_episode', {episodeId: ep.id, includeGenerated: true});
    expect(quote.fishProvider).toBe('api');
    expect(quote.unit).toContain('USD per million UTF-8 bytes');
    expect(quote.quoted).toBe(false);
    expect(quote.quoteError).toContain('No Fish call was made');
    expect(quote.lines).toMatchObject([
      {
        id: '1',
        speaker: 'Narrator',
        provider: 'fish',
        bytes: sentBytes[0],
        credits: sentBytes[0],
        source: 'estimate',
        estimate: sentBytes[0],
        reserved: sentBytes[0] + 16,
        retake: true,
      },
      {
        id: '2',
        speaker: 'Narrator',
        provider: 'fish',
        bytes: sentBytes[1],
        credits: sentBytes[1],
        source: 'estimate',
        estimate: sentBytes[1],
        reserved: sentBytes[1] + 16,
        retake: true,
      },
    ]);
    expect(quote).toMatchObject({
      total: sentBytes[0] + sentBytes[1],
      reserved: sentBytes[0] + sentBytes[1] + 32,
      quotedLines: 0,
      pricedLines: 2,
      alreadyGenerated: 2,
      includeGenerated: true,
      fitsThrough: null,
      retakes: {
        lines: 2,
        credits: sentBytes[0] + sentBytes[1],
        reserved: sentBytes[0] + sentBytes[1] + 32,
        notReady: 0,
      },
    });
    expect(quote.retakes.note).toContain('No Fish call');
    // A range quotes only its lines.
    const one = await t.ok('quote_episode', {episodeId: ep.id, includeGenerated: true, lines: {from: 2, to: 2}});
    expect(one.lines.map((l: any) => l.id)).toEqual(['2']);
    expect(one.total).toBe(sentBytes[1]);

    // A line in flight is not retakeable yet: counted in notReady, not priced.
    const release = holdNextAnswer(t);
    await t.ok('request_line_retake', {episodeId: ep.id, lineId: '1', text: 'Teferi waits for Jace.', requestKey: 'q'});
    const retakeJob = t.jobs().at(-1)!;
    t.app.store.db.query('UPDATE episode_lines SET job=? WHERE episode=? AND line=?').run(retakeJob.id, ep.id, '1');
    const inFlight = await t.ok('quote_episode', {episodeId: ep.id, includeGenerated: true});
    expect(inFlight.lines.map((l: any) => l.id)).toEqual(['2']);
    expect(inFlight.retakes.notReady).toBe(1);
    release();
    await t.drain();

    // Quoting never contacted Fish on either path (the one request is the held retake above).
    expect(t.sent.length).toBe(httpBefore + 1);
    expect(t.mcpCalls.length).toBe(mcpBefore);
  } finally {
    await t.close();
  }
}, 30000);

test('on an MCP show, includeGenerated prices retakes as estimates without a dry run; open lines keep theirs', async () => {
  const t = setup({envKey: KEY});
  try {
    const s = await t.show(),
      ep = await t.episode(s.id, 'Narrator: The sea is calm.\nNarrator: Teferi waits.');
    await t.ok('generate_episode', {episodeId: ep.id, revision: ep.revision, lines: {from: 1, to: 1}});
    await t.drain();
    const calls = t.mcpCalls.length,
      sent = Buffer.byteLength(t.mcpCalls.find(c => !c.dry_run)!.text);
    const plain = await t.ok('quote_episode', {episodeId: ep.id, reuseTakes: false});
    expect(plain.lines.map((l: any) => [l.id, l.source])).toEqual([['2', 'dry_run']]);
    expect(t.mcpCalls.length).toBe(calls + 1);
    const both = await t.ok('quote_episode', {episodeId: ep.id, includeGenerated: true});
    expect(both.fishProvider).toBe('mcp');
    expect(both.lines.map((l: any) => [l.id, l.source, l.retake ?? false])).toEqual([
      ['1', 'estimate', true],
      ['2', 'cached', false],
    ]);
    expect(both.lines[0]).toMatchObject({bytes: sent, credits: sent, reserved: sent + 16});
    expect(both).toMatchObject({quotedLines: 1, pricedLines: 2, fitsThrough: '2', total: sent + both.lines[1].credits});
    // The cached quote for line 2 and the retake estimate for line 1: no further Fish call.
    expect(t.mcpCalls.length).toBe(calls + 1);
    expect(t.sent.length).toBe(0);

    // With settled MCP history charging 0.5 credits per byte, the expected charge is calibrated; the
    // reservation stays the cap-safe billed bytes +16 (what request_line_retake reserves).
    for (let i = 0; i < 3; i++)
      t.app.store.db
        .query(
          "INSERT INTO jobs(id,request_key,args,status,reserved,created,result,charged) VALUES (?,?,?,'succeeded',0,?,?,500)",
        )
        .run(crypto.randomUUID(), `history:${i}`, JSON.stringify({text: 'x'.repeat(1000), voice_id: 'other'}), 1, '{}');
    const calibrated = await t.ok('quote_episode', {episodeId: ep.id, includeGenerated: true});
    const rate = calibrated.estimateBasis.creditsPerByte;
    expect([calibrated.estimateBasis.source, rate > 0.49 && rate < 0.51]).toEqual(['history', true]);
    expect(calibrated.lines[0]).toMatchObject({
      retake: true,
      bytes: sent,
      credits: Math.ceil(sent * rate),
      reserved: sent + 16,
    });
    expect(t.mcpCalls.length).toBe(calls + 1);
  } finally {
    await t.close();
  }
}, 30000);

test('a retake quote reserves what the retake then reserves (PVC included), and flags owner-only retakes', async () => {
  const t = setup({envKey: KEY});
  try {
    const {show: s, episode: ep} = await apiEpisode(t);
    // Default quote on an API show with open lines: no dry-run quotes, every line priced as an estimate.
    const open = await t.ok('quote_episode', {episodeId: ep.id});
    expect(open).toMatchObject({quotedLines: 0, pricedLines: 2, quoted: false, fishProvider: 'api'});
    await generate(t, ep);
    await t.drain();
    // The voice turns out to be a foreign professional clone: retakes are reserved ×2.
    t.app.store.rememberFishVoice(s.cast[0].voiceId, true);
    const quote = await t.ok('quote_episode', {episodeId: ep.id, includeGenerated: true});
    const row = quote.lines.find((l: any) => l.id === '1');
    expect(row.reserved).toBe(row.bytes * 2 + 16);
    expect(row.needsOwnerConfirmation).toBeUndefined();
    const line = (await t.ok('get_episode', {episodeId: ep.id})).lines[0];
    const release = holdNextAnswer(t);
    await t.ok('request_line_retake', {episodeId: ep.id, lineId: '1', text: line.text, requestKey: 'parity'});
    expect(t.jobs().at(-1)!.reserved).toBe(row.reserved);
    release();
    await t.drain();
    // An uncertain take on line 2 means its retake needs the owner's confirmUncertain.
    const second = (await t.ok('list_line_takes', {episodeId: ep.id, lineId: '2'})).takes[0];
    t.app.store.db.query("UPDATE jobs SET status='needs_review' WHERE id=?").run(second.id);
    const flagged = await t.ok('quote_episode', {episodeId: ep.id, includeGenerated: true});
    expect(flagged.lines.find((l: any) => l.id === '2')).toMatchObject({retake: true, needsOwnerConfirmation: true});
  } finally {
    await t.close();
  }
}, 30000);

test('includeGenerated on an API show without a key is refused before anything is priced', async () => {
  const t = setup();
  try {
    const s = await t.show(),
      ep = await t.episode(s.id, 'Narrator: The sea is calm.');
    await generate(t, ep);
    await t.drain();
    await t.resave(s, {fishProvider: 'api'});
    const calls = t.mcpCalls.length;
    expect((await t.ok('quote_episode', {episodeId: ep.id})).total).toBe(0);
    expect((await t.refused('quote_episode', {episodeId: ep.id, includeGenerated: true})).code).toBe(
      'fish_api_key_missing',
    );
    expect([t.mcpCalls.length, t.sent.length]).toEqual([calls, 0]);
  } finally {
    await t.close();
  }
}, 30000);
