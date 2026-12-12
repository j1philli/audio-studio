/**
 * A sync commits the episode's document, its notes and its sync state in one database transaction (sync-apply.ts):
 * wholly or not at all. A journal file left by a build before the database is replayed into it once.
 */
import {test, expect} from 'bun:test';
import {applySync, recoverSyncApply} from '../sync-apply';
import {makeProject, openDocument, commit, editGain, currentProject} from '../model';
import {packDocument, unpackDocumentForEditingAsync} from '../document-codec';
import {prepareDocumentSave} from '../document-save';
import {emptyReview} from '../review';
import {loadPacked} from '../document-store';
import {database} from '../db';
import {readSync} from '../sync-client';
import {replaceReview} from '../review-store';
import {storedReviews} from '../../service/testing/stored-reviews';
import type {Storage} from '../app.contract.d.ts';

function memory() {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    storage: {
      fs: {
        readFile: async (path: string) => {
          const bytes = files.get(path);
          if (!bytes) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        atomicWriteFile: async (path: string, body: Uint8Array) => void files.set(path, body.slice()),
        rm: async (path: string) => void files.delete(path),
      },
    } as unknown as Storage,
  };
}
const SERVICE = 'https://sync.test';
function episode() {
  const source = 'episode:' + crypto.randomUUID(),
    project = {...makeProject(), src: source},
    doc = commit(openDocument(project), editGain(project, '1', 0.5), 'Cloud choice'),
    review = {
      ...emptyReview(),
      markers: [
        {id: '1', entityId: crypto.randomUUID(), at: 1, end: 1, kind: 'fix' as const, comment: 'Keep this note.'},
      ],
    };
  return {source, doc, review};
}

test('a sync lands the document, its notes and its sync state together, or none of them', async () => {
  const m = memory(),
    {source, doc, review} = episode(),
    saved = await prepareDocumentSave(doc),
    sync = {...(await readSync(m.storage, SERVICE, source)), base: 'a'.repeat(64), progress: 'Updated'};
  // A transaction that fails partway leaves everything as it was.
  const db = await database(m.storage),
    transaction = db.transaction.bind(db);
  db.transaction = commands => transaction([...commands, {sql: 'INSERT INTO imports(name, done) VALUES (NULL, NULL)'}]);
  let published = 0;
  await expect(applySync(m.storage, {source, saved, review, sync}, () => published++)).rejects.toThrow();
  db.transaction = transaction;
  expect(await loadPacked(m.storage)).toBeNull();
  expect((await storedReviews(m.storage)).projects[source]).toBeUndefined();
  expect((await readSync(m.storage, SERVICE, source)).base).toBeNull();
  expect(published).toBe(0);
  // The same sync lands whole.
  await applySync(m.storage, {source, saved, review, sync}, () => published++);
  expect(published).toBe(1);
  const reopened = await unpackDocumentForEditingAsync((await loadPacked(m.storage))!);
  expect(currentProject(reopened).segments[0].gain).toBe(0.5);
  expect((await storedReviews(m.storage)).projects[source].markers[0].comment).toBe('Keep this note.');
  expect((await readSync(m.storage, SERVICE, source)).base).toBe('a'.repeat(64));
});

test('a sync for another episode is refused and changes nothing', async () => {
  const m = memory(),
    {source, review} = episode(),
    foreign = await prepareDocumentSave(openDocument({...makeProject(), src: 'episode:' + crypto.randomUUID()})),
    sync = await readSync(m.storage, SERVICE, source);
  await expect(applySync(m.storage, {source, saved: foreign, review, sync}, () => {})).rejects.toThrow(
    'another episode',
  );
  expect(await loadPacked(m.storage)).toBeNull();
});

test('a journal an older build left is replayed into the database once, keeping other episodes’ notes', async () => {
  const m = memory(),
    {source, doc, review} = episode(),
    other = 'episode:' + crypto.randomUUID(),
    acknowledged = {...emptyReview(), receipts: [{id: 'new-ack', created: 123, revision: 0, notes: [], snapshot: []}]},
    syncPath = 'app:/data/sync-' + 'b'.repeat(64) + '.json',
    sync = {...(await readSync(m.storage, SERVICE, source)), base: 'c'.repeat(64)};
  await replaceReview(m.storage, other, acknowledged);
  m.files.set(
    'app:/data/sync-apply.json',
    new TextEncoder().encode(
      JSON.stringify({
        format: 1,
        source,
        project: JSON.stringify(packDocument(doc)),
        review: JSON.stringify({projects: {[source]: review}}),
        syncPath,
        sync: JSON.stringify(sync),
      }),
    ),
  );
  let published = 0;
  await Promise.all([recoverSyncApply(m.storage, () => published++), recoverSyncApply(m.storage, () => published++)]);
  expect(published).toBe(1);
  expect(m.files.has('app:/data/sync-apply.json')).toBe(false);
  expect(currentProject(await unpackDocumentForEditingAsync((await loadPacked(m.storage))!)).segments[0].gain).toBe(
    0.5,
  );
  const saved = await storedReviews(m.storage);
  expect(saved.projects[source].markers[0].comment).toBe('Keep this note.');
  expect(saved.projects[other]).toEqual(acknowledged);
  await recoverSyncApply(m.storage, () => published++);
  expect(published).toBe(1);
});

test('superseding navigation can still cancel a prepared sync before it issues the transaction', async () => {
  const m = memory(),
    {source, doc, review} = episode(),
    saved = await prepareDocumentSave(doc),
    sync = await readSync(m.storage, SERVICE, source),
    beforeCommit = () => {
      throw new Error('Superseded');
    };
  await expect(applySync(m.storage, {source, saved, review, sync, beforeCommit}, () => {})).rejects.toThrow(
    'Superseded',
  );
  expect(await loadPacked(m.storage)).toBeNull();
});
