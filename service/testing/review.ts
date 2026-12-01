import {answer} from '../../studio/app';
import type {Store, Storage} from '../../studio/app.contract.d.ts';
export async function setComment(args: [string, string, string], store: Store, storage: Storage) {
  const [source, id, text] = args,
    view = await answer('workspace', [true], store, storage);
  return answer(
    'setMarkerComment',
    [source, id, text, view.markers.find(m => m.id === id)?.version || 1],
    store,
    storage,
  );
}
export async function sendReview(args: [string, string, string, string], store: Store, storage: Storage) {
  const [source, endpoint, token, stamp] = args,
    prepared = await answer('prepareReview', [source, stamp], store, storage);
  if (!prepared.ok) return prepared;
  const view = await answer('workspace', [true], store, storage);
  return answer('sendPreparedReview', [source, view.pendingId, endpoint, token], store, storage);
}
