// Consistent document/review snapshots for sync and the workspace.
// Part of the data module composed in app.ts.
import type {Storage} from './app.contract.d.ts';
import {readDocument, withProject, documentChanged} from './app-document';
import {readReview} from './app-review';
import {currentProject} from './model';
import {recoverSyncApply} from './sync-apply';
import {assertSource} from './navigation';
import {readSync} from './sync-client';
import {compareSync} from './sync-workbench';
export async function readSnapshotPair(storage: Storage) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const document = await readDocument(storage),
      review = await readReview(storage, currentProject(document).src);
    await recoverSyncApply(storage, () => documentChanged(storage));
    if ((await readDocument(storage)) === document) return {document, review};
  }
  throw new Error('The workspace changed during refresh. Your edits are saved; refresh again.');
}
export async function syncPair(storage: Storage, source: string) {
  return withProject(storage, async () => {
    const document = await readDocument(storage);
    assertSource(currentProject(document), source);
    return {document, review: await readReview(storage, source)};
  });
}
export async function selectedSync(storage: Storage, source: string, endpoint: string) {
  const pair = await syncPair(storage, source),
    state = await readSync(storage, endpoint, source),
    comparison = await compareSync(storage, state, pair.document, pair.review);
  if (!comparison) throw new Error('Open a saved branch to compare first.');
  return {...pair, state, comparison};
}
