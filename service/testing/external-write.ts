/**
 * A test that writes project.json or review.json straight into its fake storage, standing in for data an older build
 * or another device left, announces it here. The app keeps the document and notes in its database, and in memory as
 * their only writer (docs/STATE-ARCHITECTURE.md), so an unannounced write is invisible to it. A file announced here is
 * imported again on the next read, as a legacy file is on first launch.
 */
import {storeChanged} from '../../studio/store-events';
import {reimportLegacy} from '../../studio/review-store';
import {reimportLegacyDocument} from '../../studio/document-store';

export function wroteBehind(storage: object, path: string) {
  if (path.endsWith('/project.json')) {
    reimportLegacyDocument(storage);
    storeChanged(storage, 'project');
  }
  if (path.endsWith('/review.json')) {
    reimportLegacy(storage);
    storeChanged(storage, 'review');
  }
}
