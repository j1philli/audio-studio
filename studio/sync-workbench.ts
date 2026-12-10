import {sliceRenderPlan} from './mix-controls';
/** A comparison is bound to the exact local archive, notes, remote branch and shared base. */
import {z} from 'zod';
import type {Storage} from './app.contract.d.ts';
import {readSync, readCloudBranch, syncFingerprintAsync, decodeCloudBranch, type SyncState} from './sync-client';
import {canonicalReview, mergeReview} from './sync-review';
import {mergeTimeline} from './sync-merge';
import {currentProject, changedClipIds, renderSpec, type Document, type Project} from './model';
import type {Review} from './review';
import {sha256HexJSON} from './hash';
const schema = z
  .object({
    source: z.string(),
    service: z.string(),
    version: z.string().regex(/^[a-f0-9]{64}$/),
    base: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    publicationBase: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    fingerprint: z.string(),
    choices: z.record(z.enum(['local', 'remote', 'both'])),
  })
  .strict();
export type Comparison = z.infer<typeof schema>;
const path = (service: string, source: string) =>
  'app:/data/sync-compare-' + sha256HexJSON([service, source]) + '.json';
export async function readComparison(storage: Storage, service: string, source: string) {
  try {
    const value = schema.parse(JSON.parse(new TextDecoder().decode(await storage.fs.readFile(path(service, source)))));
    if (value.source !== source || value.service !== service) throw new Error('Comparison belongs to another episode.');
    return value;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    throw e;
  }
}
export async function writeComparison(storage: Storage, value: Comparison) {
  await storage.fs.atomicWriteFile(
    path(value.service, value.source),
    new TextEncoder().encode(JSON.stringify(schema.parse(value))),
  );
}
/**
 * A Recompare that could not run because a version it compares is not on this device and the service could not be
 * reached. The screen says it needs a connection, and the next online sync (sources-sync.ts recompareIfWaiting) or a
 * retry on the Versions screen builds it; any comparison built for the episode clears it. A retry the service
 * refuses keeps its reason here (`error`), shown with the Recompare button, and is not tried again by itself.
 */
export const RECOMPARE_WAITING =
  'Recompare needs a connection to compare these versions. It will run by itself when this device is back online.';
const waitingPath = (service: string, source: string) =>
  'app:/data/sync-recompare-' + sha256HexJSON([service, source]) + '.json';
const waitingSchema = z
  .object({
    source: z.string(),
    service: z.string(),
    version: z.string().regex(/^[a-f0-9]{64}$/),
    error: z.string().max(2000).default(''),
    /** Online tries that failed for a reason other than the connection (a recording that would not download). */
    attempts: z.number().int().min(0).max(100).default(0),
  })
  .strict();
