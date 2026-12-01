/**
 * R3a take reuse: a Fish line whose arguments are identical to an earlier succeeded take of the same show
 * reuses that take's audio (0 credits, `reusedFrom`) instead of calling Fish. prepare_episode's estimate
 * shows the reused lines and the reduced reservation. Failed and uncertain jobs are never reused, an adopted
 * take is preferred, other shows are never searched, and reuseTakes: false opts out. Fish is a fixture.
 */
import {test, expect} from 'bun:test';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {fishCreditEstimate} from '../studio/script';

const schema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {
    text: {type: 'string'},
    voice_id: {type: 'string'},
    model: {type: 'string', enum: ['s2.1-pro', 'drama-3']},
    dry_run: {type: 'boolean'},
  },
  additionalProperties: false,
};
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-take-reuse-')),
    submitted: string[] = [],
    tools = [{name: 'text_to_speech', inputSchema: schema}];
  const fish = {
    tools: async () => tools,
    knownTools: () => tools,
    call: async (name: string, args: Record<string, any>) => {
      if (name !== 'text_to_speech') throw new Error('Unexpected Fish tool ' + name);
      const bytes = Buffer.byteLength(args.text);
      if (args.dry_run) return {content: [], structuredContent: {credits: bytes}};
      submitted.push(args.text);
      if (args.text.includes('Refuse')) return {isError: true, content: [{type: 'text', text: 'Refused.'}]};
      if (args.text.includes('Lost')) throw new Error('socket hang up');
      return {content: [], structuredContent: {audio_url: 'https://audio.test/take.wav', credits: bytes}};
    },
  };
  const app = createService({dir, token: 'reuse-owner', fish: fish as any, providerKeys: {}, recognizer: null});
  app.worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  app.worker.download = async () => new Response('fixture audio');
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'reuse'})) as any;
  const drain = async () => {
    for (let i = 0; i < 50; i++) {
      const pending = app.store.db
        .query("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','submitting','waiting','downloading')")
        .get() as {n: number};
      if (!pending.n) return;
      await app.worker.tick();
    }
  };
  const show = async (name: string, model?: string) =>
    (
      await call('save_show', {
        name,
        cast: [{name: 'Narrator', voiceId: 'v-narrator', personality: '', ...(model ? {model} : {})}],
        renderWrapper: {wrap: 'slow', exemptTerms: []},
      })
    ).structuredContent.id as string;
  const prepare = async (showId: string, requestKey: string, script: string, extra: Record<string, unknown> = {}) => {
    const r = await call('prepare_episode', {requestKey, showId, title: requestKey, script, pause: 0.75, ...extra});
    expect(r.isError).toBeUndefined();
    return r.structuredContent;
  };
  return {
    app,
    dir,
    submitted,
    call,
    drain,
    show,
    prepare,
    close: () => {
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
const SCRIPT = 'Narrator: The mind remembers.\nNarrator: Jace keeps watch.\nNarrator: Ravnica sleeps.';
const estimate = (sent: string) => fishCreditEstimate(Buffer.byteLength(sent));

test('re-preparing an episode reuses identical takes: 0 credits, reusedFrom, and a reduced estimate', async () => {
  const t = setup();
  try {
    const showId = await t.show('Jace');
    const first = await t.prepare(showId, 'jace-2', SCRIPT);
    expect(first.reuse).toEqual({lines: 0, savedCredits: 0});
    await t.call('generate_episode', {episodeId: first.id, revision: 1});
    await t.drain();
    const done = (await t.call('get_episode', {episodeId: first.id})).structuredContent;
    expect(done.status).toBe('ready_for_review');
    expect(done.lines.map((l: any) => l.reusedFrom)).toEqual([null, null, null]);
    expect(t.submitted).toHaveLength(3);
    const charged = done.charged;
    expect(charged).toBeGreaterThan(0);

    // Re-prepare with another duck default and one changed line: only that line will be billed.
    const changed = SCRIPT.replace('Jace keeps watch.', 'Jace keeps watch alone.'),
      again = await t.prepare(showId, 'jace-2-headroom', changed, {duck: {hold: 2, attack: 0.3, release: 1}});
    expect(again.issues).toEqual([]);
    expect(again.reuse).toEqual({
      lines: 2,
      savedCredits: estimate(again.lines[0].sentText) + estimate(again.lines[2].sentText),
    });
    expect(again.reserved).toBe(estimate(again.lines[1].sentText));
    expect(again.lines.map((l: any) => l.reusable)).toEqual([done.lines[0].jobId, null, done.lines[2].jobId]);
    const used = t.app.store.used();
    const generated = await t.call('generate_episode', {episodeId: again.id, revision: 1});
    expect(generated.isError).toBeUndefined();
    // The reused lines are finished at once: no reservation, no Fish call, their audio retained under their own job.
    const queued = t.app.production.episode(again.id);
    expect([queued.lines[0].status, queued.lines[2].status, queued.lines[1].reusedFrom]).toEqual([
      'succeeded',
      'succeeded',
      null,
    ]);
    expect(t.app.store.used() - used).toBeLessThanOrEqual(estimate(again.lines[1].sentText));
    for (const i of [0, 2]) {
      const job = t.app.store.job(queued.lines[i].jobId);
      expect([job.reserved, job.charged, job.quoted ?? null]).toEqual([0, 0, null]);
      expect(queued.lines[i].reusedFrom).toBe(done.lines[i].jobId);
      expect(existsSync(join(t.dir, `${job.id}.wav`))).toBe(true);
      expect(job.args).toBe(t.app.store.job(done.lines[i].jobId).args);
    }
    await t.drain();
    expect(t.submitted).toEqual([...t.submitted.slice(0, 3), '<slow>Jace keeps watch alone.</slow>']);
    const read = (await t.call('get_episode', {episodeId: again.id})).structuredContent;
    expect(read.status).toBe('ready_for_review');
    expect(read.reuse).toEqual({lines: 2, savedCredits: again.reuse.savedCredits});
    expect(read.lines.map((l: any) => [l.reusedFrom, l.charged])).toEqual([
      [done.lines[0].jobId, 0],
      [null, Buffer.byteLength('<slow>Jace keeps watch alone.</slow>')],
      [done.lines[2].jobId, 0],
    ]);
    expect(read.charged).toBe(Buffer.byteLength('<slow>Jace keeps watch alone.</slow>'));
    // A third preparation reuses the reused takes, still naming the original jobs.
    const third = await t.prepare(showId, 'jace-2-third', SCRIPT);
    expect(third.reuse.lines).toBe(3);
    expect(third.reserved).toBe(0);
    await t.call('generate_episode', {episodeId: third.id, revision: 1});
    expect(t.app.production.episode(third.id).lines.map(l => l.reusedFrom)).toEqual(
      done.lines.map((l: any) => l.jobId),
    );
    expect(t.app.production.episode(third.id).status).toBe('ready_for_review');

    // reuseTakes: false generates every line with Fish, at the full reservation.
    const fresh = await t.prepare(showId, 'jace-2-fresh', SCRIPT);
    await t.call('generate_episode', {episodeId: fresh.id, revision: 1, reuseTakes: false});
    await t.drain();
    expect(t.app.production.episode(fresh.id).lines.map(l => [l.status, l.reusedFrom])).toEqual([
      ['succeeded', null],
      ['succeeded', null],
      ['succeeded', null],
    ]);
    expect(t.submitted).toHaveLength(7);
  } finally {
    t.close();
  }
}, 30000);

test('reuse never takes failed or uncertain jobs, other shows or other models, and prefers the adopted take', async () => {
  const t = setup();
  try {
    const showId = await t.show('Jace');
    // A refused line (failed, refunded) and a lost reply (needs_review, uncertain).
    const refused = await t.prepare(showId, 'refused', 'Narrator: Refuse this.'),
      lost = await t.prepare(showId, 'lost', 'Narrator: Lost reply.');
    for (const ep of [refused, lost]) {
      await t.call('generate_episode', {episodeId: ep.id, revision: 1});
      await t.drain();
    }
    expect(t.app.production.episode(refused.id).lines[0].status).toBe('failed');
    expect(t.app.production.episode(lost.id).lines[0].status).toBe('needs_review');
    const retry = await t.prepare(showId, 'bad-again', 'Narrator: Refuse this.\nNarrator: Lost reply.');
    expect(retry.reuse).toEqual({lines: 0, savedCredits: 0});
    expect(retry.lines.map((l: any) => l.reusable)).toEqual([null, null]);
    // Even if a failed job somehow kept audio, only succeeded jobs qualify.
    const failedJob = t.app.production.episode(refused.id).lines[0].jobId;
    await Bun.write(join(t.dir, `${failedJob}.wav`), 'audio');
    expect((await t.prepare(showId, 'bad-third', 'Narrator: Refuse this.')).reuse.lines).toBe(0);

    const original = await t.prepare(showId, 'orig', 'Narrator: Keep watch.');
    await t.call('generate_episode', {episodeId: original.id, revision: 1});
    await t.drain();
    const adopted = t.app.production.episode(original.id).lines[0].jobId;
    // Another show with the same voice and text, and the same show's text under another model, never match.
    const other = await t.show('Other');
    expect((await t.prepare(other, 'other', 'Narrator: Keep watch.')).reuse.lines).toBe(0);
    const drama = await t.show('Drama', 'drama-3');
    expect((await t.prepare(drama, 'drama', 'Narrator: Keep watch.')).reuse.lines).toBe(0);
    // A newer identical retake that is not adopted loses to the adopted take, until it is adopted.
    await t.app.production.takes.request(original.id, {lineId: '1', requestKey: 'same', text: 'Keep watch.'});
    await t.drain();
    const retake = t.app.production.takes.list(original.id, '1', 0).takes.find(take => !take.adopted)!;
    expect(retake.status).toBe('succeeded');
    expect((await t.prepare(showId, 'pick-1', 'Narrator: Keep watch.')).lines[0].reusable).toBe(adopted);
    t.app.production.takes.adopt(original.id, {
      lineId: '1',
      takeId: retake.id,
      expectedAudioRevision: t.app.production.takes.revision(original.id),
    });
    expect((await t.prepare(showId, 'pick-2', 'Narrator: Keep watch.')).lines[0].reusable).toBe(retake.id);
    // A take whose audio is no longer retained is skipped.
    rmSync(join(t.dir, `${retake.id}.wav`));
    expect((await t.prepare(showId, 'pick-3', 'Narrator: Keep watch.')).lines[0].reusable).toBe(adopted);
  } finally {
    t.close();
  }
}, 30000);
