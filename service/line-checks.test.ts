// W12 item 11.1: local per-line speech checks against a pluggable recognizer (fixture here; never Fish).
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
import {compareLine, speechWords, tagVocabulary} from './line-compare';
import {parseWhisperJson, recognizerFrom, type Recognizer} from './line-checks';
import type {Heard} from './line-compare';

test('compareLine: a faithful read is ok; names spelled differently are listed, not counted', () => {
  const clean = compareLine(
    '[calm] The Eldrazi did not come to Zendikar by accident.',
    {text: ' The Eldrazi did not come to Zendica by accident.'},
    '[calm] <slow>The Eldrazi did not come to Zendikar by accident.</slow>',
  );
  expect(clean.verdict).toBe('ok');
  expect(clean.wer).toBe(0);
  expect(clean.findings).toEqual([
    {kind: 'name', severity: 'info', expected: 'zendikar', heard: 'zendica', at: null, word: 6},
  ]);
  // Respellings are one spoken word; digits and number words compare equal.
  expect(speechWords('Ell-drah-zi met ten <slow>guilds</slow> [pause]')).toEqual(['elldrahzi', 'met', 'ten', 'guilds']);
  expect(compareLine('Ten guilds.', {text: '10 guilds'}).wer).toBe(0);
});

test('compareLine: skipped sentence, repeated phrase, leaked tags and extra speech', () => {
  const text = 'The Eldrazi did not come by accident. They were bound there long ago. One of them was Ugin.';
  const skipped = compareLine(text, {text: 'The Eldrazi did not come by accident. One of them was Ugin.'});
  expect(skipped.verdict).toBe('fail');
  expect(skipped.findings).toContainEqual(
    expect.objectContaining({kind: 'skipped', severity: 'fail', expected: 'they were bound there long ago'}),
  );
  const repeated = compareLine(text, {
    text: 'The Eldrazi did not come by accident. They were bound there, bound there long ago. One of them was Ugin.',
  });
  expect(repeated.findings).toContainEqual(expect.objectContaining({kind: 'repeated', heard: 'bound there'}));
  expect(repeated.verdict).toBe('fail');
  const sent = '[quietly] <slow>The mind remembers.</slow> [pause] <soft>One way or another.</soft>';
  expect([...tagVocabulary(sent)]).toEqual(expect.arrayContaining(['quietly', 'slow', 'pause', 'soft']));
  const leaked = compareLine(
    '[quietly] The mind remembers. [pause] One way or another.',
    {
      text: 'Slow. The mind remembers. Pause. One way or another.',
      words: [
        {word: 'Slow.', start: 0, end: 0.4},
        {word: 'The', start: 0.5, end: 0.6},
        {word: 'mind', start: 0.6, end: 0.9},
        {word: 'remembers.', start: 0.9, end: 1.4},
        {word: 'Pause.', start: 1.6, end: 2},
        {word: 'One', start: 2.2, end: 2.4},
        {word: 'way', start: 2.4, end: 2.5},
        {word: 'or', start: 2.5, end: 2.6},
        {word: 'another.', start: 2.6, end: 3},
      ],
    },
    sent,
  );
  expect(leaked.verdict).toBe('fail');
  expect(leaked.findings.filter(f => f.kind === 'leaked_tag').map(f => [f.heard, f.at])).toEqual([
    ['slow', 0],
    ['pause', 1.6],
  ]);
  expect(leaked.summary).toContain('tag read aloud: slow');
  // A misheard tag ("cause" for "pause") is flagged for a listen; a split compound is one near match.
  const misheard = compareLine('The mind remembers. [pause] One way.', {text: 'The mind remembers, cause, one way.'});
  expect(misheard.findings).toContainEqual(
    expect.objectContaining({kind: 'leaked_tag', severity: 'warn', heard: 'cause (pause?)'}),
  );
  const compound = compareLine('Three planeswalkers kept watch.', {text: 'Three planas walkers kept watch.'});
  expect(compound.verdict).toBe('ok');
  expect(compound.findings).toEqual([
    expect.objectContaining({kind: 'name', expected: 'planeswalkers', heard: 'planas walkers'}),
  ]);
  // A tag word the script itself says is not a leak.
  expect(compareLine('A long road.', {text: 'A long road.'}).verdict).toBe('ok');
  const extra = compareLine('One of them was Ugin.', {text: 'One of them was Ugin. Thank you for watching today.'});
  expect(extra.findings).toContainEqual(
    expect.objectContaining({kind: 'extra', heard: 'thank you for watching today'}),
  );
  expect(extra.verdict).toBe('fail');
});

