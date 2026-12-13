// Round 6: the recently used music guard. Music usage is derived on read from each episode's stored script (no
// table, so existing episodes are covered and nothing can drift). lint_script_markup, prepare_episode, get_episode
// and quote_episode report musicReuse warnings (never blocking) when a track in the script was used in the show's
// last N other episodes (re-prepares of the same title count once); save_show sets N (musicReuseWindow, default
// 1, 0 = off); list_music_usage lists each track's history. Fish is a fixture and is never called.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import type {AgentPrincipal} from './agent-tokens';
import {type MusicUsage, scriptMusicUses, versionGroup} from './music-usage';
import {answer} from '../studio/app';
import type {Storage, Store} from '../studio/app.contract.d.ts';

const THEME = '11111111-1111-4111-8111-111111111111',
  LIGHT = '22222222-2222-4222-8222-222222222222',
  STING = '33333333-3333-4333-8333-333333333333';

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-music-usage-'));
  const calls: unknown[] = [];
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
    call: async (...args: unknown[]) => {
      calls.push(args);
      return {content: [], structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  };
  const app = createService({dir, token: 'music-usage-owner', fish: fish as any, providerKeys: {}, recognizer: null});
  const track = (id: string, title: string) =>
    app.store.db.query("INSERT INTO music_imports VALUES(?,'openverse',?,'ready',?,'')").run(
      'k-' + id,
      id,
      JSON.stringify({
        id,
        src: `music/${id}.wav`,
        duration: 120,
        peaks: [0, 1],
        audio: {hash: id.replaceAll('-', '').padEnd(64, '0'), bytes: 10},
        credit: {
          id,
          catalog: 'openverse',
          title,
          creator: 'Composer',
          source: 'https://openverse.org/audio/' + id,
          license: 'CC BY',
          licenseVersion: '4.0',
          licenseURL: 'https://creativecommons.org/licenses/by/4.0/',
          attribution: '',
          retrieved: 1,
        },
      }),
    );
  track(THEME, 'Signal Theme');
  track(LIGHT, 'Last and First Light');
  track(STING, 'Bright Sting');
  const principal = (
    scopes: AgentPrincipal['scopes'],
    resources: AgentPrincipal['resources'] = null,
  ): AgentPrincipal => ({
    kind: 'agent',
    id: 'conn-' + scopes.join('-') + (resources ? '-scoped' : ''),
    label: 'Pod Bot',
    scopes,
    resources,
  });
  const podbot = principal(['read', 'propose', 'generate']);
  const owner = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'music-usage'})) as any;
  const as = async (p: AgentPrincipal, name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: false, principal: p, requestId: 'music-usage'})) as any;
  const agent = (name: string, args: Record<string, unknown>) => as(podbot, name, args);
  let clock = Date.UTC(2026, 10, 1);
  /** Prepares an episode (owner) at a controlled created time, one day after the last. */
  const prepare = async (showId: string, title: string, script: string, extra: Record<string, unknown> = {}) => {
    const now = Date.now;
    clock += 86_400_000;
    Date.now = () => clock;
    try {
      const reply = await owner('prepare_episode', {
        requestKey: 'k-' + crypto.randomUUID(),
        showId,
        title,
        script,
        ...extra,
      });
      if (reply.isError) throw new Error(JSON.stringify(reply.structuredContent));
      return reply.structuredContent;
    } finally {
      Date.now = now;
    }
  };
  const show = async (name: string, extra: Record<string, unknown> = {}) =>
    (
      await owner('save_show', {
        name,
        cast: [
          {name: 'Maya', voiceId: 'maya', personality: ''},
          {name: 'Eli', voiceId: 'eli', personality: ''},
        ],
        ...extra,
      })
    ).structuredContent;
  return {
    app,
    calls,
    owner,
    agent,
    as,
    principal,
    prepare,
    show,
    close: () => (app.store.db.close(), rmSync(dir, {recursive: true, force: true})),
  };
}
const bed = (track: string, line = 'Maya: Welcome back.') =>
  `[MUSIC: ${track} | bed start]\n${line}\n[MUSIC: ${track} | bed stop]\nEli: Thanks for listening.`;

