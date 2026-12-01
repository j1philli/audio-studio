// Round 6 follow-up: acceptMarkup {lines, terms} stored per episode. Set through prepare_episode (create and
// draft update) or set_episode_markup_overrides (drafts and generated episodes, generate access, scoped to the
// episode); honored by lint_script_markup (with episodeId), prepare_episode, get_episode, generate_episode and
// request_line_retake, unioned with a per-call acceptMarkup. Accepted findings are reported (accepted: true)
// and never block. Kept out of the episode payload the app reads. Fish is a fixture.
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
  const dir = mkdtempSync(join(tmpdir(), 'studio-markup-overrides-'));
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
    call: async () => ({content: [], structuredContent: {audio_url: 'https://audio.test/take.wav'}}),
  };
  const app = createService({dir, token: 'overrides-owner', fish: fish as any, providerKeys: {}, recognizer: null});
  app.worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  app.worker.download = async () => new Response('fixture audio');
  const principal = (
    scopes: AgentPrincipal['scopes'],
    resources: AgentPrincipal['resources'] = null,
  ): AgentPrincipal => ({
    kind: 'agent',
    id: 'conn-' + scopes.join('-'),
    label: 'Pod Bot',
    scopes,
    resources,
  });
  const podbot = principal(['read', 'propose', 'generate']);
  const owner = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'overrides'})) as any;
  const as = async (p: AgentPrincipal, name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: false, principal: p, requestId: 'overrides'})) as any;
  const agent = (name: string, args: Record<string, unknown>) => as(podbot, name, args);
  const jobs = () => (app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get() as {n: number}).n;
  return {
    app,
    owner,
    agent,
    as,
    principal,
    jobs,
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
const accepted = (findings: any[]) => findings.filter(f => f.accepted).map(f => [f.lineId, f.rule]);

test('prepare_episode stores acceptMarkup; get_episode and prepare report it with accepted findings; it survives a draft update', async () => {
  const t = setup();
  try {
    const showId = await seed(t);
    const prepared = await t.agent('prepare_episode', {
      requestKey: 'p',
      showId,
      title: 'Jace 3',
      script: SCRIPT,
      acceptMarkup: {lines: ['1'], terms: ['teferi', 'Teferi', ' Teferi ']},
    });
    expect(prepared.isError).toBeUndefined();
    const ep = prepared.structuredContent;
    expect(ep.acceptMarkup).toEqual({lines: ['1'], terms: ['teferi']});
    expect(accepted(ep.markupFindings)).toEqual([
      ['1', 'lift_leading'],
      ['3', 'name_unpicked'],
    ]);
    expect(ep.markupFindings.find((f: any) => f.rule === 'hand_respelling').accepted).toBeUndefined();
    expect(ep.markupSummary).toMatchObject({blocking: 1, accepted: 2});
    // Kept out of the episode payload the app reads.
    expect('acceptMarkup' in t.app.production.episode(ep.id)).toBe(false);
    const row = t.app.store.db.query('SELECT data FROM episodes WHERE id=?').get(ep.id) as {data: string};
    expect(row.data).not.toContain('acceptMarkup');

    // A draft update without acceptMarkup keeps the stored set; a re-read reports it.
    const updated = (await t.agent('prepare_episode', {episodeId: ep.id, expectedRevision: 1, title: 'Jace 3 (cut)'}))
      .structuredContent;
    expect(updated.revision).toBe(2);
    expect(updated.acceptMarkup).toEqual({lines: ['1'], terms: ['teferi']});
    const read = (await t.agent('get_episode', {episodeId: ep.id})).structuredContent;
    expect(read.acceptMarkup).toEqual({lines: ['1'], terms: ['teferi']});
    expect(accepted(read.markupFindings)).toEqual([
      ['1', 'lift_leading'],
      ['3', 'name_unpicked'],
    ]);
    // A draft update with acceptMarkup replaces it (without bumping the revision); null clears it.
    const replaced = (
      await t.agent('prepare_episode', {episodeId: ep.id, expectedRevision: 2, acceptMarkup: {terms: ['Ugin']}})
    ).structuredContent;
    expect(replaced.revision).toBe(2);
    expect(replaced.acceptMarkup).toEqual({lines: [], terms: ['Ugin']});
    expect(accepted(replaced.markupFindings)).toEqual([['2', 'hand_respelling']]);
    const cleared = (await t.agent('prepare_episode', {episodeId: ep.id, expectedRevision: 2, acceptMarkup: null}))
      .structuredContent;
    expect(cleared.acceptMarkup).toEqual({lines: [], terms: []});
    expect(cleared.markupSummary).toMatchObject({blocking: 3, accepted: 0});
    // null only clears on an update.
    const refused = await t.agent('prepare_episode', {
      requestKey: 'q',
      showId,
      title: 'New',
      script: SCRIPT,
      acceptMarkup: null,
    });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.error).toContain('acceptMarkup');
    // quote_episode reads the stored set too.
    await t.agent('prepare_episode', {episodeId: ep.id, expectedRevision: 2, acceptMarkup: {lines: ['3']}});
    const quote = (await t.agent('quote_episode', {episodeId: ep.id})).structuredContent;
    expect(accepted(quote.markupFindings)).toEqual([['3', 'name_unpicked']]);
  } finally {
    t.close();
  }
}, 30000);

