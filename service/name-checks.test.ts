// R3 item 7: glossary-prompted name pass, name flags in line checks, and signed name clips
// (fixture recognizer and fixture Fish over in-memory MCP; real Fish is never called).
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename} from 'node:path';
import {InMemoryTransport} from '@modelcontextprotocol/client';
import {Server} from '@modelcontextprotocol/server';
import {createService} from './server';
import {Store} from './store';
import {Fish} from './fish';
import {Credentials} from './credentials';
import {compareLine, locateTerms, type Heard} from './line-compare';
import {dtwPreset, glossaryPrompt, nameFlag, parseWhisperJson, type Recognizer} from './line-checks';
import {parsePcm16} from './splice';

const uuid = () => crypto.randomUUID();
const words = (spec: [string, number, number][]): Heard => ({
  text: spec.map(w => w[0]).join(' '),
  words: spec.map(([word, start, end]) => ({word, start, end})),
});

test('locateTerms maps show terms through the alignment to heard words and times', () => {
  const heard = words([
    ['Jace', 0.5, 0.8],
    ['Balloon', 0.8, 1.4],
    ['met', 1.5, 1.7],
    ['Ojin', 1.8, 2.2],
    ['and', 2.3, 2.4],
    ['Teferi’s', 2.5, 3.1],
    ['ghost.', 3.1, 3.5],
  ]);
  const found = locateTerms('Jace Beleren met Ugin and Teferi’s ghost, then Karn.', heard, [
    'Ugin',
    'Jace Beleren',
    'Teferi',
    'Karn',
    'Jace',
  ]);
  expect(found.map(f => [f.term, f.expected, f.heard, f.match, f.start, f.end])).toEqual([
    // The longer term wins over "Jace"; word by word, a different surname makes the term "different".
    ['Jace Beleren', 'jace beleren', 'jace balloon', 'different', 0.5, 1.4],
    ['Ugin', 'ugin', 'ojin', 'different', 1.8, 2.2],
    ['Teferi', "teferi's", "teferi's", 'exact', 2.5, 3.1],
    // Nothing heard: the silence after the last heard word.
    ['Karn', 'karn', '', 'missing', 3.5, 3.5],
  ]);
  expect(locateTerms('No names here.', heard, ['Karn'])).toEqual([]);
});

test('name flags: unprompted exact is heard, a different word even with the glossary is a mismatch', () => {
  expect(nameFlag('exact', null)).toBe('heard');
  expect(nameFlag('exact', 'different')).toBe('heard');
  expect(nameFlag('near', 'exact')).toBe('listen');
  expect(nameFlag('different', 'exact')).toBe('listen');
  expect(nameFlag('different', 'different')).toBe('mismatch');
  expect(nameFlag('near', 'missing')).toBe('mismatch');
  expect(nameFlag('near', null)).toBe('listen');
  // The line's own terms are kept (last); others are dropped from the front to fit whisper's prompt.
  const many = Array.from({length: 200}, (_, i) => `Term${i}`);
  const prompt = glossaryPrompt(many, ['Ugin']);
  expect(prompt.startsWith('Glossary: ')).toBe(true);
  expect(prompt.endsWith(', Ugin.')).toBe(true);
  expect(prompt.length).toBeLessThanOrEqual(700);
  expect(glossaryPrompt(['Karn', 'Ugin'], ['Ugin'])).toBe('Glossary: Karn, Ugin.');
});

test('DTW token times give word spans (a word ends where the next starts); presets follow the model file', () => {
  const heard = parseWhisperJson({
    transcription: [
      {
        text: ' After Jace Beller-N walked.',
        tokens: [
          {text: '[_BEG_]', offsets: {from: 0, to: 0}, t_dtw: -1},
          {text: ' After', offsets: {from: 0, to: 750}, t_dtw: 26},
          {text: ' Jace', offsets: {from: 1970, to: 2170}, t_dtw: 124},
          {text: ' Bell', offsets: {from: 2300, to: 2360}, t_dtw: 156},
          {text: 'er-N', offsets: {from: 2360, to: 2500}, t_dtw: 170},
          {text: ' walked.', offsets: {from: 2630, to: 3350}, t_dtw: 248},
          {text: '[_TT_168]', offsets: {from: 3360, to: 3360}, t_dtw: -1},
        ],
      },
    ],
  });
  expect(heard.words).toEqual([
    {word: 'After', start: 0.26, end: 1.24},
    {word: 'Jace', start: 1.24, end: 1.56},
    {word: 'Beller-N', start: 1.56, end: 2.48},
    {word: 'walked.', start: 2.48, end: 3.35},
  ]);
  expect(['ggml-base.en-q5_1.bin', 'ggml-large-v3-turbo-q5_0.bin', 'custom.bin'].map(dtwPreset)).toEqual([
    'base.en',
    'large.v3.turbo',
    null,
  ]);
});

