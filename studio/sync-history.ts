/** Keep both complete histories while giving imported states unique local revisions.
 * Heard-note payloads and delivered snapshots stay byte-for-byte unchanged. */
import {canonicalHistory, canonicalHistoryAsync, warmHistory, historyContent, identifyProject} from './sync-origins';
import {currentProject, type Document} from './model';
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
  mine = canonicalHistory(local, mine, device);
  theirs = canonicalHistory(remote, theirs, 'cloud');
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
        a = own.parent === undefined ? null : historyContent(localStates.get(own.parent)!.project),
        b = state.parent === undefined ? null : historyContent(remoteStates.get(state.parent)!.project);
      if (historyContent(own.project) !== historyContent(state.project) || a !== b)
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
  for (const note of review.markers) {
    const key = noteContextKey(note),
      other =
        theirs.markers.find(n => (n.entityId ?? 'row:' + n.id) === (note.entityId ?? 'row:' + note.id)) ??
        theirs.markers.find(n => noteContent(n) === noteContent(note)),
      own = mine.markers.find(n => (n.entityId ?? 'row:' + n.id) === (note.entityId ?? 'row:' + note.id));
    if (other && noteContent(other) === noteContent(note) && (!own || content(own) !== content(note)) && note.anchor) {
      const id = remoteRevision(noteContextKey(other), note.anchor.revision);
      if (id === undefined) throw new Error('A cloud note lost its heard history.');
      contexts[key] = id;
    }
  }
  for (const receipt of review.receipts ?? []) {
    const other = theirs.receipts?.find(r => r.id === receipt.id);
    if (
      other &&
      stableJSON(other) === stableJSON(receipt) &&
      !mine.receipts?.some(r => stableJSON(r) === stableJSON(receipt))
    )
      for (const note of receipt.snapshot ?? [])
        if (note.anchor) {
          const key = receiptContextKey(receipt.id, note),
            id = remoteRevision(key, note.anchor.revision);
          if (id === undefined) throw new Error('A delivered cloud note lost its history.');
          contexts[key] = id;
        }
  }
  if (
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
  await warmHistory(local);
  await warmHistory(remote);
  return importBranchHistory(local, remote, review, own, other, device);
}