test('version groups: trim, case-insensitive, a trailing version marker stripped', () => {
  const group = versionGroup('Jace Beleren, Part 3: The Theorist');
  for (const title of [
    'Jace Beleren, Part 3: The Theorist',
    '  jace beleren, part 3: the theorist ',
    'Jace Beleren, Part 3: The Theorist v5',
    'Jace Beleren, Part 3: The Theorist V12',
    'Jace Beleren, Part 3: The Theorist (v5)',
    'Jace Beleren, Part 3: The Theorist [v4]',
    'Jace Beleren, Part 3: The Theorist - v4',
    'Jace Beleren, Part 3: The Theorist — v4.1',
    'Jace Beleren, Part 3: The Theorist (v6 Headroom)',
    'Jace Beleren, Part 3: The Theorist version 2',
    'Jace Beleren,  Part 3:  The Theorist',
  ])
    expect([title, versionGroup(title)]).toEqual([title, group]);
  // Different episodes stay apart: the part number and words that merely end in v + digits are kept.
  expect(versionGroup('Jace Beleren, Part 2: Keep Watch')).not.toBe(group);
  expect(versionGroup('Jace 3')).not.toBe(versionGroup('Jace 2'));
  expect(versionGroup('Jace 3 v5')).toBe(versionGroup('Jace 3'));
  expect(versionGroup('Rev5')).toBe('rev5');
  expect(versionGroup('v5')).toBe('v5');
});

test('cue parsing to usage: roles, order, structured cues, moves and stops not counted', () => {
  const uses = scriptMusicUses(
    [
      '[MUSIC: Signal Theme | intro]',
      'Maya: Hello.',
      `[MUSIC: ${LIGHT} | bed start | level auto]`,
      'Eli: Under the bed.',
      `[MUSIC: ${LIGHT} | swell +6dB over 2]`,
      'Maya: Still under.',
      `[MUSIC: ${LIGHT} | bed stop]`,
      '[MUSIC: Bright Sting | sting]',
      'Eli: Bye.',
      '[MUSIC: Signal Theme | outro]',
    ].join('\n'),
    [{afterLine: 1, kind: 'music', music: {ref: 'Unknown Track', action: 'sting'}}],
  );
  expect(uses.map(u => [u.ref, u.role, u.afterLine, u.cueIndex])).toEqual([
    ['Signal Theme', 'intro', 0, 0],
    [LIGHT, 'bed', 1, 1],
    ['Unknown Track', 'sting', 1, 2],
    ['Bright Sting', 'sting', 3, 3],
    ['Signal Theme', 'outro', 4, 4],
  ]);
});

