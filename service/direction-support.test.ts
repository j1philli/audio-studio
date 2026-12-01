// Round 6 #3: model-aware directions. The direction capability comes from Fish's live schema, is reported up
// front (capabilities, take lists, episode lines), and a refused retake is typed with a suggested inline tag.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {InMemoryTransport} from '@modelcontextprotocol/client';
import {Server} from '@modelcontextprotocol/server';
import {createService} from './server';
import {Store} from './store';
import {Fish} from './fish';
import {Credentials} from './credentials';
import {Invalid} from './errors';
import {
  directionIssue,
  directionSupport,
  effectiveFishModel,
  suggestInlineDirection,
} from '../studio/model-capabilities';
import {speechEstimate} from '../studio/provider-estimate';

/** Fish's live text_to_speech shape, with or without a string `instructions` property. */
const liveSchema = (instructions: boolean) => ({
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {
    text: {type: 'string'},
    voice_id: {type: 'string'},
    model: {type: 'string', enum: ['s2.1-pro', 'drama-3'], default: 's2.1-pro'},
    ...(instructions ? {instructions: {type: 'string'}} : {}),
  },
  additionalProperties: false,
});

/**
 * The six v5 delivery lines refused on drama-3 (r6-brief §3). L29/L64/L34 and L102's directions are as Pod Bot
 * reported them; L18's and L95's are reconstructed (the brief gives only what was sent on the retry).
 */
const V5 = [
  {line: 'L18', direction: 'A clean, even read of the whole line.', suggested: null},
  {line: 'L29', direction: 'conversational', suggested: '[conversational]'},
  {line: 'L34', direction: 'measured', suggested: '[measured]'},
  {line: 'L64', direction: 'Conversational', suggested: '[conversational]'},
  {line: 'L95', direction: 'Hit "Now" hard, then settle.', suggested: null},
  {
    line: 'L102',
    direction: "Tender, and softly on 'Thank you, Captain.' as if it costs him something",
    suggested: null,
  },
];

test('directionSupport reads the live schema: instructions upgrade a Fish model by themselves', () => {
  const inline = directionSupport('fish', 'drama-3', liveSchema(false));
  expect(inline.mode).toBe('inline');
  expect(inline.pairedTags).toEqual(['emphasis', 'slow', 'soft', 'whisper']);
  expect(inline.inlineTags).toContain('[tender]');
  expect(directionSupport('fish', 'drama-3', liveSchema(true)).mode).toBe('instructions');
  // The standard model takes [tags] but no paired tags; no schema yet is the conservative inline.
  expect(directionSupport('fish', 's2.1-pro', liveSchema(false))).toMatchObject({mode: 'inline', pairedTags: []});
  expect(directionSupport('fish', 'drama-3', null).mode).toBe('inline');
  expect(directionSupport('openai', undefined, null).mode).toBe('instructions');
  expect(directionSupport('xai', undefined, null).mode).toBe('inline');
  expect(effectiveFishModel(undefined, liveSchema(false))).toBe('s2.1-pro');
  expect(effectiveFishModel('drama-3', liveSchema(false))).toBe('drama-3');
  // The rule: a [tag]-only direction is fine inline; prose needs instructions.
  expect(directionIssue('[tender] [quiet]', inline)).toBe('');
  expect(directionIssue('conversational', inline)).not.toBe('');
  expect(directionIssue('conversational', directionSupport('fish', 'drama-3', liveSchema(true)))).toBe('');
});

test('suggestedDirection: 1–3-word cues only, null for prose (the six v5 lines)', () => {
  for (const v of V5)
    expect({line: v.line, s: suggestInlineDirection(v.direction)}).toEqual({line: v.line, s: v.suggested});
  expect(suggestInlineDirection('tender, quiet')).toBe('[tender] [quiet]');
  expect(suggestInlineDirection('a bit warmer')).toBe('[a bit warmer]');
  expect(suggestInlineDirection('one two three four')).toBeNull();
  expect(suggestInlineDirection('tender.')).toBeNull();
  expect(suggestInlineDirection('tender,')).toBeNull();
  expect(suggestInlineDirection("don't rush")).toBe("[don't rush]");
  expect(suggestInlineDirection('')).toBeNull();
});

test('the app estimate and the retake gate agree for Fish', () => {
  const inline = directionSupport('fish', 'drama-3', liveSchema(false)),
    upgraded = directionSupport('fish', 'drama-3', liveSchema(true));
  for (const direction of ['', '[conversational]', '[tender] [quiet]', ...V5.map(v => v.direction)]) {
    expect(speechEstimate('Hello.', direction, '', 'fish', inline.mode).valid).toBe(!directionIssue(direction, inline));
    expect(speechEstimate('Hello.', direction, '', 'fish', upgraded.mode).valid).toBe(true);
  }
  // An installed panel without a mode (older service replies) keeps today's behaviour: no Fish direction check.
  expect(speechEstimate('Hello.', 'conversational', '', 'fish').valid).toBe(true);
});

