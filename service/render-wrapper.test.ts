// W12 item 12: a per-show render-time <slow> wrapper. The script stays clean; Fish receives (and the
// estimate and dry-run quote price) the wrapped text. Fish is a recording fixture, never the real one.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import {fishCreditEstimate, wrapForSpeech, type RenderWrapper} from '../studio/script';
import {episodeProject} from '../studio/episode-project';

const rule: RenderWrapper = {wrap: 'slow', exemptTerms: ['Gruul', 'uh-ZOR-ee-us'], directionOutside: true};

test('wrapForSpeech: direction outside, exempt sentences unwrapped, explicit tags never nested or doubled', () => {
  expect(
    wrapForSpeech(
      '[calm, measured] Jace waited. The Gruul broke the gate. Then he left. [pause] <soft>One way or another.</soft>',
      rule,
    ),
  ).toBe(
    '[calm, measured] <slow>Jace waited.</slow> The Gruul broke the gate. <slow>Then he left.</slow> [pause] <soft>One way or another.</soft>',
  );
  // An existing <slow> span is kept as written; the text around it is wrapped separately.
  expect(wrapForSpeech('<slow>Already slow.</slow> Then this. [long pause]', rule)).toBe(
    '<slow>Already slow.</slow> <slow>Then this.</slow> [long pause]',
  );
  expect(wrapForSpeech('No punctuation here', rule)).toBe('<slow>No punctuation here</slow>');
  expect(wrapForSpeech('[whispering] ', rule)).toBe('[whispering] ');
  // directionOutside false wraps from the start, but a bracket at a run's edge still stays outside.
  expect(wrapForSpeech('[calm] Hello there.', {...rule, directionOutside: false})).toBe(
    '[calm] <slow>Hello there.</slow>',
  );
  // Exempt terms match the respelled form too (pronunciations are applied after wrapping).
  const azorius = [
    {
      id: 'a',
      revision: 1,
      term: 'Azorius',
      locale: 'en',
      rendering: 'uh-ZOR-ee-us',
      notation: 'respelling',
    },
  ] as any;
  expect(wrapForSpeech('The Azorius ruled. Ugin slept.', rule, azorius)).toBe(
    'The Azorius ruled. <slow>Ugin slept.</slow>',
  );
  expect(wrapForSpeech('Plain.', null)).toBe('Plain.');
});

function setup() {
  const dir = mkdtempSync(`${tmpdir()}/studio-wrapper-`),
    calls: Record<string, any>[] = [];
  const fish = {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text', 'voice_id'],
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}, dry_run: {type: 'boolean'}},
          additionalProperties: false,
        },
      },
    ],
    call: async (name: string, args: Record<string, any>) => {
      if (name !== 'text_to_speech') throw new Error('Unexpected Fish tool ' + name);
      calls.push({...args});
      return args.dry_run
        ? {content: [], structuredContent: {credits: Buffer.byteLength(args.text)}}
        : {content: [], structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  };
  const app = createService({dir, token: 'wrapper-owner', fish: fish as any, providerKeys: {}, recognizer: null});
  app.worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  app.worker.download = async () => new Response('fixture audio');
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'wrapper'})) as any;
  return {
    app,
    calls,
    call,
    close: () => {
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('save_show stores the wrapper; prepare previews and prices the wrapped text; Fish receives it', async () => {
  const t = setup();
  try {
    const saved = await t.call('save_show', {
      name: 'MTG Lore',
      cast: [{name: 'Narrator', voiceId: 'v', personality: ''}],
      renderWrapper: {wrap: 'slow', exemptTerms: ['Gruul']},
    });
    expect(saved.isError).toBeFalsy();
    expect(saved.structuredContent.renderWrapper).toEqual({
      wrap: 'slow',
      exemptTerms: ['Gruul'],
      directionOutside: true,
    });
    const showId = saved.structuredContent.id,
      script =
        'Narrator: [calm] The mind remembers. The Gruul broke the gate. [pause] <soft>One way or another.</soft>\nNarrator: Keep watch.',
      sent = [
        '[calm] <slow>The mind remembers.</slow> The Gruul broke the gate. [pause] <soft>One way or another.</soft>',
        '<slow>Keep watch.</slow>',
      ];
    const prepared = (await t.call('prepare_episode', {requestKey: 'w', showId, title: 'Keep Watch', script, pause: 0}))
      .structuredContent;
    // The stored script stays clean; each line previews what Fish will receive; the estimate prices it.
    expect(prepared.script).toBe(script);
    expect(prepared.lines.map((l: any) => [l.text, l.sentText])).toEqual([
      ['[calm] The mind remembers. The Gruul broke the gate. [pause] <soft>One way or another.</soft>', sent[0]],
      ['Keep watch.', sent[1]],
    ]);
    expect(prepared.reserved).toBe(sent.reduce((sum, s) => sum + fishCreditEstimate(Buffer.byteLength(s)), 0));
    const read = (await t.call('get_episode', {episodeId: prepared.id})).structuredContent;
    expect(read.lines.map((l: any) => l.sentText)).toEqual(sent);

    // A later save_show (without renderWrapper) keeps the wrapper; the episode keeps its snapshot.
    const kept = await t.call('save_show', {
      showId,
      expectedRevision: 1,
      name: 'MTG Lore',
      cast: [{name: 'Narrator', voiceId: 'v', personality: ''}],
      checkLines: true,
    });
    expect(kept.structuredContent).toMatchObject({revision: 2, checkLines: true, renderWrapper: {wrap: 'slow'}});
    const cleared = await t.call('save_show', {
      showId,
      expectedRevision: 2,
      name: 'MTG Lore',
      cast: [{name: 'Narrator', voiceId: 'v', personality: ''}],
      renderWrapper: null,
    });
    expect(cleared.structuredContent.renderWrapper).toBeUndefined();
    expect(t.app.production.episode(prepared.id).show.renderWrapper).toEqual({
      wrap: 'slow',
      exemptTerms: ['Gruul'],
      directionOutside: true,
    });

    await t.call('generate_episode', {episodeId: prepared.id, revision: 1});
    await t.app.worker.tick();
    await t.app.worker.tick();
    // Dry-run quotes and real submissions both carry the wrapped text.
    expect(t.calls.map(c => [c.text, !!c.dry_run])).toEqual([
      [sent[0], true],
      [sent[0], false],
      [sent[1], true],
      [sent[1], false],
    ]);
    const episode = t.app.production.episode(prepared.id);
    expect(episode.status).toBe('ready_for_review');
    expect(episode.lines.map(l => l.text)).toEqual([
      '[calm] The mind remembers. The Gruul broke the gate. [pause] <soft>One way or another.</soft>',
      'Keep watch.',
    ]);
    // The editor's project shows the clean text.
    expect(episodeProject(episode).segments.map(s => s.text)).toEqual(episode.lines.map(l => l.text));

    // A retake is wrapped too, with its [direction] outside.
    await t.app.production.takes.request(prepared.id, {
      lineId: '2',
      requestKey: 'retake',
      text: 'Keep watch, Jace.',
      direction: '[firmly]',
    });
    await t.app.worker.tick();
    expect(t.calls.slice(-1)[0].text).toBe('[firmly]\n<slow>Keep watch, Jace.</slow>');
  } finally {
    t.close();
  }
}, 30000);
