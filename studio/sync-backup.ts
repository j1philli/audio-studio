/** Pre-adoption restore points include notes as well as the complete editable history. */
import {z} from 'zod';
import type {Storage} from './app.contract.d.ts';
import {archiveForSync, unpackDocumentForEditingAsync} from './document-codec';
import {currentProject, type Document} from './model';
import {cloudReview} from './sync-format';
import {syncValueHashAsync} from './sync-client';
import type {Review} from './review';
import {canonicalHistoryAsync} from './sync-origins';
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  path = (id: string) => 'app:/data/sync-backup-' + hash.parse(id) + '.json';
export async function writeSyncBackup(storage: Storage, document: Document, review: Review, device: string) {
  review = await canonicalHistoryAsync(document, review, device);
  const id = await syncValueHashAsync([archiveForSync(document), review]),
    project = currentProject(document);
  await storage.fs.atomicWriteFile(
    path(id),
    new TextEncoder().encode(JSON.stringify({id, source: project.src, document: archiveForSync(document), review})),
  );
  return {id, label: 'Before adoption · ' + project.episode, revision: project.revision};
}
export async function readSyncBackup(storage: Storage, id: string, source: string) {
  const value = JSON.parse(new TextDecoder().decode(await storage.fs.readFile(path(id)))),
    document = await unpackDocumentForEditingAsync(value.document),
    review = cloudReview.parse(value.review) as Review;
  if (
    value.id !== id ||
    value.source !== source ||
    document.states.some(s => s.project.src !== source) ||
    (await syncValueHashAsync([archiveForSync(document), review])) !== id
  )
    throw new Error('This local restore point does not match its saved identity.');
  return {document, review};
}
/** Drops a restore point's file once no list names it (automatic updates keep only the newest few). */
export async function removeSyncBackup(storage: Storage, id: string) {
  await storage.fs.rm(path(id)).catch(() => {});
}
