/** Round 4 credits (docs/podbot-feedback-2026-11-19/round4/r4c-credits.md). Fish fixtures only: nothing leaves the process. */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import type {CallToolResult} from '@modelcontextprotocol/client';
import {Store} from './store';
import {Production} from './production';
import {Worker} from './worker';
import {createService} from './server';
import {creditsPerByte, quoteEpisode} from './credit-plan';

const cast = [{name: 'Maya', voiceId: 'voice-maya', personality: 'Warm.'}];
const ttsSchema = (dryRun = true) => ({
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {
    text: {type: 'string'},
    voice_id: {type: 'string'},
    ...(dryRun ? {dry_run: {type: 'boolean', description: 'Return a free credit quote instead of audio.'}} : {}),
  },
  additionalProperties: false,
});
const ok = (structuredContent: Record<string, unknown>): CallToolResult => ({content: [], structuredContent});

/** A fixture Fish: a dry run quotes `quote(args)` (default: 1 credit per byte); a real call returns audio. */
function fixtureFish(options: {dryRun?: boolean; quote?: (args: Record<string, any>) => number} = {}) {
  const calls: Record<string, any>[] = [];
  const tools = [{name: 'text_to_speech', inputSchema: ttsSchema(options.dryRun ?? true)}];
  return {
    calls,
    dryRuns: () => calls.filter(c => c.dry_run).length,
    fish: {
      knownTools: () => tools,
      tools: async () => tools,
      call: async (name: string, args: Record<string, any>) => {
        if (name !== 'text_to_speech') throw new Error('Unexpected Fish tool ' + name);
        calls.push(args);
        if (args.dry_run) return ok({credits: (options.quote ?? (a => Buffer.byteLength(a.text)))(args)});
        return ok({audio_url: 'https://audio.test/take.wav'});
      },
    } as any,
  };
}