test('stored overrides unblock generate_episode, unioned with a per-call acceptMarkup', async () => {
  const t = setup();
  try {
    const showId = await seed(t);
    const ep = (
      await t.agent('prepare_episode', {
        requestKey: 'g',
        showId,
        title: 'Gen',
        script: SCRIPT,
        acceptMarkup: {lines: ['1'], terms: ['Teferi']},
      })
    ).structuredContent;
    // Stored alone: line 2's respelling still blocks.
    const refused = await t.agent('generate_episode', {episodeId: ep.id, revision: 1});
    expect(refused.structuredContent.code).toBe('markup_lint');
    expect(refused.structuredContent.lines).toEqual(['2']);
    // Stored ∪ per-call clears every line.
    const perCall = await t.agent('generate_episode', {episodeId: ep.id, revision: 1, acceptMarkup: {lines: ['2']}});
    expect(perCall.isError).toBeUndefined();
    expect(t.jobs()).toBe(4);
    // The per-call set is not stored.
    const read = (await t.agent('get_episode', {episodeId: ep.id})).structuredContent;
    expect(read.acceptMarkup).toEqual({lines: ['1'], terms: ['Teferi']});
  } finally {
    t.close();
  }
}, 30000);

test('set_episode_markup_overrides: replaces the set, works on generated episodes, unblocks retakes; lint_script_markup honors it', async () => {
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
    const jobs = t.jobs();
    const retake = (requestKey: string, text: string, acceptMarkup?: unknown) =>
      t.agent('request_line_retake', {
        episodeId: ep.id,
        lineId: '1',
        requestKey,
        text,
        ...(acceptMarkup ? {acceptMarkup} : {}),
      });
    expect((await retake('a', 'We waited for OO-gin and Teferi.')).structuredContent.code).toBe('markup_lint');

    const set = await t.agent('set_episode_markup_overrides', {episodeId: ep.id, acceptMarkup: {terms: ['ugin']}});
    expect(set.isError).toBeUndefined();
    expect(set.structuredContent).toMatchObject({episodeId: ep.id, acceptMarkup: {lines: [], terms: ['ugin']}});
    expect(set.structuredContent.markupSummary).toMatchObject({blocking: 0});
    // Idempotent.
    const again = await t.agent('set_episode_markup_overrides', {episodeId: ep.id, acceptMarkup: {terms: ['ugin']}});
    expect(again.structuredContent.acceptMarkup).toEqual({lines: [], terms: ['ugin']});
    // Stored ∪ per-call: Ugin from the store, Teferi from the call.
    const partly = await retake('b', 'We waited for OO-gin and Teferi.');
    expect(partly.structuredContent.code).toBe('markup_lint');
    expect(partly.structuredContent.findings.map((f: any) => f.term)).toEqual(['Teferi']);
    expect(t.jobs()).toBe(jobs);
    const ok = await retake('c', 'We waited for OO-gin and Teferi.', {terms: ['Teferi']});
    expect(ok.isError).toBeUndefined();
    expect(t.jobs()).toBe(jobs + 1);

    // Replace, not merge.
    const replaced = await t.agent('set_episode_markup_overrides', {episodeId: ep.id, acceptMarkup: {lines: ['1']}});
    expect(replaced.structuredContent.acceptMarkup).toEqual({lines: ['1'], terms: []});
    expect((await retake('d', 'We waited for OO-gin and Teferi again.')).isError).toBeUndefined();

    // lint_script_markup with an episodeId uses its show and stored set.
    const linted = (
      await t.agent('lint_script_markup', {
        episodeId: ep.id,
        script: 'Narrator: We met Teferi.\nNarrator: Also Teferi.',
      })
    ).structuredContent;
    expect(linted.acceptMarkup).toEqual({lines: ['1'], terms: []});
    expect(accepted(linted.findings)).toEqual([['1', 'name_unpicked']]);
    expect(linted.summary).toMatchObject({blocking: 1, accepted: 1});
    // Without one, nothing is accepted.
    const plain = (await t.agent('lint_script_markup', {showId, script: 'Narrator: We met Teferi.'})).structuredContent;
    expect(plain.findings[0].accepted).toBeUndefined();
    expect(plain.summary).toMatchObject({blocking: 1, accepted: 0});
    const mismatch = await t.agent('lint_script_markup', {
      episodeId: ep.id,
      showId: crypto.randomUUID(),
      script: 'Narrator: Hi.',
    });
    expect(mismatch.isError).toBe(true);
    const neither = await t.agent('lint_script_markup', {script: 'Narrator: Hi.'});
    expect(neither.isError).toBe(true);
  } finally {
    t.close();
  }
}, 30000);

