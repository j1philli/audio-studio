import type {Document} from './model';
import {prepareEditingSave} from './document-codec';
/** The cached post-save document must use the same bounded lazy representation as
 * a cold read. Concrete arrays created by editing must not accumulate forever. */
export async function prepareDocumentSave(doc: Document) {
  return prepareEditingSave(doc);
}
