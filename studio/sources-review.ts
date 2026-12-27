// Review packages, notes and markers.
// Part of the data module composed in app.ts.
import {
  changeReview,
  deliverNotes,
  pullNotes,
  guardedReview,
  resolveReviewPackage,
  sendReviewPackage,
  stageReview,
} from './app-review';
import {reviewLineSpan} from './line-label';
import {read, withNotes} from './app-document';
import {capture, deletedGroup, deletedGroupSize, isEmptyNote} from './review';
import type {Sources} from './app.contract.d.ts';
import {errorMessage, refuse} from './reply';
import {api, holdServiceCredential} from './app-service';
import {shareListening, takeListening} from './app-handoff';
export const reviewSources = {
  prepareReview: async ([source, stamp], _store, storage) => stageReview(storage, source, stamp),
  discardReview: async ([source, id], _store, storage) =>
    guardedReview(storage, source, review => {
      if (review.pending?.id !== id) throw new Error('This review package changed. Reopen its preflight.');
      if (review.pending?.attempted)
        throw new Error('This package may have arrived. Retry it before preparing a replacement.');
      return {...review, pending: undefined};
    }),
  resolveReview: async ([source, id, endpoint, token], store, storage) =>
    resolveReviewPackage(storage, source, endpoint, token, store, id),
  sendPreparedReview: async ([source, id, endpoint, token], store, storage) =>
    sendReviewPackage(storage, source, endpoint, token, store, id),
  /** Syncs the episode's notes in the background (members-delivery.contract): settle, package, send. */
  deliverNotes: async ([source, endpoint, token, stamp], liveStore, storage) =>
    deliverNotes(storage, source, endpoint, token, holdServiceCredential(liveStore, token), stamp),
  /** Reports this device's place in a cloud episode, for the person's other devices (members-handoff.contract). */
  shareListening: async (
    [source, endpoint, token, stamp, at, playing, selected, mode, rangeStart, rangeEnd, reviewRange],
    liveStore,
    storage,
  ) =>
    shareListening(storage, source, endpoint, token, holdServiceCredential(liveStore, token), stamp, {
      at: Math.max(0, at),
      playing,
      selected,
      mode: mode === 'arrange' ? 'arrange' : 'listen',
      rangeStart: Math.max(0, rangeStart),
      rangeEnd: Math.max(0, rangeStart, rangeEnd),
      reviewRange,
    }),
  /** A place another device reported in this episode, not yet taken here. */
  takeListening: async ([source, endpoint, token, stamp], liveStore, storage) =>
    takeListening(storage, source, endpoint, token, holdServiceCredential(liveStore, token), stamp),
  /** Brings in notes made or changed on other devices (members-delivery.contract polls it). */
  pullNotes: async ([source, endpoint, token, now], liveStore, storage) =>
    pullNotes(storage, source, endpoint, token, holdServiceCredential(liveStore, token), now),
  captureNote: async (
    [source, revision, at, start, end, kind, playing, explicitRange, solo, focus],
    _store,
    storage,
  ) => {
    try {
      return await withNotes(storage, async () => {
        const project = await read(storage);
        if (project.src !== source || project.revision !== revision)
          throw new Error('The episode changed. Listen again before marking this moment.');
        const marker = capture(project, at, start, end, kind, playing, explicitRange, solo, focus);
        return changeReview(storage, source, review => ({
          ...review,
          markers: [
            ...review.markers,
            {
              ...marker,
              entityId: crypto.randomUUID(),
              id: String(Math.max(0, ...review.markers.map(m => Number(m.id) || 0)) + 1),
            },
          ],
        }));
      });
    } catch (e) {
      return refuse(e);
    }
  },
  deleteNote: async ([source, id], _store, storage) =>
    guardedReview(storage, source, r => ({
      ...r,
      deletedOrder: [...(r.deletedOrder || []), id],
      markers: r.markers.map(m => (m.id === id ? {...m, deleted: true, version: (m.version || 1) + 1} : m)),
    })),
  /**
   * Dismiss all (round 6 #6): deletes every note without a comment in one change, with deleteNote's tombstones,
   * so the deletions sync together and the next Undo restores all of them.
   */
  deleteEmptyNotes: async ([source], _store, storage) =>
    guardedReview(storage, source, r => {
      const ids = r.markers.filter(m => !m.deleted && isEmptyNote(m)).map(m => m.id);
      if (!ids.length) return r;
      const dismissed = new Set(ids);
      return {
        ...r,
        deletedOrder: [...(r.deletedOrder || []), ...ids, deletedGroup(ids.length)],
        markers: r.markers.map(m => (dismissed.has(m.id) ? {...m, deleted: true, version: (m.version || 1) + 1} : m)),
      };
    }),
  undoNoteDelete: async ([source], _store, storage) =>
    guardedReview(storage, source, r => {
      const order = r.deletedOrder || [],
        group = deletedGroupSize(order.at(-1)),
        taken = group ? Math.min(order.length, group + 1) : 1,
        ids = new Set(order.slice(order.length - taken));
      return {
        ...r,
        deletedOrder: order.slice(0, order.length - taken),
        markers: r.markers.map(m => (ids.has(m.id) ? {...m, deleted: false, version: (m.version || 1) + 1} : m)),
      };
    }),
  setDirection: async ([source, id, text], _store, storage) => ({
    ...(await guardedReview(storage, source, r => ({...r, directions: {...r.directions, [id]: text}}))),
    source,
    id,
  }),
  setMarkerKind: async ([source, id, kind, expectedVersion], _store, storage) => {
    let version = -1,
      judged = false;
    const result = await guardedReview(storage, source, r => {
      judged = true;
      const note = r.markers.find(m => m.id === id && !m.deleted);
      if (!note) throw new Error('This note is unavailable.');
      if (kind !== 'fix' && kind !== 'keep') throw new Error('Choose Fix or Praise.');
      version = note.version || 1;
      if (version !== expectedVersion)
        throw new Error('This note changed elsewhere. Reload it before changing it again.');
      version = note.kind === kind ? version : version + 1;
      return {...r, markers: r.markers.map(m => (m.id === id ? {...m, kind, version} : m))};
    });
    return {...result, source, id, version, retry: !result.ok && !judged};
  },
  setMarkerComment: async ([source, id, comment, expectedVersion], _store, storage) => {
    let version = -1,
      judged = false;
    const result = await guardedReview(storage, source, r => {
      judged = true;
      const note = r.markers.find(m => m.id === id && !m.deleted);
      if (!note) throw new Error('This note is unavailable.');
      version = note.version || 1;
      if (version !== expectedVersion)
        throw new Error('This comment changed elsewhere. Reload the saved comment before editing it again.');
      if (comment.length > 4000) throw new Error('Keep the comment under 4,000 characters.');
      version = note.comment === comment ? version : version + 1;
      return {...r, markers: r.markers.map(m => (m.id === id ? {...m, comment, version} : m))};
    });
    // `retry`: the save failed before the note was read (a busy lock, a read error), so nothing changed and the
    // same save may simply go again.
    return {...result, source, id, version, retry: !result.ok && !judged};
  },
  /** W11: review notes agent connections added to this cloud episode (dismissed ones are hidden). */
  agentNotes: async ([source, endpoint], store, storage) => {
    if (!/^episode:[a-f0-9-]{36}$/i.test(source)) return {ok: true, error: '', source, items: []};
    try {
      const reply = await api(endpoint, `/v1/episodes/${source.slice(8)}/agent-notes`, '', store),
        project = await read(storage);
      return {
        ok: true,
        error: '',
        source,
        items: (reply.items as any[]).map(n => {
          const span = n.lineAnchored && project.src === source ? reviewLineSpan(project, n.lines, n, []) : null;
          return {
            clipId: span?.clipId ?? '',
            located: !n.lineAnchored || !!span,
            id: String(n.id),
            kind: String(n.kind),
            comment: String(n.comment),
            label: String(n.from?.label ?? ''),
            at: span?.start ?? (Number(n.at) || 0),
            end: span?.end ?? (Number(n.end) || 0),
            lineId: String(n.lineId ?? ''),
          };
        }),
      };
    } catch (e) {
      return {ok: false, error: errorMessage(e), source, items: []};
    }
  },
  dismissAgentNote: async ([source, endpoint, token, id], store) => {
    try {
      if (!/^episode:[a-f0-9-]{36}$/i.test(source)) throw new Error('Open a cloud episode first.');
      await api(
        endpoint,
        `/v1/episodes/${source.slice(8)}/agent-notes/${encodeURIComponent(id)}/dismiss`,
        token,
        store,
        {},
      );
      return {ok: true, error: ''};
    } catch (e) {
      return refuse(e);
    }
  },
} satisfies Partial<Sources>;
