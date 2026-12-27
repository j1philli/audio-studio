// Review notes stored beside the document, and sending or resolving a review package.
// Part of the data module composed in app.ts.
import type {Storage, Store as SecretStore} from './app.contract.d.ts';
import {emptyReview, type Review} from './workspace';
import {read, readDocument, withNotes} from './app-document';
import type {Project, Document} from './model';
import {assertSource} from './navigation';
import {changeLibrary, readLibrary} from './production';
import {
  compactReceipts,
  deliveryIndex,
  noteContent,
  noteDeliveries,
  noteStatus,
  pendingCount,
  type Marker,
} from './review';
import {pendingContextKey, receiptContextKey} from './sync-history';
import {api, reviewConnection} from './app-service';
import {refuse} from './reply';
import {gate} from './gates';
import {onStoreChanged} from './store-events';
import {loadReviews, persistReview} from './review-store';
import {reviewSeq, takeReviews} from './note-reviews';
import {capturedMix} from './review-audio';
import {stableJSON} from './stable-json';
type ReviewFile = {projects: Record<string, Review>};
/**
 * Every episode's notes as this module last wrote or read them, per storage: a read answers from memory, a write
 * persists only the rows that changed (review-store.ts, docs/STATE-ARCHITECTURE.md). Callers get a copy whose
 * `projects` they may replace; the reviews themselves are shared and never changed in place.
 */