test('whisper.cpp JSON tokens become timed words; the recognizer is absent without installed files', () => {
  const heard = parseWhisperJson({
    transcription: [
      {
        text: ' The Eldrazies did not',
        tokens: [
          {text: '[_BEG_]', offsets: {from: 0, to: 0}},
          {text: ' The', offsets: {from: 20, to: 210}},
          {text: ' Eld', offsets: {from: 210, to: 420}},
          {text: 'raz', offsets: {from: 420, to: 630}},
          {text: 'ies', offsets: {from: 630, to: 700}},
          {text: ' did', offsets: {from: 700, to: 800}},
          {text: ' not', offsets: {from: 800, to: 900}},
          {text: '[_TT_45]', offsets: {from: 900, to: 900}},
        ],
      },
    ],
  });
  expect(heard).toEqual({
    text: 'The Eldrazies did not',
    words: [
      {word: 'The', start: 0.02, end: 0.21},
      {word: 'Eldrazies', start: 0.21, end: 0.7},
      {word: 'did', start: 0.7, end: 0.8},
      {word: 'not', start: 0.8, end: 0.9},
    ],
  });
  expect(recognizerFrom({threads: 2})).toBeNull();
  expect(
    recognizerFrom({bin: '/nonexistent/whisper-cli', model: '/nonexistent/model.bin', threads: 2})?.available(),
  ).toBe(false);
});

/** A Fish fixture over in-memory MCP that records text_to_speech arguments and returns an audio URL. */
function recordingFish(dir: string, store: Store) {
  const received: Record<string, unknown>[] = [];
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
    mcp.setRequestHandler('tools/call', async request => {
      if (request.params.name === 'text_to_speech') received.push({...request.params.arguments});
      return {content: [], structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    });
    void mcp.connect(server);
    return client;
  };
  const credentials = new Credentials({dir, key: Buffer.alloc(32, 7).toString('base64')});
  return {fish: new Fish(store, 'https://audio.example', {credentials, transport}), received};
}
/** Hears each line as scripted per job id (the line recording's file name). */
class FixtureRecognizer implements Recognizer {
  readonly name = 'fixture';
  heard = new Map<string, Heard>();
  calls: string[] = [];
  constructor(private readonly installed = true) {}
  available() {
    return this.installed;
  }
  async transcribe(path: string) {
    const job = basename(path, '.wav');
    this.calls.push(job);
    const heard = this.heard.get(job);
    if (!heard) throw new Error('No fixture transcript for this line.');
    return heard;
  }
}
async function setup(recognizer: Recognizer | null) {
  const dir = mkdtempSync(`${tmpdir()}/studio-line-checks-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    seed = new Store(dir),
    fixture = recordingFish(dir, seed),
    app = createService({dir, token: 'line-check-owner', fish: fixture.fish, recognizer, providerKeys: {}});
  app.worker.download = async () => new Response(audio);
  return {
    app,
    received: fixture.received,
    call: async (name: string, args: Record<string, unknown>) =>
      (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'line-check'})) as any,
    close: async () => {
      await app.lineChecks.stop();
      app.store.db.close();
      seed.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('opted-in shows check each Fish line after it succeeds; results reach the tool and the Review route', async () => {
  const recognizer = new FixtureRecognizer(),
    t = await setup(recognizer);
  try {
    const show = t.app.production.saveShow({
      name: 'MTG Lore',
      cast: [{name: 'Narrator', voiceId: 'v', personality: ''}],
      checkLines: true,
    });
    expect(show.checkLines).toBe(true);
    const ep = t.app.production.prepare({
      requestKey: 'checks',
      showId: show.id,
      title: 'Keep Watch',
      script: 'Narrator: The mind remembers what the hand forgets.\nNarrator: One way or another, Jace would find it.',
    });
    await t.app.production.generate(ep.id, 1);
    const [one, two] = t.app.production.episode(ep.id).lines;
    recognizer.heard.set(one.jobId, {
      text: 'The mind remembers what the hand forgets.',
      words: 'The mind remembers what the hand forgets.'
        .split(' ')
        .map((word, i) => ({word, start: 0.1 + i * 0.3, end: 0.35 + i * 0.3})),
    });
    recognizer.heard.set(two.jobId, {text: 'Slow. One way or another, Jace would find it.'});
    await t.app.worker.tick();
    await t.app.worker.tick();
    await t.app.lineChecks.drain();
    expect(t.received.length).toBe(2);
    expect(recognizer.calls).toEqual([one.jobId, two.jobId]);
    // The recognizer's timed words are kept with the check (render captions use them).
    const stored = t.app.store.db.query('SELECT result FROM line_checks WHERE job=?').get(one.jobId) as {
      result: string;
    };
    expect(JSON.parse(stored.result).timed.slice(0, 2)).toEqual([
      {word: 'The', start: 0.1, end: 0.35},
      {word: 'mind', start: 0.4, end: 0.65},
    ]);
    const result = await t.call('check_episode_lines', {episodeId: ep.id});
    expect(result.isError).toBeUndefined();
    const view = result.structuredContent;
    expect(view).toMatchObject({recognizer: {name: 'fixture', available: true}, checked: 2, pending: 0, flagged: 1});
    expect(view.lines.map((l: any) => [l.lineId, l.status, l.verdict])).toEqual([
      ['1', 'checked', 'ok'],
      ['2', 'checked', 'fail'],
    ]);
    expect(view.lines[1].findings).toContainEqual(expect.objectContaining({kind: 'leaked_tag', heard: 'slow'}));
    // A take is checked once: asking again does not transcribe it again.
    await t.call('check_episode_lines', {episodeId: ep.id, lineIds: ['2']});
    await t.app.lineChecks.drain();
    expect(recognizer.calls.length).toBe(2);
    // The owner's Review reads the stored checks.
    const review = await t.app.fetch(
      new Request(`http://127.0.0.1:4318/v1/episodes/${ep.id}/checks`, {
        headers: {Authorization: 'Bearer line-check-owner'},
      }),
    );
    expect(review.status).toBe(200);
    const body = (await review.json()) as any;
    expect(body.lines.flagged).toBe(1);
    expect(body.lines.lines[1].summary).toContain('tag read aloud: slow');
    expect(body.audit).toBeNull();
    // Unknown line ids are refused with guidance.
    const unknown = await t.call('check_episode_lines', {episodeId: ep.id, lineIds: ['99']});
    expect(unknown.isError).toBe(true);
  } finally {
    await t.close();
  }
}, 30000);

