import {capturedMix} from './review-audio';
import type {RenderPlan} from './mix-controls';
import type {Project} from './model';
import {stableJSON} from './stable-json';
export type AudioReference = {
  clipId: string;
  assetId: string;
  src: string;
  sourceStart: number;
  sourceEnd: number;
  speaker: string;
  text: string;
  jobId: string;
};
export type NoteAnchor = {
  heard?: RenderPlan;
  revision: number;
  references: AudioReference[];
  listening?: {playing: boolean; solo: string; muted: string[]; gains: {clipId: string; gain: number}[]};
};
export type Marker = {
  id: string;
  entityId?: string;
  at: number;
  end: number;
  kind: string;
  comment: string;
  version?: number;
  deleted?: boolean;
  anchor?: NoteAnchor;
};
export type Receipt = {
  id: string;
  entities?: Record<string, string>;
  created: number;
  revision: number;
  notes: {id: string; version: number}[];
  snapshot?: Marker[];
};
export type Review = {
  origins?: Record<string, number>;
  contexts?: Record<string, number>;
  nextDelivery?: number;
  markers: Marker[];
  directions: Record<string, string>;
  muted: string[];
  receipts?: Receipt[];
  pending?: {
    id: string;
    endpoint?: string;
    attempted?: boolean;
    entities?: Record<string, string>;
    payload: any;
    versions: {id: string; version: number}[];
  };
  deletedOrder?: string[];
};
export const emptyReview = (): Review => ({markers: [], directions: {}, muted: [], receipts: [], deletedOrder: []});
/** A note without a comment (a bare Fix or Praise tap): whitespace is no comment. */
export const isEmptyNote = (note: {comment?: string | null}) => !(note.comment ?? '').trim();
/**
 * The Undo entry that closes a group of deletions made as one (Dismiss all): `batch:<n>` after the group's n ids in
 * `deletedOrder`. It is a plain id string, so builds before it read the review unchanged (their Undo takes the
 * group back one note at a time, after one step that restores nothing).
 */