const reviews = new WeakMap<object, ReviewFile>();
onStoreChanged((storage, file) => {
  if (file === 'review') reviews.delete(storage);
});
export async function reviewDocument(storage: Storage): Promise<ReviewFile> {
  let known = reviews.get(storage);
  if (!known) {
    known = await loadReviews(storage, async () => (await read(storage)).src);
    // A write that landed while this read was loading wins.
    if (!reviews.has(storage)) reviews.set(storage, known);
    known = reviews.get(storage)!;
  }
  return {...known, projects: {...known.projects}};
}
export async function readReview(storage: Storage, source?: string): Promise<Review> {
  return {...emptyReview(), ...(await reviewDocument(storage)).projects[source || (await read(storage)).src]};
}
async function writeReview(storage: Storage, review: Review, source?: string) {
  const document = await reviewDocument(storage),
    key = source || (await read(storage)).src;
  try {
    await persistReview(storage, key, document.projects[key], review);
  } catch (e) {
    // Whether the rows changed is unknown: read them again next time.
    reviews.delete(storage);
    throw e;
  }
  document.projects[key] = review;
  reviews.set(storage, document);
  return {ok: true, error: ''};
}
export async function guardedReview(storage: Storage, source: string, change: (review: Review) => Review) {
  try {
    return await withNotes(storage, async () => {
      assertSource(await read(storage), source);
      return changeReview(storage, source, change);
    });
  } catch (e) {
    return refuse(e);
  }
}
export async function changeReview(storage: Storage, source: string, change: (review: Review) => Review) {
  const lock = await gate(storage, 'app:/data/review.lock');
  try {
    const all = await reviewDocument(storage),
      review = {...emptyReview(), ...all.projects[source]};
    return await writeReview(storage, change(review), source);
  } finally {
    await lock.unlock();
  }
}
export async function stageReview(storage: Storage, source: string, stamp: string, saved?: Project) {
  try {
    return await withNotes(storage, async () => {
      // A saved copy (an episode not open here) sends its notes against its own timeline (archive prune).
      const project = saved ?? (await read(storage));
      assertSource(project, source);
      if (!source.startsWith('episode:')) throw new Error('Open a generated episode before sending notes.');
      const initialized = await changeLibrary(storage, stamp, l => l);
      if (!initialized.ok) throw new Error(initialized.error);
      const clientId = (await readLibrary(storage)).clientId;
      if (!clientId) throw new Error('Review device identity is missing.');
      return changeReview(storage, source, review => {
        if (review.pending) return review;
        const delivered = deliveryIndex(review),
          candidates = review.markers.filter(
            m =>
              (!m.deleted || noteDeliveries(review, m, delivered).length > 0) &&
              noteStatus(review, m, delivered) !== 'Sent',
          );
        const timeline = {
          duration: project.duration,
          muted: project.muted,
          clips: project.segments.map(s => ({
            id: s.id,
            speaker: s.speaker,
            text: s.text,
            assetId: s.assetId,
            start: s.start,
            end: s.end,
            sourceStart: s.sourceStart,
            sourceEnd: s.sourceEnd,
            gain: s.gain,
            ...(s.role ? {role: s.role} : {}),
            ...(s.mix ? {mix: s.mix} : {}),
          })),
        };
        let bytes = new TextEncoder().encode(JSON.stringify(timeline)).length + 2048;
        const included: typeof candidates = [];
        for (const note of candidates.slice(0, 1000)) {
          const size = new TextEncoder().encode(JSON.stringify(note)).length + 128;
          if (bytes + size > 4 * 1024 * 1024) {
            if (!included.length)
              throw new Error(
                'This note and timeline exceed the 4 MB review-package limit. Shorten its comment or send a smaller episode.',
              );
            break;
          }
          included.push(note);
          bytes += size;
        }
        if (!included.length) throw new Error('Add a review note before preparing a package.');
        const versions = included.map(m => ({id: m.id, version: m.version || 1}));
        const number = review.nextDelivery || 1,
          id = `${clientId.slice(0, 90)}-review-${number}`;
        return {
          ...review,
          contexts: {
            ...review.contexts,
            ...Object.fromEntries(
              included
                .filter(n => n.anchor)
                .map(n => [
                  pendingContextKey(id, n),
                  review.contexts?.['note:' + (n.entityId ?? n.id)] ?? n.anchor!.revision,
                ]),
            ),
          },
          nextDelivery: number + 1,
          pending: {
            id,
            attempted: false,
            versions,
            entities: Object.fromEntries(included.filter(m => m.entityId).map(m => [m.id, m.entityId!])),
            payload: {
              clientId,
              deliveryId: id,
              notes: included.map(m => ({...m, version: m.version || 1})),
              revision: project.revision,
              timeline,
            },
          },
        };
      });
    });
  } catch (e) {
    return refuse(e);
  }
}
async function acknowledgeReview(storage: Storage, source: string, sent: NonNullable<Review['pending']>, result: any) {
  if (
    result.deliveryId !== sent.id ||
    !Number.isFinite(result.created) ||
    result.created < 0 ||
    result.created > 8640000000000000
  )
    throw new Error(
      'The service did not acknowledge this exact review package. Resolve its delivery before replacing it.',
    );
  return changeReview(storage, source, review =>
    compactReceipts({
      ...review,
      contexts: {
        ...review.contexts,
        ...Object.fromEntries(
          (sent.payload.notes as import('./review').Marker[])
            .filter(n => n.anchor)
            .map(n => [
              receiptContextKey(sent.id, n),
              review.contexts?.[pendingContextKey(sent.id, n)] ??
                review.contexts?.['note:' + (n.entityId ?? n.id)] ??
                n.anchor!.revision,
            ]),
        ),
      },
      pending: review.pending?.id === sent.id ? undefined : review.pending,
      receipts: [
        ...(review.receipts || []).filter(r => r.id !== sent.id),
        {
          id: sent.id,
          entities: sent.entities,
          created: result.created,
          revision: sent.payload.revision,
          notes: sent.versions,
          snapshot: sent.payload.notes,
        },
      ],
    }),
  );
}
/** The review with its pending package renamed `id`: the package, its payload and its notes' contexts. */
function rekeyPackage(review: Review, pending: NonNullable<Review['pending']>, id: string): Review {
  const notes = pending.payload.notes as Marker[],
    contexts = {...review.contexts};
  for (const n of notes) {
    const old = pendingContextKey(pending.id, n);
    if (contexts[old] === undefined) continue;
    contexts[pendingContextKey(id, n)] = contexts[old];
    delete contexts[old];
  }
  return {
    ...review,
    contexts,
    pending: {...pending, id, attempted: false, payload: {...pending.payload, deliveryId: id}},
  };
}
export async function sendReviewPackage(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  id: string,
  saved = false,
) {
  try {
    // Local failures cannot imply a request was sent.
    const connection = await reviewConnection(endpoint, token, store),
      url = new URL(connection.base + `/v1/episodes/${source.slice(8)}/feedback`);
    let pending: NonNullable<Review['pending']> | undefined,
      previouslyUncertain = false;
    await withNotes(storage, async () => {
      if (!saved) assertSource(await read(storage), source);
      await changeReview(storage, source, review => {
        if (!review.pending || review.pending.id !== id)
          throw new Error('This review package changed. Reopen its preflight before sending.');
        if (review.pending.endpoint && review.pending.endpoint !== connection.base)
          throw new Error('Reconnect to the original service to resolve this delivery.');
        previouslyUncertain = !!review.pending.attempted;
        pending = {...review.pending, endpoint: connection.base, attempted: true};
        return {...review, pending};
      });
    });
    const sent = pending!,
      response = await fetch(url.toString(), {
        method: 'POST',
        headers: {Authorization: `Bearer ${connection.credential}`, 'Content-Type': 'application/json'},
        body: JSON.stringify(sent.payload),
      });
    const result = await response.json();
    if (!response.ok) {
      const rejected =
        response.status >= 400 &&
        response.status < 500 &&
        ((result.code === 'review_rejected' && result.accepted === false && result.deliveryId === id) ||
          result.code === 'pairing_required');
      // The service already holds other notes under this package's id (this device's delivery record was
      // replaced, as adopting a cloud branch does). Nothing was taken: the same notes go again under a new id;
      // the service keeps each note once by its entity, so sending one again is harmless.
      if (rejected && /belongs to a different review package/.test(String(result.error))) {
        const fresh = `${String(sent.payload.clientId).slice(0, 90)}-review-${crypto.randomUUID()}`;
        await changeReview(storage, source, r => (r.pending?.id === id ? rekeyPackage(r, r.pending, fresh) : r));
        return await sendReviewPackage(storage, source, endpoint, token, store, fresh, saved);
      }
      // A later rejection does not erase an earlier possibly committed attempt.
      if (rejected && !previouslyUncertain)
        await changeReview(storage, source, r => ({
          ...r,
          pending: r.pending?.id === id ? {...r.pending, attempted: false} : r.pending,
        }));
      throw new Error(result.error || `Service returned ${response.status}.`);
    }
    return await acknowledgeReview(storage, source, sent, result);
  } catch (e) {
    return refuse(e);
  }
}
export async function resolveReviewPackage(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  id: string,
  saved = false,
) {
  try {
    const connection = await reviewConnection(endpoint, token, store);
    let sent: NonNullable<Review['pending']> | undefined;
    await withNotes(storage, async () => {
      if (!saved) assertSource(await read(storage), source);
      const review = await readReview(storage, source);
      if (!review.pending || review.pending.id !== id)
        throw new Error('This review package changed. Reopen its preflight.');
      sent = review.pending;
    });
    if (sent!.endpoint && sent!.endpoint !== connection.base)
      throw new Error('Reconnect to the original service to resolve this delivery.');
    const result = await api(
      connection.base,
      `/v1/episodes/${source.slice(8)}/feedback/resolve`,
      connection.credential,
      store,
      {clientId: sent!.payload.clientId, deliveryId: id, payload: sent!.payload},
    );
    if (result.deliveryId !== id) throw new Error('The service did not resolve this package. Keep it for retry.');
    if (result.status === 'delivered') return await acknowledgeReview(storage, source, sent!, result);
    if (result.status !== 'retired') throw new Error('The delivery outcome is still unknown.');
    // Server fenced this ID atomically; even an old delayed POST cannot deliver it.
    return changeReview(storage, source, r => ({...r, pending: r.pending?.id === id ? undefined : r.pending}));
  } catch (e) {
    return refuse(e);
  }
}
/**
 * Delivers the open episode's review notes to the service in the background, as soon as a note is made,
 * edited or deleted (no Send step). It first settles an earlier package: one never sent is sent; one whose
 * send may have arrived is resolved (the service says whether it was delivered or retires it). Then it
 * packages and sends whatever is still unsent. A failure (offline, the service unreachable) leaves the notes
 * and any package as they are, for the next attempt; nothing is lost or sent twice (each package has an id
 * the service deduplicates, and each note a version it keeps only the newest of).
 */
