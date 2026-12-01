// R4 gap 12 and "weak name checking": repeats and skips need a second pass to fail a line, merged and split
// names match by sound, respelled scripts still get name checks, and lines run in parallel. Fixture
// recognizer and fixture Fish over in-memory MCP; real Fish is never called.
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
import {compareLine, confirmFindings, locateTerms, soundKey, soundsAlike, type Heard} from './line-compare';
import type {Recognizer} from './line-checks';

const words = (spec: string): Heard => ({
  text: spec,
  words: spec.split(' ').map((word, i) => ({word, start: i * 0.4, end: i * 0.4 + 0.35})),
});

test('sound keys: merged and split names sound alike; ordinary words are not excused', () => {
  expect(soundKey('jace and')).toBe('jsn');
  expect(soundKey('jason')).toBe('jsn');
  expect(soundsAlike('elesh', 'l s')).toBe(true);
  expect(soundsAlike('elesh norn', 'elishnorn')).toBe(true);
  expect(soundsAlike('garruk', 'garret')).toBe(false);
  // "Jace and" heard as "Jason" is one near match (a name to hear), not a missing word.
  const merged = compareLine('Jace and Vraska had spent years apart.', words('Jason Vrasker had spent years apart.'));
  expect(merged.verdict).toBe('ok');
  expect(merged.findings).toEqual([
    expect.objectContaining({kind: 'name', expected: 'jace and', heard: 'jason'}),
    expect.objectContaining({kind: 'name', expected: 'vraska', heard: 'vrasker'}),
  ]);
  // A spelled-out name ("L. S. Norn") is a split near match.
  const split = compareLine('Elesh Norn watched the strike.', words('L. S. Norn watched the strike.'));
  expect(split.verdict).toBe('ok');
  expect(split.findings).toEqual([expect.objectContaining({kind: 'name', expected: 'elesh', heard: 'l s'})]);
  // A real dropped word is still missing: a word whose sound adds nothing never merges.
  const dropped = compareLine('It was no accident. They were bound.', words('It was no accident. were bound.'));
  expect(dropped.findings).toContainEqual(expect.objectContaining({kind: 'missing', expected: 'they'}));
});

test('confirmFindings: a repeat or skip only one pass hears is a warn; both passes keep the fail', () => {
  const text = 'I am every time you feel curious. I am every time you are unafraid.';
  const repeat = compareLine(text, {
    text: 'I am every time you feel curious. I am every time you are you are unafraid.',
  });
  expect(repeat.verdict).toBe('fail');
  expect(repeat.findings).toContainEqual(expect.objectContaining({kind: 'repeated', severity: 'fail'}));
  const clean = compareLine(text, {text});
  const downgraded = confirmFindings(repeat, clean);
  expect(downgraded.verdict).toBe('warn');
  expect(downgraded.findings).toContainEqual(
    expect.objectContaining({kind: 'repeated', severity: 'warn', confirmed: false}),
  );
  expect(downgraded.summary).toContain('repeated heard by one pass only (listen)');
  expect(downgraded.wer).toBe(repeat.wer);
  const confirmed = confirmFindings(repeat, repeat);
  expect(confirmed.verdict).toBe('fail');
  expect(confirmed.findings).toContainEqual(
    expect.objectContaining({kind: 'repeated', severity: 'fail', confirmed: true}),
  );
  // A dropout (skip) on one decoder only: the lower word error rate of the two passes decides.
  const long = 'The Eldrazi did not come by accident. They were bound there long ago. One of them was Ugin.';
  const skipped = compareLine(long, {text: 'The Eldrazi did not come by accident. One of them was Ugin.'});
  expect(skipped.verdict).toBe('fail');
  const kept = confirmFindings(skipped, compareLine(long, {text: long}));
  expect(kept.verdict).toBe('warn');
  expect(kept.findings).toContainEqual(expect.objectContaining({kind: 'skipped', confirmed: false}));
});

