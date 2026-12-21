import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from './store';
import {Production} from './production';

const cast = [
  {name: 'Maya', voiceId: 'voice-maya', personality: 'Warm and curious'},
  {name: 'Eli', voiceId: 'voice-eli', personality: 'Dry wit'},
];
const schema = {
  type: 'object',
  required: ['text', 'voice_id'],
  properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
  additionalProperties: false,
};
const fakeFish = {
  tools: async () => [{name: 'text_to_speech', inputSchema: schema}],
  call: async () => {
    throw new Error('No provider calls in this test.');
  },
} as any;

/** The pre-ARCH-8 implementation: one full episode load (and its per-line queries) per row. */
function legacyList(p: Production) {
  return (p.store.db.query('SELECT id FROM episodes ORDER BY rowid DESC').all() as {id: string}[]).map(({id}) => {
    const e = p.episode(id);
    return {
      id,
      title: e.title,
      showId: e.show.id,
      showName: e.show.name,
      status: e.status,
      lineCount: e.lines.length,
      completed: e.lines.filter(l => l.status === 'succeeded').length,
      reserved: e.reserved,
      created: e.created,
      archived: e.archived,
      archivedAt: e.archivedAt,
      archivedBy: e.archivedBy,
      heldCredits: e.heldCredits,
      heldProviderMicroUSD: e.heldProviderMicroUSD,
    };
  });
}

async function fixture() {
  const dir = mkdtempSync(`${tmpdir()}/production-list-`),
    store = new Store(dir),
    production = new Production(store, fakeFish);
  const show = production.saveShow({name: 'Signal', cast}),
    other = production.saveShow({name: 'Other show', cast: [cast[0]]});
  const script = 'Maya: Hello.\nEli: Welcome back.\nMaya: [laughing] Let us begin.';
  const make = (key: string, s = script, showId = show.id) =>
    production.prepare({requestKey: key, showId, title: 'Episode ' + key, script: s, pause: 0.2});
  const statusOf = async (key: string, statuses: string[]) => {
    const ep = make(key);
    await production.generate(ep.id, 1);
    const lines = production.episode(ep.id).lines;
    statuses.forEach((s, i) => {
      store.update(lines[i].jobId, s, s === 'succeeded' ? {result: {project: {duration: 1}}} : {});
    });
    return ep;
  };
  make('draft');
  make('issues', 'Guest: Nobody cast me.\nMaya: Hi.');
  make('other-show', 'Maya: Solo.', other.id);
  await statusOf('generating', ['queued', 'downloading', 'succeeded']);
  await statusOf('ready', ['succeeded', 'succeeded', 'succeeded']);
  await statusOf('failed', ['succeeded', 'failed', 'waiting']);
  await statusOf('review', ['failed', 'needs_review', 'queued']);
  await statusOf('held', ['held', 'succeeded', 'succeeded']);
  // A line row whose job is gone reads as a draft line, exactly as episode() does.
  const orphan = await statusOf('orphan', ['succeeded', 'succeeded', 'succeeded']);
  store.db
    .query(
      "UPDATE episode_lines SET job='missing-job' WHERE episode=? AND line=(SELECT line FROM episode_lines WHERE episode=? LIMIT 1)",
    )
    .run(orphan.id, orphan.id);
  return {
    dir,
    store,
    production,
    close: () => {
      store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}

test('production.list() returns exactly what the per-episode implementation returned, from one query', async () => {
  const t = await fixture();
  try {
    const expected = legacyList(t.production);
    expect(expected).toHaveLength(9);
    expect(new Set(expected.map(e => e.status))).toEqual(
      new Set(['draft', 'generating', 'ready_for_review', 'failed', 'needs_review']),
    );
    let queries = 0;
    const db = t.store.db as any,
      query = db.query,
      prepare = db.prepare;
    db.query = (...a: unknown[]) => {
      queries++;
      return query.apply(db, a);
    };
    db.prepare = (...a: unknown[]) => {
      queries++;
      return prepare.apply(db, a);
    };
    let actual;
    try {
      actual = t.production.list();
    } finally {
      db.query = query;
      db.prepare = prepare;
    }
    expect(queries).toBe(1);
    expect(actual).toEqual(expected);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
  } finally {
    t.close();
  }
});

test('production.list() pages by an episode cursor without gaps or repeats', async () => {
  const t = await fixture();
  try {
    const expected = legacyList(t.production),
      pages: unknown[] = [];
    let before: string | undefined;
    for (;;) {
      const page = t.production.list({limit: 4, before});
      if (!page.length) break;
      expect(page.length).toBeLessThanOrEqual(4);
      pages.push(...page);
      before = page.at(-1)!.id;
    }
    expect(pages).toEqual(expected);
    expect(t.production.list({limit: 2})).toEqual(expected.slice(0, 2));
    expect(t.production.list({before: expected[6].id})).toEqual(expected.slice(7));
    expect(() => t.production.list({limit: 0})).toThrow('page size');
    expect(() => t.production.list({before: 'unknown'})).toThrow('Invalid episode page');
  } finally {
    t.close();
  }
});

test('repeat library reads reflect changed scripts, pricing, jobs and archives and isolate callers', async () => {
  const t = await fixture();
  try {
    const {production, store} = t;
    const find = (name: string) => production.list().find(e => e.title === 'Episode ' + name)!;
    const draft = find('draft'),
      generating = find('generating');
    draft.title = 'changed by caller';
    expect(find('draft').title).toBe('Episode draft');
    store.rememberFishVoice(cast[0].voiceId, true);
    expect(find('draft').reserved).toBeGreaterThan(draft.reserved);
    store.db.query("UPDATE episodes SET data=json_set(data,'$.script',?) WHERE id=?").run('Maya: Short.', draft.id);
    expect(find('draft').lineCount).toBe(1);
    const job = production.episode(generating.id).lines[0].jobId;
    store.update(job, 'failed');
    expect(find('generating').status).toBe('failed');
    production.archives.archive(draft.id, {owner: true});
    expect(find('draft').archived).toBe(true);
    expect(production.list()).toEqual(legacyList(production));
  } finally {
    t.close();
  }
});
