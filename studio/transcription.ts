import type {Project} from './model';
/** Complete recording transcripts and partial progress are cached for offline review. */
import {z} from 'zod';
import {syncValueHash} from './sync-client';
import type {Storage} from './app.contract.d.ts';
import {gate} from './gates';
import {stateFs} from './state-files';
const sha = z.string().regex(/^[a-f0-9]{64}$/),
  chunk = z
    .object({
      id: z.string().uuid(),
      index: z.number().int().nonnegative(),
      status: z.string(),
      offset: z.number().nonnegative(),
      seconds: z.number().positive().max(300),
    })
    .strict();
const comparisonSchema = z
  .object({
    aligned: z.boolean(),
    reason: z.string().max(1000),
    unit: z.enum(['words', 'characters']),
    scriptTokens: z.number().int().nonnegative().max(14000),
    transcriptTokens: z.number().int().nonnegative().max(14000),
    errors: z.number().int().nonnegative().max(28000),
    errorRate: z.number().finite().nonnegative(),
    agreement: z.number().finite().min(0).max(1),
    differences: z
      .array(
        z
          .object({
            kind: z.enum(['replace', 'omit', 'insert']),
            scriptIndex: z.number().int().nonnegative(),
            transcriptIndex: z.number().int().nonnegative(),
            expected: z.string().max(1000),
            actual: z.string().max(1000),
            start: z.number().nonnegative().optional(),
            end: z.number().nonnegative().optional(),
          })
          .strict(),
      )
      .max(512),
  })
  .strict();
export const transcriptionGroup = z
  .object({
    id: z.string().uuid(),
    episode: z.string().uuid(),
    provider: z.enum(['openai', 'xai']),
    reference: z.string().max(250000),
    src: z.string(),
    hash: sha,
    version: sha,
    complete: z.boolean(),
    chunks: z.array(chunk).min(1).max(24),
    completed: z.number().int().nonnegative(),
    pages: z.number().int().nonnegative(),
    page: z.number().int().nonnegative(),
    text: z.string().max(250000),
    alignment: z.string(),
    comparison: comparisonSchema.nullable(),
    comparisonError: z.string(),
    boundaryNote: z.string(),
  })
  .strict();
const pointer = (source: string) => 'app:/data/transcription-current-' + syncValueHash(source) + '.json',
  file = (id: string) => 'app:/data/transcription-group-' + z.string().uuid().parse(id) + '.json';
export function transcriptionSignature(project: Project, src: string) {
  const assets = new Set(project.assets.filter(a => a.src === src).map(a => a.id));
  return syncValueHash(
    project.segments
      .filter(c => assets.has(c.assetId))
      .map(c => [c.id, c.text, c.sourceStart, c.sourceEnd, c.role ?? 'speech']),
  );
}
const bindingFile = (id: string) => 'app:/data/transcription-binding-' + z.string().uuid().parse(id) + '.json';
export async function transcriptionBinding(storage: Storage, id: string) {
  try {
    return z
      .object({signature: z.string().regex(/^[a-f0-9]{64}$/)})
      .strict()
      .parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(bindingFile(id))))).signature;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return '';
    throw e;
  }
}
export async function cacheTranscription(storage: Storage, source: string, value: unknown, project?: Project) {
  const parsed = transcriptionGroup.parse(value);
  if ('episode:' + parsed.episode !== source) throw new Error('This transcript belongs to another episode.');
  if (project) {
    const lock = await gate(storage, bindingFile(parsed.id) + '.lock');
    try {
      if (!(await transcriptionBinding(storage, parsed.id)))
        await stateFs(storage).atomicWriteFile(
          bindingFile(parsed.id),
          new TextEncoder().encode(JSON.stringify({signature: transcriptionSignature(project, parsed.src)})),
        );
    } finally {
      await lock.unlock();
    }
  }
  await stateFs(storage).atomicWriteFile(file(parsed.id), new TextEncoder().encode(JSON.stringify(parsed)));
  await stateFs(storage).atomicWriteFile(pointer(source), new TextEncoder().encode(JSON.stringify({id: parsed.id})));
  return parsed;
}
export async function readTranscription(storage: Storage, source: string) {
  try {
    const {id} = JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(pointer(source)))),
      value = transcriptionGroup.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(file(id)))));
    if ('episode:' + value.episode !== source) throw new Error('This transcript belongs to another episode.');
    return value;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    throw e;
  }
}
export function transcriptionView(
  value: z.infer<typeof transcriptionGroup> | null,
  page: number,
  project?: Project,
  binding = '',
) {
  const current =
    !!value &&
    !!project &&
    !!binding &&
    project.src === 'episode:' + value.episode &&
    project.segments.some(c => project.assets.some(a => a.id === c.assetId && a.src === value.src)) &&
    transcriptionSignature(project, value.src) === binding;
  const pages = Math.max(
      Math.ceil((value?.text.length ?? 0) / 4000),
      Math.ceil(((value?.comparison as {differences?: unknown[]} | null)?.differences?.length ?? 0) / 20),
    ),
    at = Math.max(0, Math.min(Number.isInteger(page) ? page : 0, Math.max(0, pages - 1))),
    comparison = value?.comparison as {
      aligned: boolean;
      agreement: number;
      errors: number;
      unit: string;
      reason: string;
      differences: {kind: string; expected: string; actual: string; start?: number; end?: number}[];
    } | null;
  return {
    current,
    stale: !!value && !current,
    source: value ? 'episode:' + value.episode : '',
    available: !!value,
    id: value?.id ?? '',
    provider: value?.provider ?? '',
    reference: value?.reference.slice(0, 600) ?? '',
    hash: value?.hash ?? '',
    src: value?.src ?? '',
    complete: value?.complete ?? false,
    completed: value?.completed ?? 0,
    chunks: value?.chunks ?? [],
    page: at,
    pages,
    text: (value?.text ?? '').slice(at * 4000, (at + 1) * 4000),
    alignment: value?.alignment ?? '',
    boundaryNote: value?.boundaryNote ?? '',
    compared: !!comparison,
    aligned: comparison?.aligned ?? false,
    agreement: comparison?.agreement ?? 0,
    errors: comparison?.errors ?? 0,
    unit: comparison?.unit ?? '',
    comparisonError: value?.comparisonError || comparison?.reason || '',
    differences: (comparison?.differences ?? []).slice(at * 20, (at + 1) * 20).map((d, i) => ({
      id: String(at * 20 + i),
      label:
        d.kind === 'omit'
          ? 'Missing: ' + d.expected
          : d.kind === 'insert'
            ? 'Added: ' + d.actual
            : d.expected + ' → ' + d.actual,
      timed: d.start !== undefined,
      start: d.start ?? 0,
      end: d.end ?? 0,
    })),
  };
}
