/**
 * Notes sync after each edit, so a review gained a receipt per edit (490 on one episode by 2026-11-29) and every
 * refresh grew with them until the note list could not refresh at all. Compaction keeps each note's latest and
 * highest-version delivery, so no note reads differently, and drops what the dropped receipts alone referred to.
 */
import {test, expect} from 'bun:test';
import {
  compactReceipts,
  deliveryIndex,
  deliveryContextKey,
  emptyReview,
  noteStatus,
  type Marker,
  type Review,
} from '../review';

const note = (id: string, version: number, comment: string, entityId?: string): Marker => ({
  id,
  at: 1,
  end: 1,
  kind: 'fix',
  comment,
  version,
  ...(entityId ? {entityId} : {}),
});
const receipt = (id: string, notes: Marker[]) => ({
  id,
  created: 1,
  revision: 0,
  notes: notes.map(n => ({id: n.id, version: n.version!})),
  snapshot: notes,
  ...(notes.some(n => n.entityId) ? {entities: Object.fromEntries(notes.map(n => [n.id, n.entityId!]))} : {}),
});

test('only each note’s latest delivery stays; every note reads as before', () => {
  const typed = ['V', 'Vr', 'Vra', 'Vras', 'Vraska'].map((c, i) => note('1', i + 1, c));
  const review: Review = {
    ...emptyReview(),
    markers: [note('1', 6, 'Vraska glows'), note('2', 2, 'Ugin', 'cloud-2'), note('3', 1, '')],
    receipts: [
      ...typed.map((n, i) => receipt(`r${i}`, [n])),
      receipt('both', [note('1', 5, 'Vraska'), note('2', 1, 'Ug', 'cloud-2')]),
      receipt('pulled', [note('2', 2, 'Ugin', 'cloud-2')]),
    ],
    contexts: {
      'note:1': 4,
      ...Object.fromEntries(typed.map((n, i) => [deliveryContextKey('receipt', `r${i}`, n), 3])),
      [deliveryContextKey('receipt', 'both', {id: '1'})]: 3,
      [deliveryContextKey('pending', 'gone', {id: '1'})]: 3,
    },
  };
  const compact = compactReceipts(review);
  expect(compact.receipts!.map(r => r.id)).toEqual(['both', 'pulled']);
  expect(Object.keys(compact.contexts!).sort()).toEqual(
    ['note:1', deliveryContextKey('receipt', 'both', {id: '1'})].sort(),
  );
  const before = deliveryIndex(review),
    after = deliveryIndex(compact);
  for (const m of review.markers) expect(noteStatus(compact, m, after)).toBe(noteStatus(review, m, before));
  expect(compactReceipts(compact)).toBe(compact);
});

test('a package still pending keeps its contexts', () => {
  const n = note('1', 2, 'x');
  const review: Review = {
    ...emptyReview(),
    markers: [n],
    pending: {
      id: 'p1',
      versions: [{id: '1', version: 2}],
      payload: {clientId: 'c', deliveryId: 'p1', notes: [n], revision: 0, timeline: {}},
    } as Review['pending'],
    contexts: {[deliveryContextKey('pending', 'p1', n)]: 1},
  };
  expect(compactReceipts(review).contexts).toEqual(review.contexts);
});
