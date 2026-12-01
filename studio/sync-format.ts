import {heardPlan, deliveryRole, deliveryMix} from './review-audio';
/** Portable cloud snapshots contain editable history, heard review context and immutable audio identities. */
import {z} from 'zod';
import {GAIN_LIMIT} from './mix-controls';
import {unpackDocumentForEditing, unpackDocumentForEditingAsync, type PackedDocument} from './document-codec';
import {currentProject, type Document} from './model';
import {deliveryContextKey, type Review} from './review';
import {yieldArchive} from './stable-json';
export const cloudHash = z.string().regex(/^[a-f0-9]{64}$/);
export const cloudAudioPath = z
  .string()
  .regex(/^(?:assets\/[A-Za-z0-9_-]+\.wav|app:\/data\/(?:recordings\/)?[a-fA-F0-9-]{36}\.wav)$/);
const id = z.string().min(1).max(160),
  time = z.number().finite().min(0).max(7200),
  names = z.array(z.string().max(160)).max(2000);
const reference = z
  .object({
    clipId: id,
    assetId: id,
    src: cloudAudioPath,
    sourceStart: time,
    sourceEnd: time,
    speaker: z.string().max(160),
    text: z.string().max(100000),
    jobId: z.string().max(160),
  })
  .strict()
  .refine(r => r.sourceEnd >= r.sourceStart, 'Source reference ends before it starts.');
const anchor = z
  .object({
    heard: heardPlan.optional(),
    revision: z.number().int().nonnegative(),
    references: z.array(reference).max(2000),
    listening: z
      .object({
        playing: z.boolean(),
        solo: z.string().max(160),
        muted: names,
        gains: z.array(z.object({clipId: id, gain: z.number().min(0).max(GAIN_LIMIT)}).strict()).max(2000),
      })
      .strict()
      .optional(),
  })
  .strict();
export const cloudMarker = z
  .object({
    id: z.string().min(1).max(128),
    entityId: id.optional(),
    at: time,
    end: time,
    kind: z.enum(['fix', 'keep']),
    comment: z.string().max(4000),
    version: z.number().int().positive().optional(),
    deleted: z.boolean().optional(),
    anchor: anchor.optional(),
  })
  .strict()
  .refine(m => m.end >= m.at, 'Review range ends before it starts.');
const version = z.object({id, version: z.number().int().positive()}).strict();
const clip = z
  .object({
    id,
    speaker: z.string().max(160),
    text: z.string().max(100000),
    assetId: id,
    start: time,
    end: time,
    sourceStart: time,
    sourceEnd: time,
    gain: z.number().min(0).max(GAIN_LIMIT),
    role: deliveryRole.optional(),
    mix: deliveryMix.optional(),
  })
  .strict();
const payload = z
  .object({
    clientId: id,
    deliveryId: id,
    notes: z.array(cloudMarker).max(1000),
    revision: z.number().int().nonnegative(),
    timeline: z.object({duration: time, muted: names, clips: z.array(clip).max(2000)}).strict(),
  })
  .strict();
export const cloudReview = z
  .object({
    origins: z.record(cloudHash, z.number().int().nonnegative()).optional(),
    contexts: z.record(z.number().int().nonnegative()).optional(),
    nextDelivery: z.number().int().positive().optional(),
    markers: z.array(cloudMarker).max(10000),
    directions: z.record(z.string().max(4000)),
    muted: names,
    receipts: z
      .array(
        z
          .object({
            id,
            entities: z.record(id).optional(),
            created: z.number().int().nonnegative(),
            revision: z.number().int().nonnegative(),
            notes: z.array(version).max(1000),
            snapshot: z.array(cloudMarker).max(1000).optional(),
          })
          .strict(),
      )
      .max(10000)
      .optional(),
    pending: z
      .object({
        id,
        endpoint: z.string().max(2000).optional(),
        attempted: z.boolean().optional(),
        entities: z.record(id).optional(),
        payload,
        versions: z.array(version).max(1000),
      })
      .strict()
      .optional(),
    deletedOrder: z.array(id).max(10000).optional(),
  })
  .strict();
export const cloudMedia = z
  .object({
    src: cloudAudioPath,
    hash: cloudHash,
    bytes: z
      .number()
      .int()
      .min(45)
      .max(800 * 1024 * 1024),
    duration: z.number().positive().max(7200),
  })
  .strict();
export const cloudSnapshot = z
  .object({format: z.literal(1), document: z.unknown(), review: cloudReview, media: z.array(cloudMedia).max(8000)})
  .strict();
