import {test, expect} from 'bun:test';
import {refreshPronunciations, choosePronunciation, readPronunciations, pronunciationView} from '../pronunciation';
import type {Storage} from '../app.contract.d.ts';
test('offline show choices survive refresh and surface a competing cloud selection without overwriting it', async () => {
  const files = new Map<string, Uint8Array>(),
    storage = {
      fs: {
        readFile: async (p: string) => {
          if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return files.get(p)!;
        },
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b);
        },
        flock: async () => ({unlock: async () => {}}),
      },
    } as unknown as Storage,
    show = crypto.randomUUID(),
    id = crypto.randomUUID(),
    a = crypto.randomUUID(),
    b = crypto.randomUUID(),
    source = {
      url: 'https://reference.example/name',
      title: 'Name source',
      excerpt: 'A regional pronunciation.',
      retrieved: 1,
      kind: 'dictionary',
    },
    entry = {
      id,
      term: 'Maya',
      locale: 'en-US',
      meaning: 'Name',
      chosen: null,
      revision: 1,
      alternatives: [
        {id: a, rendering: 'MY-ah', notation: 'respelling', note: 'First option', sources: [source]},
        {id: b, rendering: 'MAY-ah', notation: 'respelling', note: 'Second option', sources: [source]},
      ],
    },
    base = {show, revision: 1, pronunciations: [entry]};
  await refreshPronunciations(storage, 'https://service.example', 'local-show', base);
  await choosePronunciation(storage, 'https://service.example', 'local-show', id, a);
  await refreshPronunciations(storage, 'https://service.example', 'local-show', {
    ...base,
    revision: 2,
    pronunciations: [{...entry, chosen: b}],
  });
  const cached = await readPronunciations(storage, 'https://service.example', 'local-show'),
    view = pronunciationView(cached);
  expect(view.entries[0].conflict).toBe(true);
  expect(view.entries[0].cloudChoice).toBe('MAY-ah');
  expect(view.entries[0].alternatives[0].chosen).toBe(true);
  expect(cached?.base.revision).toBe(1);
  expect(cached?.remote?.revision).toBe(2);
});