export async function deliverNotes(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  stamp: string,
  saved?: Project,
) {
  if (!source.startsWith('episode:')) return {ok: true, error: ''};
  // At most: settle one earlier package, send one new one, and one more if the first was cut by its size limit.
  for (let step = 0; step < 4; step++) {
    const review = await readReview(storage, source);
    let result: {ok: boolean; error: string};
    if (review.pending) {
      result = review.pending.attempted
        ? await resolveReviewPackage(storage, source, endpoint, token, store, review.pending.id, !!saved)
        : await sendReviewPackage(storage, source, endpoint, token, store, review.pending.id, !!saved);
    } else if (pendingCount(review) > 0) {
      result = await stageReview(storage, source, stamp, saved);
    } else return {ok: true, error: ''};
    if (!result.ok) return result;
  }
  return {ok: true, error: ''};
}
/** A note as GET /v1/episodes/{id}/notes gives it: one per note, whichever device last changed it. */
type CloudNote = {
  entityId: string;
  at: number;
  end: number;
  kind: string;
  comment: string;
  version: number;
  deleted: boolean;
  anchor: import('./review').NoteAnchor | null;
  seq: number;
};
/**
 * Takes the notes other devices made or changed into this one's review. A note this device changed and has
 * not yet synced keeps its local text (it goes up next and wins); every other note takes the cloud's newer
 * version. Taken notes are recorded as delivered, so they are not sent back. Null: nothing to take.
 */
