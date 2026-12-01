/** What the app holds (its database, through its in-memory copies), as plain copies a test may read or change. */
import {reviewDocument} from '../../studio/app-review';
import {loadPacked} from '../../studio/document-store';
import {unpackDocument, type PackedDocument} from '../../studio/document-codec';
import type {Storage} from '../../studio/app.contract.d.ts';
import {stateFs} from '../../studio/state-files';

/** Every episode's notes. */
export async function storedReviews(storage: object) {
  return JSON.parse(JSON.stringify(await reviewDocument(storage as Storage)));
}
/** The open episode's document as persisted, packed (the legacy project.json format). */
export async function storedPacked(storage: object): Promise<PackedDocument> {
  const packed = await loadPacked(storage as Storage);
  if (!packed) throw new Error('No document is saved.');
  return JSON.parse(JSON.stringify(packed));
}
/** The open episode's document as persisted. */
export async function storedDocument(storage: object) {
  return unpackDocument(await storedPacked(storage));
}
/** A small state file's JSON as the app holds it (state-files.ts). */
export async function storedState(storage: object, path: string) {
  return JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path)));
}