test('a doubled phrase is "repeated" wherever the aligner places the insertion', () => {
  const doubled = compareLine('Liliana Vess made a pact. She paid for it.', {
    text: 'Liliana Vess made a pact. Made a pact. She paid for it.',
  });
  expect(doubled.findings).toContainEqual(expect.objectContaining({kind: 'repeated', severity: 'fail'}));
  expect(doubled.verdict).toBe('fail');
  // Three genuinely new words are still "extra", not a repeat.
  const extra = compareLine('She paid for it.', {text: 'She paid for it in full gold.'});
  expect(extra.findings.map(f => f.kind)).toEqual(['extra']);
});

/** A Fish fixture over in-memory MCP that returns an audio URL (never the real service). */
function fixtureFish(dir: string, store: Store) {
  const transport = () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = new Server({name: 'fixture-fish', version: '1.0.0'}, {capabilities: {tools: {}}});
    mcp.setRequestHandler('tools/list', async () => ({
      tools: [
        {
          name: 'text_to_speech',
          inputSchema: {
            type: 'object',
            required: ['text', 'voice_id'],
            properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
            additionalProperties: false,
          } as any,
        },
      ],
    }));
    mcp.setRequestHandler('tools/call', async () => ({
      content: [],
      structuredContent: {audio_url: 'https://audio.test/take.wav'},
    }));
    void mcp.connect(server);
    return client;
  };
  const credentials = new Credentials({dir, key: Buffer.alloc(32, 7).toString('base64')});
  return new Fish(store, 'https://audio.example', {credentials, transport});
}
/** Hears each line as scripted per job id; a prompted pass reads `prompted` (and records the prompt). */
class PromptRecognizer implements Recognizer {
  readonly name = 'fixture';
  plain = new Map<string, Heard>();
  prompted = new Map<string, Heard>();
  calls: {job: string; prompt?: string}[] = [];
  available() {
    return true;
  }
  async transcribe(path: string, options: {prompt?: string}) {
    const job = basename(path, '.wav');
    this.calls.push({job, ...(options.prompt ? {prompt: options.prompt} : {})});
    const heard = (options.prompt ? this.prompted : this.plain).get(job);
    if (!heard) throw new Error('No fixture transcript for this line.');
    return heard;
  }
}