export function mergeCloudNotes(review: Review, notes: CloudNote[], seq: number, now: number): Review | null {
  const index = deliveryIndex(review),
    local = new Map(review.markers.filter(m => m.entityId).map(m => [m.entityId!, m])),
    taken: Marker[] = [];
  let next = Math.max(0, ...review.markers.map(m => Number(m.id) || 0)) + 1;
  const markers = [...review.markers];
  for (const n of notes) {
    if (!n.entityId || (n.kind !== 'fix' && n.kind !== 'keep')) continue;
    const fields = {
      at: n.at,
      end: n.end,
      kind: n.kind,
      comment: n.comment,
      deleted: n.deleted || undefined,
      version: Math.max(1, n.version),
      ...(n.anchor ? {anchor: n.anchor} : {}),
    };
    const mine = local.get(n.entityId);
    if (!mine) {
      if (n.deleted) continue;
      const added: Marker = {id: String(next++), entityId: n.entityId, ...fields};
      markers.push(added);
      taken.push(added);
      continue;
    }
    if (noteStatus(review, mine, index) !== 'Sent') continue;
    const version = mine.version || 1;
    if (n.version < version) continue;
    const updated: Marker = {id: mine.id, entityId: mine.entityId, ...fields};
    if (n.version === version && noteContent(updated) === noteContent(mine)) continue;
    markers[markers.indexOf(mine)] = updated;
    taken.push(updated);
  }
  if (!taken.length) return null;
  return compactReceipts({
    ...review,
    markers,
    receipts: [
      ...(review.receipts ?? []),
      {
        id: `cloud-${seq}-${Math.floor(now)}`,
        entities: Object.fromEntries(taken.map(m => [m.id, m.entityId!])),
        created: Math.floor(now),
        revision: 0,
        notes: taken.map(m => ({id: m.id, version: m.version || 1})),
        snapshot: taken,
      },
    ],
  });
}
// A document edit replaces the document and a delivered note edit advances its seq.
// Avoid rebuilding the same render plans on every unchanged notes poll.
const suggestionChecks = new WeakMap<Document, Map<string, {seq: number; matches: boolean}>>();

