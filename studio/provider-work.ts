/** Owner task summaries across shows, explicitly refreshed and readable offline. */
import {z} from 'zod';
import type {MailStorage} from './proposal-mailbox';
import {withGate} from './gates';
import {stateFs} from './state-files';
const item = z
  .object({
    id: z.string().uuid(),
    episode: z.string().uuid(),
    title: z.string().max(160),
    show: z.string().max(160),
    provider: z.string().max(30),
    operation: z.string().max(40),
    status: z.string().max(40),
  })
  .strict();
const cache = z.object({items: z.array(item), hasMore: z.boolean(), next: z.number().int().positive()}).strict();
const path = (base: string) => 'app:/data/provider-work-' + encodeURIComponent(base) + '.json';
export async function readProviderWork(storage: MailStorage, base: string) {
  try {
    return {
      ...cache.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path(base))))),
      error: '',
    };
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT')
      return {items: [], hasMore: false, next: Number.MAX_SAFE_INTEGER, error: ''};
    throw e;
  }
}
export async function refreshProviderWork(
  storage: MailStorage,
  base: string,
  older: boolean,
  fetchPage: (before: number) => Promise<unknown>,
) {
  // The page is fetched with no gate held; the gate covers only the read-check-write.
  const before = await readProviderWork(storage, base),
    page = cache.parse(await fetchPage(older ? before.next : Number.MAX_SAFE_INTEGER));
  if (older && page.hasMore && page.next >= before.next) throw new Error('Task pagination did not advance.');
  await withGate(storage, 'app:/data/provider-work.lock', async () => {
    const old = await readProviderWork(storage, base);
    // Another page landed first: this one is stale.
    if (older && old.next !== before.next) return;
    const items = older ? [...old.items.filter(i => !page.items.some(n => n.id === i.id)), ...page.items] : page.items;
    if (new Set(items.map(i => i.id)).size !== items.length) throw new Error('Task list repeats an identity.');
    await stateFs(storage).atomicWriteFile(path(base), new TextEncoder().encode(JSON.stringify({...page, items})));
  });
}