test('list_music_usage resolves ids and titles like prepare, keeps unresolved cues, and covers existing episodes', async () => {
  const t = setup();
  try {
    const a = await t.show('Lore'),
      b = await t.show('Other');
    const e1 = await t.prepare(
      a.id,
      'Part 1',
      `[MUSIC: signal theme | intro]\nMaya: Hi.\n[MUSIC: ${LIGHT} | bed start]\nEli: Bed.\n[MUSIC: ${LIGHT} | bed stop]\n[MUSIC: Missing Song | sting]`,
    );
    const e2 = await t.prepare(b.id, 'Elsewhere', bed('Signal Theme'));
    const reply = await t.agent('list_music_usage', {});
    expect(reply.isError).toBeUndefined();
    const page = reply.structuredContent;
    expect(page.summary).toEqual({episodes: 2, tracks: 3});
    const byTitle = Object.fromEntries(page.items.map((i: any) => [i.title, i]));
    expect(byTitle['Signal Theme']).toMatchObject({trackId: THEME, resolved: true});
    expect(byTitle['Signal Theme'].uses.map((u: any) => [u.episodeId, u.role, u.showId, u.showTitle])).toEqual([
      [e1.id, 'intro', a.id, 'Lore'],
      [e2.id, 'bed', b.id, 'Other'],
    ]);
    expect(byTitle['Last and First Light'].uses).toEqual([
      expect.objectContaining({episodeId: e1.id, episodeTitle: 'Part 1', role: 'bed', created: expect.any(Number)}),
    ]);
    expect(byTitle['Missing Song']).toMatchObject({trackId: null, resolved: false});
    // Filters: trackId, query (title, case-insensitive) and showId.
    const theme = (await t.agent('list_music_usage', {trackId: THEME})).structuredContent;
    expect(theme.items.map((i: any) => i.title)).toEqual(['Signal Theme']);
    expect((await t.agent('list_music_usage', {query: 'LIGHT'})).structuredContent.items).toHaveLength(1);
    const lore = (await t.agent('list_music_usage', {showId: b.id})).structuredContent;
    expect(lore.summary).toEqual({episodes: 1, tracks: 1});
    expect(lore.items[0].uses.map((u: any) => u.episodeId)).toEqual([e2.id]);
    // Paging.
    const first = (await t.agent('list_music_usage', {limit: 2})).structuredContent;
    expect(first.items).toHaveLength(2);
    const second = (await t.agent('list_music_usage', {limit: 2, cursor: first.nextCursor})).structuredContent;
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((i: any) => i.title)).size).toBe(3);
    expect(t.calls).toHaveLength(0);
  } finally {
    t.close();
  }
});

test('a new script in lint warns about the last episode’s bed; window 0 turns it off', async () => {
  const t = setup();
  try {
    const s = await t.show('Lore');
    const last = await t.prepare(s.id, 'Part 1', bed('Last and First Light'));
    const lint = (await t.agent('lint_script_markup', {showId: s.id, script: bed(LIGHT)})).structuredContent;
    expect(lint.musicReuse.window).toBe(1);
    expect(lint.musicReuse.warnings).toEqual([
      expect.objectContaining({
        trackId: LIGHT,
        title: 'Last and First Light',
        role: 'bed',
        afterLine: 0,
        cueIndex: 0,
        usedIn: [{episodeId: last.id, title: 'Part 1', created: last.created, role: 'bed'}],
      }),
    ]);
    // Never a blocking lint finding and never counted in markupSummary.
    expect(lint.findings).toEqual([]);
    expect(lint.summary.blocking).toBe(0);
    expect(lint.summary.warnings).toBe(0);
    // An unrelated track does not warn.
    expect(
      (await t.agent('lint_script_markup', {showId: s.id, script: bed('Signal Theme')})).structuredContent.musicReuse
        .warnings,
    ).toEqual([]);
    // Window 0: off.
    await t.owner('save_show', {
      showId: s.id,
      expectedRevision: s.revision,
      name: s.name,
      cast: s.cast,
      musicReuseWindow: 0,
    });
    expect(
      (await t.agent('lint_script_markup', {showId: s.id, script: bed(LIGHT)})).structuredContent.musicReuse,
    ).toEqual({window: 0, warnings: [], previous: []});
  } finally {
    t.close();
  }
});

