// Round 6 #1: the markup lint reaches agents before any credit is spent. prepare_episode, get_episode and
// quote_episode report it without blocking; lint_script_markup checks a draft before prepare; agent
// generate_episode and request_line_retake (span retakes too) refuse with markup_lint with nothing reserved
// or queued; acceptMarkup lets a deliberate exception through; the owner is never gated. Fish is a fixture.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import type {AgentPrincipal} from './agent-tokens';

const source = {title: 'Guide', excerpt: 'By ear.', retrieved: 1, kind: 'internal' as const, reference: 'guide'};
const SCRIPT = [
  'Narrator: Vraska<slow> left the hall in silence.</slow>',
  'Narrator: We met OO-gin at dawn.',
  'Narrator: Then we found Teferi by the river.',
  'Narrator: We waited a long time.',
].join('\n');

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-markup-gate-')),
    calls: Record<string, any>[] = [];
  const fish = {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text', 'voice_id'],
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
          additionalProperties: false,
        },
      },
    ],
    call: async (_name: string, args: Record<string, any>) => {
      calls.push(args);
      return {content: [], structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  };
  const app = createService({dir, token: 'markup-owner', fish: fish as any, providerKeys: {}, recognizer: null});
  app.worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  app.worker.download = async () => new Response('fixture audio');
  const principal: AgentPrincipal = {
    kind: 'agent',
    id: 'conn-podbot',
    label: 'Pod Bot',
    scopes: ['read', 'propose', 'generate'],
    resources: null,
  };
  const owner = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'markup'})) as any;
  const agent = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: false, principal, requestId: 'markup'})) as any;
  const counts = () => ({
    jobs: (app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get() as {n: number}).n,
    reserved: app.store.fishUsage().reserved,
  });
  return {
    app,
    calls,
    owner,
    agent,
    counts,
    close: () => (app.store.db.close(), rmSync(dir, {recursive: true, force: true})),
  };
}
async function seed(t: ReturnType<typeof setup>) {
  const showId = (
    await t.owner('save_show', {name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]})
  ).structuredContent.id;
  const save = async (revision: number, term: string, renderings: string[], chosen: string) => {
    const alternatives = renderings.map(rendering => ({
      id: crypto.randomUUID(),
      rendering,
      notation: 'respelling',
      note: '',
      sources: [source],
    }));
    const saved = await t.owner('save_pronunciation_evidence', {
      showId,
      expectedRevision: revision,
      requestKey: term,
      entry: {
        id: crypto.randomUUID(),
        term,
        locale: 'en-US',
        meaning: '',
        alternatives,
        chosen: alternatives.find(a => a.rendering === chosen)!.id,
        revision: 0,
      },
    });
    expect(saved.isError).toBeUndefined();
  };
  await save(0, 'Ugin', ['OO-gin', 'OOgin'], 'OOgin');
  await save(1, 'Vraska', ['VRAHS-kuh'], 'VRAHS-kuh');
  return showId as string;
}
const tick = async (t: ReturnType<typeof setup>) => {
  for (let i = 0; i < 6; i++) await t.app.worker.tick();
};

test('reads report the markup lint without blocking; lint_script_markup checks a draft before prepare', async () => {
  const t = setup();
  try {
    const showId = await seed(t);
    const linted = (await t.agent('lint_script_markup', {showId, script: SCRIPT})).structuredContent;
    expect(linted.findings.map((f: any) => [f.lineId, f.rule])).toEqual([
      ['1', 'lift_leading'],
      ['2', 'hand_respelling'],
      ['3', 'name_unpicked'],
    ]);
    expect(linted.summary).toMatchObject({
      lines: 4,
      tagged: 1,
      withLifts: 1,
      leading: 1,
      handRespellings: 1,
      unpicked: 1,
    });
    expect(linted.lines.map((l: any) => l.suggestedText)).toEqual([
      '<slow>Vraska left the hall in silence.</slow>',
      'We met Ugin at dawn.',
      null,
      null,
    ]);
    expect(linted.findings[2].fix).toContain('save_pronunciation_evidence');

    const prepared = await t.agent('prepare_episode', {requestKey: 'p', showId, title: 'Jace 3', script: SCRIPT});
    expect(prepared.isError).toBeUndefined();
    const ep = prepared.structuredContent;
    expect(ep.issues).toEqual([]);
    expect(ep.markupSummary).toEqual(linted.summary);
    expect(ep.markupFindings).toEqual(linted.findings);
    expect(ep.lines[1].suggestedText).toBe('We met Ugin at dawn.');
    // The draft update by episodeId reports it too, for the new text.
    const updated = (
      await t.agent('prepare_episode', {
        episodeId: ep.id,
        expectedRevision: 1,
        script: SCRIPT.replace('OO-gin', 'Ugin'),
      })
    ).structuredContent;
    expect(updated.markupSummary.handRespellings).toBe(0);
    expect(updated.lines[1].suggestedText).toBeNull();
    const read = (await t.agent('get_episode', {episodeId: ep.id})).structuredContent;
    expect(read.markupFindings.map((f: any) => f.rule)).toEqual(['lift_leading', 'name_unpicked']);
    expect(read.lines[0].suggestedText).toBe('<slow>Vraska left the hall in silence.</slow>');
    // quote_episode includes it and does not refuse.
    const quote = await t.agent('quote_episode', {episodeId: ep.id});
    expect(quote.isError).toBeUndefined();
    expect(quote.structuredContent.markupSummary.blocking).toBe(2);
    expect(quote.structuredContent.lines[0].suggestedText).toBe('<slow>Vraska left the hall in silence.</slow>');
    expect(t.counts()).toEqual({jobs: 0, reserved: 0});
  } finally {
    t.close();
  }
}, 30000);