/** A real `Fish` client over an in-memory MCP fixture with the given schema; records every speech call. */
function recordingFish(dir: string, store: Store, instructions: boolean) {
  const received: Record<string, unknown>[] = [];
  const transport = () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = new Server({name: 'fixture-fish', version: '1.0.0'}, {capabilities: {tools: {}}});
    mcp.setRequestHandler('tools/list', async () => ({
      tools: [{name: 'text_to_speech', inputSchema: liveSchema(instructions) as any}],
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

async function setup(instructions = false) {
  const dir = mkdtempSync(`${tmpdir()}/studio-directions-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    seed = new Store(dir),
    fixture = recordingFish(dir, seed, instructions),
    app = createService({dir, token: 'directions-test', fish: fixture.fish});
  app.worker.download = async () => new Response(audio);
  const show = app.production.saveShow({
    name: 'MTG Lore',
    cast: [
      {name: 'Josh', voiceId: 'josh-voice', personality: '', model: 'drama-3'},
      {name: 'Guest', voiceId: 'guest-voice', personality: ''},
    ],
  });
  const episode = app.production.prepare({
    requestKey: 'jace3',
    showId: show.id,
    title: 'Jace 3',
    script: 'Josh: Thank you, Captain.\nGuest: A standard line.',
    pause: 0.3,
  });
  await app.production.generate(episode.id, 1);
  await app.worker.tick();
  await app.worker.tick();
  expect(app.production.episode(episode.id).status).toBe('ready_for_review');
  return {
    app,
    episode,
    received: fixture.received,
    close: () => {
      app.store.db.close();
      seed.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

const jobCount = (app: ReturnType<typeof createService>) =>
  (app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get() as {n: number}).n;

test('a freeform direction on an inline model is a typed refusal with a suggestion; nothing queued or reserved', async () => {
  const t = await setup();
  try {
    const jobs = jobCount(t.app),
      usage = t.app.store.fishUsage(),
      takes = t.app.production.takes.list(t.episode.id, '1', 0).total;
    for (const v of V5) {
      const error = await t.app.production.takes
        .request(t.episode.id, {
          lineId: '1',
          requestKey: `v5-${v.line}`,
          text: 'Thank you, Captain.',
          direction: v.direction,
        })
        .then(
          () => null,
          e => e,
        );
      expect(error).toBeInstanceOf(Invalid);
      expect(error.code).toBe('direction_needs_inline_tags');
      expect(error.details).toEqual({
        provider: 'fish',
        model: 'drama-3',
        mode: 'inline',
        suggestedDirection: v.suggested,
      });
      expect(error.message).toContain('No generation was queued.');
    }
    expect(jobCount(t.app)).toBe(jobs);
    expect(t.app.store.fishUsage()).toEqual(usage);
    expect(t.app.production.takes.list(t.episode.id, '1', 0).total).toBe(takes);
    // A per-take model override is the model the refusal names (Guest's cast is the standard model).
    const override = await t.app.production.takes
      .request(t.episode.id, {
        lineId: '2',
        requestKey: 'override',
        text: 'A standard line.',
        direction: 'measured',
        options: {model: 'drama-3'},
      })
      .then(
        () => null,
        e => e,
      );
    expect(override.details).toMatchObject({model: 'drama-3', suggestedDirection: '[measured]'});
    const standard = await t.app.production.takes
      .request(t.episode.id, {lineId: '2', requestKey: 'standard', text: 'A standard line.', direction: 'measured'})
      .then(
        () => null,
        e => e,
      );
    expect(standard.details).toMatchObject({model: 's2.1-pro', mode: 'inline'});
    expect(jobCount(t.app)).toBe(jobs);
    // The suggested form goes through, prefixed to the text.
    await t.app.production.takes.request(t.episode.id, {
      lineId: '1',
      requestKey: 'v5-L29-retry',
      text: 'Thank you, Captain.',
      direction: '[conversational]',
    });
    expect(jobCount(t.app)).toBe(jobs + 1);
  } finally {
    t.close();
  }
}, 30000);

test('a live schema with instructions takes the same freeform direction', async () => {
  const t = await setup(true);
  try {
    await t.app.production.takes.request(t.episode.id, {
      lineId: '1',
      requestKey: 'freeform',
      text: 'Thank you, Captain.',
      direction: 'conversational',
    });
    await t.app.worker.tick();
    await t.app.worker.tick();
    expect(t.received.at(-1)).toMatchObject({text: 'Thank you, Captain.', instructions: 'conversational'});
    expect(t.app.production.takes.list(t.episode.id, '1', 0).directions.mode).toBe('instructions');
  } finally {
    t.close();
  }
}, 30000);

test('take lists, episode lines and Fish capabilities report the model and its direction mode', async () => {
  const t = await setup();
  try {
    const panel = t.app.production.takes.list(t.episode.id, '1', 0);
    expect(panel.model).toBe('drama-3');
    expect(panel.directions).toEqual(directionSupport('fish', 'drama-3', liveSchema(false)));
    expect(t.app.production.takes.list(t.episode.id, '2', 0)).toMatchObject({
      model: 's2.1-pro',
      directions: {mode: 'inline', pairedTags: []},
    });
    // get_episode (the agent view) and the app's episode manifest both carry them per line.
    for (const lines of [
      t.app.production.episode(t.episode.id).lines,
      t.app.production.agentEpisode(t.episode.id).lines,
    ])
      expect(lines.map(l => [l.id, l.model, l.directionMode])).toEqual([
        ['1', 'drama-3', 'inline'],
        ['2', 's2.1-pro', 'inline'],
      ]);
    const caps = (await t.app.providerTasks.capabilities('fish')) as any;
    expect(caps.directions).toEqual([
      {model: 's2.1-pro', ...directionSupport('fish', 's2.1-pro', liveSchema(false))},
      {model: 'drama-3', ...directionSupport('fish', 'drama-3', liveSchema(false))},
    ]);
  } finally {
    t.close();
  }
}, 30000);