test('window N = 1 and 2 over the show’s previous episodes; re-prepares of the same title count once', async () => {
  const t = setup();
  try {
    const s = await t.show('Lore');
    const p1 = await t.prepare(s.id, 'Part 1', bed('Signal Theme'));
    const p2 = await t.prepare(s.id, 'Part 2', bed('Bright Sting'));
    // Part 3 is prepared twice (v4, v5): both use the Light bed, and the versions never warn each other.
    const v4 = await t.prepare(s.id, 'Part 3 v4', bed('Last and First Light'));
    const v5 = await t.prepare(s.id, 'Part 3 (v5)', bed('Last and First Light'));
    expect(v4.musicReuse.warnings).toEqual([]);
    expect(v5.musicReuse.warnings).toEqual([]);
    expect(v5.musicReuse.previous.map((p: any) => p.episodeId)).toEqual([p2.id]);
    // Part 4 reuses the Light bed and the theme. N = 1: the last other episode is Part 3 (as its latest record, v5).
    const script = `${bed('Last and First Light')}\n[MUSIC: Signal Theme | outro]`;
    const p4 = await t.prepare(s.id, 'Part 4', script);
    expect(p4.musicReuse.window).toBe(1);
    expect(p4.musicReuse.previous.map((p: any) => p.episodeId)).toEqual([v5.id]);
    expect(p4.musicReuse.warnings).toEqual([
      expect.objectContaining({trackId: LIGHT, role: 'bed', usedIn: [expect.objectContaining({episodeId: v5.id})]}),
    ]);
    // N = 2 adds Part 2 (no shared music). N = 3 adds Part 1 (the theme, used there as a bed).
    for (const [window, previous] of [
      [2, [p2.id, v5.id]],
      [3, [p1.id, p2.id, v5.id]],
    ] as const) {
      const current = (await t.owner('list_shows', {})).structuredContent.items.find((x: any) => x.id === s.id);
      const saved = await t.owner('save_show', {
        showId: s.id,
        expectedRevision: current.revision,
        name: s.name,
        cast: s.cast,
        musicReuseWindow: window,
      });
      expect(saved.structuredContent.musicReuseWindow).toBe(window);
      const read = (await t.agent('get_episode', {episodeId: p4.id})).structuredContent.musicReuse;
      expect(read.window).toBe(window);
      expect(read.previous.map((p: any) => p.episodeId)).toEqual(previous);
      expect(
        read.warnings.map((w: any) => [w.trackId, w.role, w.usedIn.map((u: any) => [u.episodeId, u.role])]),
      ).toEqual(
        window === 2
          ? [[LIGHT, 'bed', [[v5.id, 'bed']]]]
          : [
              [LIGHT, 'bed', [[v5.id, 'bed']]],
              [THEME, 'outro', [[p1.id, 'bed']]],
            ],
      );
    }
    // An existing episode only looks back from its own created time: Part 2 sees Part 1 only.
    const early = (await t.agent('get_episode', {episodeId: p2.id})).structuredContent.musicReuse;
    expect(early.previous.map((p: any) => p.episodeId)).toEqual([p1.id]);
    // quote_episode carries it too.
    const quote = await t.agent('quote_episode', {episodeId: p4.id});
    expect(quote.structuredContent.musicReuse.window).toBe(3);
    // lint with the episode's title excludes its own group; with episodeId, its own created time applies.
    const lintTitled = (await t.agent('lint_script_markup', {showId: s.id, script: bed(LIGHT), title: 'Part 3 v6'}))
      .structuredContent.musicReuse;
    expect(lintTitled.previous.map((p: any) => p.episodeId)).toEqual([p1.id, p2.id, p4.id]);
    const lintEpisode = (await t.agent('lint_script_markup', {episodeId: v4.id, script: bed('Bright Sting')}))
      .structuredContent.musicReuse;
    expect(lintEpisode.previous.map((p: any) => p.episodeId)).toEqual([p1.id, p2.id]);
    expect(lintEpisode.warnings.map((w: any) => w.trackId)).toEqual([STING]);
  } finally {
    t.close();
  }
});

