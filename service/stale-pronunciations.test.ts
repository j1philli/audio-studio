// Round 6 #2: generation, retakes and quotes use the show's live pronunciation picks; every pick change
// is recorded (show_pronunciation_choices); list_stale_pronunciations finds renderings that outlived a
// pick. Fish is a recording fixture, never the real one.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createService} from './server';
import type {AgentPrincipal} from './agent-tokens';

const source = {title: 'Official trailer', excerpt: 'Said aloud.', retrieved: 1, kind: 'owner' as const};
type Alt = {id: string; rendering: string; notation: 'respelling'; note: string; sources: (typeof source)[]};
const alt = (rendering: string): Alt => ({
  id: crypto.randomUUID(),
  rendering,
  notation: 'respelling',
  note: '',
  sources: [source],
});

/** A silent mono 44.1 kHz WAV of `seconds`. */
function silentWav(seconds: number) {
  const data = Math.round(seconds * 44100) * 2,
    wav = Buffer.alloc(44 + data);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + data, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(44100, 24);
  wav.writeUInt32LE(88200, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(data, 40);
  return wav;
}
function setup() {
  const dir = mkdtempSync(`${tmpdir()}/studio-stale-`),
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
  const app = createService({dir, token: 'stale-owner', fish: fish as any, providerKeys: {}, recognizer: null});
  // Every take is a real one-second silent WAV, so the live episode can register it as sync audio.
  app.worker.processAudio = async (_raw, staged) => {
    await Bun.write(staged, silentWav(1));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  app.worker.download = async () => new Response('fixture audio');
  const as = (principal: AgentPrincipal | null) => async (name: string, args: Record<string, unknown>) => {
    const r = (await app.registry.call(name, args, {owner: !principal, principal, requestId: 'stale'})) as any;
    return r;
  };
  const owner = as(null);
  const ok = async (name: string, args: Record<string, unknown>, by = owner) => {
    const r = await by(name, args);
    if (r.isError) throw new Error(`${name}: ${JSON.stringify(r.structuredContent ?? r.content)}`);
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
  const memory = async (showId: string) => await ok('get_show_pronunciations', {showId});
  /** Saves (or re-picks) an entry as the owner. */
  const pick = async (
    showId: string,
    entry: {id: string; term: string; alternatives: Alt[]},
    rendering: string | null,
    key: string,
  ) => {
    const m = await memory(showId),
      prior = m.pronunciations.find((e: any) => e.id === entry.id);
    return await ok('select_show_pronunciation', {
      showId,
      expectedRevision: m.revision,
      requestKey: key,
      entry: {
        id: entry.id,
        term: entry.term,
        locale: 'en-US',
        meaning: '',
        alternatives: entry.alternatives,
        chosen: rendering === null ? null : entry.alternatives.find(a => a.rendering === rendering)!.id,
        revision: prior?.revision ?? 0,
      },
    });
  };
  return {
    app,
    calls,
    as,
    owner,
    ok,
    drain,
    pick,
    close: () => {
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('pick OO-gin, prepare, re-pick OOgin: quotes, generation and retakes send OOgin; a replayed key does not', async () => {
  const t = setup();
  try {
    const show = await t.ok('save_show', {name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    const ugin = {id: crypto.randomUUID(), term: 'Ugin', alternatives: [alt('OO-gin'), alt('OOgin')]};
    await t.pick(show.id, ugin, 'OO-gin', 'p1');
    const ep = await t.ok('prepare_episode', {
      requestKey: 'e',
      showId: show.id,
      title: 'Spirit Dragon',
      script: 'Narrator: Ugin waits.\nNarrator: The spirit dragon sleeps.',
      pause: 0,
    });
    expect(ep.lines[0].sentText).toBe('OO-gin waits.');
    await t.pick(show.id, ugin, 'OOgin', 'p2');

    // The quote prices the live pick.
    const quote = await t.ok('quote_episode', {episodeId: ep.id});
    expect(quote).toBeTruthy();
    expect(t.calls.filter(c => c.dry_run).map(c => c.text)).toContain('OOgin waits.');
    // get_episode now previews what will be sent, and the episode's copy holds the live pick.
    let read = await t.ok('get_episode', {episodeId: ep.id});
    expect(read.lines[0].sentText).toBe('OOgin waits.');
    expect(read.pronunciations.map((p: any) => p.rendering)).toEqual(['OOgin']);

    await t.ok('generate_episode', {episodeId: ep.id, revision: ep.revision});
    await t.drain();
    const generated = t.calls.filter(c => !c.dry_run).map(c => c.text);
    expect(generated).toEqual(['OOgin waits.', 'The spirit dragon sleeps.']);
    expect(t.calls.some(c => c.text.includes('OO-gin'))).toBe(false);

    // A retake requested after another re-pick sends that pick and refreshes the episode's copy.
    const ugin2 = {...ugin, alternatives: [...ugin.alternatives, alt('YOO-gin')]};
    await t.pick(show.id, ugin2, 'YOO-gin', 'p3');
    const before = t.calls.length;
    await t.ok('request_line_retake', {episodeId: ep.id, lineId: '1', requestKey: 'r1', text: 'Ugin waits, still.'});
    await t.drain();
    expect(
      t.calls
        .slice(before)
        .filter(c => !c.dry_run)
        .map(c => c.text),
    ).toEqual(['YOO-gin waits, still.']);
    read = await t.ok('get_episode', {episodeId: ep.id});
    expect(read.pronunciations.map((p: any) => p.rendering)).toEqual(['YOO-gin']);

    // Re-pick OOgin, then replay the retake key: the original take comes back, nothing is sent.
    await t.pick(show.id, ugin2, 'OOgin', 'p4');
    const replayFrom = t.calls.length,
      takes = t.app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get() as {n: number};
    const replay = await t.ok('request_line_retake', {
      episodeId: ep.id,
      lineId: '1',
      requestKey: 'r1',
      text: 'Ugin waits, still.',
    });
    await t.drain();
    expect(t.calls.length).toBe(replayFrom);
    expect((t.app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get() as {n: number}).n).toBe(takes.n);
    const retake = replay.takes.find((k: any) => k.text === 'Ugin waits, still.');
    expect(JSON.parse(t.app.store.job(retake.id)!.args).text).toBe('YOO-gin waits, still.');
    // A new key does send the live pick.
    await t.ok('request_line_retake', {episodeId: ep.id, lineId: '1', requestKey: 'r2', text: 'Ugin waits.'});
    await t.drain();
    expect(t.calls.at(-1)!.text).toBe('OOgin waits.');
  } finally {
    t.close();
  }
}, 30000);

test('every pick change is recorded with who made it; agents add a name and its pick in one call', async () => {
  const t = setup();
  let clock = 1_800_000_000_000;
  (t.app.creative.resources as any).now = () => ++clock;
  const agent: AgentPrincipal = {
    kind: 'agent',
    id: 'conn-podbot',
    label: 'Pod Bot',
    scopes: ['read', 'propose', 'generate'],
    resources: null,
  };
  const podbot = t.as(agent);
  try {
    const show = await t.ok('save_show', {name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    const ajani = {id: crypto.randomUUID(), term: 'Ajani', alternatives: [alt('UhJahnee'), alt('AhJahnee')]};
    // A brand-new name with its pick, in one select_show_pronunciation call (generate scope).
    const added = await t.ok(
      'select_show_pronunciation',
      {
        showId: show.id,
        expectedRevision: 0,
        requestKey: 'a1',
        entry: {
          id: ajani.id,
          term: 'Ajani',
          locale: 'en-US',
          meaning: 'Leonin planeswalker',
          alternatives: ajani.alternatives,
          chosen: ajani.alternatives[0].id,
          revision: 0,
        },
      },
      podbot,
    );
    expect(added.pronunciations[0]).toMatchObject({chosen: ajani.alternatives[0].id, chosenBy: {kind: 'agent'}});
    expect(added.affected).toEqual({episodes: 0, lines: 0, byEpisode: []});
    // The agent changes its own earlier pick.
    const changed = await t.ok(
      'select_show_pronunciation',
      {
        showId: show.id,
        expectedRevision: 1,
        requestKey: 'a2',
        entry: {...added.pronunciations[0], chosen: ajani.alternatives[1].id},
      },
      podbot,
    );
    expect(changed.revision).toBe(2);
    // The owner drops the old alternative (an evidence edit, not a pick change: no history row).
    await t.ok('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 2,
      requestKey: 'o1',
      entry: {...changed.pronunciations[0], alternatives: [ajani.alternatives[1]]},
    });
    // Owner bulk saves record pick changes too.
    const beleren = {id: crypto.randomUUID(), term: 'Beleren', alternatives: [alt('Bell-er-in'), alt('Bellerin')]};
    await t.ok('save_pronunciation_evidence_bulk', {
      showId: show.id,
      expectedRevision: 3,
      requestKey: 'b1',
      entries: [
        {
          id: beleren.id,
          term: 'Beleren',
          locale: 'en-US',
          meaning: '',
          alternatives: beleren.alternatives,
          chosen: beleren.alternatives[0].id,
          revision: 0,
        },
      ],
    });
    const rows = t.app.creative.resources.choices(show.id);
    expect(rows).toEqual([
      {
        show: show.id,
        entryId: ajani.id,
        term: 'Ajani',
        alternativeId: ajani.alternatives[0].id,
        rendering: 'UhJahnee',
        notation: 'respelling',
        previousAlternativeId: null,
        previousRendering: null,
        chosenBy: {kind: 'agent', connection: 'conn-podbot', label: 'Pod Bot'},
        chosenAt: rows[0].chosenAt,
        memoryRevision: 1,
      },
      {
        show: show.id,
        entryId: ajani.id,
        term: 'Ajani',
        alternativeId: ajani.alternatives[1].id,
        rendering: 'AhJahnee',
        notation: 'respelling',
        previousAlternativeId: ajani.alternatives[0].id,
        previousRendering: 'UhJahnee',
        chosenBy: {kind: 'agent', connection: 'conn-podbot', label: 'Pod Bot'},
        chosenAt: rows[1].chosenAt,
        memoryRevision: 2,
      },
      {
        show: show.id,
        entryId: beleren.id,
        term: 'Beleren',
        alternativeId: beleren.alternatives[0].id,
        rendering: 'Bell-er-in',
        notation: 'respelling',
        previousAlternativeId: null,
        previousRendering: null,
        chosenBy: {kind: 'owner'},
        chosenAt: rows[2].chosenAt,
        memoryRevision: 4,
      },
    ]);
    expect(rows[1].chosenAt).toBeGreaterThan(rows[0].chosenAt);
    // Owner picks stay owner-only.
    const blocked = await podbot('select_show_pronunciation', {
      showId: show.id,
      expectedRevision: 4,
      requestKey: 'a3',
      entry: {
        ...(await t.ok('get_show_pronunciations', {showId: show.id})).pronunciations.find(
          (e: any) => e.id === beleren.id,
        ),
        chosen: beleren.alternatives[1].id,
      },
    });
    expect(blocked.structuredContent.code).toBe('owner_choice');
    expect(t.app.creative.resources.choices(show.id)).toHaveLength(3);
    // The app-facing entry gains no fields.
    const entry = (await t.ok('get_show_pronunciations', {showId: show.id})).pronunciations[0];
    expect(Object.keys(entry).sort()).toEqual(
      [
        'alternatives',
        'chosen',
        'chosenAt',
        'chosenBy',
        'id',
        'locale',
        'meaning',
        'revision',
        'status',
        'term',
      ].sort(),
    );
  } finally {
    t.close();
  }
});

/** A 120-line v5-shaped episode: lift lines carry written-in respellings; L27/L66 carry the term. */
function v5Script() {
  const lines: string[] = [];
  for (let n = 1; n <= 120; n++) {
    let text = `Line ${n} of the story.`;
    if ([2, 3, 99, 104, 116, 118].includes(n))
      text = `<slow>Then the mind mage</slow> Bell-er-in <slow>spoke ${n}.</slow>`;
    if ([27, 66].includes(n)) text = `Jace Beleren listened, ${n}.`;
    if ([8, 54].includes(n)) text = `<slow>The spirit dragon</slow> OO-gin’s <slow>eye ${n}.</slow>`;
    if (n === 71) text = 'Ajani roared.';
    lines.push('Narrator: ' + text);
  }
  return lines.join('\n');
}

test('v5 evidence: every stale form across episodes, the retake set, affected counts and paging', async () => {
  const t = setup();
  try {
    const show = await t.ok('save_show', {name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    const ugin = {id: crypto.randomUUID(), term: 'Ugin', alternatives: [alt('OO-gin'), alt('OOgin')]},
      beleren = {id: crypto.randomUUID(), term: 'Beleren', alternatives: [alt('Bell-er-in'), alt('Bellerin')]},
      ajani = {id: crypto.randomUUID(), term: 'Ajani', alternatives: [alt('UhJahnee'), alt('AhJahnee')]};
    await t.pick(show.id, ugin, 'OO-gin', 'u1');
    await t.pick(show.id, beleren, 'Bell-er-in', 'b1');
    await t.pick(show.id, ajani, 'UhJahnee', 'a1');
    const v5 = await t.ok('prepare_episode', {
      requestKey: 'v5',
      showId: show.id,
      title: 'Jace 3 v5',
      script: v5Script(),
    });
    await t.ok('generate_episode', {episodeId: v5.id, revision: v5.revision});
    await t.drain();
    // A second episode, generated with the old picks too.
    const other = await t.ok('prepare_episode', {
      requestKey: 'other',
      showId: show.id,
      title: 'Ugin Rising',
      script: 'Narrator: Ugin woke.\nNarrator: Nothing else.',
    });
    await t.ok('generate_episode', {episodeId: other.id, revision: other.revision});
    await t.drain();
    // An unused alternate take of v5 L5 that says OO-gin, never adopted.
    await t.ok('request_line_retake', {episodeId: v5.id, lineId: '5', requestKey: 'alt5', text: 'Ugin, line 5.'});
    await t.drain();
    // A draft (never generated) with a written-in respelling.
    const draft = await t.ok('prepare_episode', {
      requestKey: 'draft',
      showId: show.id,
      title: 'Draft',
      script: 'Narrator: Bell-er-in again.',
    });

    // The picks change: OO-gin → OOgin, Bell-er-in → Bellerin, and Ajani → AhJahnee with UhJahnee dropped.
    const changed = await t.pick(show.id, ugin, 'OOgin', 'u2');
    expect(changed.affected).toEqual({
      episodes: 2,
      lines: 3,
      byEpisode: [
        {episodeId: v5.id, lineIds: ['8', '54']},
        {episodeId: other.id, lineIds: ['1']},
      ],
    });
    const bel = await t.pick(show.id, beleren, 'Bellerin', 'b2');
    expect(bel.affected).toEqual({
      episodes: 1,
      lines: 8,
      byEpisode: [{episodeId: v5.id, lineIds: ['2', '3', '27', '66', '99', '104', '116', '118']}],
    });
    await t.pick(show.id, {...ajani, alternatives: [ajani.alternatives[1]]}, 'AhJahnee', 'a2');

    const all = await t.ok('list_stale_pronunciations', {showId: show.id});
    expect(all.retakeSet).toEqual([
      {episodeId: v5.id, lineIds: ['2', '3', '8', '27', '54', '66', '71', '99', '104', '116', '118']},
      {episodeId: other.id, lineIds: ['1']},
    ]);
    const at = (lineId: string, where: string, episodeId = v5.id) =>
      all.items.filter((i: any) => i.episodeId === episodeId && i.lineId === lineId && i.where === where);
    // A written-in lift line: line text (with the canonical suggestion) and the sent text.
    expect(at('2', 'line-text')).toEqual([
      {
        episodeId: v5.id,
        episodeTitle: 'Jace 3 v5',
        lineId: '2',
        speaker: 'Narrator',
        jobId: expect.any(String),
        term: 'Beleren',
        entryId: beleren.id,
        chosen: 'Bellerin',
        found: 'Bell-er-in',
        where: 'line-text',
        suggestedText: '<slow>Then the mind mage</slow> Beleren <slow>spoke 2.</slow>',
      },
    ]);
    expect(at('2', 'sent-text').map((i: any) => [i.found, i.suggestedText])).toEqual([['Bell-er-in', null]]);
    expect(at('8', 'line-text')[0].suggestedText).toBe('<slow>The spirit dragon</slow> Ugin’s <slow>eye 8.</slow>');
    // The unslowed term lines: only the text sent is stale.
    for (const id of ['27', '66']) {
      expect(at(id, 'line-text')).toEqual([]);
      expect(at(id, 'sent-text').map((i: any) => [i.term, i.found])).toEqual([['Beleren', 'Bell-er-in']]);
    }
    // L71 said UhJahnee; the alternative is gone, the choice history still knows it.
    expect(at('71', 'sent-text').map((i: any) => [i.term, i.chosen, i.found])).toEqual([
      ['Ajani', 'AhJahnee', 'UhJahnee'],
    ]);
    // Cross-episode: the other episode's line and every episode's captured picks.
    expect(at('1', 'sent-text', other.id).map((i: any) => i.found)).toEqual(['OO-gin']);
    const snapshots = all.items.filter((i: any) => i.where === 'episode-snapshot');
    expect(new Set(snapshots.map((i: any) => i.episodeId))).toEqual(new Set([v5.id, other.id, draft.id]));
    expect(snapshots.every((i: any) => i.lineId === null && i.jobId === null)).toBe(true);
    // The draft's written-in respelling is listed, but adds no retake.
    expect(all.items.filter((i: any) => i.episodeId === draft.id && i.where === 'line-text')).toEqual([
      expect.objectContaining({lineId: '1', jobId: null, found: 'Bell-er-in', suggestedText: 'Beleren again.'}),
    ]);
    // The unused alternate take is listed separately.
    expect(all.unusedTakes).toEqual([
      expect.objectContaining({episodeId: v5.id, lineId: '5', term: 'Ugin', found: 'OO-gin', where: 'sent-text'}),
    ]);
    expect(all.summary).toMatchObject({
      episodes: 2,
      lines: 12,
      unusedTakes: 1,
      byWhere: {'line-text': 9, 'sent-text': 12, 'episode-snapshot': 9},
    });
    expect(all.items).toHaveLength(30);
    expect(all.nextCursor).toBeNull();

    // terms narrows; episodeId narrows.
    const ajaniOnly = await t.ok('list_stale_pronunciations', {showId: show.id, terms: ['ajani']});
    expect(ajaniOnly.retakeSet).toEqual([{episodeId: v5.id, lineIds: ['71']}]);
    const oneEpisode = await t.ok('list_stale_pronunciations', {showId: show.id, episodeId: other.id});
    expect(oneEpisode.retakeSet).toEqual([{episodeId: other.id, lineIds: ['1']}]);

    // Paging: the same items in pages, with the totals on every page.
    (t.app as any).staleAudit.pageSize = 10;
    const pages: any[] = [];
    let cursor: string | undefined;
    do {
      const page = await t.ok('list_stale_pronunciations', {showId: show.id, ...(cursor ? {cursor} : {})});
      pages.push(page);
      expect(page.retakeSet).toEqual(all.retakeSet);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(pages.map(p => p.items.length)).toEqual([10, 10, 10]);
    expect(pages.flatMap(p => p.items)).toEqual(all.items);
    // A cursor from another query is refused.
    const wrong = await t.owner('list_stale_pronunciations', {
      showId: show.id,
      episodeId: v5.id,
      cursor: pages[0].nextCursor,
    });
    expect(wrong.structuredContent.code).toBe('invalid_cursor');

    // Nothing was queued by the audit.
    const jobs = (t.app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get() as {n: number}).n;
    await t.ok('list_stale_pronunciations', {showId: show.id});
    expect((t.app.store.db.query('SELECT COUNT(*) AS n FROM jobs').get() as {n: number}).n).toBe(jobs);

    // After retaking L71 with the live pick, it leaves the retake set.
    await t.ok('request_line_retake', {episodeId: v5.id, lineId: '71', requestKey: 'fix71', text: 'Ajani roared.'});
    await t.drain();
    const takes = await t.ok('list_line_takes', {episodeId: v5.id, lineId: '71', limit: 0});
    const fresh = takes.takes.find((k: any) => !k.adopted && k.requestKey === 'fix71' && k.status === 'succeeded');
    await t.ok('adopt_line_take', {
      episodeId: v5.id,
      lineId: '71',
      takeId: fresh.id,
      expectedAudioRevision: takes.audioRevision,
    });
    const after = await t.ok('list_stale_pronunciations', {showId: show.id, terms: ['Ajani']});
    expect(after.retakeSet).toEqual([]);
    // The replaced take is now an unused alternate.
    expect(after.unusedTakes.map((u: any) => [u.lineId, u.found])).toEqual([['71', 'UhJahnee']]);
  } finally {
    t.close();
  }
}, 60000);

test('list_stale_pronunciations is read scope and refuses shows and episodes outside the credential', async () => {
  const t = setup();
  try {
    const a = await t.ok('save_show', {name: 'A', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]}),
      b = await t.ok('save_show', {name: 'B', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    const epB = await t.ok('prepare_episode', {requestKey: 'b', showId: b.id, title: 'B', script: 'Narrator: Hi.'});
    const reader = t.as({
      kind: 'agent',
      id: 'conn-reader',
      label: 'Reader',
      scopes: ['read'],
      resources: {shows: [a.id], episodes: []},
    });
    const own = await reader('list_stale_pronunciations', {showId: a.id});
    expect(own.isError).toBeUndefined();
    expect(own.structuredContent).toMatchObject({items: [], retakeSet: [], unusedTakes: [], nextCursor: null});
    expect((await reader('list_stale_pronunciations', {showId: b.id})).isError).toBe(true);
    // An episode of another show, named under an allowed show, is refused too.
    expect((await reader('list_stale_pronunciations', {showId: a.id, episodeId: epB.id})).isError).toBe(true);
    const owner = await t.owner('list_stale_pronunciations', {showId: a.id, episodeId: epB.id});
    expect(owner.structuredContent.code).toBe('episode_show_mismatch');
  } finally {
    t.close();
  }
});
