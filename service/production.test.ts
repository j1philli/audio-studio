import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {Store} from './store';
import {Production} from './production';
import {parseScript, planScript, speechArguments} from '../studio/script';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const cast = [
  {name: 'Maya', voiceId: 'voice-maya', personality: 'Warm and curious'},
  {name: 'Eli', voiceId: 'voice-eli', personality: 'Dry wit, measured pace'},
];
const schema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  additionalProperties: false,
};
const fakeFish = {
  tools: async () => [{name: 'text_to_speech', inputSchema: schema}],
  call: async () => ({structuredContent: {audio_url: 'https://audio.test/take.wav'}}),
} as any;
function setup() {
  const dir = mkdtempSync(`${tmpdir()}/production-`),
    store = new Store(dir);
  return {
    dir,
    store,
    production: new Production(store, fakeFish),
    close: () => {
      store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('script parsing preserves speaker turns, delivery tags and continuation paragraphs', () => {
  const p = parseScript('Maya: [excited] A new story.\nWith another sentence.\n\nEli: Hello: welcome back.');
  expect(p.speakers).toEqual(['Maya', 'Eli']);
  expect(p.lines[0].text).toBe('[excited] A new story.\nWith another sentence.');
  expect(p.lines[1].text).toBe('Hello: welcome back.');
  expect(p.issues).toEqual([]);
  expect(planScript('Guest: Hello.', cast).issues).toContain('Assign Guest to the show cast.');
  expect(planScript('Maya: Hello.', [{...cast[0], voiceId: ''}]).issues).toContain('Choose a Fish voice ID for Maya.');
  expect(speechArguments('Hello.', cast[0], schema)).toEqual({text: 'Hello.', voice_id: 'voice-maya'});
  expect(() => speechArguments('Hello.', cast[0], {properties: {text: {type: 'string'}}})).toThrow('live Fish schema');
});

test('saved casts use optimistic revisions and episode snapshots survive later changes', () => {
  const t = setup();
  try {
    const show = t.production.saveShow({name: 'Our show', cast});
    const ep = t.production.prepare({
      requestKey: 'draft-1',
      showId: show.id,
      title: 'Episode 1',
      script: 'Maya: Hello.',
      pause: 0.35,
    });
    const changed = t.production.saveShow({
      id: show.id,
      name: show.name,
      expectedRevision: 1,
      cast: [{...cast[0], voiceId: 'new-voice'}, cast[1]],
    });
    expect(changed.revision).toBe(2);
    expect(t.production.episode(ep.id).show.cast[0].voiceId).toBe('voice-maya');
    expect(() => t.production.saveShow({id: show.id, expectedRevision: 1, name: 'Stale edit', cast})).toThrow(
      'conflict',
    );
  } finally {
    t.close();
  }
});

test('a lost native prepare reply can be retried without duplicate shows or episodes', () => {
  const t = setup();
  try {
    const body = {
      requestKey: 'native-draft',
      show: {name: 'Show', cast},
      title: 'Episode',
      script: 'Maya: Hello.\nEli: Welcome.',
      pause: 0.25,
    };
    const first = t.production.submitDraft(body),
      second = t.production.submitDraft(body);
    expect(second.id).toBe(first.id);
    expect(t.production.shows()).toHaveLength(1);
    expect(t.production.list()).toHaveLength(1);
    expect(() => t.production.submitDraft({...body, script: 'Maya: Changed words.'})).toThrow('different content');
  } finally {
    t.close();
  }
});

test('episode queue is atomic under the total cap and repeated queue requests reuse all jobs', async () => {
  const t = setup();
  try {
    const show = t.production.saveShow({name: 'Show', cast});
    const ep = t.production.prepare({
      requestKey: 'first',
      showId: show.id,
      title: 'First',
      script: 'Maya: Hello.\nEli: Welcome.',
      pause: 0,
    });
    await t.production.generate(ep.id, 1);
    const jobs = t.store.list();
    await t.production.generate(ep.id, 1);
    expect(t.store.list()).toHaveLength(2);
    expect(t.store.list()).toEqual(jobs);
    expect(JSON.parse(t.store.job((jobs[0] as any).id).args).voice_id).toBeDefined();
    const large = t.production.prepare({
      requestKey: 'large',
      showId: show.id,
      title: 'Large',
      script: 'Maya: ' + 'x'.repeat(9990),
      pause: 0,
    });
    await expect(t.production.generate(large.id, 1)).rejects.toThrow('10,000-credit limit');
    expect(t.store.list()).toHaveLength(2);
  } finally {
    t.close();
  }
});

test('listener notes are explicitly published, upserted idempotently, and keep local revision context', () => {
  const t = setup();
  try {
    const show = t.production.saveShow({name: 'Show', cast});
    const ep = t.production.prepare({
      requestKey: 'notes',
      showId: show.id,
      title: 'Review',
      script: 'Maya: Hello.',
      pause: 0,
    });
    expect(t.production.episode(ep.id).feedback).toEqual([]);
    const notes = [{id: '1', at: 1, end: 2, kind: 'fix', comment: 'More space here.'}];
    t.production.feedback(ep.id, {notes, revision: 4});
    t.production.feedback(ep.id, {notes, revision: 4});
    expect(t.production.episode(ep.id).feedback).toHaveLength(1);
    expect(t.production.episode(ep.id).feedback[0].status).toBe('marked_for_review');
    expect(t.production.episode(ep.id).feedback[0].localRevision).toBe(4);
  } finally {
    t.close();
  }
});

test('an external MCP agent prepares and generates independent line recordings while apps are closed', async () => {
  const dir = mkdtempSync(`${tmpdir()}/production-mcp-`),
    fixture = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  let paid = 0;
  const fish = {
    ...fakeFish,
    call: async () => {
      paid++;
      return {structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  } as any;
  const app = createService({dir, token: 'production-test', fish});
  app.worker.download = async () => new Response(fixture);
  const server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'episode-agent-test', version: '1'});
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer production-test'}},
      }),
    );
    const call = async (name: string, args: any) => {
      const result = await client.callTool({name, arguments: args});
      return JSON.parse((result.content as any)[0].text);
    };
    const show = await call('save_show', {name: 'Agent show', cast});
    const ep = await call('prepare_episode', {
      requestKey: 'agent-started',
      showId: show.id,
      title: 'A complete short episode',
      script: 'Maya: Welcome.\nEli: Glad to be here.',
      pause: 0.35,
    });
    expect(ep.status).toBe('draft');
    expect(paid).toBe(0);
    await call('generate_episode', {episodeId: ep.id, revision: 1});
    await app.worker.tick();
    await app.worker.tick();
    await app.worker.tick();
    const ready = await call('get_episode', {episodeId: ep.id});
    expect(ready.status).toBe('ready_for_review');
    expect(paid).toBe(2);
    expect(ready.lines.map((l: any) => l.speaker)).toEqual(['Maya', 'Eli']);
    expect(ready.lines.every((l: any) => l.duration > 20)).toBe(true);
    expect(ready.lines[0].jobId).not.toBe(ready.lines[1].jobId);
  } finally {
    await client.close();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);

test('all live arguments are validated before any line is reserved and failed submissions hold siblings', async () => {
  const t = setup();
  try {
    const show = t.production.saveShow({name: 'Show', cast});
    const ep = t.production.prepare({
      requestKey: 'bad-schema',
      showId: show.id,
      title: 'Check all lines',
      script: 'Maya: Short.\nEli: This line is too long.',
      pause: 0,
    });
    t.production.fish = {
      tools: async () => [
        {
          name: 'text_to_speech',
          inputSchema: {...schema, properties: {...schema.properties, text: {type: 'string', maxLength: 8}}},
        },
      ],
    } as any;
    await expect(t.production.generate(ep.id, 1)).rejects.toThrow('Fish rejected');
    expect(t.store.used()).toBe(0);
    t.production.fish = fakeFish;
    await t.production.generate(ep.id, 1);
    const {Worker} = await import('./worker');
    let calls = 0;
    const worker = new Worker(t.store, {
      call: async () => {
        calls++;
        throw new Error('Unknown provider outcome');
      },
    } as any);
    await worker.tick();
    await worker.tick();
    const stopped = t.production.episode(ep.id);
    expect(calls).toBe(1);
    expect(stopped.status).toBe('needs_review');
    expect(stopped.lines.some(l => l.status === 'held')).toBe(true);
  } finally {
    t.close();
  }
});

test("generation compiles each live Fish schema once and reports the current call's validation errors", async () => {
  const {default: Ajv} = await import('ajv');
  const {FISH_CREDIT_CAP} = await import('./limits');
  const live = {
    ...schema,
    $comment: 'production-' + crypto.randomUUID(),
    properties: {...schema.properties, voice_id: {type: 'string', pattern: '^voice-'}},
  };
  const fish = {...fakeFish, tools: async () => [{name: 'text_to_speech', inputSchema: live}]};
  const dir = mkdtempSync(`${tmpdir()}/production-ajv-`),
    store = new Store(dir),
    production = new Production(store, fish);
  const compile = Ajv.prototype.compile;
  let compiled = 0;
  Ajv.prototype.compile = function (this: any, ...args: any[]) {
    compiled++;
    return (compile as any).apply(this, args);
  } as any;
  try {
    const show = production.saveShow({name: 'Show', cast}),
      bad = production.saveShow({name: 'Bad', cast: [{...cast[0], voiceId: 'other-maya'}]});
    const first = production.prepare({requestKey: 'a', showId: show.id, title: 'A', script: 'Maya: Hello.', pause: 0});
    const second = production.prepare({requestKey: 'b', showId: show.id, title: 'B', script: 'Eli: Hi.', pause: 0});
    const rejected = production.prepare({
      requestKey: 'c',
      showId: bad.id,
      title: 'C',
      script: 'Maya: Hello.',
      pause: 0,
    });
    expect((await production.generate(first.id, 1)).status).toBe('generating');
    await expect(production.generate(rejected.id, 1)).rejects.toThrow('must match pattern');
    const queued = await production.generate(second.id, 1);
    expect(queued.status).toBe('generating');
    expect(compiled).toBe(1);
    expect(queued.remaining).toBe(FISH_CREDIT_CAP - store.used());
  } finally {
    Ajv.prototype.compile = compile;
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