test('draft updates are re-checked; deleted episodes and other shows never warn but other shows appear in history', async () => {
  const t = setup();
  try {
    const s = await t.show('Lore'),
      other = await t.show('Other');
    const gone = await t.prepare(s.id, 'Part 1', bed('Bright Sting'));
    await t.prepare(other.id, 'Elsewhere', bed('Signal Theme'));
    expect((await t.owner('delete_episode', {episodeId: gone.id})).isError).toBeUndefined();
    const draft = await t.prepare(s.id, 'Part 2', bed('Bright Sting'));
    expect(draft.musicReuse.warnings).toEqual([]);
    expect(draft.musicReuse.previous).toEqual([]);
    const kept = await t.prepare(s.id, 'Part 3', bed('Last and First Light'));
    expect(kept.musicReuse.warnings).toEqual([]);
    // A draft update re-checks: Part 3 now cites Part 2's sting... but Part 2 is before it, so it warns.
    const updated = (
      await t.owner('prepare_episode', {episodeId: kept.id, expectedRevision: 1, script: bed('Bright Sting')})
    ).structuredContent;
    expect(updated.musicReuse.warnings.map((w: any) => [w.trackId, w.usedIn[0].episodeId])).toEqual([
      [STING, draft.id],
    ]);
    // The other show's theme does not warn in this show.
    expect(
      (await t.agent('lint_script_markup', {showId: s.id, script: bed('Signal Theme')})).structuredContent.musicReuse
        .warnings,
    ).toEqual([]);
    // History: all shows by default (the deleted episode is excluded, as list_episodes excludes it).
    const history = (await t.agent('list_music_usage', {})).structuredContent;
    const sting = history.items.find((i: any) => i.trackId === STING);
    expect(sting.uses.map((u: any) => u.episodeId)).toEqual([draft.id, kept.id]);
    const theme = history.items.find((i: any) => i.trackId === THEME);
    expect(theme.uses.map((u: any) => u.showTitle)).toEqual(['Other']);
    // A deleted show's episodes disappear from history too.
    t.app.production.deleteShow(other.id);
    const after = (await t.agent('list_music_usage', {})).structuredContent;
    expect(after.items.find((i: any) => i.trackId === THEME)).toBeUndefined();
  } finally {
    t.close();
  }
});

test('never blocks: generate_episode succeeds with musicReuse warnings; no real provider is reachable', async () => {
  const t = setup();
  try {
    const s = await t.show('Lore');
    await t.prepare(s.id, 'Part 1', bed('Last and First Light'));
    const next = await t.prepare(s.id, 'Part 2', bed('Last and First Light'));
    expect(next.musicReuse.warnings).toHaveLength(1);
    // Preparing, reading and linting with warnings never reached a provider.
    expect(t.calls).toHaveLength(0);
    const generated = await t.agent('generate_episode', {episodeId: next.id, revision: 1});
    expect(generated.isError).toBeUndefined();
    expect(
      (t.app.store.db.query('SELECT COUNT(*) AS n FROM episode_lines WHERE episode=?').get(next.id) as {n: number}).n,
    ).toBe(2);
    // After queueing, the background worker submits only to the Fish fixture (never a real provider).
  } finally {
    t.close();
  }
});

test('musicReuseWindow round-trips through save_show and keeps the app’s show parsing working', async () => {
  const t = setup();
  try {
    const s = await t.show('Lore', {musicReuseWindow: 3});
    expect(s.musicReuseWindow).toBe(3);
    // Omitted keeps it; out of range is refused; null restores the default (1, absent from the show).
    const kept = (await t.owner('save_show', {showId: s.id, expectedRevision: s.revision, name: 'Lore', cast: s.cast}))
      .structuredContent;
    expect(kept.musicReuseWindow).toBe(3);
    const bad = await t.owner('save_show', {
      showId: s.id,
      expectedRevision: kept.revision,
      name: 'Lore',
      cast: s.cast,
      musicReuseWindow: 21,
    });
    expect(bad.isError).toBe(true);
    const listed = (await t.agent('list_shows', {})).structuredContent.items[0];
    expect(listed.musicReuseWindow).toBe(3);
    // The app reads shows through /v1/library and adopts a cloud show: the extra key must not break it.
    const server = Bun.serve({port: 0, fetch: t.app.fetch});
    try {
      const m = memory();
      m.store.set('trial.service', 'music-usage-owner');
      const refreshed = await answer('refreshProduction', [server.url.origin, '', 'stamp-1'], m.store, m.storage);
      expect(refreshed.ok).toBe(true);
      const view = await answer('production', [], m.store, m.storage);
      expect(view.cloudShows.map((x: any) => x.name)).toContain('Lore');
      const adopted = await answer('cloudCast', ['1', '1', s.id, 'stamp-2'], m.store, m.storage);
      expect(adopted.ok).toBe(true);
      expect((await answer('production', [], m.store, m.storage)).cast.map((c: any) => c.name)).toEqual([
        'Maya',
        'Eli',
      ]);
    } finally {
      server.stop(true);
    }
    const reset = (
      await t.owner('save_show', {
        showId: s.id,
        expectedRevision: kept.revision,
        name: 'Lore',
        cast: s.cast,
        musicReuseWindow: null,
      })
    ).structuredContent;
    expect(reset.musicReuseWindow).toBeUndefined();
    expect(
      (await t.agent('lint_script_markup', {showId: s.id, script: bed(LIGHT)})).structuredContent.musicReuse.window,
    ).toBe(1);
  } finally {
    t.close();
  }
});