// A suggestion may come from another branch. Revision numbers alone do not identify
// audio across devices. Keep its line targets in the queue even if this device cannot
// archive or audition the captured revision (the same bounds used by sync-format).
function localSuggestions(doc: Document, notes: CloudNote[], reviews: unknown) {
  if (!Array.isArray(reviews)) return notes;
  const targets = new Set(reviews.filter(r => r?.targetLines?.length).map(r => r.entityId));
  if (!targets.size) return notes;
  const checks = suggestionChecks.get(doc) ?? new Map<string, {seq: number; matches: boolean}>();
  suggestionChecks.set(doc, checks);
  return notes.map(n => {
    if (!n.anchor || !targets.has(n.entityId)) return n;
    const known = checks.get(n.entityId);
    if (known && known.seq === n.seq) return known.matches ? n : {...n, anchor: null};
    const project = doc.states.find(s => s.id === n.anchor!.revision)?.project;
    const matches =
      !!project &&
      n.end <= project.duration &&
      stableJSON(capturedMix(project, n.at, n.end, '')) === stableJSON(n.anchor.heard) &&
      n.anchor.references.every(ref => {
        const clip = project.segments.find(c => c.id === ref.clipId);
        return (
          clip &&
          project.assets.find(a => a.id === clip.assetId)?.src === ref.src &&
          ref.sourceStart >= clip.sourceStart - 1 / 44100 &&
          ref.sourceEnd <= clip.sourceEnd + 1 / 44100
        );
      });
    if (n.seq > 0) checks.set(n.entityId, {seq: n.seq, matches});
    return matches ? n : {...n, anchor: null};
  });
}
/**
 * Brings in the episode's notes from the cloud (made or changed on other devices), and the review queue's states
 * that ride along (note-reviews.ts). `reviewSeq` is this device's review seq after the pull, on every path, so the
 * queue (keyed on it) is read again only when a state changed.
 */
export async function pullNotes(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  now: number,
) {
  if (!source.startsWith('episode:')) return {ok: true, error: '', changed: 0, reviewSeq: 0};
  let seen = 0;
  try {
    const connection = await reviewConnection(endpoint, token, store),
      reply = (await api(
        connection.base,
        `/v1/episodes/${source.slice(8)}/notes?lineAnchors=1`,
        connection.credential,
        store,
      )) as {
        notes: CloudNote[];
        seq: number;
        reviews?: unknown;
        reviewSeq?: unknown;
      };
    // The review states never hold up the notes: a failure here leaves the queue as it was.
    seen = await takeReviews(storage, source, reply).catch(() => reviewSeq(storage, source).catch(() => 0));
    // Most polls find nothing new: decide that before taking the review lock.
    const doc = await readDocument(storage),
      notes = localSuggestions(doc, reply.notes, reply.reviews);
    if (!mergeCloudNotes(await readReview(storage, source), notes, reply.seq, now))
      return {ok: true, error: '', changed: 0, reviewSeq: seen};
    let changed = 0;
    await withNotes(storage, async () => {
      assertSource(await read(storage), source);
      const current = await readDocument(storage),
        incoming = doc === current ? notes : localSuggestions(current, reply.notes, reply.reviews);
      await changeReview(storage, source, review => {
        const merged = mergeCloudNotes(review, incoming, reply.seq, now);
        if (!merged) return review;
        changed = merged.receipts!.at(-1)!.notes.length;
        return merged;
      });
    });
    return {ok: true, error: '', changed, reviewSeq: seen};
  } catch (e) {
    return {...refuse(e), changed: 0, reviewSeq: seen || (await reviewSeq(storage, source).catch(() => 0))};
  }
}
