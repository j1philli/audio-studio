/** DEV-43: the web console's Episodes section lists live and archived episodes and archives or unarchives them. */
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
  oninput?: () => unknown;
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

test('the console lists episodes by show, archived ones in Archived, and posts archive and unarchive', async () => {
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
  let archived = false;
  const posts: string[] = [];
  const episode = (id: string, title: string, isArchived: boolean) => ({
    id,
    title,
    showName: 'MTG Lore',
    status: 'ready_for_review',
    archived: isArchived,
    archivedAt: isArchived ? Date.UTC(2026, 11, 5) : null,
    archivedBy: isArchived ? 'Owner' : null,
    heldCredits: isArchived ? 0 : null,
  });
  const fetch = async (path: string, init?: {method?: string}) => {
    if (init?.method === 'POST') {
      posts.push(path);
      if (path.endsWith('/archive')) archived = true;
      if (path.endsWith('/unarchive')) archived = false;
    }
    const body =
      path === '/v1/library'
        ? {
            archiving: true,
            shows: [],
            episodes: [episode('e1', '<b>Jace 1</b>', archived), episode('e2', 'Jace 2', false)],
          }
        : path === '/v1/status'
          ? {budget: 100, reserved: 0}
          : path.startsWith('/v1/providers')
            ? {providers: []}
            : {};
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
  const live = byId.get('live')!,
    box = byId.get('archived')!;
  expect(byId.get('episodes')!.hidden).toBe(false);
  // Titles are text, never markup.
  expect(text(live)).toContain('<b>Jace 1</b>');
  expect(text(live)).toContain('MTG Lore');
  expect(text(box)).toContain('No archived episodes.');
  expect(byId.get('archivedsummary')!.textContent).toBe('Archived (0)');
  // Archive the first episode: it moves to Archived.
  const archive = buttons(live).find(b => b.textContent === 'Archive')!;
  archive.onclick!();
  await settle();
  expect(posts).toEqual(['/v1/episodes/e1/archive']);
  expect(byId.get('archivedsummary')!.textContent).toBe('Archived (1)');
  expect(text(box)).toContain('archived');
  expect(text(live)).not.toContain('Jace 1');
  // And back.
  buttons(box).find(b => b.textContent === 'Unarchive')!.onclick!();
  await settle();
  expect(posts).toEqual(['/v1/episodes/e1/archive', '/v1/episodes/e1/unarchive']);
  expect(byId.get('archivedsummary')!.textContent).toBe('Archived (0)');
});