test('scope: a show-scoped credential sees only its own shows’ uses and cannot name another show', async () => {
  const t = setup();
  try {
    const a = await t.show('Mine'),
      b = await t.show('Theirs');
    await t.prepare(a.id, 'Mine 1', bed('Signal Theme'));
    await t.prepare(b.id, 'Theirs 1', bed('Signal Theme'));
    await t.prepare(b.id, 'Theirs 2', bed('Bright Sting'));
    const scoped = t.principal(['read'], {shows: [a.id], episodes: []});
    const all = (await t.as(scoped, 'list_music_usage', {})).structuredContent;
    expect(all.summary).toEqual({episodes: 1, tracks: 1});
    expect(all.items.flatMap((i: any) => i.uses.map((u: any) => u.showId))).toEqual([a.id]);
    const denied = await t.as(scoped, 'list_music_usage', {showId: b.id});
    expect(denied.structuredContent.code).toBe('out_of_scope');
  } finally {
    t.close();
  }
});

test('performance: usage over about 100 long episodes stays well under the 100 ms budget', async () => {
  const t = setup();
  try {
    const s = await t.show('Lore');
    // A realistic library: 40 more tracks, each row with 480 peaks and two 5-minute 0.1 s envelopes.
    for (let i = 0; i < 40; i++) {
      const id = crypto.randomUUID();
      t.app.store.db.query("INSERT INTO music_imports VALUES(?,'owner',?,'ready',?,'')").run(
        'big-' + i,
        id,
        JSON.stringify({
          id,
          src: `music/${id}.wav`,
          duration: 300,
          peaks: Array.from({length: 480}, (_, k) => Math.round(Math.abs(Math.sin(k)) * 1e6) / 1e6),
          envelope: {momentary: 'Ab'.repeat(3000), peak: 'Cd'.repeat(3000)},
          loudness: {integrated: -16.2, truePeak: -1.4},
          audio: {hash: 'f'.repeat(64), bytes: 52_000_000},
          credit: {
            id,
            catalog: 'openverse',
            title: 'Library track ' + i,
            creator: 'Composer',
            source: 'https://openverse.org/audio/' + id,
            license: 'CC BY',
            licenseVersion: '4.0',
            licenseURL: 'https://creativecommons.org/licenses/by/4.0/',
            attribution: '',
            retrieved: 1,
          },
        }),
      );
    }
    const tracks = ['Signal Theme', LIGHT, 'Bright Sting'];
    const body = Array.from({length: 120}, (_, i) => `${i % 2 ? 'Maya' : 'Eli'}: ${'A long spoken line. '.repeat(20)}`);
    const insert = t.app.store.db.query('INSERT INTO episodes VALUES (?,?,?)');
    const showRecord = t.app.production.show(s.id);
    for (let i = 0; i < 100; i++) {
      const lines = [...body];
      lines.splice(10, 0, `[MUSIC: ${tracks[i % 3]} | bed start]`);
      lines.splice(60, 0, `[MUSIC: ${tracks[i % 3]} | bed stop]`, `[MUSIC: ${tracks[(i + 1) % 3]} | sting]`);
      const id = crypto.randomUUID();
      insert.run(
        id,
        'perf-' + i,
        JSON.stringify({
          id,
          requestKey: 'perf-' + i,
          show: showRecord,
          title: `Episode ${i}`,
          script: lines.join('\n'),
          pause: 0.35,
          revision: 1,
          created: Date.UTC(2026, 0, 1) + i * 86_400_000,
          pronunciations: [],
        }),
      );
    }
    const usage = t.app.production.musicUsage as MusicUsage;
    const time = (f: () => unknown) => {
      const start = performance.now();
      f();
      return performance.now() - start;
    };
    // Cold: parsing every episode's cues from an empty cache. Like warm and lint, the best of several runs, so a
    // moment of contention (parallel test shards on a busy machine) is not read as the code's cost.
    const cold = Math.min(
      ...Array.from({length: 3}, () => {
        (usage as unknown as {cache: Map<string, unknown>}).cache.clear();
        return time(() => usage.history({}));
      }),
    );
    const warm = Math.min(...Array.from({length: 5}, () => time(() => usage.history({}))));
    const script = body.join('\n') + `\n[MUSIC: ${LIGHT} | sting]`;
    const lint = Math.min(...Array.from({length: 5}, () => time(() => usage.reuse({showId: s.id, script}))));
    console.log(
      `music usage, 100 episodes × ${script.length} chars: cold ${cold.toFixed(1)} ms, warm ${warm.toFixed(1)} ms, lint ${lint.toFixed(1)} ms`,
    );
    expect(usage.history({}).summary).toEqual({episodes: 100, tracks: 3});
    expect(cold).toBeLessThan(100);
    expect(warm).toBeLessThan(25);
    expect(lint).toBeLessThan(25);
  } finally {
    t.close();
  }
});

