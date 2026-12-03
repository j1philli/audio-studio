// DEV-41: a show's Fish pronunciation dictionary and latency. Every Fish quote, line and retake sends
// pronunciation_dictionary [{id, version}] (and latency) when the show sets them; covered names are sent as
// written; nothing changes when neither is set. Fish is a recording fixture, never the real one.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import type {AgentPrincipal} from './agent-tokens';
import {fishPicks, pronunciationPlan} from '../studio/pronunciation-binding';
import {speechArguments} from '../studio/script';

const source = {title: 'Official trailer', excerpt: 'Said aloud.', retrieved: 1, kind: 'owner' as const};
const alt = (rendering: string) => ({
  id: crypto.randomUUID(),
  rendering,
  notation: 'respelling' as const,
  note: '',
  sources: [source],
});
const DICT = {id: 'dict_mtg-lore', version: 'ver_9f2c', covered: ['Teferi', 'Ugin'], label: 'MTG Lore'};
const REF = [{id: DICT.id, version: DICT.version}];
const podbot: AgentPrincipal = {
  kind: 'agent',
  id: 'conn-podbot',
  label: 'Pod Bot',
  scopes: ['read', 'propose', 'generate'],
  resources: null,
};

function setup(fields: {dictionary?: boolean; latency?: boolean} = {dictionary: true, latency: true}) {
  const dir = mkdtempSync(`${tmpdir()}/studio-fish-dict-`),
    calls: Record<string, any>[] = [];
  const properties: Record<string, unknown> = {
    text: {type: 'string'},
    voice_id: {type: 'string'},
    dry_run: {type: 'boolean'},
  };
  if (fields.dictionary)
    properties.pronunciation_dictionary = {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        required: ['id', 'version'],
        properties: {id: {type: 'string'}, version: {type: 'string'}},
        additionalProperties: false,
      },
    };
  if (fields.latency) properties.latency = {type: 'string', enum: ['low', 'normal', 'balanced']};
  const fish = {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {type: 'object', required: ['text', 'voice_id'], properties, additionalProperties: false},
      },
    ],
    call: async (name: string, args: Record<string, any>) => {
      if (name !== 'text_to_speech') throw new Error('Unexpected Fish tool ' + name);
      calls.push(structuredClone(args));
      return args.dry_run
        ? {content: [], structuredContent: {credits: Buffer.byteLength(args.text)}}
        : {content: [], structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  };
  const app = createService({dir, token: 'dict-owner', fish: fish as any, providerKeys: {}, recognizer: null});
  app.worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  app.worker.download = async () => new Response('fixture audio');
  // The fixture audio isn't real audio: measure it as silent-but-valid, so no warning outlives the test.
  (app.production as any).loudness.measure = async () => ({integrated: -20, truePeak: -1, lra: 1});
  const as = (principal: AgentPrincipal | null) => async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: !principal, principal, requestId: 'dict'})) as any;
  const owner = as(null);
  const ok = async (name: string, args: Record<string, unknown>, by = owner) => {
    const r = await by(name, args);
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.structuredContent ?? r.content)}`);
    return r.structuredContent;
  };
  const refused = async (name: string, args: Record<string, unknown>, by = owner) => {
    const r = await by(name, args);
    if (!r.isError) throw new Error(`${name} was not refused`);
    return r.structuredContent;
  };
  const drain = async () => {
    for (let i = 0; i < 2000; i++) {
      const open = app.store.db
        .query("SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued','submitting','waiting','downloading')")
        .get() as {n: number};
      if (!open.n) return;
      await app.worker.tick();
    }
    throw new Error('Jobs did not settle.');
  };
  const pick = async (showId: string, term: string, rendering: string, key: string) => {
    const m = await ok('get_show_pronunciations', {showId}),
      alternatives = [alt(rendering)];
    return await ok('select_show_pronunciation', {
      showId,
      expectedRevision: m.revision,
      requestKey: key,
      entry: {
        id: crypto.randomUUID(),
        term,
        locale: 'en-US',
        meaning: '',
        alternatives,
        chosen: alternatives[0].id,
        revision: 0,
      },
    });
  };
  const show = (extra: Record<string, unknown> = {}) =>
    ok('save_show', {name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}], ...extra});
  return {
    app,
    calls,
    owner,
    as,
    ok,
    refused,
    drain,
    pick,
    show,
    jobs: () => (app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get() as {n: number}).n,
    close: () => {
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
const SCRIPT = 'Narrator: Teferi waits for Jace.\nNarrator: The sea is calm.';

test('with no dictionary or latency set, Fish gets exactly the arguments it got before', async () => {
  const t = setup();
  try {
    const s = await t.show();
    expect(s.fishDictionary).toBeUndefined();
    await t.pick(s.id, 'Teferi', 'Tehfairee', 'p1');
    const ep = await t.ok('prepare_episode', {requestKey: 'e', showId: s.id, title: 'One', script: SCRIPT, pause: 0});
    expect(ep.fishDictionary).toBeNull();
    expect(ep.fishLatency).toBeNull();
    await t.ok('quote_episode', {episodeId: ep.id});
    await t.ok('generate_episode', {episodeId: ep.id, revision: ep.revision});
    await t.drain();
    expect(t.calls.length).toBeGreaterThan(0);
    for (const c of t.calls) {
      expect(Object.keys(c).sort()).toEqual(c.dry_run ? ['dry_run', 'text', 'voice_id'] : ['text', 'voice_id']);
    }
    expect(t.calls.filter(c => !c.dry_run).map(c => c.text)).toEqual(['Tehfairee waits for Jace.', 'The sea is calm.']);
    const read = await t.ok('get_episode', {episodeId: ep.id});
    expect(read.lines.map((l: any) => l.fishDictionary)).toEqual([null, null]);
  } finally {
    t.close();
  }
}, 30000);

test('a pinned dictionary goes on every quote, line and retake; covered names are sent as written', async () => {
  const t = setup();
  try {
    const s = await t.show();
    await t.pick(s.id, 'Teferi', 'Tehfairee', 'p1');
    await t.pick(s.id, 'Jace', 'Jayss', 'p2');
    // Pod Bot (an agent with the generate scope) attaches the dictionary later.
    const saved = await t.ok(
      'save_show',
      {showId: s.id, expectedRevision: s.revision, name: s.name, cast: s.cast, fishDictionary: DICT},
      t.as(podbot),
    );
    expect(saved.revision).toBe(s.revision + 1);
    expect(saved.fishDictionary).toEqual(DICT);
    const ep = await t.ok('prepare_episode', {requestKey: 'e', showId: s.id, title: 'One', script: SCRIPT, pause: 0});
    // Teferi is covered (sent as written for the dictionary); Jace is not (its pick still respells it).
    expect(ep.lines[0].sentText).toBe('Teferi waits for Jayss.');
    expect(ep.fishDictionary).toEqual({id: DICT.id, version: DICT.version, label: 'MTG Lore', covered: 2});
    expect(ep.appliedPronunciations.map((a: any) => [a.term, a.method]).sort()).toEqual([
      ['Jace', 'text'],
      ['Teferi', 'dictionary'],
    ]);
    // The episode keeps no copy of the dictionary pin in its show snapshot.
    const stored = JSON.parse((t.app.store.db.query('SELECT data FROM episodes WHERE id=?').get(ep.id) as any).data);
    expect(stored.show.fishDictionary).toBeUndefined();

    await t.ok('quote_episode', {episodeId: ep.id});
    await t.ok('generate_episode', {episodeId: ep.id, revision: ep.revision}, t.as(podbot));
    await t.drain();
    // quote_episode's dry runs, generate_episode's own dry runs, then the two lines.
    expect(t.calls.length).toBe(6);
    for (const c of t.calls) expect(c.pronunciation_dictionary).toEqual(REF);
    expect(t.calls.filter(c => !c.dry_run).map(c => c.text)).toEqual(['Teferi waits for Jayss.', 'The sea is calm.']);

    // Each line reports the dictionary its job sent, unverified; so does each take.
    let read = await t.ok('get_episode', {episodeId: ep.id});
    expect(read.lines[0].fishDictionary).toEqual({...REF[0], verified: false});
    const job = JSON.parse(t.app.store.job(read.lines[0].jobId)!.args);
    expect(job.pronunciation_dictionary).toEqual(REF);

    // A new version: the retake sends it; the earlier take still says what it was sent with.
    const v2 = {...DICT, version: 'ver_a01b'};
    const now = await t.ok('list_shows', {});
    const current =
      now.shows?.find((x: any) => x.id === s.id) ??
      (await t.ok('save_show', {showId: s.id, expectedRevision: saved.revision, name: s.name, cast: s.cast}));
    await t.ok('save_show', {
      showId: s.id,
      expectedRevision: current.revision,
      name: s.name,
      cast: s.cast,
      fishDictionary: v2,
    });
    const takes = await t.ok('request_line_retake', {
      episodeId: ep.id,
      lineId: '1',
      requestKey: 'r1',
      text: 'Teferi waits.',
    });
    await t.drain();
    expect(t.calls.at(-1)).toEqual({
      text: 'Teferi waits.',
      voice_id: 'v',
      pronunciation_dictionary: [{id: DICT.id, version: 'ver_a01b'}],
    });
    const listed = await t.ok('list_line_takes', {episodeId: ep.id, lineId: '1'});
    expect(listed.takes.map((k: any) => k.fishDictionary.version).sort()).toEqual(['ver_9f2c', 'ver_a01b']);
    expect(takes).toBeTruthy();

    // The adopted line 2 was sent with the old version but says no covered name; line 1 says Teferi.
    const stale = await t.ok('list_stale_pronunciations', {showId: s.id});
    const dictionaryItems = stale.items.filter((i: any) => i.where === 'dictionary');
    expect(dictionaryItems.map((i: any) => [i.lineId, i.term, i.found, i.chosen])).toEqual([
      ['1', 'Teferi', 'dict_mtg-lore@ver_9f2c', 'dict_mtg-lore@ver_a01b'],
    ]);
    // where limits the items and the retakeSet to those kinds.
    const onlyDictionary = await t.ok('list_stale_pronunciations', {showId: s.id, where: ['dictionary']});
    expect(onlyDictionary.items).toEqual(dictionaryItems);
    expect(onlyDictionary.retakeSet).toEqual([{episodeId: ep.id, lineIds: ['1']}]);
    expect(onlyDictionary.summary.byWhere.dictionary).toBe(1);
    expect(JSON.stringify(await t.refused('list_stale_pronunciations', {showId: s.id, where: ['nowhere']}))).toContain(
      'where',
    );
    read = await t.ok('get_episode', {episodeId: ep.id});
    expect(read.fishDictionary.version).toBe('ver_a01b');
  } finally {
    t.close();
  }
}, 30000);

test('takes sent before the dictionary are listed as stale, the current pick included', async () => {
  const t = setup();
  try {
    const s = await t.show();
    await t.pick(s.id, 'Teferi', 'Tehfairee', 'p1');
    const ep = await t.ok('prepare_episode', {requestKey: 'e', showId: s.id, title: 'One', script: SCRIPT, pause: 0});
    await t.ok('generate_episode', {episodeId: ep.id, revision: ep.revision});
    await t.drain();
    let stale = await t.ok('list_stale_pronunciations', {showId: s.id});
    expect(stale.items.filter((i: any) => i.lineId === '1')).toEqual([]);
    const shows = await t.ok('list_shows', {});
    const rev = (shows.shows ?? shows.items ?? []).find((x: any) => x.id === s.id)?.revision ?? s.revision;
    await t.ok('save_show', {showId: s.id, expectedRevision: rev, name: s.name, cast: s.cast, fishDictionary: DICT});
    stale = await t.ok('list_stale_pronunciations', {showId: s.id});
    expect(stale.items.map((i: any) => [i.lineId, i.where, i.found])).toEqual([['1', 'sent-text', 'Tehfairee']]);
    expect(stale.retakeSet).toEqual([{episodeId: ep.id, lineIds: ['1']}]);
    const dictionaryOnly = await t.ok('list_stale_pronunciations', {showId: s.id, where: ['dictionary']});
    expect([dictionaryOnly.items, dictionaryOnly.retakeSet, dictionaryOnly.summary.items]).toEqual([[], [], 0]);
    // The widest filtered query still pages: its cursor stays within the cursor length limit.
    (t.app as any).staleAudit.pageSize = 0;
    const wide = {
      showId: s.id,
      episodeId: ep.id,
      terms: [crypto.randomUUID(), crypto.randomUUID()],
      where: ['line-text', 'sent-text', 'episode-snapshot', 'dictionary'],
    };
    const first = await t.ok('list_stale_pronunciations', {...wide, terms: ['Teferi', ...wide.terms]});
    expect(first.nextCursor).toBeTruthy();
    expect(first.nextCursor.length).toBeLessThanOrEqual(400);
    await t.ok('list_stale_pronunciations', {...wide, terms: ['Teferi', ...wide.terms], cursor: first.nextCursor});
  } finally {
    t.close();
  }
}, 30000);

test('a dictionary or latency Fish’s schema does not take refuses quote, generation and retake before anything is reserved', async () => {
  const t = setup({dictionary: false, latency: false});
  try {
    const s = await t.show({fishDictionary: DICT});
    const ep = await t.ok('prepare_episode', {requestKey: 'e', showId: s.id, title: 'One', script: SCRIPT, pause: 0});
    expect((await t.refused('quote_episode', {episodeId: ep.id})).code).toBe('fish_dictionary_unsupported');
    expect((await t.refused('generate_episode', {episodeId: ep.id, revision: ep.revision})).code).toBe(
      'fish_dictionary_unsupported',
    );
    expect(t.calls).toEqual([]);
    expect(t.jobs()).toBe(0);
    // Cleared, the episode generates with respellings as before.
    const cleared = await t.ok('save_show', {
      showId: s.id,
      expectedRevision: s.revision,
      name: s.name,
      cast: s.cast,
      fishDictionary: null,
      fishLatency: 'normal',
    });
    expect(cleared.fishDictionary).toBeUndefined();
    expect((await t.refused('generate_episode', {episodeId: ep.id, revision: ep.revision})).code).toBe(
      'fish_latency_unsupported',
    );
    await t.ok('save_show', {
      showId: s.id,
      expectedRevision: cleared.revision,
      name: s.name,
      cast: s.cast,
      fishLatency: null,
    });
    await t.ok('generate_episode', {episodeId: ep.id, revision: ep.revision});
    await t.drain();
    expect(t.calls.every(c => !('pronunciation_dictionary' in c) && !('latency' in c))).toBe(true);
    // Now a retake under a show that sets a dictionary again is refused before anything is queued.
    const shows = await t.ok('list_shows', {});
    const rev = (shows.shows ?? shows.items ?? []).find((x: any) => x.id === s.id)?.revision;
    await t.ok('save_show', {showId: s.id, expectedRevision: rev, name: s.name, cast: s.cast, fishDictionary: DICT});
    const jobs = t.jobs();
    expect(
      (await t.refused('request_line_retake', {episodeId: ep.id, lineId: '1', requestKey: 'r', text: 'Teferi waits.'}))
        .code,
    ).toBe('fish_dictionary_unsupported');
    expect(t.jobs()).toBe(jobs);
  } finally {
    t.close();
  }
}, 30000);

test('fishLatency is sent with every Fish line, and a voice’s own latency wins', async () => {
  const t = setup();
  try {
    const s = await t.show({fishLatency: 'normal'});
    expect(s.fishLatency).toBe('normal');
    const ep = await t.ok('prepare_episode', {requestKey: 'e', showId: s.id, title: 'One', script: SCRIPT, pause: 0});
    expect(ep.fishLatency).toBe('normal');
    await t.ok('generate_episode', {episodeId: ep.id, revision: ep.revision});
    await t.drain();
    expect(t.calls.length).toBe(4);
    expect(t.calls.every(c => c.latency === 'normal')).toBe(true);
    expect(
      speechArguments(
        'Hi.',
        {name: 'N', voiceId: 'v', personality: '', options: {latency: 'low'}},
        {
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}, latency: {type: 'string'}},
        },
        [],
        null,
        {latency: 'normal'},
      ).latency,
    ).toBe('low');
  } finally {
    t.close();
  }
}, 30000);

test('save_show validates the pin: version IDs only, Fish’s limits, keys once', async () => {
  const t = setup();
  try {
    for (const version of ['latest', 'LATEST', 'V1', 'v12', 'has space', 'x'.repeat(129)])
      expect(
        (await t.refused('save_show', {name: 'S', cast: [], fishDictionary: {...DICT, version}})).code,
      ).toBeTruthy();
    expect(
      (await t.refused('save_show', {name: 'S', cast: [], fishDictionary: {...DICT, covered: ['Teferi', 'teferi']}}))
        .code,
    ).toBeTruthy();
    expect(
      (await t.refused('save_show', {name: 'S', cast: [], fishDictionary: {...DICT, covered: ['x'.repeat(257)]}})).code,
    ).toBeTruthy();
    expect(
      (
        await t.refused('save_show', {
          name: 'S',
          cast: [],
          fishDictionary: {...DICT, covered: Array.from({length: 5001}, (_, i) => `k${i}`)},
        })
      ).code,
    ).toBeTruthy();
    expect((await t.refused('save_show', {name: 'S', cast: [], fishLatency: 'fast'})).code).toBeTruthy();
    // Omitted keeps it; a dictionary-only change bumps the revision.
    const s = await t.show({fishDictionary: DICT});
    const kept = await t.ok('save_show', {
      showId: s.id,
      expectedRevision: s.revision,
      name: s.name,
      cast: s.cast,
      checkLines: true,
    });
    expect(kept.fishDictionary).toEqual(DICT);
    // Inline dictionaries or per-voice refs are refused: the show's setting is the only one.
    const withOption = await t.ok('save_show', {
      showId: s.id,
      expectedRevision: kept.revision,
      name: s.name,
      cast: [{name: 'Narrator', voiceId: 'v', personality: '', options: {pronunciation_dictionary: [{items: []}]}}],
    });
    const ep = await t.ok('prepare_episode', {
      requestKey: 'e',
      showId: withOption.id,
      title: 'One',
      script: SCRIPT,
      pause: 0,
    });
    const error = await t.refused('generate_episode', {episodeId: ep.id, revision: ep.revision});
    expect(JSON.stringify(error)).toContain('show’s setting'.replace('’', "'"));
    expect(t.jobs()).toBe(0);
  } finally {
    t.close();
  }
}, 30000);

test('the markup lint asks for no pick for a covered name on a Fish line', async () => {
  const t = setup();
  try {
    const s = await t.show();
    const before = await t.ok('lint_script_markup', {showId: s.id, script: 'Narrator: Then Teferi waits for Karn.'});
    expect(before.findings.filter((f: any) => f.rule === 'name_unpicked').map((f: any) => f.term)).toEqual([
      'Teferi',
      'Karn',
    ]);
    await t.ok('save_show', {
      showId: s.id,
      expectedRevision: s.revision,
      name: s.name,
      cast: s.cast,
      fishDictionary: DICT,
    });
    const after = await t.ok('lint_script_markup', {showId: s.id, script: 'Narrator: Then Teferi waits for Karn.'});
    expect(after.findings.filter((f: any) => f.rule === 'name_unpicked').map((f: any) => f.term)).toEqual(['Karn']);
  } finally {
    t.close();
  }
}, 30000);

test('fishPicks drops only exactly covered terms; the plan marks them dictionary', () => {
  const rule = (term: string, rendering: string, notation = 'respelling') => ({
    id: term,
    revision: 1,
    term,
    locale: 'en-US',
    rendering,
    notation,
  });
  const rules = [rule('Teferi', 'Tehfairee'), rule('Teferi Akosa', 'Tehfairee Ahkosa'), rule('Ugin', 'ˈuːɡɪn', 'ipa')];
  const fish = {dictionary: {id: 'd', version: 'v', covered: [' teferi ', 'UGIN']}};
  expect(fishPicks(rules, fish).map(r => r.term)).toEqual(['Teferi Akosa']);
  expect(fishPicks(rules, null)).toBe(rules);
  // The covered IPA pick no longer needs (or adds) an instructions field.
  const args = speechArguments(
    'Teferi Akosa met Teferi and Ugin.',
    {name: 'N', voiceId: 'v', personality: ''},
    {properties: {text: {type: 'string'}, voice_id: {type: 'string'}, pronunciation_dictionary: {type: 'array'}}},
    rules,
    null,
    fish,
  );
  expect(args).toEqual({
    text: 'Tehfairee Ahkosa met Teferi and Ugin.',
    voice_id: 'v',
    pronunciation_dictionary: [{id: 'd', version: 'v'}],
  });
  expect(
    pronunciationPlan(
      [
        {id: '1', text: 'Teferi and Ugin.', provider: 'fish'},
        {id: '2', text: 'Teferi.', provider: 'openai'},
      ],
      rules,
      fish,
    ).map(p => [p.term, p.provider, p.method]),
  ).toEqual([
    ['Teferi', 'fish', 'dictionary'],
    ['Ugin', 'fish', 'dictionary'],
    ['Teferi', 'openai', 'instructions'],
  ]);
});
