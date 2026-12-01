/** Agents with the generate scope adopt succeeded takes and read why Fish refused a take (Pod Bot round 2, items 1–2). */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import type {AgentPrincipal} from './agent-tokens';

const schema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  additionalProperties: false,
};
/** Fish fixture: refuses any text containing "REFUSE" with an error body carrying a token and a path. */
const refusal = {
  isError: true,
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        status: 400,
        code: 'content_rejected',
        message: `Request rejected by safety filter. trace=Bearer abcdefghijklmnopqrstuvwxyz0123 file=/Users/fish/worker/run.py ${'x'.repeat(4000)}`,
      }),
    },
  ],
};

async function setup() {
  const dir = mkdtempSync(`${tmpdir()}/agent-adopt-`),
    audio = await Bun.file('studio/assets/trial.wav').arrayBuffer();
  const submitted: string[] = [];
  const fish = {
    tools: async () => [{name: 'text_to_speech', inputSchema: schema}],
    call: async (_name: string, args: {text: string}) => {
      submitted.push(args.text);
      if (args.text.includes('REFUSE')) return refusal;
      return {structuredContent: {audio_url: 'https://audio.test/take.wav?X-Amz-Signature=secret-signature'}};
    },
  } as any;
  const app = createService({dir, token: 'adopt-owner', fish});
  app.worker.download = async () => new Response(audio);
  const show = (name: string) =>
    app.production.saveShow({name, cast: [{name: 'Maya', voiceId: 'maya-voice', personality: 'Warm'}]});
  const showA = show('A'),
    showB = show('B');
  const prepare = (key: string, showId: string) =>
    app.production.prepare({
      requestKey: key,
      showId,
      title: 'Episode ' + key,
      script: 'Maya: First line.\n\nMaya: REFUSE this second line.\n\nMaya: Third line.',
      pause: 0,
    });
  const ep = prepare('a', showA.id),
    other = prepare('b', showB.id);
  const issue = (scopes: string[], resources: unknown = {shows: [showA.id]}) =>
    app.agentTokens.verify(app.agentTokens.issue({label: 'Pod Bot', scopes, days: 1, resources}).token)!;
  const call = (p: AgentPrincipal | null, name: string, args: Record<string, unknown>) =>
    app.registry.call(name, args, {owner: !p, principal: p, requestId: 'adopt'}) as Promise<any>;
  const drain = async () => {
    for (let i = 0; i < 20; i++) await app.worker.tick();
  };
  return {
    app,
    ep,
    other,
    issue,
    call,
    drain,
    submitted,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

/** Generates the episode: line 1 succeeds, line 2 is refused, line 3 is held. */
async function stall(t: Awaited<ReturnType<typeof setup>>, id: string) {
  await t.app.production.generate(id, 1);
  await t.drain();
  const ep = t.app.production.episode(id);
  expect(ep.lines.map(l => l.status)).toEqual(['succeeded', 'failed', 'held']);
  return ep;
}

test('an agent with generate adopts its succeeded retake and resume finishes the held lines', async () => {
  const t = await setup();
  try {
    const failed = (await stall(t, t.ep.id)).lines[1];
    const agent = t.issue(['read', 'generate']);
    const blocked = await t.call(agent, 'resume_episode', {episodeId: t.ep.id});
    expect(blocked.structuredContent.error).toContain('Request and adopt a replacement take');
    expect(failed.error).toContain('get_take_response');

    const retake = await t.call(agent, 'request_line_retake', {
      episodeId: t.ep.id,
      lineId: '2',
      requestKey: 'moved-tags',
      text: 'This second line, said plainly.',
    });
    expect(retake.isError).not.toBe(true);
    await t.drain();
    const listed = (await t.call(agent, 'list_line_takes', {episodeId: t.ep.id, lineId: '2', limit: 0}))
      .structuredContent;
    const take = listed.takes.find((x: any) => x.requestKey === 'moved-tags');
    expect(take.status).toBe('succeeded');

    const adopted = await t.call(agent, 'adopt_line_take', {
      episodeId: t.ep.id,
      lineId: '2',
      takeId: take.id,
      expectedAudioRevision: listed.audioRevision,
    });
    expect(adopted.isError).not.toBe(true);
    expect(adopted.structuredContent.takes.find((x: any) => x.id === take.id).adopted).toBe(true);

    // The owner sees who adopted what.
    const activity = (await t.call(null, 'get_agent_activity', {episodeId: t.ep.id})).structuredContent.events;
    const event = activity.find((e: any) => e.kind === 'take_adopted');
    expect(event.target).toBe(take.id);
    expect(event.data).toEqual({
      lineId: '2',
      previous: failed.jobId,
      adopted: take.id,
      by: {kind: 'agent', id: agent.id, label: 'Pod Bot'},
    });

    const resumed = await t.call(agent, 'resume_episode', {episodeId: t.ep.id});
    expect(resumed.isError).not.toBe(true);
    expect(resumed.structuredContent.lines.map((l: any) => l.status)).toEqual(['succeeded', 'succeeded', 'queued']);
    await t.drain();
    const done = (await t.call(agent, 'get_episode', {episodeId: t.ep.id})).structuredContent;
    expect(done.status).toBe('ready_for_review');
    expect(t.submitted).toHaveLength(4);
    // Per-line credits: the adopted take's charge, and every take's charge for the line.
    for (const line of done.lines) {
      expect(typeof line.charged).toBe('number');
      expect(line.charged).toBe(line.quoted ?? line.reserved);
    }
    expect(done.lines[1].takeCount).toBe(2);
    expect(done.lines[1].takesCharged).toBe(done.lines[1].charged);
    expect(done.charged).toBe(done.lines.reduce((sum: number, l: any) => sum + l.takesCharged, 0));

    // Reversible exactly as for the owner: the agent can switch back to a succeeded take, never to the failed one.
    const failedBack = await t.call(agent, 'adopt_line_take', {
      episodeId: t.ep.id,
      lineId: '2',
      takeId: failed.jobId,
      expectedAudioRevision: 1,
    });
    expect(failedBack.isError).toBe(true);
    expect(failedBack.structuredContent.error).toContain('Only a completed take');
    const owner = await t.call(null, 'adopt_line_take', {
      episodeId: t.ep.id,
      lineId: '1',
      takeId: done.lines[0].jobId,
      expectedAudioRevision: 1,
    });
    expect(owner.structuredContent.audioRevision).toBe(1);
  } finally {
    await t.close();
  }
}, 30000);

test('adopt_line_take refuses read/propose-only, out-of-scope and failed takes', async () => {
  const t = await setup();
  try {
    const failed = (await stall(t, t.ep.id)).lines[1];
    const first = t.app.production.episode(t.ep.id).lines[0];
    const args = {episodeId: t.ep.id, lineId: '1', takeId: first.jobId, expectedAudioRevision: 0};
    const reader = t.issue(['read', 'propose']);
    expect((await t.call(reader, 'adopt_line_take', args)).structuredContent.code).toBe('forbidden');
    expect(
      t.app.registry.list(false, reader).some(tool => tool.name === 'adopt_line_take'),
      'listed for read/propose',
    ).toBe(false);
    const generator = t.issue(['generate']);
    expect(t.app.registry.list(false, generator).some(tool => tool.name === 'adopt_line_take')).toBe(true);

    await t.app.production.generate(t.other.id, 1);
    await t.drain();
    const outside = t.app.production.episode(t.other.id).lines[0];
    const denied = await t.call(generator, 'adopt_line_take', {
      episodeId: t.other.id,
      lineId: '1',
      takeId: outside.jobId,
      expectedAudioRevision: 0,
    });
    expect(denied.structuredContent.code).toBe('out_of_scope');
    // A take of an out-of-scope episode cannot be smuggled through an in-scope episode id either.
    const smuggled = await t.call(generator, 'adopt_line_take', {...args, takeId: outside.jobId});
    expect(smuggled.isError).toBe(true);
    expect(t.app.production.episode(t.other.id).lines[0].jobId).toBe(outside.jobId);

    const refused = await t.call(generator, 'adopt_line_take', {...args, lineId: '2', takeId: failed.jobId});
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.error).toContain('Only a completed take');
    expect(t.app.production.takes.revision(t.ep.id)).toBe(0);
  } finally {
    await t.close();
  }
}, 30000);

test('failed takes carry a sanitized providerError and get_take_response returns the bounded retained response', async () => {
  const t = await setup();
  try {
    const stalled = await stall(t, t.ep.id),
      failed = stalled.lines[1];
    const reader = t.issue(['read']);
    const take = (await t.call(reader, 'list_line_takes', {episodeId: t.ep.id, lineId: '2'})).structuredContent
      .takes[0];
    expect(take.status).toBe('failed');
    expect(take.providerError.status).toBe(400);
    expect(take.providerError.code).toBe('content_rejected');
    expect(take.providerError.message).toStartWith('Request rejected by safety filter.');
    expect(take.providerError.message).toContain('Bearer [redacted]');
    expect(take.providerError.message).not.toContain('abcdefghijklmnop');
    expect(take.providerError.message).not.toContain('/Users/');
    expect(take.providerError.message.length).toBeLessThanOrEqual(2048);
    const line = (await t.call(reader, 'get_episode', {episodeId: t.ep.id})).structuredContent.lines[1];
    expect(line.providerError).toEqual(take.providerError);
    expect(line.charged).toBe(0);
    expect((await t.call(reader, 'get_episode', {episodeId: t.ep.id})).structuredContent.lines[0].providerError).toBe(
      undefined,
    );

    const response = (await t.call(reader, 'get_take_response', {episodeId: t.ep.id, takeId: failed.jobId}))
      .structuredContent;
    expect(response).toMatchObject({lineId: '2', status: 'failed', retained: true, truncated: false});
    expect(response.response.isError).toBe(true);
    const body = JSON.stringify(response.response);
    expect(body).toContain('content_rejected');
    expect(body).not.toContain('abcdefghijklmnop');
    expect(body).not.toContain('/Users/fish');
    expect(
      (await t.call(reader, 'get_take_response', {episodeId: t.ep.id, jobId: failed.jobId})).structuredContent.takeId,
    ).toBe(failed.jobId);
    // Successful takes: signed URL queries are redacted.
    const ok = (await t.call(reader, 'get_take_response', {episodeId: t.ep.id, jobId: stalled.lines[0].jobId}))
      .structuredContent;
    expect(JSON.stringify(ok.response)).not.toContain('secret-signature');
    expect(ok.providerError).toBeNull();

    // Large retained responses are bounded at ~32 KB.
    t.app.store.set('job.provider-receipt:' + failed.jobId, {
      isError: true,
      content: [{type: 'text', text: 'y'.repeat(50000)}],
    });
    const big = (await t.call(reader, 'get_take_response', {episodeId: t.ep.id, takeId: failed.jobId}))
      .structuredContent;
    expect(big.truncated).toBe(true);
    expect(big.response).toBeNull();
    expect(Buffer.byteLength(big.responseText)).toBeLessThanOrEqual(32 * 1024);

    // Exactly one id; the take must belong to the episode; other shows are out of scope.
    expect((await t.call(reader, 'get_take_response', {episodeId: t.ep.id})).structuredContent.code).toBe('invalid');
    await t.app.production.generate(t.other.id, 1);
    await t.drain();
    const outside = t.app.production.episode(t.other.id).lines[0].jobId;
    expect(
      (await t.call(reader, 'get_take_response', {episodeId: t.ep.id, takeId: outside})).structuredContent.error,
    ).toContain('not found in this episode');
    expect(
      (await t.call(reader, 'get_take_response', {episodeId: t.other.id, takeId: outside})).structuredContent.code,
    ).toBe('out_of_scope');
  } finally {
    await t.close();
  }
}, 30000);