function memory() {
  const files = new Map<string, Uint8Array>(),
    secrets = new Map<string, string>();
  const storage = {
    fs: {
      readFile: async (path: string) => {
        const b = files.get(path);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      writeFile: async (path: string, b: Uint8Array) => {
        files.set(path, b.slice());
      },
      atomicWriteFile: async (path: string, b: Uint8Array) => {
        files.set(path, b.slice());
      },
      flock: async () => ({unlock: async () => {}}),
    },
  } as unknown as Storage;
  const store = {
    get: (key: string) => secrets.get(key) || null,
    set: (key: string, value: string) => secrets.set(key, value),
  } as unknown as Store;
  return {files, storage, store};
}

test('the guard never fails the call that asked: an error reports unavailable instead', () => {
  const {MusicUsage} = require('./music-usage');
  const usage = Object.create(MusicUsage.prototype);
  usage.reuseUnchecked = () => {
    throw new Error('boom');
  };
  expect(usage.reuse({showId: '00000000-0000-4000-8000-000000000001', script: 'A: hi'})).toEqual({
    window: 0,
    warnings: [],
    previous: [],
    unavailable: 'boom',
  });
});

test('a hidden recording keeps its title in frozen and legacy usage without becoming selectable', async () => {
  const t = setup();
  try {
    const show = await t.show('History');
    const old = await t.prepare(show.id, 'Earlier', bed('Signal Theme'));
    const frozen = await t.prepare(show.id, 'Later', bed(THEME));
    t.app.store.db
      .query("UPDATE episodes SET data=json_set(data,'$.musicRefs',json(?)) WHERE id=?")
      .run(JSON.stringify({[THEME]: THEME}), frozen.id);
    expect((await t.owner('hide_music_track', {trackId: THEME})).structuredContent.hidden).toBe(true);
    const page = (await t.agent('list_music_usage', {query: 'Signal Theme'})).structuredContent;
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({title: 'Signal Theme', trackId: THEME, resolved: true});
    expect(page.items[0].uses.map((u: {episodeId: string}) => u.episodeId).sort()).toEqual([old.id, frozen.id].sort());
    expect(t.app.production.musicReuse(frozen.id).warnings[0]?.title).toBe('Signal Theme');
    expect(t.app.creative.music.references().some(r => r.id === THEME)).toBe(false);
    // A proposed script only sees selectable tracks, including in its warnings.
    expect(t.app.production.musicUsage.reuse({showId: show.id, script: bed(THEME)}).warnings).toEqual([]);
  } finally {
    t.close();
  }
});
