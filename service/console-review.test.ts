/** The web console's review queue: addressed owner notes and agent suggestions, counted and given verdicts alike. */
import {test, expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

class El {
  src = '';
  paused = true;
  onended?: () => void;
  onerror?: () => void;
  async play() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
  removeAttribute(name: string) {
    if (name === 'src') this.src = '';
  }
  load() {
    this.paused = true;
  }
  hidden = false;
  disabled = false;
  value = '';
  text = '';
  id = '';
  children: El[] = [];
  parent: El | null = null;
  attrs: Record<string, string> = {};
  onclick?: () => Promise<unknown> | void;
  constructor(
    readonly tag: string,
    private readonly doc: {activeElement: El | null},
    readonly root = false,
  ) {}
  get textContent(): string {
    return this.text + this.children.map(c => c.textContent).join('');
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  get isConnected(): boolean {
    return this.root || !!this.parent?.isConnected;
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  append(...children: El[]) {
    for (const c of children) c.parent = this;
    this.children.push(...children);
  }
  replaceChildren(...children: El[]) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...children);
  }
  contains(el: El | null): boolean {
    return this === el || this.children.some(c => c.contains(el));
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this);
    this.parent = null;
  }
  insertBefore(el: El, before: El | null) {
    el.remove();
    el.parent = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, el);
  }
  focus() {
    this.doc.activeElement = this;
  }
  all(tag: string): El[] {
    return this.children.flatMap(c => [...(c.tag === tag ? [c] : []), ...c.all(tag)]);
  }
}

const note = (entityId: string, extra: object = {}) => ({
  entityId,
  author: 'owner',
  authorLabel: 'Owner',
  kind: 'fix',
  comment: `Comment ${entityId}`,
  heardText: 'Hello there',
  at: 65.4,
  lineLabel: 'L3',
  speaker: 'Eli',
  summary: `Summary ${entityId}`,
  state: 'addressed',
  rev: 1,
  deleted: false,
  ...extra,
});

async function open(notes: any[]) {
  const script = readFileSync(join(import.meta.dir, 'console.html'), 'utf8')
      .split('<script>')[1]!
      .split('</script>')[0]!,
    audio: El[] = [],
    byId = new Map<string, El>(),
    posts: {path: string; body: any}[] = [],
    listeners = new Map<string, (e: {data: string}) => void>(),
    state = {
      notes,
      pause: null as null | ((path: string) => Promise<void>),
      fail: null as null | (() => {status: number; body: any}),
    };
  const document = {
    activeElement: null as El | null,
    getElementById: (id: string): El => {
      const find = (el: El): El[] => [...(el.id === id ? [el] : []), ...el.children.flatMap(find)];
      const made = [...byId.values()].flatMap(find)[0];
      if (made) return made;
      if (!byId.has(id)) byId.set(id, new El('div', document, true));
      return byId.get(id)!;
    },
    createElement: (tag: string): El => {
      const el = new El(tag, document);
      if (tag === 'audio') audio.push(el);
      return el;
    },
  };
  const fetch = async (path: string, init?: {method?: string; body?: string}) => {
    let status = 200,
      body: any = {};
    if (init?.method === 'POST') {
      const sent = JSON.parse(init.body!);
      posts.push({path, body: sent});
      if (state.fail) ({status, body} = state.fail());
      else state.notes = state.notes.map(n => (n.entityId === sent.entityId ? {...n, state: sent.verdict} : n));
    } else if (path === '/v1/library')
      body = {
        archiving: true,
        shows: [],
        episodes: ['e1', 'e2'].map(id => ({
          id,
          title: id === 'e1' ? 'Jace 1' : 'Jace 2',
          showName: 'Lore',
          status: 'ready_for_review',
          archived: false,
          toCheck: id === 'e1' ? state.notes.filter(n => n.state === 'addressed' && !n.deleted).length : 0,
        })),
      };
    else if (path === '/v1/status') body = {budget: 100, reserved: 0};
    else if (path.startsWith('/v1/providers')) body = {providers: []};
    else if (path === '/v1/episodes/e1/note-reviews') body = {notes: state.notes};
    if (state.pause) await state.pause(path);
    return {status, ok: status < 400, json: async () => body};
  };
  new Function('document', 'fetch', 'location', 'history', 'crypto', 'confirm', 'EventSource', script)(
    document,
    fetch,
    {hash: ''},
    {},
    crypto,
    () => true,
    class EventSource {
      addEventListener(name: string, fn: (e: {data: string}) => void) {
        listeners.set(name, fn);
      }
    },
  );
  await Bun.sleep(5);
  const get = document.getElementById,
    checks = () =>
      get('live')
        .all('button')
        .filter(b => b.textContent.startsWith('Check notes')),
    rows = () => get('reviewlist').children,
    press = (row: El, label: string) => {
      const b = row.all('button').find(b => b.textContent === label)!;
      b.focus();
      return b.onclick!();
    };
  const change = (...topics: string[]) =>
    listeners.get('change')!({data: JSON.stringify({changes: topics.map(topic => ({topic}))})});
  return {state, posts, get, document, checks, rows, press, change, audio};
}