test('locateTerms: merged tokens, spelled-out letters and respelled scripts', () => {
  // "Elesh" merged with "Norn" into one heard token: compared with both words, so close, not different.
  const merged = locateTerms('Elesh Norn watched.', words('elishnorn watched.'), ['Elesh']);
  expect(merged.map(o => [o.term, o.heard, o.match])).toEqual([['Elesh', 'elishnorn', 'near']]);
  const letters = locateTerms('Elesh Norn watched.', words('L. S. Norn watched.'), ['Elesh Norn']);
  expect(letters.map(o => [o.term, o.heard, o.match])).toEqual([['Elesh Norn', 'l s norn', 'near']]);
  // "Jace and" merged: the term is close (listen), not different.
  const jason = locateTerms('Jace and Vraska met.', words('Jason Vraska met.'), ['Jace', 'Vraska']);
  expect(jason.map(o => [o.term, o.heard, o.match])).toEqual([
    ['Jace', 'jason', 'near'],
    ['Vraska', 'vraska', 'exact'],
  ]);
  // A different name that only sounds similar, word for word, stays different.
  expect(locateTerms('Ugin spoke.', words('Ojin spoke.'), ['Ugin'])[0].match).toBe('different');
  // The script carries a respelling: it is still the term, and the written spelling counts as exact.
  const aliases = new Map([['Jace Beleren', ['Jace Bell-er-in']]]);
  const respelled = locateTerms(
    'Welcome back, Jace Bell-er-in.',
    words('Welcome back, Jace Beleren.'),
    ['Jace Beleren'],
    aliases,
  );
  expect(respelled.map(o => [o.term, o.expected, o.heard, o.match])).toEqual([
    ['Jace Beleren', 'jace bellerin', 'jace beleren', 'exact'],
  ]);
  expect(
    locateTerms('Welcome back, Jace Bell-er-in.', words('Welcome back, Jace Balloon.'), ['Jace Beleren'], aliases)[0]
      .match,
  ).toBe('different');
  // Without aliases a respelled script names no term (the R3 behaviour).
  expect(locateTerms('Welcome back, Jace Bell-er-in.', words('Welcome back, Jace Beleren.'), ['Jace Beleren'])).toEqual(
    [],
  );
});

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
/** Plain, confirmation and glossary passes read separate fixtures; counts concurrent transcriptions. */
class PassRecognizer implements Recognizer {
  readonly name = 'fixture';
  plain = new Map<string, Heard>();
  confirm = new Map<string, Heard>();
  prompted = new Map<string, Heard>();
  calls: {job: string; pass: string}[] = [];
  running = 0;
  most = 0;
  available() {
    return true;
  }
  async transcribe(path: string, options: {prompt?: string; variant?: 'confirm'}) {
    const job = basename(path, '.wav'),
      pass = options.prompt ? 'prompted' : options.variant === 'confirm' ? 'confirm' : 'plain';
    this.calls.push({job, pass});
    this.running++;
    this.most = Math.max(this.most, this.running);
    await Bun.sleep(20);
    this.running--;
    const heard = this[pass as 'plain' | 'confirm' | 'prompted'].get(job) ?? this.plain.get(job);
    if (!heard) throw new Error('No fixture transcript for this line.');
    return heard;
  }
}