export const deletedGroup = (count: number) => `batch:${count}`;
export const deletedGroupSize = (entry: string | undefined) => {
  const m = /^batch:(\d+)$/.exec(entry ?? '');
  return m ? Number(m[1]) : 0;
};
/** How far outside a clip a paused mark may land and still belong to it (seeking to a line can stop just short of it). */
export const MARK_TOLERANCE = 0.05;
/** The clip a paused, point mark belongs to: the selected clip when the playhead is within tolerance of it, else the one nearest within tolerance. */
export function snapToClip(project: Project, at: number, focus = ''): number {
  const near = (c: Project['segments'][number]) => at >= c.start - MARK_TOLERANCE && at <= c.end + MARK_TOLERANCE;
  const inside = (c: Project['segments'][number]) =>
    c.start <= at && (at < c.end || (at === project.duration && at === c.end));
  const chosen = project.segments.find(c => c.id === focus && near(c));
  if (chosen)
    return inside(chosen) ? at : Math.min(Math.max(at, chosen.start), Math.max(chosen.start, chosen.end - 0.0005));
  if (project.segments.some(inside)) return at;
  const closest = project.segments
    .filter(near)
    .sort(
      (x, y) =>
        Math.min(Math.abs(x.start - at), Math.abs(x.end - at)) - Math.min(Math.abs(y.start - at), Math.abs(y.end - at)),
    )[0];
  return closest ? Math.min(Math.max(at, closest.start), Math.max(closest.start, closest.end - 0.0005)) : at;
}
export function capture(
  project: Project,
  at: number,
  start: number,
  end: number,
  kind: string,
  playing: boolean,
  explicitRange: boolean,
  solo = '',
  focus = '',
): Omit<Marker, 'id'> {
  if (![at, start, end].every(Number.isFinite) || !['fix', 'keep'].includes(kind))
    throw new Error('Choose a valid review moment.');
  if (!playing && !(explicitRange && end > start)) at = snapToClip(project, at, focus);
  const range = !playing && explicitRange && end > start,
    a = Math.max(0, Math.min(project.duration, range ? start : at)),
    b = Math.max(a, Math.min(project.duration, range ? end : at));
  const intersecting = project.segments.filter(c =>
    range ? c.start < b && c.end > a : c.start <= a && (a < c.end || (a === project.duration && a === c.end)),
  );
  const effective = (c: Project['segments'][number]) =>
    project.muted.includes(c.speaker) || (solo && solo !== c.speaker) ? 0 : c.gain;
  const references: AudioReference[] = intersecting
    .filter(c => !playing || effective(c) > 0)
    .map(c => {
      const asset = project.assets.find(x => x.id === c.assetId)!;
      return {
        clipId: c.id,
        assetId: c.assetId,
        src: asset.src,
        sourceStart: c.sourceStart + Math.max(0, a - c.start),
        sourceEnd: c.sourceStart + Math.min(c.end - c.start, Math.max(0, b - c.start)),
        speaker: c.speaker,
        text: c.text,
        jobId: /^[a-f0-9-]{36}\.wav$/.test(asset.src.split('/').at(-1) || '')
          ? asset.src.split('/').at(-1)!.slice(0, -4)
          : '',
      };
    });
  return {
    at: a,
    end: b,
    kind,
    comment: '',
    version: 1,
    deleted: false,
    anchor: {
      heard: capturedMix(project, a, b, solo),
      revision: project.revision,
      references,
      listening: {
        playing,
        solo,
        muted: [...project.muted],
        gains: intersecting.map(c => ({clipId: c.id, gain: effective(c)})),
      },
    },
  };
}
const sourcesByProject = new WeakMap<Project, Map<string, string>>();
/** Each asset's source by id; a project is immutable once built, so one map serves all its notes. */
function assetSources(project: Project) {
  let sources = sourcesByProject.get(project);
  if (!sources) {
    sources = new Map();
    for (const a of project.assets) if (!sources.has(a.id)) sources.set(a.id, a.src);
    sourcesByProject.set(project, sources);
  }
  return sources;
}
export function projection(project: Project, note: Marker) {
  if (!note.anchor)
    return {
      at: note.at,
      end: note.end,
      clipId: '',
      context: '',
      previous: false,
      anchorLabel: 'Original absolute time · verify before sending',
    };
  const refs = note.anchor.references;
  if (!refs.length) {
    // A point marked just outside a line (an older note, before marks snapped to the selected clip) still names its speaker.
    const t = snapToClip(project, note.at),
      near = note.anchor.listening?.playing
        ? undefined
        : project.segments.find(c => c.start <= t && (t < c.end || (t === c.end && t === project.duration)));
    return {
      at: note.at,
      end: note.end,
      clipId: near?.id || '',
      context: note.anchor.listening?.playing ? 'Silence' : near?.speaker || '',
      previous: false,
      anchorLabel: note.anchor.listening?.playing ? 'Silence' : '',
    };
  }
  const intervals: {at: number; end: number; clipId: string}[] = [],
    sources = assetSources(project);
  for (const ref of refs) {
    let matches = project.segments.filter(
      c =>
        c.speaker === ref.speaker &&
        sources.get(c.assetId) === ref.src &&
        c.sourceStart <= ref.sourceEnd + 0.00001 &&
        c.sourceEnd >= ref.sourceStart - 0.00001,
    );
    if (ref.sourceStart === ref.sourceEnd && matches.some(c => c.id === ref.clipId))
      matches = matches.filter(c => c.id === ref.clipId);
    const pieces = matches
      .map(c => ({
        lo: Math.max(c.sourceStart, ref.sourceStart),
        hi: Math.min(c.sourceEnd, ref.sourceEnd),
        offset: c.start - c.sourceStart,
        clipId: c.id,
      }))
      .filter(x => x.hi > x.lo + 0.000001 || ref.sourceStart === ref.sourceEnd)
      .sort((a, b) => a.lo - b.lo);
    let covered = ref.sourceStart;
    for (const p of pieces) {
      if (p.lo > covered + 0.0001) break;
      if (p.lo < covered - 0.0001 && p.hi > p.lo + 0.0001) return previous(note, refs);
      intervals.push({at: p.lo + p.offset, end: p.hi + p.offset, clipId: p.clipId});
      covered = Math.max(covered, p.hi);
    }
    if (!pieces.length || covered < ref.sourceEnd - 0.0001) return previous(note, refs);
  }
  return {
    clipId: intervals[0]?.clipId || '',
    at: Math.min(...intervals.map(x => x.at)),
    end: Math.max(...intervals.map(x => x.end)),
    context:
      refs.length === 1
        ? refs[0].speaker
        : refs
            .map(r => r.speaker)
            .filter((v, i, a) => a.indexOf(v) === i)
            .join(' & '),
    previous: false,
    anchorLabel: 'Original take',
  };
}
function previous(note: Marker, refs: AudioReference[]) {
  return {
    clipId: refs[0]?.clipId || '',
    at: note.at,
    end: note.end,
    context:
      refs.length === 1
        ? refs[0].speaker
        : refs
            .map(r => r.speaker)
            .filter((v, i, a) => a.indexOf(v) === i)
            .join(' & '),
    previous: true,
    anchorLabel: 'Earlier take',
  };
}
export function noteContent(note: Marker) {
  return stableJSON({
    at: note.at,
    end: note.end,
    kind: note.kind,
    comment: note.comment,
    deleted: !!note.deleted,
    anchor: note.anchor ?? null,
  });
}
type Delivery = {version: number; snapshot: Marker | undefined};
export function deliveryIndex(review: Review) {
  const ids = new Map<string, Delivery[]>(),
    entities = new Map<string, Delivery[]>();
  for (const receipt of review.receipts ?? []) {
    const snapshots = new Map((receipt.snapshot ?? []).map(m => [m.id, m]));
    for (const sent of receipt.notes) {
      const snapshot = snapshots.get(sent.id),
        entity = receipt.entities?.[sent.id] ?? snapshot?.entityId,
        value = {version: sent.version, snapshot};
      let sameId = ids.get(sent.id);
      if (!sameId) {
        sameId = [];
        ids.set(sent.id, sameId);
      }
      sameId.push(value);
      if (entity) {
        let sameEntity = entities.get(entity);
        if (!sameEntity) {
          sameEntity = [];
          entities.set(entity, sameEntity);
        }
        sameEntity.push(value);
      }
    }
  }
  return {ids, entities};
}
export type DeliveryIndex = ReturnType<typeof deliveryIndex>;
export function noteDeliveries(review: Review, note: Marker, index = deliveryIndex(review)) {
  return (note.entityId ? index.entities.get(note.entityId) : index.ids.get(note.id)) ?? [];
}
export function noteStatus(review: Review, note: Marker, index = deliveryIndex(review)) {
  const sent = noteDeliveries(review, note, index);
  return sent.some(
    n =>
      n.version === (note.version || 1) &&
      (!note.entityId || (!!n.snapshot && noteContent(n.snapshot) === noteContent(note))),
  )
    ? 'Sent'
    : sent.length
      ? 'Changed since sent'
      : 'Unsent';
}
export function pendingCount(review: Review, index = deliveryIndex(review)) {
  return review.markers.filter(
    n => (!n.deleted || noteDeliveries(review, n, index).length > 0) && noteStatus(review, n, index) !== 'Sent',
  ).length;
}