test('without opt-in nothing runs in the background; the tool checks on demand and retries failures', async () => {
  const recognizer = new FixtureRecognizer(),
    t = await setup(recognizer);
  try {
    const show = t.app.production.saveShow({name: 'Plain', cast: [{name: 'N', voiceId: 'v', personality: ''}]}),
      ep = t.app.production.prepare({requestKey: 'manual', showId: show.id, title: 'T', script: 'N: Keep watch.'});
    await t.app.production.generate(ep.id, 1);
    await t.app.worker.tick();
    await t.app.lineChecks.drain();
    expect(recognizer.calls).toEqual([]);
    const [line] = t.app.production.episode(ep.id).lines;
    // No transcript yet: the check fails and says why; a later request retries it.
    await t.call('check_episode_lines', {episodeId: ep.id});
    await t.app.lineChecks.drain();
    let view = (await t.call('check_episode_lines', {episodeId: ep.id})).structuredContent;
    await t.app.lineChecks.drain();
    recognizer.heard.set(line.jobId, {text: 'Keep watch.'});
    view = (await t.call('check_episode_lines', {episodeId: ep.id})).structuredContent;
    await t.app.lineChecks.drain();
    view = (await t.call('check_episode_lines', {episodeId: ep.id})).structuredContent;
    expect(view.lines[0]).toMatchObject({status: 'checked', verdict: 'ok', wer: 0});
    expect(recognizer.calls.length).toBeGreaterThanOrEqual(2);
  } finally {
    await t.close();
  }
}, 30000);

test('a service without a recognizer reports unavailable and queues nothing', async () => {
  const t = await setup(null);
  try {
    const show = t.app.production.saveShow({
        name: 'No ASR',
        cast: [{name: 'N', voiceId: 'v', personality: ''}],
        checkLines: true,
      }),
      ep = t.app.production.prepare({requestKey: 'none', showId: show.id, title: 'T', script: 'N: Hello.'});
    await t.app.production.generate(ep.id, 1);
    await t.app.worker.tick();
    const view = (await t.call('check_episode_lines', {episodeId: ep.id})).structuredContent;
    expect(view.recognizer).toEqual({name: 'none', available: false});
    expect(view.lines[0].status).toBe('unavailable');
    expect(view.next).toContain('No local speech recognizer');
    expect((t.app.store.db.query('SELECT COUNT(*) AS n FROM line_checks').get() as {n: number}).n).toBe(0);
  } finally {
    await t.close();
  }
}, 30000);
