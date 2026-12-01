import {test, expect} from 'bun:test';
import {syncFingerprint, readSync, writeSync} from '../sync-client';
import {makeProject, openDocument, commit, editGain, stepHistory} from '../model';
import {emptyReview} from '../review';
import {packDocument, unpackDocumentForEditingAsync} from '../document-codec';
import type {Storage} from '../app.contract.d.ts';
function memory() {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    storage: {
      fs: {
        readFile: async (p: string) => {
          const b = files.get(p);
          if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b.slice());
        },
        flock: async () => ({unlock: async () => {}}),
      },
    } as unknown as Storage,
  };
}
test('sync fingerprints retain undone history and ignore only the device-local show alias', async () => {
  const p = makeProject(),
    doc = openDocument(p),
    edited = commit(doc, editGain(p, '1', 0.4), 'A saved experiment'),
    undone = stepHistory(edited, 'undo'),
    review = emptyReview();
  expect(syncFingerprint(doc, review)).not.toBe(syncFingerprint(undone, review));
  expect(syncFingerprint(doc, review)).toBe(syncFingerprint(openDocument({...p, showId: 'other-device'}), review));
  const compact = await unpackDocumentForEditingAsync(packDocument(edited));
  expect(syncFingerprint(compact, review)).toBe(syncFingerprint(edited, review));
  expect(syncFingerprint({...compact, cursor: 0}, review)).not.toBe(syncFingerprint(compact, review));
});
test('sync state is isolated by both service and episode and retains an incomplete publication', async () => {
  const m = memory(),
    state = await readSync(m.storage, 'https://one.test', 'episode:a');
  state.progress = 'Uploading';
  await writeSync(m.storage, state);
  expect((await readSync(m.storage, 'https://one.test', 'episode:a')).progress).toBe('Uploading');
  expect((await readSync(m.storage, 'https://one.test', 'episode:b')).progress).toBe('Not shared yet');
  expect((await readSync(m.storage, 'https://two.test', 'episode:a')).progress).toBe('Not shared yet');
  expect((await readSync(m.storage, 'https://one.test', 'episode:b')).device).toBe(state.device);
});
