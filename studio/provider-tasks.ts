/** Explicitly refreshed, source-bound provider receipts and text results for offline review. */
import {z} from 'zod';
import type {MailStorage} from './proposal-mailbox';
import {gate} from './gates';
import {stateFs} from './state-files';
const receipt = z.record(z.union([z.string().max(4000), z.number().finite(), z.boolean()]));
const task = z
  .object({
    id: z.string().uuid(),
    provider: z.enum(['openai', 'xai']),
    operation: z.enum(['assistant', 'synthesis', 'transcription', 'research']),
    status: z.string(),
    source: z.object({episode: z.string().uuid(), revision: z.number().int().nonnegative()}).passthrough(),
    reserved: z.number().int().nonnegative(),
    charged: z.number().int().nonnegative().nullable(),
    receipt: receipt.nullable(),
    reason: z.string().max(4000),
    canRecover: z.boolean(),
    result: z.unknown().nullable(),
  })
  .passthrough();
const file = (id: string) => 'app:/data/provider-task-' + z.string().uuid().parse(id) + '.json';
export async function cacheProviderTask(storage: MailStorage, source: string, id: string, value: unknown) {
  const parsed = task.parse(value);
  if (parsed.id !== id || 'episode:' + parsed.source.episode !== source)
    throw new Error('This provider result belongs to another episode or request.');
  await stateFs(storage).atomicWriteFile(file(id), new TextEncoder().encode(JSON.stringify(parsed)));
}
export async function providerTaskView(storage: MailStorage, source: string, id: string, page: number) {
  const blank = {
    source,
    id,
    available: false,
    error: 'Refresh this task to download its receipt and result.',
    provider: '',
    operation: '',
    status: '',
    revision: 0,
    reserved: 0,
    held: 0,
    charged: '',
    receipt: '',
    reason: '',
    canRecover: false,
    canRequestAgain: false,
    canSettle: false,
    billingReference: '',
    message: '',
    text: '',
    page: 0,
    pages: 0,
    alignment: '',
    proposalId: '',
  };
  if (!id) return blank;
  try {
    const value = task.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(file(id)))));
    if ('episode:' + value.source.episode !== source) throw new Error('This receipt belongs to another episode.');
    const r = value.result as {
        type?: string;
        text?: string;
        message?: string;
        alignment?: string;
        proposalId?: string;
      } | null,
      text =
        r?.type === 'transcription' && typeof r.text === 'string'
          ? r.text
          : r?.type === 'pronunciation'
            ? researchText(value.result)
            : '',
      pages = Math.ceil(text.length / 4000),
      at = Math.max(0, Math.min(Number.isSafeInteger(page) ? page : 0, Math.max(0, pages - 1)));
    return {
      ...blank,
      available: true,
      error: '',
      provider: value.provider,
      operation: value.operation,
      status: value.status,
      revision: value.source.revision,
      reserved: value.reserved,
      held: value.charged === null ? value.reserved : 0,
      charged: value.charged === null ? 'Not recorded' : '$' + (value.charged / 1000000).toFixed(6),
      receipt: Object.entries(value.receipt ?? {})
        .map(([key, v]) => `${key}: ${v}`)
        .join('\n'),
      reason: value.reason,
      canRecover: value.canRecover,
      canSettle: ['completed', 'needs_review'].includes(value.status) && value.charged === null && !!value.receipt,
      billingReference:
        typeof (value.billing as {reference?: unknown})?.reference === 'string'
          ? (value.billing as {reference: string}).reference
          : '',
      canRequestAgain:
        (['cancelled', 'rejected'].includes(value.status) && value.charged === 0) ||
        (value.status === 'completed' && value.operation !== 'synthesis'),
      message: r?.type === 'assistant' ? (r.message ?? '') : '',
      text: text.slice(at * 4000, (at + 1) * 4000),
      page: at,
      pages,
      alignment: r?.type === 'transcription' ? (r.alignment ?? 'none') : '',
      proposalId: r?.type === 'assistant' ? (r.proposalId ?? '') : '',
    };
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return blank;
    return {...blank, error: (e as Error).message};
  }
}

const retry = z.object({source: z.string(), id: z.string().uuid(), attempt: z.string().uuid()}).strict();
export async function providerAttempt(storage: MailStorage, source: string, id: string) {
  const path = 'app:/data/provider-again-' + z.string().uuid().parse(id) + '.json',
    lock = await gate(storage, 'app:/data/provider-again.lock');
  try {
    const current = task.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(file(id)))));
    if (
      'episode:' + current.source.episode !== source ||
      !(
        (['cancelled', 'rejected'].includes(current.status) && current.charged === 0) ||
        (current.status === 'completed' && current.operation !== 'synthesis')
      )
    )
      throw new Error('Only cancelled, definitely rejected, or completed text work can be requested again.');
    try {
      const old = retry.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path))));
      if (old.source !== source || old.id !== id) throw new Error('This attempt belongs to another task.');
      return old.attempt;
    } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') throw e;
    }
    const value = {source, id, attempt: crypto.randomUUID()};
    await stateFs(storage).atomicWriteFile(path, new TextEncoder().encode(JSON.stringify(value)));
    return value.attempt;
  } finally {
    await lock.unlock();
  }
}

function researchText(value: unknown) {
  const result = value as {
    summary?: string;
    alternatives?: {
      rendering: string;
      notation: string;
      note: string;
      sources: {title: string; url: string; excerpt: string}[];
    }[];
  };
  return [
    result.summary ?? '',
    ...(result.alternatives ?? []).map(a =>
      [a.rendering + ' · ' + a.notation, a.note, ...a.sources.map(s => s.title + '\n' + s.url + '\n' + s.excerpt)].join(
        '\n',
      ),
    ),
  ].join('\n\n');
}