test('lines naming show terms get a glossary pass; names, findings, clips and signed links', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-name-checks-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    seed = new Store(dir),
    recognizer = new PromptRecognizer();
  let now = Date.now();
  const app = createService({
    dir,
    token: 'names-owner',
    origin: 'http://127.0.0.1:4318',
    fish: fixtureFish(dir, seed),
    recognizer,
    providerKeys: {},
  });
  app.worker.download = async () => new Response(audio);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'names'})) as any;
  try {
    const show = app.production.saveShow({name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    const entry = (term: string) => ({
      id: uuid(),
      term,
      locale: 'en',
      meaning: 'name',
      alternatives: [],
      chosen: null,
      revision: 0,
    });
    app.creative.resources.rememberMany(
      {
        show: show.id,
        expectedRevision: 0,
        requestKey: 'terms',
        entries: [entry('Jace Beleren'), entry('Ugin'), entry('Karn')],
      },
      true,
    );
    const ep = app.production.prepare({
      requestKey: 'names',
      showId: show.id,
      title: 'Names',
      script: 'Narrator: Jace Beleren met Ugin at dawn.\nNarrator: Nobody else came.',
    });
    await app.production.generate(ep.id, 1);
    await app.worker.tick();
    await app.worker.tick();
    const [one, two] = app.production.episode(ep.id).lines;
    expect([one.status, two.status]).toEqual(['succeeded', 'succeeded']);
    recognizer.plain.set(
      one.jobId,
      words([
        ['Jace', 1, 1.3],
        ['Balloon', 1.3, 1.9],
        ['met', 2, 2.2],
        ['Ojin', 2.3, 2.8],
        ['at', 2.9, 3],
        ['dawn.', 3, 3.4],
      ]),
    );
    recognizer.prompted.set(
      one.jobId,
      words([
        ['Jace', 1, 1.3],
        ['Balloon', 1.3, 1.9],
        ['met', 2, 2.2],
        ['Ugin', 2.35, 2.75],
        ['at', 2.9, 3],
        ['dawn.', 3, 3.4],
      ]),
    );
    recognizer.plain.set(
      two.jobId,
      words([
        ['Nobody', 0.2, 0.6],
        ['else', 0.6, 0.9],
        ['came.', 0.9, 1.3],
      ]),
    );
    await call('check_episode_lines', {episodeId: ep.id});
    await app.lineChecks.drain();
    // Line 1 was transcribed twice (plain, then with the glossary); line 2, which names no term, once.
    // (R4: two lines are checked at once, so the lines interleave.)
    expect(recognizer.calls.filter(c => c.job === one.jobId)).toEqual([
      {job: one.jobId},
      {job: one.jobId, prompt: 'Glossary: Karn, Jace Beleren, Ugin.'},
    ]);
    expect(recognizer.calls.filter(c => c.job === two.jobId)).toEqual([{job: two.jobId}]);
    const view = (await call('check_episode_lines', {episodeId: ep.id})).structuredContent;
    expect(view.names).toEqual({total: 2, heard: 0, listen: 1, mismatch: 1});
    const line = view.lines[0];
    expect(line.names.map((n: any) => [n.term, n.heard, n.promptedHeard, n.flag, n.start, n.end])).toEqual([
      ['Jace Beleren', 'jace balloon', 'jace balloon', 'mismatch', 1, 1.9],
      ['Ugin', 'ojin', 'ugin', 'listen', 2.35, 2.75],
    ]);
    // Two misheard words of seven (WER 29%) already fail the unprompted verdict; a mismatch alone would warn.
    expect(line.verdict).toBe('fail');
    expect(line.findings).toContainEqual(
      expect.objectContaining({
        kind: 'name_mismatch',
        severity: 'warn',
        expected: 'jace beleren',
        heard: 'jace balloon',
      }),
    );
    expect(line.summary).toContain('1 show name heard differently');
    expect(view.lines[1].names).toEqual([]);

    // list_name_occurrences: every occurrence with a 0.3 s padded clip and a signed link.
    const listed = (await call('list_name_occurrences', {episodeId: ep.id})).structuredContent;
    expect(listed.pending).toEqual([]);
    expect(listed.counts).toEqual({total: 2, heard: 0, listen: 1, mismatch: 1});
    expect(listed.terms.map((t: any) => [t.term, t.occurrences])).toEqual([
      ['Jace Beleren', 1],
      ['Ugin', 1],
      ['Karn', 0],
    ]);
    const ugin = listed.occurrences.find((o: any) => o.term === 'Ugin');
    expect(ugin).toMatchObject({
      lineId: '1',
      speaker: 'Narrator',
      jobId: one.jobId,
      flag: 'listen',
      clipStart: 2.05,
      clipEnd: 3.05,
    });
    // The generated layout puts line 1 at 0 s.
    expect(ugin.episodeAt).toBe(2.35);
    const clip = await app.fetch(new Request(ugin.clipUrl));
    expect(clip.status).toBe(200);
    expect(clip.headers.get('content-type')).toBe('audio/wav');
    const pcm = parsePcm16(new Uint8Array(await clip.arrayBuffer()));
    expect(pcm.samples.length / pcm.channels / pcm.rate).toBeCloseTo(1, 3);
    // A tampered or widened link is refused.
    const widened = new URL(ugin.clipUrl);
    widened.searchParams.set('to', '9000');
    expect((await app.fetch(new Request(widened))).status).toBe(403);
    // A term filter, and a word that is not a show term (located from the plain pass).
    const only = (await call('list_name_occurrences', {episodeId: ep.id, terms: ['ugin', 'dawn']})).structuredContent;
    expect(only.occurrences.map((o: any) => [o.term, o.heard, o.flag])).toEqual([
      ['Ugin', 'ojin', 'listen'],
      ['dawn', 'dawn', 'heard'],
    ]);
    // Links expire.
    now = Date.now() + 2 * 3600_000;
    (app.nameClips as any).deps.now = () => now;
    expect((await app.fetch(new Request(ugin.clipUrl))).status).toBe(403);

    // A check stored before name passes (no version) is re-run when asked, so its names get clips.
    app.store.db.query('UPDATE line_checks SET result=json_remove(result,"$.version","$.names") WHERE line=?').run('1');
    expect(['queued', 'running']).toContain(
      (await call('check_episode_lines', {episodeId: ep.id})).structuredContent.lines[0].status,
    );
    await app.lineChecks.drain();
    expect(recognizer.calls.length).toBe(5);
    expect((await call('check_episode_lines', {episodeId: ep.id})).structuredContent.lines[0].names.length).toBe(2);
  } finally {
    await app.lineChecks.stop();
    app.store.db.close();
    seed.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
