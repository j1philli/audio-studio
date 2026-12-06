/** DEV-44: the web console's History lists an episode's live changes and posts Restore, Revert and Merge. */
import {test, expect} from 'bun:test';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

type El = {
  id: string;
  tag: string;
  hidden: boolean;
  textContent: string;
  value: string;
  children: El[];
  onclick?: () => unknown;
  append: (...c: El[]) => void;
  replaceChildren: (...c: El[]) => void;
};
function element(tag: string, id = ''): El {
  const el: El = {
    id,
    tag,
    hidden: false,
    textContent: '',
    value: '',
    children: [],
    append: (...c) => el.children.push(...c),
    replaceChildren: (...c) => {
      el.children = [...c];
    },
  };
  return el;
}
const text = (el: El): string => el.textContent + el.children.map(text).join('');
const buttons = (el: El): El[] => [...(el.tag === 'button' ? [el] : []), ...el.children.flatMap(buttons)];
const rows = (el: El) => el.children.filter(c => c.tag === 'p');

test('History lists live changes newest first, says who and what, and posts restore, revert and merge', async () => {
  const html = readFileSync(join(import.meta.dir, 'console.html'), 'utf8'),
    script = html.split('<script>')[1]!.split('</script>')[0]!;
  const byId = new Map<string, El>();
  const document = {
    getElementById: (id: string) => {
      if (!byId.has(id)) byId.set(id, element('div', id));
      return byId.get(id)!;
    },
    createElement: (tag: string) => element(tag),
  };
  const v = (n: number) => String(n).repeat(64);
  const posts: {path: string; body: any}[] = [];
  let revertResult: any = {reverted: true, conflicts: []};
  const live = {
    episodeId: 'e1',
    liveVersion: v(3),
    liveEditing: true,
    items: [
      {
        version: v(3),
        label: '<i>Quieter Eli</i>',
        created: 3,
        liveAt: 3,
        kind: 'edit',
        previous: v(2),
        isLive: true,
        author: {kind: 'agent', name: 'Pod Bot'},
        overwrote: [{clip: '2', group: 'volume'}],
      },
      {
        version: v(2),
        label: 'Take 4 for line 2',
        created: 2,
        liveAt: 2,
        kind: 'adopt',
        previous: v(1),
        isLive: false,
        author: {kind: 'owner', name: null},
        overwrote: [],
      },
      {
        version: v(1),
        label: 'Generated performances 1',
        created: 1,
        liveAt: 1,
        kind: 'generation',
        previous: null,
        isLive: false,
        author: {kind: 'server', name: 'Audio Studio'},
        overwrote: [],
      },
    ],
    hasMore: false,
    next: 1,
    aside: [
      {
        version: v(9),
        label: 'Phone copy',
        created: 4,
        liveAt: null,
        kind: null,
        previous: v(1),
        isLive: false,
        author: {kind: 'owner', name: 'Josh’s iPhone'},
        overwrote: [],
        state: null,
      },
    ],
  };
  const fetch = async (path: string, init?: {method?: string; body?: string}) => {
    if (init?.method === 'POST') posts.push({path, body: JSON.parse(init.body ?? '{}')});
    const body =
      path === '/v1/library'
        ? {
            archiving: true,
            liveEditing: true,
            shows: [],
            episodes: [{id: 'e1', title: 'Jace 2', showName: 'MTG Lore', status: 'ready_for_review', archived: false}],
          }
        : path === '/v1/status'
          ? {budget: 100, reserved: 0}
          : path.startsWith('/v1/providers')
            ? {providers: []}
            : path.startsWith('/v1/sync/episodes/e1/live')
              ? live
              : path.endsWith('/revert')
                ? revertResult
                : {changed: true};
    return {status: 200, ok: true, json: async () => body};
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 5));
  new Function('document', 'fetch', 'location', 'history', 'crypto', 'confirm', script)(
    document,
    fetch,
    {hash: '', assign: () => {}},
    {replaceState: () => {}},
    crypto,
    () => true,
  );
  await settle();
  expect(byId.get('historybox')?.hidden ?? true).toBe(true);
  buttons(byId.get('live')!).find(b => b.textContent === 'History')!.onclick!();
  await settle();
  expect(byId.get('historybox')!.hidden).toBe(false);
  expect(byId.get('historytitle')!.textContent).toBe('History · Jace 2');
  const list = byId.get('historylist')!,
    [now, adoption, generated] = rows(list);
  // Titles are text; who, how and what it replaced are said in words.
  expect(text(now)).toContain('<i>Quieter Eli</i>');
  expect(text(now)).toContain('Pod Bot · Edit');
  expect(text(now)).toContain('Live now');
  expect(text(now)).toContain('replaced 1 newer change to the same item');
  expect(buttons(now).map(b => b.textContent)).toEqual(['Revert']);
  expect(text(adoption)).toContain('You · Take adopted');
  expect(buttons(adoption).map(b => b.textContent)).toEqual(['Restore', 'Revert']);
  expect(text(generated)).toContain('Audio Studio · Generated');
  expect(buttons(generated).map(b => b.textContent)).toEqual(['Restore']);
  expect(byId.get('asidebox')!.hidden).toBe(false);
  expect(byId.get('asidesummary')!.textContent).toBe('Set aside (1)');
  const [copy] = rows(byId.get('aside')!);
  expect(text(copy)).toContain('Josh’s iPhone · Not in live');
  expect(buttons(copy).map(b => b.textContent)).toEqual(['Restore as live', 'Merge onto live']);

  buttons(adoption).find(b => b.textContent === 'Restore')!.onclick!();
  await settle();
  buttons(adoption).find(b => b.textContent === 'Revert')!.onclick!();
  await settle();
  buttons(copy).find(b => b.textContent === 'Merge onto live')!.onclick!();
  await settle();
  expect(posts.map(p => p.path)).toEqual([
    '/v1/sync/episodes/e1/restore',
    '/v1/sync/episodes/e1/revert',
    '/v1/sync/episodes/e1/restore',
  ]);
  const device = posts[0]!.body.device;
  expect(device).toMatch(/^[0-9a-f-]{36}$/);
  expect(posts[0]!.body).toMatchObject({version: v(2), mode: 'replace', expectedLiveVersion: v(3), device});
  expect(posts[1]!.body).toMatchObject({version: v(2), expectedHead: v(3), device});
  expect(posts[2]!.body).toMatchObject({version: v(9), mode: 'merge', expectedLiveVersion: v(3), device});
  expect(new Set(posts.map(p => p.body.requestKey)).size).toBe(3);
  // A revert that later edits overlap says so and changes nothing.
  revertResult = {reverted: false, reason: 'overlap', conflicts: [{label: 'Eli · 0:12 · Volume'}]};
  buttons(rows(byId.get('historylist')!)[1]!).find(b => b.textContent === 'Revert')!.onclick!();
  await settle();
  expect(byId.get('message')!.textContent).toContain('Eli · 0:12 · Volume');
});