function setup(fixture = fixtureFish(), limit?: number) {
  const dir = mkdtempSync(`${tmpdir()}/credit-plan-`),
    store = new Store(dir);
  if (limit !== undefined) store.setFishLimit(limit);
  const production = new Production(store, fixture.fish),
    worker = new Worker(store, fixture.fish, async () => new Response('fixture audio'), Date.now, false);
  worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  const show = production.saveShow({name: 'Credits', cast});
  const prepare = (script: string, key = 'ep') =>
    production.prepare({requestKey: key, showId: show.id, title: 'T', script, pause: 0});
  const drain = async () => {
    for (let i = 0; i < 50 && production.store.db.query("SELECT 1 FROM jobs WHERE status='queued'").get(); i++)
      await worker.tick();
  };
  return {
    fixture,
    store,
    production,
    worker,
    show,
    prepare,
    drain,
    close: () => {
      store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
const script = (lines: string[]) => lines.map(l => 'Maya: ' + l).join('\n');
const sentences = ['Hello there.', 'The spark flickered.', 'Not yet, she said.', 'Goodbye for now.'];
const bytes = (texts: string[]) => texts.reduce((s, t) => s + Buffer.byteLength(t), 0);

test('estimate (expected charge) is reported separately from the cap-safe reserved amount', async () => {
  const t = setup();
  try {
    const draft = t.prepare(script(sentences));
    // No settled history: Fish's published 1 credit per byte; reserved keeps the +16 per line margin.
    expect(draft.estimate).toBe(bytes(sentences));
    expect(draft.reserved).toBe(bytes(sentences) + 16 * sentences.length);
    expect(draft.estimateBasis).toEqual({creditsPerByte: 1, source: 'default', settledJobs: 0, quotedLines: 0});
    // Settled history calibrates the expected rate (here Fish charged 10% over bytes).
    const long = 'A long settled line about the planeswalker spark. '.repeat(10);
    for (let i = 0; i < 6; i++) {
      const job = t.store.enqueue({text: long + i, voice_id: 'voice-maya'}, 'history-' + i);
      t.store.update(job.id, 'succeeded', {result: {project: {duration: 1}}});
      t.store.settleFish(job.id, Math.round(Buffer.byteLength(long + i) * 1.1));
    }
    const basis = creditsPerByte(t.store);
    expect(basis.source).toBe('history');
    expect(basis.creditsPerByte).toBeCloseTo(1.1, 2);
    const again = t.production.episode(draft.id);
    expect(again.estimate).toBe(
      sentences.reduce((s, l) => s + Math.ceil(Buffer.byteLength(l) * basis.creditsPerByte), 0),
    );
    expect(again.reserved).toBe(bytes(sentences) + 16 * sentences.length);
  } finally {
    t.close();
  }
});

test('quote_episode totals Fish’s free dry-run quotes, caches them, and reports fit, per-line and reuse savings', async () => {
  const t = setup(fixtureFish(), 10000);
  try {
    const draft = t.prepare(script(sentences));
    const quote = await quoteEpisode(t.production, draft.id);
    expect(t.fixture.dryRuns()).toBe(sentences.length);
    // Every call was a dry run with exactly the arguments generation sends.
    expect(t.fixture.calls.every(c => c.dry_run === true && c.voice_id === 'voice-maya')).toBe(true);
    expect(quote).toMatchObject({
      quoted: true,
      total: bytes(sentences),
      reserved: bytes(sentences),
      quotedLines: 4,
      alreadyGenerated: 0,
      reuse: {lines: 0, savedCredits: 0},
      creditLimit: 10000,
      available: 10000,
      fits: true,
      shortBy: 0,
      fitsThrough: '4',
    });
    expect(quote.lines.map(l => [l.id, l.credits, l.source])).toEqual(
      sentences.map((s, i) => [String(i + 1), Buffer.byteLength(s), 'dry_run']),
    );
    // A second quote reuses the cache: no more Fish calls.
    const cached = await quoteEpisode(t.production, draft.id);
    expect(t.fixture.dryRuns()).toBe(4);
    expect(cached.lines.every(l => l.source === 'cached')).toBe(true);
    expect(cached.total).toBe(quote.total);
    // get_episode now reserves the quotes (no +16 margin) and expects them.
    const view = t.production.episode(draft.id);
    expect(view.reserved).toBe(bytes(sentences));
    expect(view.estimate).toBe(bytes(sentences));
    expect(view.estimateBasis.quotedLines).toBe(4);
    // refresh asks Fish again; a line range quotes only those lines.
    const part = await quoteEpisode(t.production, draft.id, {lines: {from: 2, to: 3}, refresh: true});
    expect(part.lines.map(l => l.id)).toEqual(['2', '3']);
    expect(t.fixture.dryRuns()).toBe(6);
    // After generating, an identical new draft reuses those takes: no quote, 0 credits, savings reported.
    await t.production.generate(draft.id, 1);
    await t.drain();
    expect(t.production.episode(draft.id).status).toBe('ready_for_review');
    const twin = t.prepare(script([...sentences, 'One new line.']), 'twin'),
      before = t.fixture.dryRuns(),
      reuse = await quoteEpisode(t.production, twin.id);
    expect(t.fixture.dryRuns()).toBe(before + 1);
    expect(reuse.reuse).toEqual({lines: 4, savedCredits: bytes(sentences)});
    expect(reuse.total).toBe(Buffer.byteLength('One new line.'));
    expect(reuse.lines.filter(l => l.source === 'reused')).toHaveLength(4);
  } finally {
    t.close();
  }
});

test('quote_episode says when it does not fit, and how far the credits reach', async () => {
  const t = setup(fixtureFish(), 30);
  try {
    const draft = t.prepare(script(sentences));
    const quote = await quoteEpisode(t.production, draft.id);
    expect(quote.fits).toBe(false);
    expect(quote.available).toBe(30);
    expect(quote.shortBy).toBe(bytes(sentences) - 30);
    // 12 + 20 = 32 > 30: only line 1 fits.
    expect(quote.fitsThrough).toBe('1');
  } finally {
    t.close();
  }
});

test('without dry_run support quote_episode falls back to the expected charge and says so', async () => {
  const t = setup(fixtureFish({dryRun: false}), 10000);
  try {
    const draft = t.prepare(script(sentences));
    const quote = await quoteEpisode(t.production, draft.id);
    expect(t.fixture.calls).toHaveLength(0);
    expect(quote.quoted).toBe(false);
    expect(quote.quoteError).toContain('no free dry-run quotes');
    expect(quote.total).toBe(bytes(sentences));
    expect(quote.reserved).toBe(bytes(sentences) + 16 * 4);
    expect(quote.lines.every(l => l.source === 'estimate')).toBe(true);
  } finally {
    t.close();
  }
});

test('generate_episode refuses up front with insufficient_credits, and a fresh quote can make it fit', async () => {
  // The Jace 3 shape: offline reserve (bytes + 16/line) is over the limit, Fish's quote (≈ bytes) is under it.
  const total = bytes(sentences),
    t = setup(fixtureFish(), total + 10);
  try {
    const draft = t.prepare(script(sentences));
    expect(draft.reserved).toBeGreaterThan(total + 10);
    let refused: any;
    try {
      await t.production.generate(draft.id, 1);
    } catch (error) {
      refused = error;
    }
    expect(refused?.code).toBe('insufficient_credits');
    expect(refused.status).toBe(409);
    expect(refused.details).toMatchObject({needed: total + 64, available: total + 10, shortBy: 54});
    expect(refused.message).toContain('Nothing was queued');
    expect(t.production.episode(draft.id).status).toBe('draft');
    expect(t.store.fishUsage().reserved).toBe(0);
    // Quote, then generate: each line reserves its quote instead of the estimate.
    await quoteEpisode(t.production, draft.id);
    const generating = await t.production.generate(draft.id, 1);
    expect(generating.status).toBe('generating');
    expect(t.store.fishUsage().reserved).toBe(total);
    expect(t.store.job(generating.lines[0].jobId)).toMatchObject({reserved: 12, quoted: 12});
    await t.drain();
    expect(t.production.episode(draft.id)).toMatchObject({status: 'ready_for_review', estimate: total});
    expect(t.store.fishUsage()).toEqual({used: total, reserved: 0, charged: total});
  } finally {
    t.close();
  }
});

test('partial generation: lines {from, to} and maxCredits queue part of an episode; render refuses until complete', async () => {
  const t = setup(fixtureFish(), 10000);
  try {
    const draft = t.prepare(script(sentences));
    const first = await t.production.generate(draft.id, 1, {lines: {from: 1, to: 2}});
    expect(first.lines.map(l => l.status)).toEqual(['queued', 'queued', 'draft', 'draft']);
    expect(first.ungenerated).toEqual({
      lines: ['3', '4'],
      reserved: bytes(sentences.slice(2)) + 32,
      estimate: bytes(sentences.slice(2)),
    });
    await t.drain();
    const partial = t.production.episode(draft.id);
    expect(partial.status).toBe('partial');
    expect(t.production.list()[0].status).toBe('partial');
    const activity = t.store.db
      .query("SELECT data FROM agent_activity WHERE episode=? AND kind='generation_partial'")
      .get(draft.id) as {data: string};
    expect(JSON.parse(activity.data)).toMatchObject({queued: ['1', '2'], notQueued: ['3', '4']});
    // Repeating the same call queues nothing new.
    await t.production.generate(draft.id, 1, {lines: {from: 1, to: 2}});
    expect(t.store.db.query('SELECT COUNT(*) AS n FROM jobs').get()).toEqual({n: 2});
    // maxCredits stops at the first line that does not fit: line 3 reserves 34 (18 bytes + 16), line 4 would pass 36.
    const capped = await t.production.generate(draft.id, 1, {maxCredits: 20 + 16});
    expect(capped.lines.map(l => l.status)).toEqual(['succeeded', 'succeeded', 'queued', 'draft']);
    await t.drain();
    // A maxCredits below the next line refuses with insufficient_credits and queues nothing.
    await expect(t.production.generate(draft.id, 1, {maxCredits: 5})).rejects.toMatchObject({
      code: 'insufficient_credits',
    });
    // A range whose lines are all queued is a no-op; one past the script is refused clearly.
    expect((await t.production.generate(draft.id, 1, {lines: {from: 1, to: 3}})).status).toBe('partial');
    await expect(t.production.generate(draft.id, 1, {lines: {from: 9, to: 12}})).rejects.toMatchObject({
      code: 'no_lines',
    });
    // Without options the rest is generated.
    await t.production.generate(draft.id, 1);
    await t.drain();
    expect(t.production.episode(draft.id)).toMatchObject({status: 'ready_for_review', ungenerated: null});
  } finally {
    t.close();
  }
});

test('a line held for credits is explicit: heldReason, heldForCredits, an activity event; resume continues it', async () => {
  // The quote (2× bytes, an unknown foreign clone) exceeds the 1×+16 reservation and the limit.
  const t = setup(fixtureFish({quote: a => Buffer.byteLength(a.text) * 2}), 40);
  try {
    const draft = t.prepare(script(['Hello there, everyone.']));
    await t.production.generate(draft.id, 1);
    await t.worker.tick();
    const view = t.production.agentEpisode(draft.id);
    expect(view.status).toBe('needs_review');
    expect(view.lines[0]).toMatchObject({status: 'held', heldReason: 'credits'});
    expect(view.heldForCredits).toMatchObject({lines: ['1'], needed: 44 - 38, available: 2});
    expect(view.heldForCredits!.message).toContain('raise the limit');
    const event = t.store.db
      .query("SELECT target,data FROM agent_activity WHERE episode=? AND kind='line_held_for_credits'")
      .get(draft.id) as {target: string; data: string};
    expect(event.target).toBe('1');
    expect(JSON.parse(event.data)).toMatchObject({line: '1', quoted: 44, reserved: 38, needed: 6, available: 2});
    t.store.setFishLimit('unlimited');
    expect(t.production.agentEpisode(draft.id).heldForCredits!.available).toBeNull();
    expect(t.production.agentEpisode(draft.id).heldForCredits!.message).toContain('call resume_episode');
    t.store.setFishLimit(1000);
    expect(t.production.agentEpisode(draft.id).heldForCredits!.message).toContain('call resume_episode');
    t.production.resume(draft.id);
    await t.drain();
    const done = t.production.agentEpisode(draft.id);
    expect(done).toMatchObject({status: 'ready_for_review', heldForCredits: null});
    expect(done.lines[0]).not.toHaveProperty('heldReason');
  } finally {
    t.close();
  }
});

test('prepare_episode updates a draft in place; refused once generation started', async () => {
  const t = setup(fixtureFish(), 10000);
  try {
    const draft = t.prepare(script(sentences));
    const updated = t.production.updateDraft({episodeId: draft.id, expectedRevision: 1, pause: 0.75});
    expect(updated).toMatchObject({id: draft.id, revision: 2, pause: 0.75, script: draft.script, status: 'draft'});
    // Replaying the same update is idempotent; a stale revision with other content conflicts.
    expect(t.production.updateDraft({episodeId: draft.id, expectedRevision: 1, pause: 0.75}).revision).toBe(2);
    expect(() => t.production.updateDraft({episodeId: draft.id, expectedRevision: 1, pause: 0.5})).toThrow(
      'changed since you read it',
    );
    // null clears an optional field; requestKey and showId must match the draft.
    const gapped = t.production.updateDraft({episodeId: draft.id, expectedRevision: 2, adBreakGap: 2});
    expect(gapped.adBreakGap).toBe(2);
    expect(t.production.updateDraft({episodeId: draft.id, expectedRevision: 3, adBreakGap: null}).adBreakGap).toBe(
      undefined,
    );
    expect(() =>
      t.production.updateDraft({episodeId: draft.id, expectedRevision: 4, requestKey: 'other', pause: 1}),
    ).toThrow('own prepare key');
    // The original create key now names updated content: a stale replay is refused clearly.
    expect(() => t.prepare(script(sentences))).toThrow('updated in place');
    await t.production.generate(draft.id, 4);
    let refused: any;
    try {
      t.production.updateDraft({episodeId: draft.id, expectedRevision: 4, pause: 1});
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({code: 'episode_not_draft', status: 409});
  } finally {
    t.close();
  }
});

const owner = 'credit-plan-owner',
  origin = 'http://127.0.0.1:4318';
function service() {
  const fixture = fixtureFish(),
    dir = mkdtempSync(tmpdir() + '/credit-plan-service-'),
    app = createService({
      dir,
      token: owner,
      origin,
      providerKeys: {},
      fish: {
        ...fixture.fish,
        connected: () => true,
        begin: async () => 'https://fish.invalid/authorize',
        finish: async () => {},
        disconnect: () => {},
      } as any,
    });
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const request = async (path: string, body?: unknown, bearer = owner) => {
    const response = await app.fetch(
      new Request(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json'},
        ...(body === undefined ? {} : {body: JSON.stringify(body)}),
      }),
      {requestIP: () => ({address: '10.0.0.9'})} as any,
    );
    return {status: response.status, body: (await response.json()) as any};
  };
  return {
    app,
    fixture,
    request,
    call: (name: string, args: unknown) =>
      app.registry.call(name, args, {owner: true, principal: null, requestId: name}) as Promise<any>,
    async close() {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('the MCP tools: quote_episode, partial generate_episode, prepare_episode update and render refusal', async () => {
  const t = service();
  try {
    const show = t.app.production.saveShow({name: 'Tools', cast});
    const prepared = await t.call('prepare_episode', {
      requestKey: 'k',
      showId: show.id,
      title: 'T',
      script: script(sentences),
    });
    expect(prepared.isError).toBeFalsy();
    const id = prepared.structuredContent.id;
    expect(t.app.registry.access('quote_episode')).toBe('read');
    const quote = await t.call('quote_episode', {episodeId: id});
    expect(quote.isError).toBeFalsy();
    expect(quote.structuredContent).toMatchObject({total: bytes(sentences), fits: true, quoted: true});
    // Update in place through the same tool.
    const updated = await t.call('prepare_episode', {episodeId: id, expectedRevision: 1, pause: 0.75});
    expect(updated.structuredContent).toMatchObject({id, revision: 2, pause: 0.75});
    const missing = await t.call('prepare_episode', {episodeId: id, pause: 1});
    expect(missing.structuredContent.error).toContain('expectedRevision is required');
    const incomplete = await t.call('prepare_episode', {requestKey: 'x', showId: show.id});
    expect(incomplete.structuredContent.error).toContain('title, script are required');
    // The owner HTTP route updates drafts too.
    const http = await t.request(`/v1/episodes/${id}/draft`, {expectedRevision: 2, title: 'Renamed'});
    expect(http.status).toBe(200);
    expect(http.body).toMatchObject({revision: 3, title: 'Renamed'});
    // Partial generation through the tool, then the line statuses through get_episode.
    const partial = await t.call('generate_episode', {episodeId: id, revision: 3, lines: {from: 1, to: 1}});
    expect(partial.isError).toBeFalsy();
    const lineId = t.app.production.episode(id).lines[0].jobId;
    t.app.store.update(lineId, 'succeeded', {result: {project: {duration: 1, peaks: [0]}}});
    const read = await t.call('get_episode', {episodeId: id});
    expect(read.structuredContent).toMatchObject({status: 'partial', ungenerated: {lines: ['2', '3', '4']}});
    const render = await t.call('render_episode_mix', {episodeId: id, format: 'mp3'});
    expect(render.isError).toBe(true);
    expect(render.structuredContent).toMatchObject({code: 'episode_incomplete', missingLines: ['2', '3', '4']});
    expect(render.structuredContent.error).toContain('never rendered with silence');
    const after = await t.call('prepare_episode', {episodeId: id, expectedRevision: 3, pause: 1});
    expect(after.structuredContent.code).toBe('episode_not_draft');
    // Over the limit: refused with needed vs available.
    t.app.store.setFishLimit(20);
    const refused = await t.call('generate_episode', {episodeId: id, revision: 3});
    expect(refused.structuredContent).toMatchObject({code: 'insufficient_credits', available: 20 - 12});
    // No real Fish calls: every call the fixture saw was a dry run.
    expect(t.fixture.calls.every(c => c.dry_run)).toBe(true);
  } finally {
    await t.close();
  }
});

test('get_fish_credits and the owner settings say when the limit last changed and who changed it', async () => {
  const t = service();
  try {
    const credits = async (showId?: string) =>
      (await t.call('get_fish_credits', showId === undefined ? {} : {showId})).structuredContent;
    expect(await credits()).toMatchObject({limitChangedAt: null, limitChangedBy: null});
    // A paired device changes the limit: its name is recorded.
    const code = (await t.request('/v1/pairing/codes', {})).body.code,
      device = (await t.request('/v1/pairing/redeem', {code, deviceName: 'Josh’s Mac'})).body;
    const startedAt = Date.now();
    const saved = await t.request(
      '/v1/providers/settings',
      {expectedRevision: 0, provider: 'fish', key: {action: 'keep'}, cap: 55000},
      device.token,
    );
    expect(saved.status).toBe(200);
    const fish = saved.body.providers.find((p: any) => p.provider === 'fish');
    expect(fish.limitChangedBy).toBe('Josh’s Mac');
    expect(fish.limitChangedAt).toBeGreaterThanOrEqual(startedAt);
    expect(await credits()).toMatchObject({limit: 55000, limitChangedBy: 'Josh’s Mac'});
    // Saving the same value is not a change; the master token is "Owner".
    await t.request('/v1/providers/settings', {
      expectedRevision: 1,
      provider: 'fish',
      key: {action: 'keep'},
      cap: 55000,
    });
    expect((await credits()).limitChangedBy).toBe('Josh’s Mac');
    await t.request('/v1/providers/settings', {
      expectedRevision: 2,
      provider: 'fish',
      key: {action: 'keep'},
      cap: 150000,
    });
    expect(await credits()).toMatchObject({limit: 150000, limitChangedBy: 'Owner'});
    // A show's own limit has its own record.
    const show = t.app.production.saveShow({name: 'Limited', cast});
    expect((await credits(show.id)).show).toMatchObject({limitChangedAt: null, limitChangedBy: null});
    await t.request(`/v1/shows/${show.id}/fish-limit`, {cap: 5000}, device.token);
    expect((await credits(show.id)).show).toMatchObject({limit: 5000, limitChangedBy: 'Josh’s Mac'});
  } finally {
    await t.close();
  }
});

test('limits changed before v10 fall back to the provider settings log', () => {
  const dir = mkdtempSync(`${tmpdir()}/credit-plan-legacy-`),
    store = new Store(dir);
  try {
    const log = (cap: number, created: number) =>
      store.db
        .query(
          "INSERT INTO provider_configuration_events(provider,revision,cap,key_action,created) VALUES ('fish',1,?,'keep',?)",
        )
        .run(cap, created);
    log(10000, 1000); // the default saved again: not a change
    expect(store.fishLimitChange()).toBeNull();
    log(50000, 2000);
    log(50000, 3000);
    expect(store.fishLimitChange()).toEqual({at: 2000, by: 'Owner'});
  } finally {
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});

test('No limit still honors a show hold when the next dry-run quote fails', async () => {
  let quotes = 0;
  const t = setup(
    fixtureFish({
      quote: () => {
        if (quotes++) throw new Error('No new quote');
        return 44;
      },
    }),
  );
  try {
    t.store.setFishLimit('unlimited');
    t.store.setShowFishLimit(t.show.id, 40);
    const draft = t.prepare(script(['Hello there, everyone.']));
    await t.production.generate(draft.id, 1);
    await t.worker.tick();
    expect(t.production.agentEpisode(draft.id).heldForCredits).toMatchObject({needed: 6, available: 2});
    t.production.resume(draft.id);
    await t.worker.tick();
    expect(t.fixture.calls.every(c => c.dry_run)).toBe(true);
    expect(t.production.agentEpisode(draft.id).heldForCredits).toMatchObject({needed: 6, available: 2});
    t.store.setShowFishLimit(t.show.id, null);
    t.production.resume(draft.id);
    await t.drain();
    expect(t.fixture.calls.filter(c => !c.dry_run)).toHaveLength(1);
    expect(t.store.used()).toBe(44);
  } finally {
    t.close();
  }
});

test('generation uses the limit in force after Fish schema discovery', async () => {
  const t = setup(fixtureFish(), 0);
  try {
    const draft = t.prepare(script(['Hello there, everyone.']));
    const pending = t.production.generate(draft.id, 1);
    t.store.setFishLimit('unlimited');
    expect((await pending).status).toBe('generating');
  } finally {
    t.close();
  }
});