test('owner notes and agent suggestions wait in one queue and take the same verdicts', async () => {
  const t = await open([
    note('a'),
    note('b', {author: 'agent', authorLabel: '<b>Pod Bot</b>', rev: 4}),
    note('c', {state: 'open'}),
    note('d', {state: 'fixed'}),
    note('e', {deleted: true}),
  ]);
  expect(t.checks().map(b => b.textContent)).toEqual(['Check notes (2)']);
  await t.checks()[0]!.onclick!();
  expect(t.get('reviewbox').hidden).toBe(false);
  expect(t.get('reviewtitle').textContent).toBe('Notes to check · Jace 1 (2)');
  expect(t.document.activeElement).toBe(t.get('reviewtitle'));
  expect(t.rows().length).toBe(2);
  const [mine, agents] = t.rows() as [El, El];
  expect(mine.textContent).toContain('Comment a · Your note · L3 · Eli · 1:05');
  expect(mine.textContent).toContain('Agent’s summary: Summary a');
  // Labels are text, never markup.
  expect(agents.textContent).toContain('Suggestion from <b>Pod Bot</b>');
  expect(agents.all('button').map(b => b.attrs['aria-label'])).toEqual(['Fixed: Comment b', 'Needs work: Comment b']);

  await t.press(agents, 'Fixed');
  expect(t.posts[0]!.path).toBe('/v1/episodes/e1/note-reviews/verdict');
  expect(t.posts[0]!.body).toEqual({
    entityId: 'b',
    verdict: 'fixed',
    expectedRev: 4,
    requestKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  expect(t.checks()[0]!.textContent).toBe('Check notes (1)');
  expect(t.rows()).toEqual([mine]);
  expect(t.document.activeElement).toBe(t.get('reviewtitle'));

  mine.all('input')[0]!.value = ' Still too fast ';
  await t.press(mine, 'Needs work');
  expect(t.posts[1]!.body).toMatchObject({
    entityId: 'a',
    verdict: 'reopened',
    expectedRev: 1,
    comment: 'Still too fast',
  });
  expect(t.posts[1]!.body.requestKey).not.toBe(t.posts[0]!.body.requestKey);
  expect(t.checks()).toEqual([]);
  expect(t.get('reviewlist').textContent).toBe('Nothing to check.');
  t.get('reviewclose').onclick!();
  expect(t.get('reviewbox').hidden).toBe(true);
});

test('a refresh keeps a comment being typed, and a note that changed is shown again before a verdict', async () => {
  const t = await open([note('a'), note('b')]);
  await t.checks()[0]!.onclick!();
  const [a, b] = t.rows() as [El, El];
  a.all('input')[0]!.value = 'half typed';
  t.state.notes = [...t.state.notes.map(n => (n.entityId === 'b' ? {...n, rev: 2, summary: 'Newer'} : n)), note('c')];
  t.state.fail = () => ({status: 409, body: {error: 'This note changed after you listened.'}});
  await t.press(b, 'Fixed');
  expect(t.posts[0]!.body.expectedRev).toBe(1);
  expect(t.get('message').textContent).toBe('This note changed after you listened.');
  expect(t.rows().length).toBe(3);
  expect(t.rows()[0]).toBe(a);
  expect(a.all('input')[0]!.value).toBe('half typed');
  expect(t.rows()[1]!.textContent).toContain('Agent’s summary: Newer');
  t.state.fail = null;
  await t.press(t.rows()[1]!, 'Fixed');
  expect(t.posts[1]!.body.expectedRev).toBe(2);
});

test('a verdict sent again after a lost reply keeps its request key', async () => {
  const t = await open([note('a')]);
  await t.checks()[0]!.onclick!();
  const [row] = t.rows() as [El];
  t.state.fail = () => {
    throw new Error('Network lost');
  };
  await t.press(row, 'Fixed');
  expect(t.get('message').textContent).toBe('Network lost');
  expect(row.all('button').every(b => !b.disabled)).toBe(true);
  t.state.fail = null;
  await t.press(row, 'Fixed');
  expect(t.posts[1]!.body).toEqual(t.posts[0]!.body);
  expect(t.rows()[0]!.textContent).toBe('Nothing to check.');
});

test('a live suggestion preserves focused feedback and a late library reply cannot restore a stale count', async () => {
  const t = await open([note('a')]);
  await t.checks()[0]!.onclick!();
  const input = t.rows()[0]!.all('input')[0]!;
  input.value = 'In progress';
  input.focus();
  const pending = Promise.withResolvers<void>(),
    started = Promise.withResolvers<void>();
  t.state.pause = async path => {
    if (path === '/v1/library') {
      started.resolve();
      await pending.promise;
    }
  };
  const earlier = t.get('status').onclick!();
  await started.promise;
  t.state.pause = null;
  t.state.notes.push(
    note('b', {
      author: 'agent',
      authorLabel: 'Grokbot',
      heardText: '',
      speaker: '',
      summary: 'Suggestion · L3 · No audio change',
      history: [{action: 'suggested'}],
    }),
  );
  t.change('jobs');
  t.change('episode:e1/notes');
  await Bun.sleep(360);
  pending.resolve();
  await earlier;
  expect(t.checks()[0]!.textContent).toBe('Check notes (2)');
  expect(t.rows()[1]!.textContent).toContain('No audio change');
  expect(t.document.activeElement).toBe(input);
  expect(input.value).toBe('In progress');
  t.get('reviewclose').onclick!();
  expect(t.document.activeElement).toBe(t.checks()[0]!);
});

test('Play line starts one suggestion at a time and stops on close, error or verdict', async () => {
  const t = await open(['a', 'b'].map(id => note(id, {author: 'agent', lineAnchored: true})));
  await t.checks()[0]!.onclick!();
  const [first, second] = t.rows();
  await t.press(first, 'Play line');
  expect(t.audio[0]).toMatchObject({src: '/v1/episodes/e1/note-reviews/a/audio', paused: false});
  await t.press(second, 'Play line');
  expect(t.audio[0].paused).toBe(true);
  expect(t.audio[1].paused).toBe(false);
  t.audio[0].onended!();
  await t.press(second, 'Stop');
  expect(t.audio[1].paused).toBe(true);
  await t.press(first, 'Play line');
  t.audio[2].onerror!();
  expect(t.get('message').textContent).toContain('Could not play');
  await t.press(first, 'Play line');
  await t.press(first, 'Fixed');
  expect(t.audio[3].paused).toBe(true);
  await t.press(second, 'Play line');
  t.get('reviewclose').onclick!();
  expect(t.audio[4].paused).toBe(true);
});