test('set_episode_markup_overrides needs generate access and is scoped to the episode', async () => {
  const t = setup();
  try {
    const showId = await seed(t);
    const prepare = async (requestKey: string, show = showId) =>
      (await t.owner('prepare_episode', {requestKey, showId: show, title: requestKey, script: SCRIPT}))
        .structuredContent;
    const a = await prepare('a'),
      b = await prepare('b');
    const set = (p: AgentPrincipal, episodeId: string) =>
      t.as(p, 'set_episode_markup_overrides', {episodeId, acceptMarkup: {lines: ['1']}});
    const proposer = t.principal(['read', 'propose']);
    expect((await set(proposer, a.id)).structuredContent.code).toBe('forbidden');
    const scoped = t.principal(['read', 'propose', 'generate'], {
      shows: [showId],
      episodes: [{id: a.id, show: showId}],
    });
    expect((await set(scoped, a.id)).isError).toBeUndefined();
    expect((await set(scoped, b.id)).structuredContent.code).toBe('out_of_scope');
    const other = (
      await t.owner('save_show', {name: 'Other', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]})
    ).structuredContent.id;
    const elsewhere = t.principal(['read', 'propose', 'generate'], {shows: [other], episodes: []});
    expect((await set(elsewhere, a.id)).structuredContent.code).toBe('out_of_scope');
    // Only episode a changed.
    expect((await t.owner('get_episode', {episodeId: a.id})).structuredContent.acceptMarkup).toEqual({
      lines: ['1'],
      terms: [],
    });
    expect((await t.owner('get_episode', {episodeId: b.id})).structuredContent.acceptMarkup).toEqual({
      lines: [],
      terms: [],
    });
    // An unknown episode is refused.
    expect(
      (await t.owner('set_episode_markup_overrides', {episodeId: crypto.randomUUID(), acceptMarkup: {}})).isError,
    ).toBe(true);
  } finally {
    t.close();
  }
}, 30000);
