// The Fish speech model is an explicit, validated cast field that reaches Fish's text_to_speech arguments.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Client, InMemoryTransport, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {Server} from '@modelcontextprotocol/server';
import {createService} from './server';
import {Store} from './store';
import {Fish} from './fish';
import {Credentials} from './credentials';
import {normalizeCastModel, speechArguments} from '../studio/script';

/** Fish's live text_to_speech shape: a model enum with s2.1-pro as the default. */
const liveSchema = (models: string[]) => ({
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {
    text: {type: 'string'},
    voice_id: {type: 'string'},
    model: {type: 'string', enum: models, default: 's2.1-pro'},
  },
  additionalProperties: false,
});

/** A real `Fish` client over an in-memory MCP fixture that records every text_to_speech argument object. */
function recordingFish(dir: string, store: Store, models = ['s2.1-pro', 'drama-3']) {
  const received: Record<string, unknown>[] = [];
  const transport = () => {
    const [client, server] = InMemoryTransport.createLinkedPair();
    const mcp = new Server({name: 'fixture-fish', version: '1.0.0'}, {capabilities: {tools: {}}});
    mcp.setRequestHandler('tools/list', async () => ({
      tools: [{name: 'text_to_speech', inputSchema: liveSchema(models) as any}],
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

async function setup(models?: string[]) {
  const dir = mkdtempSync(`${tmpdir()}/studio-fish-model-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    seed = new Store(dir),
    fixture = recordingFish(dir, seed, models),
    app = createService({dir, token: 'fish-model-test', fish: fixture.fish});
  app.worker.download = async () => new Response(audio);
  return {
    app,
    received: fixture.received,
    fish: fixture.fish,
    close: () => {
      app.store.db.close();
      seed.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('drama-3 is sent to Fish for episode lines, retakes and per-take overrides, pinned per episode', async () => {
  const t = await setup();
  try {
    const show = t.app.production.saveShow({
      name: 'MTG Lore',
      cast: [
        {name: 'Narrator', voiceId: 'narrator-voice', personality: '', language: 'en', model: 'drama-3'},
        {name: 'Guest', voiceId: 'guest-voice', personality: ''},
      ],
    });
    expect(show.cast[0].model).toBe('drama-3');
    const episode = t.app.production.prepare({
      requestKey: 'drama',
      showId: show.id,
      title: 'Jace 2',
      script: 'Narrator: [quietly, almost to himself] <whisper>The mind</whisper> remembers.\nGuest: Standard voice.',
      pause: 0.3,
    });
    expect(episode.show.cast[0].model).toBe('drama-3');
    // A later cast change does not move the pinned episode off drama-3.
    t.app.production.saveShow({
      id: show.id,
      expectedRevision: 1,
      name: show.name,
      cast: [
        {name: 'Narrator', voiceId: 'narrator-voice', personality: '', model: 's2.1-pro'},
        {name: 'Guest', voiceId: 'guest-voice', personality: ''},
      ],
    });
    expect(t.app.production.episode(episode.id).show.cast[0].model).toBe('drama-3');

    await t.app.production.generate(episode.id, 1);
    await t.app.worker.tick();
    await t.app.worker.tick();
    expect(t.received).toEqual([
      {
        text: '[quietly, almost to himself] <whisper>The mind</whisper> remembers.',
        voice_id: 'narrator-voice',
        model: 'drama-3',
      },
      {text: 'Standard voice.', voice_id: 'guest-voice', model: 's2.1-pro'},
    ]);
    expect(t.app.production.episode(episode.id).status).toBe('ready_for_review');

    await t.app.production.takes.request(episode.id, {
      lineId: '1',
      requestKey: 'retake-1',
      text: 'The mind remembers.',
      direction: '[slowly]',
    });
    await t.app.production.takes.request(episode.id, {
      lineId: '2',
      requestKey: 'retake-2',
      text: 'Now acting.',
      options: {model: 'drama-3'},
    });
    await t.app.worker.tick();
    await t.app.worker.tick();
    expect(t.received.slice(2)).toEqual([
      {text: '[slowly]\nThe mind remembers.', voice_id: 'narrator-voice', model: 'drama-3'},
      {text: 'Now acting.', voice_id: 'guest-voice', model: 'drama-3'},
    ]);
    await expect(
      t.app.production.takes.request(episode.id, {
        lineId: '1',
        requestKey: 'retake-bad',
        text: 'Nope.',
        options: {model: 'drama-9'},
      }),
    ).rejects.toThrow('Choose one of: s2.1-pro, drama-3');
  } finally {
    t.close();
  }
}, 30000);

test('save_show validates model against the live Fish enum, falls back offline and normalizes options.model', async () => {
  const t = await setup(['s2.1-pro', 'drama-3', 'drama-4']);
  try {
    const member = {name: 'Narrator', voiceId: 'v', personality: ''};
    // Offline (no discovery yet): the known enum applies.
    expect(() => t.app.production.saveShow({name: 'A', cast: [{...member, model: 'drama-4'}]})).toThrow(
      'Unknown Fish model "drama-4". Choose one of: s2.1-pro, drama-3.',
    );
    await t.fish.tools();
    // The live enum now allows drama-4; anything else is refused with the live list.
    expect(t.app.production.saveShow({name: 'B', cast: [{...member, model: 'drama-4'}]}).cast[0].model).toBe('drama-4');
    expect(() => t.app.production.saveShow({name: 'C', cast: [{...member, model: 'drama3'}]})).toThrow(
      'Choose one of: s2.1-pro, drama-3, drama-4',
    );
    // The live list stays in force after the cache is invalidated (Fish offline).
    t.fish.invalidateTools();
    expect(() => t.app.production.saveShow({name: 'D', cast: [{...member, model: 'x'}]})).toThrow('drama-4');

    // Deprecated alias: options.model becomes model, so the stored cast is the same either way.
    const legacy = t.app.production.saveShow({
      name: 'Legacy',
      cast: [{...member, language: 'en', options: {model: 'drama-3'}}],
    });
    expect(legacy.cast[0]).toEqual({...member, language: 'en', model: 'drama-3', options: {}});
    const same = t.app.production.saveShow({
      id: legacy.id,
      expectedRevision: 1,
      name: 'Legacy',
      cast: [{...member, language: 'en', model: 'drama-3', options: {}}],
    });
    expect(same.revision).toBe(1);
    expect(() =>
      t.app.production.saveShow({name: 'E', cast: [{...member, model: 's2.1-pro', options: {model: 'drama-3'}}]}),
    ).toThrow('conflicts with the deprecated options.model');
    expect(() =>
      t.app.production.saveShow({name: 'F', cast: [{...member, provider: 'openai', model: 'drama-3'}]}),
    ).toThrow('Fish cast members only');
    expect(() => t.app.production.saveShow({name: 'G', cast: [{...member, options: {model: 'drama-9'}}]})).toThrow(
      'Unknown Fish model "drama-9"',
    );
  } finally {
    t.close();
  }
});

test('save_show over MCP accepts model and refuses unknown values with the allowed list', async () => {
  const t = await setup();
  const server = Bun.serve({port: 0, fetch: t.app.fetch}),
    client = new Client({name: 'fish-model-test', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer fish-model-test'}},
      }),
    );
    const cast = [{name: 'Narrator', voiceId: 'v', personality: '', provider: 'fish', model: 'drama-3'}];
    const saved = (await client.callTool({name: 'save_show', arguments: {name: 'MTG Lore', cast}})) as any;
    expect(saved.isError).toBeFalsy();
    expect(saved.structuredContent.cast[0].model).toBe('drama-3');
    const listed = (await client.callTool({name: 'list_shows', arguments: {}})) as any;
    expect(listed.structuredContent.items[0].cast[0].model).toBe('drama-3');
    const refused = (await client.callTool({
      name: 'save_show',
      arguments: {name: 'Bad', cast: [{...cast[0], model: 'drama-9'}]},
    })) as any;
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain('Choose one of: s2.1-pro, drama-3');
  } finally {
    await client.close();
    server.stop(true);
    t.close();
  }
});

test('speechArguments sends the model only through a live model selector and reads legacy options.model', () => {
  const member = {name: 'N', voiceId: 'v', personality: ''};
  const schema = liveSchema(['s2.1-pro', 'drama-3']);
  expect(speechArguments('Hi.', {...member, model: 'drama-3'}, schema)).toEqual({
    text: 'Hi.',
    voice_id: 'v',
    model: 'drama-3',
  });
  // A stored pre-field cast (options.model) still sends the model.
  expect(speechArguments('Hi.', {...member, options: {model: 'drama-3'}}, schema).model).toBe('drama-3');
  expect(speechArguments('Hi.', member, schema).model).toBe('s2.1-pro');
  expect(() =>
    speechArguments(
      'Hi.',
      {...member, model: 'drama-3'},
      {properties: {text: {type: 'string'}, voice_id: {type: 'string'}}},
    ),
  ).toThrow('exposes no model selector');
  expect(normalizeCastModel({...member, provider: 'openai', options: {model: 'x'}}).options).toEqual({model: 'x'});
});
