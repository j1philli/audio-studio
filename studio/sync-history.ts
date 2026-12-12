/** Keep both complete histories while giving imported states unique local revisions.
 * Heard-note payloads and delivered snapshots stay byte-for-byte unchanged. */
import {
  canonicalHistory,
  canonicalHistoryAsync,
  historyContentAsync,
  historyContent,
  identifyProject,
} from './sync-origins';
import {currentProject, type Document, type Project} from './model';
import type {Review, Marker} from './review';
import {noteContent, deliveryContextKey} from './review';
import {stableJSON} from './stable-json';
export const noteContextKey = (note: Marker) => 'note:' + (note.entityId ?? note.id);
export const receiptContextKey = (receipt: string, note: Pick<Marker, 'id'>) =>
  deliveryContextKey('receipt', receipt, note);
export const pendingContextKey = (id: string, note: Pick<Marker, 'id'>) => deliveryContextKey('pending', id, note);
export function heardDocument(document: Document, review: Review, note: Marker, receipt = '') {
  if (!note.anchor) return document;
  const key = receipt ? receiptContextKey(receipt, note) : noteContextKey(note),
    revision = review.contexts?.[key] ?? note.anchor.revision;
  const state = document.states.find(s => s.id === revision);
  if (!state) throw new Error('The exact heard revision is unavailable. Both archives are retained.');
  return {...document, states: [{...state, id: note.anchor.revision}]};
}
export function importBranchHistory(
  local: Document,
  remote: Document,
  review: Review,
  mine: Review,
  theirs: Review,
  device = 'local',
) {
  if (currentProject(local).src !== currentProject(remote).src)
    throw new Error('Histories belong to different episodes.');
  const steps = importHistory(
    local,
    remote,
    review,
    canonicalHistory(local, mine, device),
    canonicalHistory(remote, theirs, 'cloud'),
  );
  let step = steps.next();
  while (!step.done) step = steps.next(historyContent(step.value));
  return step.value;
}

