// R4 gap 11: get_episode (and the owner's episode read) answer promptly while loudness measurements and line
// checks are slow. The slow processes are mocks that hang until released; Fish is an in-memory fixture.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {InMemoryTransport} from '@modelcontextprotocol/client';
import {Server} from '@modelcontextprotocol/server';
import {createService} from './server';
import {Store} from './store';
import {Fish} from './fish';
import {Credentials} from './credentials';
import {measureSlots, READ_MEASURE_WAIT_MS, type LoudnessMeasure} from './loudness';
import type {Recognizer} from './line-checks';
import type {Heard} from './line-compare';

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
/** A recognizer whose every transcription hangs until `release()`. */
class HangingRecognizer implements Recognizer {
  readonly name = 'hanging';
  started = 0;
  private waiters: (() => void)[] = [];
  available() {
    return true;
  }
  async transcribe(): Promise<Heard> {
    this.started++;
    await new Promise<void>(resolve => this.waiters.push(resolve));
    return {text: 'The mind remembers.'};
  }
  release() {
    for (const w of this.waiters.splice(0)) w();
  }
}

test('get_episode and the owner read answer promptly while loudness and line checks hang', async () => {
  const dir = mkdtempSync(`${tmpdir()}/studio-read-responsive-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    seed = new Store(dir),
    recognizer = new HangingRecognizer(),
    app = createService({
      dir,
      token: 'responsive-owner',
      fish: fixtureFish(dir, seed),
      recognizer,
      providerKeys: {},
    });
  app.worker.download = async () => new Response(audio);
  const busyBefore = measureSlots.busy;
  // Every loudness measurement hangs (an ffmpeg stuck behind whisper on a busy CPU) until released.
  const held: (() => void)[] = [];
  let measured = 0;
  app.production.loudness.measure = () =>
    new Promise<LoudnessMeasure>(resolve => {
      measured++;
      held.push(() => resolve({integrated: -20, truePeak: -3, lra: 2}));
    });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'responsive'})) as any;
  const timed = async <T>(work: () => Promise<T>) => {
    const started = performance.now(),
      value = await work();
    return {value, ms: performance.now() - started};
  };
  try {
    const show = app.production.saveShow({
      name: 'Responsive',
      cast: [{name: 'Narrator', voiceId: 'v', personality: ''}],
      checkLines: true,
    });
    const script = Array.from({length: 6}, (_, i) => `Narrator: Line ${i + 1}, the mind remembers.`).join('\n');
    const ep = app.production.prepare({requestKey: 'responsive', showId: show.id, title: 'Hang', script});
    await app.production.generate(ep.id, 1);
    // Three lines finish while generating: each queues a (hanging) line check and a (hanging) measurement.
    for (let i = 0; i < 3; i++) await app.worker.tick();
    expect(recognizer.started).toBeGreaterThanOrEqual(1);
    // Only two measurements run at once service-wide; the third waits for a slot.
    expect(measured).toBe(2);
    expect(measureSlots.busy - busyBefore).toBe(3);

    const generating = await timed(() => call('get_episode', {episodeId: ep.id}));
    expect(generating.value.isError).toBeUndefined();
    expect(generating.value.structuredContent.status).toBe('generating');
    expect(generating.value.structuredContent.loudnessPending).toBe(3);
    expect(generating.ms).toBeLessThan(READ_MEASURE_WAIT_MS + 1000);

    // The rest finish; the episode is ready but nothing is measured yet: still prompt, levels pending.
    for (let i = 0; i < 3; i++) await app.worker.tick();
    const ready = await timed(() => call('get_episode', {episodeId: ep.id}));
    expect(ready.value.structuredContent.status).toBe('ready_for_review');
    expect(ready.value.structuredContent.loudnessPending).toBe(6);
    expect(ready.value.structuredContent.speechLoudness).toBeNull();
    expect(ready.ms).toBeLessThan(READ_MEASURE_WAIT_MS + 1000);
    const owner = await timed(() =>
      app.fetch(
        new Request(`http://127.0.0.1:4318/v1/episodes/${ep.id}`, {
          headers: {Authorization: 'Bearer responsive-owner'},
        }),
      ),
    );
    expect(owner.value.status).toBe(200);
    expect(owner.ms).toBeLessThan(READ_MEASURE_WAIT_MS + 1000);
    // Line checks report their state without waiting either.
    const checks = await timed(() => call('check_episode_lines', {episodeId: ep.id}));
    expect(checks.value.structuredContent.pending).toBeGreaterThan(0);
    expect(checks.ms).toBeLessThan(1000);

    // Once the measurements finish, the next read has the speech average and nothing pending.
    while (held.length || measured < 6) {
      for (const release of held.splice(0)) release();
      await Bun.sleep(5);
    }
    const settled = (await call('get_episode', {episodeId: ep.id})).structuredContent;
    expect(settled.loudnessPending).toBe(0);
    expect(settled.speechLoudness).toBe(-20);
    expect(measured).toBe(6);
  } finally {
    for (const release of held.splice(0)) release();
    recognizer.release();
    await Bun.sleep(10);
    recognizer.release();
    await app.lineChecks.stop();
    app.store.db.close();
    seed.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