export async function readRecompareWaiting(storage: Storage, service: string, source: string) {
  try {
    const value = waitingSchema.parse(
      JSON.parse(new TextDecoder().decode(await storage.fs.readFile(waitingPath(service, source)))),
    );
    return value.source === source && value.service === service
      ? {version: value.version, error: value.error, attempts: value.attempts}
      : null;
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    // An unreadable mark is dropped rather than kept waiting for ever.
    await clearRecompareWaiting(storage, service, source);
    return null;
  }
}
export async function markRecompareWaiting(
  storage: Storage,
  service: string,
  source: string,
  version: string,
  error = '',
  attempts = 0,
) {
  await storage.fs.atomicWriteFile(
    waitingPath(service, source),
    new TextEncoder().encode(
      JSON.stringify(waitingSchema.parse({source, service, version, error: error.slice(0, 2000), attempts})),
    ),
  );
}
export async function clearRecompareWaiting(storage: Storage, service: string, source: string) {
  await storage.fs.rm(waitingPath(service, source)).catch((e: {code?: string}) => {
    if (e?.code !== 'ENOENT') throw e;
  });
}
export async function compareSync(storage: Storage, state: SyncState, document: Document, review: Review) {
  const comparison = await readComparison(storage, state.service, state.source);
  if (!comparison) return null;
  const mine = canonicalReview(review, state.device),
    fingerprint = await syncFingerprintAsync(document, mine);
  if (comparison.fingerprint !== fingerprint)
    throw new Error('Local edits changed. Reopen this comparison to hear the latest versions.');
  const branch = await readCloudBranch(storage, comparison.version, state.source),
    remote = await decodeCloudBranch(branch);
  let base: Project | undefined, baseReview: Review | undefined;
  if (comparison.base) {
    const previous = await decodeCloudBranch(await readCloudBranch(storage, comparison.base, state.source));
    base = previous.project;
    baseReview = previous.snapshot.review;
  }
  const timelineKeys = Object.fromEntries(
      Object.entries(comparison.choices).filter(([key]) => !key.startsWith('review:')),
    ),
    reviewKeys = Object.fromEntries(
      Object.entries(comparison.choices)
        .filter(([key]) => key.startsWith('review:'))
        .map(([key, value]) => [key.slice(7), value]),
    );
  const timeline = base ? mergeTimeline(base, currentProject(document), remote.project, timelineKeys) : null,
    notes = baseReview ? mergeReview(baseReview, mine, remote.snapshot.review, reviewKeys) : null;
  return {
    comparison,
    fingerprint,
    branch,
    remote,
    mine,
    timeline,
    notes,
    ready: !!timeline?.ready && !!notes?.ready,
    conflicts: [
      ...(timeline?.conflicts ?? []).map(c => ({
        id: c.id,
        label: conflictLabel(c.group, c.clip, currentProject(document), remote.project),
        clip: c.clip,
        local: describe(c.local),
        remote: describe(c.remote),
        allowBoth: c.allowBoth,
        choice: comparison.choices[c.id] ?? '',
      })),
      ...(notes?.conflicts ?? []).map(c => ({
        id: 'review:' + c.id,
        label: c.kind,
        clip: '',
        local: reviewDescription(c.kind, c.local),
        remote: reviewDescription(c.kind, c.remote),
        allowBoth: c.allowBoth,
        choice: comparison.choices['review:' + c.id] ?? '',
      })),
    ],
  };
}
function time(value: number) {
  const seconds = Math.max(0, value);
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(2).padStart(5, '0')}`;
}
function conflictLabel(group: string, id: string, local: Project, remote: Project) {
  const clip = local.segments.find(c => c.id === id) ?? remote.segments.find(c => c.id === id),
    title = group.charAt(0).toUpperCase() + group.slice(1);
  return clip ? `${clip.speaker} · ${time(clip.start)} · ${title}\n${clip.text.slice(0, 180)}` : title;
}
function describe(value: unknown): string {
  if (value === undefined) return 'Removed';
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (typeof v.gain === 'number' && Object.keys(v).length === 1)
      return `${Math.round(v.gain * 100)}% · ${v.gain === 0 ? 'silent' : (20 * Math.log10(v.gain)).toFixed(1) + ' dB'}`;
    if (typeof v.speaker === 'string' && Object.keys(v).length === 1) return v.speaker;
    if (typeof v.gainDb === 'number' && Object.keys(v).length === 1)
      return `Master ${v.gainDb > 0 ? '+' : ''}${v.gainDb.toFixed(1)} dB`;
    if (typeof v.start === 'number' && typeof v.end === 'number')
      return `${typeof v.speaker === 'string' ? v.speaker + ' · ' : ''}At ${time(v.start)} · ${(v.end - v.start).toFixed(2)} seconds${typeof v.text === 'string' ? '\n' + v.text.slice(0, 260) : ''}`;
    if (typeof v.comment === 'string') return v.comment || 'No comment';
  }
  const body = JSON.stringify(value);
  return body.length > 600 ? body.slice(0, 597) + '…' : body;
}
export function reviewDescription(kind: string, text: string) {
  if (kind === 'Review comment') {
    try {
      const note = JSON.parse(text),
        speakers = [...new Set((note.anchor?.references ?? []).map((r: any) => String(r.speaker)))]
          .slice(0, 5)
          .join(', ');
      if (typeof note.at === 'number' && typeof note.comment === 'string')
        return `${note.deleted ? 'Removed note' : note.kind === 'keep' ? 'Praise' : 'Fix'} · ${time(note.at)}${note.end > note.at ? '–' + time(note.end) : ''}${speakers ? ' · ' + speakers : ''}\n${note.comment}`;
    } catch {}
  }
  if (kind === 'Delivery receipt' || kind === 'Pending Send package') {
    try {
      const value = JSON.parse(text),
        notes = value.snapshot ?? value.payload?.notes ?? [];
      return (
        `${notes.length} review notes${value.attempted ? ' · delivery needs checking' : ''}\n` +
        notes
          .slice(0, 5)
          .map((n: any) => `${time(n.at)} · ${String(n.comment ?? '').slice(0, 240)}`)
          .join('\n')
      );
    } catch {}
  }
  if (kind === 'Review mute') return text === 'true' ? 'Muted' : text === 'false' ? 'Audible' : text;
  return text;
}
export function syncAudition(local: Project, remote: Project, merged: Project | null, side: string, focus = '') {
  const project = side === 'local' ? local : side === 'remote' ? remote : side === 'merged' && merged ? merged : null;
  if (!project) throw new Error('Resolve each choice before listening to the merged version.');
  const ids = [...changedClipIds(local, remote)];
  let clip = focus,
    reference = 'local';
  if (focus.startsWith('[')) {
    const parsed = z.tuple([z.string(), z.enum(['local', 'remote'])]).parse(JSON.parse(focus));
    [clip, reference] = parsed;
  }
  const first =
      (reference === 'local' ? local : remote).segments.find(c => c.id === clip) ??
      (reference === 'local' ? remote : local).segments.find(c => c.id === clip),
    start = focus && first ? Math.max(0, first.start - 2) : 0;
  const end =
    focus && first
      ? Math.min(7200, first.end + 2, start + 20)
      : Math.max(local.duration, remote.duration, merged?.duration ?? 0);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
    throw new Error('This passage is not in either branch.');
  const plan = sliceRenderPlan(renderSpec(project), start, end);
  return {project, plan, windowStart: start, focusStart: 0, focusEnd: end - start, focusIds: ids};
}
export async function syncView(storage: Storage, service: string, source: string, document: Document, review: Review) {
  const state = await readSync(storage, service, source),
    recompare = await readRecompareWaiting(storage, service, source),
    waiting = recompare && !recompare.error ? recompare.version : '',
    blank = {
      recompareWaiting: waiting,
      backups: state.backups ?? [],
      source,
      enabled: /^episode:[a-f0-9-]{36}$/i.test(source),
      head: state.head ?? '',
      base: state.base ?? '',
      progress:
        !state.pending &&
        state.shared &&
        (await syncFingerprintAsync(document, canonicalReview(review, state.device))) !== state.shared
          ? 'Newer local changes remain to share'
          : state.progress,
      error: state.error || (recompare?.error ? `Recompare couldn’t finish: ${recompare.error}` : ''),
      pending: !!state.pending,
      attempted: !!state.pending?.attempted,
      completed: state.completed,
      total: state.total,
      hasMore: state.hasMore,
      items: state.items.map(i => ({
        id: i.version,
        label: i.label,
        device: i.device === state.device ? 'This device' : 'Other device or agent',
        published: i.published,
        created: i.created,
      })),
      version: '',
      label: '',
      fingerprint: '',
      ready: false,
      hasBase: false,
      conflicts: [] as {
        id: string;
        label: string;
        clip: string;
        local: string;
        remote: string;
        allowBoth: boolean;
        choice: string;
      }[],
      changes: [] as {id: string; label: string; origin: string; destination: string; moved: boolean}[],
      otherName: '',
    };
  try {
    const comparison = await compareSync(storage, state, document, review);
    if (!comparison) return blank;
    const local = currentProject(document),
      remote = comparison.remote.project,
      ids = [...changedClipIds(local, remote)];
    return {
      ...blank,
      version: comparison.branch.version,
      label: comparison.branch.label,
      otherName: (() => {
        const author = state.items.find(i => i.version === comparison.branch.version)?.author;
        return author?.kind === 'agent' ? author.name || 'the agent' : '';
      })(),
      fingerprint: comparison.fingerprint,
      ready: comparison.ready,
      hasBase: comparison.comparison.base !== null,
      conflicts: comparison.conflicts,
      changes: ids.map(id => {
        const a = local.segments.find(c => c.id === id),
          b = remote.segments.find(c => c.id === id);
        return {
          id,
          label: (a ?? b)?.text.slice(0, 400) ?? 'Removed passage',
          origin: JSON.stringify([id, 'local']),
          destination: JSON.stringify([id, 'remote']),
          moved: !!a && !!b && (a.start !== b.start || a.end !== b.end),
        };
      }),
    };
  } catch (e) {
    // While a Recompare waits for a connection, the older comparison it replaces is not an error to show.
    return waiting || blank.error ? blank : {...blank, error: (e as Error).message};
  }
}
