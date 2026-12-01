/** Local summaries of durable provider work; opening a screen never submits work. */
import {z} from 'zod';
import type {MailStorage} from './proposal-mailbox';
import {gate} from './gates';
import {stateFs} from './state-files';
const task = z
  .object({
    id: z.string().uuid(),
    provider: z.enum(['openai', 'xai']),
    operation: z.enum(['assistant', 'synthesis', 'transcription', 'research']),
    status: z.enum(['queued', 'submitting', 'completed', 'needs_review', 'rejected', 'cancelled']),
    reserved: z.number().int().nonnegative(),
    source: z.object({episode: z.string().uuid(), revision: z.number().int().nonnegative()}).passthrough(),
    result: z.unknown().nullable(),
  })
  .passthrough();
const item = z
  .object({
    id: z.string().uuid(),
    provider: z.string(),
    operation: z.string(),
    status: z.string(),
    reserved: z.number(),
    message: z.string().max(4000),
    proposalId: z.string(),
    revision: z.number(),
  })
  .strict();
const cache = z.object({source: z.string(), service: z.string(), items: z.array(item)}).strict();
const path = (source: string) => 'app:/data/assistant-' + encodeURIComponent(source) + '.json';
async function readCachedInbox(storage: MailStorage, source: string) {
  try {
    const value = cache.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path(source)))));
    if (value.source !== source) throw new Error('Assistant inbox belongs to another episode.');
    return value;
  } catch (error) {
    if ((error as {code?: string}).code === 'ENOENT') return {source, service: '', items: []};
    throw error;
  }
}
// What the person asked, kept on this device beside the task it started, so a proposal can say
// where it came from. The service's task list carries the result, not the request.
const requests = z.object({source: z.string(), items: z.record(z.string().max(8000))}).strict();
const requestPath = (source: string) => 'app:/data/assistant-requests-' + encodeURIComponent(source) + '.json';
async function readRequests(storage: MailStorage, source: string): Promise<Record<string, string>> {
  try {
    const value = requests.parse(
      JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(requestPath(source)))),
    );
    return value.source === source ? value.items : {};
  } catch (error) {
    if ((error as {code?: string}).code === 'ENOENT') return {};
    throw error;
  }
}
export async function rememberAssistantRequest(storage: MailStorage, source: string, task: string, prompt: string) {
  const lock = await gate(storage, 'app:/data/assistant-requests.lock');
  try {
    const items = await readRequests(storage, source),
      kept = Object.entries({...items, [task]: prompt.trim().slice(0, 8000)}).slice(-200);
    await stateFs(storage).atomicWriteFile(
      requestPath(source),
      new TextEncoder().encode(JSON.stringify({source, items: Object.fromEntries(kept)})),
    );
  } finally {
    await lock.unlock();
  }
}
export async function readAssistantInbox(storage: MailStorage, source: string) {
  const [value, asked] = await Promise.all([readCachedInbox(storage, source), readRequests(storage, source)]);
  return {...value, items: value.items.map(i => ({...i, request: asked[i.id] ?? ''}))};
}
export async function refreshAssistantInbox(
  storage: MailStorage,
  source: string,
  service: string,
  page: (before: number) => Promise<unknown>,
) {
  const items: z.infer<typeof item>[] = [];
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const result = z
      .object({items: z.array(task).max(200), hasMore: z.boolean(), next: z.number().int().positive()})
      .passthrough()
      .parse(await page(before));
    for (const t of result.items) {
      if ('episode:' + t.source.episode !== source) throw new Error('A provider task belongs to another episode.');
      const r = t.result as {type?: string; message?: unknown; proposalId?: unknown} | null;
      items.push(
        item.parse({
          id: t.id,
          provider: t.provider,
          operation: t.operation,
          status: t.status,
          reserved: t.reserved,
          revision: t.source.revision,
          message: r?.type === 'assistant' && typeof r.message === 'string' ? r.message : '',
          proposalId:
            r?.type === 'assistant' && typeof r.proposalId === 'string' ? z.string().uuid().parse(r.proposalId) : '',
        }),
      );
    }
    if (!result.hasMore) break;
    if (result.next >= before) throw new Error('Provider task pagination did not advance.');
    before = result.next;
  }
  if (new Set(items.map(i => i.id)).size !== items.length) throw new Error('Provider task pages repeat an identity.');
  const lock = await gate(storage, 'app:/data/assistant.lock');
  try {
    const old = await readCachedInbox(storage, source);
    if (old.service && old.service !== service)
      throw new Error('Reconnect to the service that owns this assistant inbox.');
    await stateFs(storage).atomicWriteFile(
      path(source),
      new TextEncoder().encode(JSON.stringify({source, service, items})),
    );
  } finally {
    await lock.unlock();
  }
  return {source, service, items};
}
const draft = z
  .object({source: z.string(), text: z.string().max(8000), version: z.number().int().nonnegative()})
  .strict();
const draftPath = (source: string) => 'app:/data/assistant-draft-' + encodeURIComponent(source) + '.json';
export async function readAssistantDraft(storage: MailStorage, source: string) {
  try {
    const value = draft.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(draftPath(source)))));
    if (value.source !== source) throw new Error('Assistant draft belongs to another episode.');
    return value;
  } catch (error) {
    if ((error as {code?: string}).code === 'ENOENT') return {source, text: '', version: 0};
    throw error;
  }
}
export async function saveAssistantDraft(storage: MailStorage, source: string, text: string, version: number) {
  const value = draft.parse({source, text, version}),
    lock = await gate(storage, 'app:/data/assistant-draft.lock');
  try {
    const old = await readAssistantDraft(storage, source);
    if (version <= old.version) {
      if (version === old.version && text === old.text) return;
      throw new Error('This assistant draft has newer text. Reopen the episode before replacing it.');
    }
    await stateFs(storage).atomicWriteFile(draftPath(source), new TextEncoder().encode(JSON.stringify(value)));
  } finally {
    await lock.unlock();
  }
}
