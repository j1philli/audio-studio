/** Pre-adoption restore points include notes as well as the complete editable history. */
import {z} from 'zod';
import type {Storage} from './app.contract.d.ts';
import {archiveForSync, unpackDocumentForEditingAsync} from './document-codec';
import {currentProject, type Document} from './model';
import {cloudReview} from './sync-format';
import {syncValueHashAsync} from './sync-client';
import type {Review} from './review';
import {canonicalHistoryAsync} from './sync-origins';
import {touchSyncFile} from './sync-prune';
import {nextTurn} from './turns';
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  path = (id: string) => 'app:/data/sync-backup-' + hash.parse(id) + '.json';
export async function writeSyncBackup(storage: Storage, document: Document, review: Review, device: string) {
  review = await canonicalHistoryAsync(document, review, device);
  const archive = archiveForSync(document),
    id = await syncValueHashAsync([archive, review]),
    project = currentProject(document);
  // Marked in the turn that issues the write (sync-prune.ts, rule 3).
  await nextTurn();
  touchSyncFile(storage, `sync-backup-${id}.json`, true);
  await storage.fs.atomicWriteFile(
    path(id),
    new TextEncoder().encode(JSON.stringify({id, source: project.src, document: archive, review})),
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
/** Restore points an episode keeps (its sync state's `backups`), newest first. */
export const KEPT_BACKUPS = 10;
type RestorePoint = {id: string; label: string; revision: number};
/**
 * The episode's restore points with `entry` first, at most KEPT_BACKUPS: `kept` goes into the sync state, and the
 * `dropped` files are removed (removeDroppedRestorePoints, sync-prune.ts) once that state is committed.
 */
export function withRestorePoint(list: RestorePoint[] | undefined, entry: RestorePoint) {
  const all = [entry, ...(list ?? []).filter(b => b.id !== entry.id)];
  return {kept: all.slice(0, KEPT_BACKUPS), dropped: all.slice(KEPT_BACKUPS)};
}
