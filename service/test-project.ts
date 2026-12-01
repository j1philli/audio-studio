/** Data tests can inspect committed document state without bloating the native header DTO. */
import {answer} from '../studio/app';
import {openDocument, currentProject} from '../studio/model';
import {unpackDocument} from '../studio/document-codec';
import {loadPacked} from '../studio/document-store';
import type {Storage, Store} from '../studio/app.contract.d.ts';
export async function savedProject(store: Store, storage: Storage) {
  await answer('project', [], store, storage);
  const packed = await loadPacked(storage);
  return currentProject(packed ? unpackDocument(JSON.parse(JSON.stringify(packed))) : openDocument());
}