test('line checks: confirmation passes, skipped glossary passes, respelled terms and two lines at once', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-speech-r4-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    seed = new Store(dir),
    recognizer = new PassRecognizer(),
    app = createService({dir, token: 'speech-owner', fish: fixtureFish(dir, seed), recognizer, providerKeys: {}});
  app.worker.download = async () => new Response(audio);
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'speech'})) as any;
  try {
    const show = app.production.saveShow({name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    const source = {title: 'Guide', excerpt: '', retrieved: 1, kind: 'internal' as const, reference: 'guide'};
    app.creative.resources.rememberMany(
      {
        show: show.id,
        expectedRevision: 0,
        requestKey: 'terms',
        entries: [
          {
            id: crypto.randomUUID(),
            term: 'Jace Beleren',
            locale: 'en',
            meaning: 'name',
            alternatives: [
              {
                id: crypto.randomUUID(),
                rendering: 'Jace Bell-er-in',
                notation: 'respelling',
                note: '',
                sources: [source],
              },
            ],
            chosen: null,
            revision: 0,
          },
          {
            id: crypto.randomUUID(),
            term: 'Vraska',
            locale: 'en',
            meaning: 'name',
            alternatives: [],
            chosen: null,
            revision: 0,
          },
        ],
      },
      true,
    );
    const script = [
      'Narrator: I am every time you are unafraid.',
      'Narrator: Welcome to the final part.',
      'Narrator: Vraska met the Survivor.',
      'Narrator: Welcome back, Jace Bell-er-in.',
    ].join('\n');
    const ep = app.production.prepare({requestKey: 'speech', showId: show.id, title: 'R4', script});
    await app.production.generate(ep.id, 1);
    for (let i = 0; i < 4; i++) await app.worker.tick();
    const [one, two, three, four] = app.production.episode(ep.id).lines;
    // Line 1: the beam pass hears "you are you are"; the greedy confirmation does not (a decoder repeat).
    recognizer.plain.set(one.jobId, words('I am every time you are you are unafraid.'));
    recognizer.confirm.set(one.jobId, words('I am every time you are unafraid.'));
    // Line 2: both passes hear "the the": a real stutter stays a fail.
    recognizer.plain.set(two.jobId, words('Welcome to the the final part.'));
    // Line 3: every name spelled right: no glossary pass.
    recognizer.plain.set(three.jobId, words('Vraska met the Survivor.'));
    // Line 4: the script carries the respelling; the term is still found and checked.
    recognizer.plain.set(four.jobId, words('Welcome back, Jace Bellerran.'));
    recognizer.prompted.set(four.jobId, words('Welcome back, Jace Beleren.'));
    await call('check_episode_lines', {episodeId: ep.id});
    await app.lineChecks.drain();
    // Two lines at a time (ASR_PARALLEL defaults to 2).
    expect(recognizer.most).toBe(2);
    const passes = (job: string) => recognizer.calls.filter(c => c.job === job).map(c => c.pass);
    expect(passes(one.jobId)).toEqual(['plain', 'confirm']);
    expect(passes(two.jobId)).toEqual(['plain', 'confirm']);
    expect(passes(three.jobId)).toEqual(['plain']);
    expect(passes(four.jobId)).toEqual(['plain', 'prompted']);
    const view = (await call('check_episode_lines', {episodeId: ep.id})).structuredContent;
    const [l1, l2, l3, l4] = view.lines;
    expect(l1.verdict).toBe('warn');
    expect(l1.findings).toContainEqual(expect.objectContaining({kind: 'repeated', severity: 'warn', confirmed: false}));
    expect(l1.summary).toContain('heard by one pass only');
    expect(l2.verdict).toBe('fail');
    expect(l2.findings).toContainEqual(
      expect.objectContaining({kind: 'repeated', severity: 'fail', heard: 'the', confirmed: true}),
    );
    expect(l3.verdict).toBe('ok');
    expect(l3.names.map((n: any) => [n.term, n.flag])).toEqual([['Vraska', 'heard']]);
    expect(l4.names.map((n: any) => [n.term, n.heard, n.promptedHeard, n.flag])).toEqual([
      ['Jace Beleren', 'jace bellerran', 'jace beleren', 'listen'],
    ]);
    // The stored check keeps the confirmation transcript.
    const stored = JSON.parse(
      (app.store.db.query('SELECT result FROM line_checks WHERE job=?').get(one.jobId) as {result: string}).result,
    );
    expect(stored.confirmHeard).toBe('I am every time you are unafraid.');
    expect(stored.version).toBe(3);
    // Name clips find the respelled term too.
    const names = (await call('list_name_occurrences', {episodeId: ep.id})).structuredContent;
    expect(names.terms.map((t: any) => [t.term, t.occurrences])).toContainEqual(['Jace Beleren', 1]);
  } finally {
    await app.lineChecks.stop();
    app.store.db.close();
    seed.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