test('agent generation refuses with markup_lint before any spend; acceptMarkup passes; the owner is not gated', async () => {
  const t = setup();
  try {
    const showId = await seed(t);
    const prepare = async (requestKey: string) =>
      (await t.agent('prepare_episode', {requestKey, showId, title: requestKey, script: SCRIPT})).structuredContent;
    const ep = await prepare('agent');
    const refused = await t.agent('generate_episode', {episodeId: ep.id, revision: 1});
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.code).toBe('markup_lint');
    expect(refused.structuredContent.lines).toEqual(['1', '2', '3']);
    expect(refused.structuredContent.findings.map((f: any) => f.rule)).toEqual([
      'lift_leading',
      'hand_respelling',
      'name_unpicked',
    ]);
    expect(refused.structuredContent.error).toContain('Write “Ugin”.');
    expect(refused.structuredContent.error).toContain('Nothing was reserved or queued');
    expect(t.counts()).toEqual({jobs: 0, reserved: 0});
    expect(t.calls).toHaveLength(0);
    expect(t.app.production.episode(ep.id).status).toBe('draft');
    // Only lines being sent are gated: line 4 alone is clean.
    const clean = await t.agent('generate_episode', {episodeId: ep.id, revision: 1, lines: {from: 4, to: 4}});
    expect(clean.isError).toBeUndefined();
    // A partial acceptance still refuses for what is left.
    const partly = await t.agent('generate_episode', {
      episodeId: ep.id,
      revision: 1,
      acceptMarkup: {lines: ['1'], terms: ['Ugin']},
    });
    expect(partly.structuredContent.code).toBe('markup_lint');
    expect(partly.structuredContent.lines).toEqual(['3']);
    const accepted = await t.agent('generate_episode', {
      episodeId: ep.id,
      revision: 1,
      acceptMarkup: {lines: ['1'], terms: ['ugin', 'Teferi']},
    });
    expect(accepted.isError).toBeUndefined();
    expect(t.counts().jobs).toBe(4);

    // The owner is never gated (the app's owner routes and the owner's own MCP calls).
    const mine = await prepare('owner');
    const ownerRun = await t.owner('generate_episode', {episodeId: mine.id, revision: 1});
    expect(ownerRun.isError).toBeUndefined();
    const direct = await prepare('direct');
    await t.app.production.generate(direct.id, 1);
    expect(t.counts().jobs).toBe(12);
  } finally {
    t.close();
  }
}, 30000);

test('agent retakes, span retakes included, are linted on the full take text before anything is queued', async () => {
  const t = setup();
  try {
    const showId = await seed(t);
    const ep = (
      await t.owner('prepare_episode', {
        requestKey: 'r',
        showId,
        title: 'Retakes',
        script: 'Narrator: We waited a long time.\nNarrator: Ugin came back. We left.',
      })
    ).structuredContent;
    await t.owner('generate_episode', {episodeId: ep.id, revision: 1});
    await tick(t);
    expect(t.app.production.episode(ep.id).lines.map(l => l.status)).toEqual(['succeeded', 'succeeded']);
    const before = t.counts();
    const retake = await t.agent('request_line_retake', {
      episodeId: ep.id,
      lineId: '1',
      requestKey: 'hand',
      text: 'We waited for OO-gin.',
    });
    expect(retake.isError).toBe(true);
    expect(retake.structuredContent.code).toBe('markup_lint');
    expect(retake.structuredContent.findings).toEqual([
      expect.objectContaining({lineId: '1', rule: 'hand_respelling', text: 'OO-gin', term: 'Ugin'}),
    ]);
    // A span retake is linted as the whole line it makes.
    const span = await t.agent('request_line_retake', {
      episodeId: ep.id,
      lineId: '2',
      requestKey: 'span',
      text: 'We left Teferi there.',
      sentence: 1,
      sourceStart: 0.5,
      sourceEnd: 1,
    });
    expect(span.structuredContent.code).toBe('markup_lint');
    expect(span.structuredContent.findings.map((f: any) => f.rule)).toContain('name_unpicked');
    expect(t.counts()).toEqual(before);
    // acceptMarkup lets it through; the owner is not gated.
    const ok = await t.agent('request_line_retake', {
      episodeId: ep.id,
      lineId: '1',
      requestKey: 'hand',
      text: 'We waited for OO-gin.',
      acceptMarkup: {terms: ['Ugin']},
    });
    expect(ok.isError).toBeUndefined();
    const mine = await t.owner('request_line_retake', {
      episodeId: ep.id,
      lineId: '1',
      requestKey: 'owner',
      text: 'We waited for OO-gin again.',
    });
    expect(mine.isError).toBeUndefined();
    expect(t.counts().jobs).toBe(before.jobs + 2);
  } finally {
    t.close();
  }
}, 30000);