export type CloudSnapshot = {format: 1; document: PackedDocument; review: Review; media: z.infer<typeof cloudMedia>[]};
function* recordingWork(document: Document, review: Review): Generator<void, {src: string; duration: number}[]> {
  const needed = new Map<string, number>(),
    seen = new Set<object>();
  let steps = 0;
  for (const state of document.states) {
    const list = state.project.assets;
    if (seen.has(list)) continue;
    seen.add(list);
    for (const asset of list) {
      cloudAudioPath.parse(asset.src);
      const old = needed.get(asset.src);
      if (old !== undefined && Math.abs(old - asset.duration) > 3 / 44100)
        throw new Error('A recording identity has conflicting durations.');
      needed.set(asset.src, asset.duration);
      if (++steps % 128 === 0) yield;
    }
  }
  const notes = [
    ...review.markers,
    ...(review.receipts ?? []).flatMap(r => r.snapshot ?? []),
    ...(review.pending?.payload.notes ?? []),
  ];
  for (const note of notes)
    for (const ref of note.anchor?.references ?? []) {
      cloudAudioPath.parse(ref.src);
      if (!needed.has(ref.src)) needed.set(ref.src, ref.sourceEnd);
      if (++steps % 128 === 0) yield;
    }
  return [...needed].map(([src, duration]) => ({src, duration}));
}
function complete<T>(work: Generator<void, T>): T {
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}
async function completeAsync<T>(work: Generator<void, T>): Promise<T> {
  let step = work.next();
  while (!step.done) {
    await yieldArchive();
    step = work.next();
  }
  return step.value;
}
export function snapshotRecordings(document: Document, review: Review) {
  return complete(recordingWork(document, review));
}
export async function snapshotRecordingsAsync(document: Document, review: Review) {
  return completeAsync(recordingWork(document, review));
}
function* validation(
  parsed: z.infer<typeof cloudSnapshot>,
  document: Document,
  episode: string,
): Generator<void, {snapshot: CloudSnapshot; document: Document; project: ReturnType<typeof currentProject>}> {
  const project = currentProject(document);
  if (document.states.some(s => s.project.src !== 'episode:' + episode))
    throw new Error('This cloud archive belongs to another episode.');
  const revisions = new Set(document.states.map(s => s.id));
  if (
    [...Object.values(parsed.review.contexts ?? {}), ...Object.values(parsed.review.origins ?? {})].some(
      id => !revisions.has(id),
    )
  )
    throw new Error('A review context is missing its retained history.');
  const media = new Map(parsed.media.map(m => [m.src, m]));
  if (media.size !== parsed.media.length) throw new Error('A recording path repeats in the audio manifest.');
  const needed = yield* recordingWork(document, parsed.review);
  for (const asset of needed) {
    const file = media.get(asset.src);
    if (!file || file.duration + 3 / 44100 < asset.duration)
      throw new Error('The cloud archive is missing audio needed by its history or review notes.');
  }
  const checked = new Set<object>();
  let steps = 0;
  for (const state of document.states) {
    const list = state.project.assets;
    if (checked.has(list)) continue;
    checked.add(list);
    for (const asset of list) {
      if (Math.abs(media.get(asset.src)!.duration - asset.duration) > 3 / 44100)
        throw new Error('Cloud audio duration does not match its editing history.');
      if (++steps % 128 === 0) yield;
    }
  }
  function* checkNote(note: Review['markers'][number], key: string): Generator<void, void> {
    if (!note.anchor) return;
    const revision = parsed.review.contexts?.[key] ?? note.anchor.revision,
      state = document.states.find(s => s.id === revision);
    if (!state) throw new Error('The heard review revision is absent from this archive.');
    const clips = new Map(state.project.segments.map(c => [c.id, c])),
      assets = new Map(state.project.assets.map(a => [a.id, a]));
    for (const ref of note.anchor.references) {
      const clip = clips.get(ref.clipId),
        asset = assets.get(clip?.assetId ?? '');
      if (
        !clip ||
        asset?.src !== ref.src ||
        ref.sourceStart < clip.sourceStart - 1 / 44100 ||
        ref.sourceEnd > clip.sourceEnd + 1 / 44100
      )
        throw new Error('A review reference does not match its exact heard revision.');
      if (++steps % 128 === 0) yield;
    }
  }
  for (const note of parsed.review.markers) yield* checkNote(note, 'note:' + (note.entityId ?? note.id));
  for (const receipt of parsed.review.receipts ?? [])
    for (const note of receipt.snapshot ?? []) yield* checkNote(note, deliveryContextKey('receipt', receipt.id, note));
  if (parsed.review.pending)
    for (const note of parsed.review.pending.payload.notes)
      yield* checkNote(note, deliveryContextKey('pending', parsed.review.pending.id, note));
  if (
    parsed.review.markers.some(m => !m.entityId) ||
    new Set(parsed.review.markers.map(m => m.entityId)).size !== parsed.review.markers.length
  )
    throw new Error('Cloud review notes require unique immutable identities.');
  if (new Set(parsed.review.markers.map(m => m.id)).size !== parsed.review.markers.length)
    throw new Error('Review note identities repeat.');
  return {snapshot: parsed as CloudSnapshot, document, project};
}
export function validateCloudSnapshot(value: unknown, episode: string) {
  const parsed = cloudSnapshot.parse(value);
  return complete(validation(parsed, unpackDocumentForEditing(parsed.document as PackedDocument), episode));
}
export async function validateCloudSnapshotAsync(value: unknown, episode: string) {
  await yieldArchive();
  const parsed = cloudSnapshot.parse(value);
  await yieldArchive();
  const document = await unpackDocumentForEditingAsync(parsed.document as PackedDocument);
  await yieldArchive();
  return completeAsync(validation(parsed, document, episode));
}
