// The review queue (note-reviews.ts): the open episode's notes with their review state, the owner's verdicts and
// their delivery. Part of the data module composed in app.ts.
import type {Sources} from './app.contract.d.ts';
import {read} from './app-document';
import {readReview} from './app-review';
import {holdServiceCredential} from './app-service';
import {giveVerdict, reviewQueueView, sendVerdicts} from './note-reviews';
import {refuse} from './reply';

const none = (source: string) => ({
  source,
  seq: 0,
  available: false,
  toCheck: 0,
  waiting: 0,
  fixed: 0,
  unsent: 0,
  notice: '',
  items: [],
});
export const reviewQueueSources = {
  /** `revision` and `seq` only key the resource: it is read again when the episode or its review states change. */
  reviewQueue: async ([source], _store, storage) => {
    if (!source.startsWith('episode:')) return none(source);
    const project = await read(storage);
    if (project.src !== source) return none(source);
    return reviewQueueView(storage, project, await readReview(storage, source));
  },
  giveNoteVerdict: async ([source, endpoint, entityId, verdict, expectedRev, comment], _store, storage) =>
    giveVerdict(storage, source, endpoint, entityId, verdict, expectedRev, comment),
  sendNoteVerdicts: async ([token], liveStore, storage) => {
    try {
      return await sendVerdicts(storage, token, holdServiceCredential(liveStore, token));
    } catch (e) {
      return {...refuse(e), sent: 0};
    }
  },
} satisfies Partial<Sources>;