// Only overlapping origins require content checks. Ask the caller for each digest so the app can
// suspend while the service keeps its synchronous API. Neither trusts an origin without checking its parent.
function* importHistory(
  local: Document,
  remote: Document,
  review: Review,
  mine: Review,
  theirs: Review,
): Generator<Project, {document: Document; review: Review}, string> {
  let next = local.nextId;
  const ids = new Map<number, number>(),
    show = currentProject(local).showId,
    localStates = new Map(local.states.map(s => [s.id, s])),
    remoteStates = new Map(remote.states.map(s => [s.id, s])),
    byRemote = new Map<number, string[]>();
  for (const [key, id] of Object.entries(theirs.origins!)) {
    const keys = byRemote.get(id) ?? [];
    keys.push(key);
    byRemote.set(id, keys);
  }
  const states: Document['states'] = [],
    origins = {...mine.origins};
  for (const state of remote.states) {
    const keys = byRemote.get(state.id)!,
      existing = keys.map(key => origins[key]).find(id => id !== undefined);
    let mapped: number;
    if (existing !== undefined) {
      const own = localStates.get(existing)!,
        a = own.parent === undefined ? null : yield localStates.get(own.parent)!.project,
        b = state.parent === undefined ? null : yield remoteStates.get(state.parent)!.project;
      if ((yield own.project) !== (yield state.project) || a !== b)
        throw new Error('A cloud history identity names different audio. Both archives are retained.');
      mapped = existing;
    } else {
      mapped = next++;
      states.push({
        id: mapped,
        label: 'Cloud archive · ' + state.label,
        parent: state.parent === undefined ? undefined : ids.get(state.parent),
        focus: state.focus,
        project: identifyProject(state.project, {showId: show, revision: mapped}),
      });
    }
    ids.set(state.id, mapped);
    for (const key of keys) origins[key] = mapped;
  }
  const contexts = {...mine.contexts},
    content = (m: Marker) => stableJSON({...m, id: ''}),
    remoteRevision = (key: string, revision: number) => ids.get(theirs.contexts?.[key] ?? revision);
  // A note or receipt this device already holds as it is (the same object, as when its own review is the one kept)
  // takes nothing from the cloud: the comparisons below, each a canonical JSON of both sides, are skipped for it.
  const noteId = (n: Marker) => n.entityId ?? 'row:' + n.id,
    mineById = new Map<string, Marker>(),
    theirsById = new Map<string, Marker>();
  for (const n of mine.markers) if (!mineById.has(noteId(n))) mineById.set(noteId(n), n);
  for (const n of theirs.markers) if (!theirsById.has(noteId(n))) theirsById.set(noteId(n), n);
  let byContent: Map<string, Marker> | undefined;
  for (const note of review.markers) {
    if (!note.anchor) continue;
    const own = mineById.get(noteId(note));
    if (own === note) continue;
    const key = noteContextKey(note),
      text = noteContent(note);
    let other = theirsById.get(noteId(note));
    if (!other) {
      // Older notes can have different row ids. Preserve the first match for each distinct content.
      if (!byContent) {
        byContent = new Map();
        for (const marker of theirs.markers) {
          const value = noteContent(marker);
          if (!byContent.has(value)) byContent.set(value, marker);
        }
      }
      other = byContent.get(text);
    }
    if (other && noteContent(other) === text && (!own || content(own) !== content(note))) {
      const id = remoteRevision(noteContextKey(other), note.anchor.revision);
      if (id === undefined) throw new Error('A cloud note lost its heard history.');
      contexts[key] = id;
    }
  }
  const theirReceipts = new Map<string, NonNullable<Review['receipts']>[number]>(),
    myReceipts = new Set(mine.receipts);
  for (const r of theirs.receipts ?? []) if (!theirReceipts.has(r.id)) theirReceipts.set(r.id, r);
  let mineJSON: Set<string> | undefined;
  for (const receipt of review.receipts ?? []) {
    const other = theirReceipts.get(receipt.id);
    if (!other || myReceipts.has(receipt)) continue;
    const text = stableJSON(receipt);
    if (stableJSON(other) !== text) continue;
    mineJSON ??= new Set((mine.receipts ?? []).map(r => stableJSON(r)));
    if (!mineJSON.has(text))
      for (const note of receipt.snapshot ?? [])
        if (note.anchor) {
          const key = receiptContextKey(receipt.id, note),
            id = remoteRevision(key, note.anchor.revision);
          if (id === undefined) throw new Error('A delivered cloud note lost its history.');
          contexts[key] = id;
        }
  }
  if (
    review.pending !== mine.pending &&
    review.pending &&
    theirs.pending &&
    stableJSON(review.pending) === stableJSON(theirs.pending) &&
    stableJSON(review.pending) !== stableJSON(mine.pending)
  )
    for (const note of review.pending.payload.notes as Marker[])
      if (note.anchor) {
        const key = pendingContextKey(review.pending.id, note),
          id = remoteRevision(key, note.anchor.revision);
        if (id === undefined) throw new Error('A pending cloud package lost its history.');
        contexts[key] = id;
      }
  return {
    document: {
      ...local,
      nextId: next,
      nextClipId: Math.max(local.nextClipId ?? 1, remote.nextClipId ?? 1),
      states: [...local.states, ...states],
    },
    review: {...review, origins, contexts},
  };
}

export async function importBranchHistoryAsync(
  local: Document,
  remote: Document,
  review: Review,
  mine: Review,
  theirs: Review,
  device: string,
) {
  const own = await canonicalHistoryAsync(local, mine, device),
    other = await canonicalHistoryAsync(remote, theirs, 'cloud');
  if (currentProject(local).src !== currentProject(remote).src)
    throw new Error('Histories belong to different episodes.');
  const steps = importHistory(local, remote, review, own, other),
    hashed = new Map<Project, string>();
  let step = steps.next();
  while (!step.done) {
    const project = step.value;
    let digest = hashed.get(project);
    if (!digest) {
      digest = await historyContentAsync(project);
      hashed.set(project, digest);
    }
    step = steps.next(digest);
  }
  return step.value;
}
