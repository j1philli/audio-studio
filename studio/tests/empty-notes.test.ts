// Round 6 #6: Dismiss all removes every note without a comment in one undoable change, using the delete tombstones
// that deleteNote uses, so it syncs and undoes as one; the next Undo brings all of them back.
import {test, expect} from 'bun:test';
import {client} from '../../service/testing/review-client';
import {storedReviews} from '../../service/testing/stored-reviews';
import {database} from '../db';
import {cloudReview} from '../sync-format';
import type {Marker} from '../review';

const commented = ['3', '9', '17', '21', '24', '26', '27'];

async function seeded() {
  const c = client();
  const {revision} = await c.call('project', []);
  for (let i = 0; i < 27; i++)
    expect((await c.call('captureNote', [c.source, revision, 0.1 * i, 0, 0, 'fix', false, false, '', ''])).ok).toBe(
      true,
    );
  for (const id of commented)
    expect((await c.call('setMarkerComment', [c.source, id, `Comment on ${id}`, 1])).ok).toBe(true);
  // Whitespace is no comment.
  expect((await c.call('setMarkerComment', [c.source, '5', '   ', 1])).ok).toBe(true);
  // An earlier single delete, still on the Undo stack.
  expect((await c.call('deleteNote', [c.source, '27'])).ok).toBe(true);
  const review = async () => (await storedReviews(c.storage)).projects[c.source];
  const markers = async () => new Map<string, Marker>((await review()).markers.map((m: Marker) => [m.id, m]));
  // Counts the database transactions that write review notes: one per revision of the review.
  const db = await database(c.storage),
    transaction = db.transaction.bind(db);
  let writes = 0;
  db.transaction = (async (commands: {sql: string}[]) => {
    if (commands.some(x => x.sql.includes('review_notes'))) writes++;
    return transaction(commands as any);
  }) as typeof db.transaction;
  return {c, review, markers, writes: () => writes};
}

test('Dismiss all deletes the 20 notes without a comment in one revision, and one Undo restores all of them', async () => {
  const {c, review, markers, writes} = await seeded();
  const before = await markers(),
    empty = [...before.values()].filter(m => !m.deleted && !m.comment.trim()).map(m => m.id);
  expect(empty).toHaveLength(20);
  expect(empty).toContain('5');
  let ws = await c.call('workspace', [false]);
  expect(ws.emptyCount).toBe(20);
  expect(ws.markers).toHaveLength(26);
  expect(ws.markers.filter(m => m.empty).map(m => m.id)).toEqual(empty);

  const start = writes();
  expect(await c.call('deleteEmptyNotes', [c.source])).toEqual({ok: true, error: ''});
  expect(writes() - start).toBe(1);
  const dismissed = await markers();
  for (const id of empty)
    expect(dismissed.get(id)).toEqual({...before.get(id)!, deleted: true, version: before.get(id)!.version! + 1});
  // No commented note is touched, the earlier deletion included.
  for (const id of commented) expect(dismissed.get(id)).toEqual(before.get(id));
  ws = await c.call('workspace', [false]);
  expect(ws.emptyCount).toBe(0);
  expect(ws.markers.map(m => m.id)).toEqual(commented.slice(0, -1));
  expect(ws.deletedCount).toBe(21);
  // The installed app's sync codec reads the review as it is now (the group's Undo entry included).
  expect(cloudReview.safeParse(await review()).success).toBe(true);

  const undoStart = writes();
  expect((await c.call('undoNoteDelete', [c.source])).ok).toBe(true);
  expect(writes() - undoStart).toBe(1);
  const restored = await markers();
  for (const id of empty)
    expect(restored.get(id)).toEqual({...before.get(id)!, deleted: false, version: before.get(id)!.version! + 2});
  for (const id of commented) expect(restored.get(id)).toEqual(before.get(id));
  ws = await c.call('workspace', [false]);
  expect(ws.emptyCount).toBe(20);
  expect(ws.markers).toHaveLength(26);
  expect(ws.deletedCount).toBe(1);

  // The next Undo is the earlier single delete.
  expect((await c.call('undoNoteDelete', [c.source])).ok).toBe(true);
  expect((await markers()).get('27')!.deleted).toBe(false);
  expect((await review()).deletedOrder).toEqual([]);
  expect((await c.call('workspace', [false])).markers).toHaveLength(27);
});

test('Dismiss all with no empty notes changes nothing', async () => {
  const c = client();
  const {revision} = await c.call('project', []);
  await c.call('captureNote', [c.source, revision, 0.5, 0, 0, 'fix', false, false, '', '']);
  await c.call('setMarkerComment', [c.source, '1', 'Keep this', 1]);
  const before = (await storedReviews(c.storage)).projects[c.source];
  expect(await c.call('deleteEmptyNotes', [c.source])).toEqual({ok: true, error: ''});
  expect((await storedReviews(c.storage)).projects[c.source]).toEqual(before);
  expect((await c.call('workspace', [false])).deletedCount).toBe(0);
});