/** A note ID is immutable and unique inside its exact delivered payload. */
export const deliveryContextKey = (kind: 'pending' | 'receipt', delivery: string, note: Pick<Marker, 'id'>) =>
  kind + ':' + JSON.stringify([delivery, note.id]);
/**
 * Keeps each note's own delivery history short: a receipt stays while it is the latest, or the highest-version,
 * delivery of any note it carried (by entity and by id, as `deliveryIndex` looks them up), so every note's status
 * reads as before. Notes sync on their own after each edit, so without this a review gained a receipt per edit
 * (490 on one episode), and every refresh of the review grew with them. The contexts of dropped receipts go too,
 * as do pending contexts whose package became a receipt or is gone.
 */
export function compactReceipts(review: Review): Review {
  const receipts = review.receipts ?? [],
    latest = new Map<string, Receipt>(),
    highest = new Map<string, {version: number; receipt: Receipt}>();
  for (const receipt of receipts) {
    const snapshots = new Map((receipt.snapshot ?? []).map(m => [m.id, m]));
    for (const sent of receipt.notes) {
      const entity = receipt.entities?.[sent.id] ?? snapshots.get(sent.id)?.entityId;
      for (const key of entity ? ['id:' + sent.id, 'entity:' + entity] : ['id:' + sent.id]) {
        latest.set(key, receipt);
        const top = highest.get(key);
        if (!top || sent.version >= top.version) highest.set(key, {version: sent.version, receipt});
      }
    }
  }
  const kept = new Set([...latest.values(), ...[...highest.values()].map(h => h.receipt)]);
  const contexts = review.contexts;
  if (kept.size === receipts.length && !contexts) return review;
  const live = new Set<string>();
  for (const receipt of receipts)
    if (kept.has(receipt))
      for (const sent of receipt.notes) live.add(deliveryContextKey('receipt', receipt.id, {id: sent.id}));
  for (const sent of review.pending?.payload.notes ?? [])
    live.add(deliveryContextKey('pending', review.pending!.id, {id: (sent as Marker).id}));
  const next = contexts
    ? Object.fromEntries(
        Object.entries(contexts).filter(
          ([key]) => !(key.startsWith('receipt:') || key.startsWith('pending:')) || live.has(key),
        ),
      )
    : undefined;
  if (kept.size === receipts.length && next && Object.keys(next).length === Object.keys(contexts!).length)
    return review;
  return {...review, receipts: receipts.filter(r => kept.has(r)), ...(next ? {contexts: next} : {})};
}
