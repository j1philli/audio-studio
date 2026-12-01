import {test, expect} from 'bun:test';
import {canonicalReview, mergeReview} from '../sync-review';
import {emptyReview, noteStatus, pendingCount, type Review} from '../review';
const note = {id: '1', at: 1, end: 1, kind: 'fix', comment: 'A little slower.', version: 1, deleted: false};
test('independent note 1 on two devices retains both identities and original immutable delivery receipts', () => {
  const a = canonicalReview(
      {
        ...emptyReview(),
        markers: [note],
        receipts: [{id: 'device-a:send:1', created: 1, revision: 0, notes: [{id: '1', version: 1}], snapshot: [note]}],
      },
      'device-a',
    ),
    b = canonicalReview(
      {
        ...emptyReview(),
        markers: [{...note, comment: 'Good delivery.', kind: 'keep'}],
        receipts: [
          {
            id: 'device-b:send:1',
            created: 2,
            revision: 0,
            notes: [{id: '1', version: 1}],
            snapshot: [{...note, comment: 'Good delivery.', kind: 'keep'}],
          },
        ],
      },
      'device-b',
    ),
    merged = mergeReview(emptyReview(), a, b);
  expect(merged.ready).toBe(true);
  expect(merged.review.markers).toHaveLength(2);
  expect(new Set(merged.review.markers.map(m => m.id)).size).toBe(2);
  expect(merged.review.markers.map(m => noteStatus(merged.review, m))).toEqual(['Sent', 'Sent']);
  expect(merged.review.receipts[1].snapshot).toEqual(b.receipts![0].snapshot);
  expect(merged.review.receipts[1].notes[0].id).toBe('1');
  expect(merged.review.markers[1].id).not.toBe('1');
  const deleted = {
    ...merged.review,
    markers: merged.review.markers.map((m, i) => (i === 1 ? {...m, deleted: true, version: 2} : m)),
  };
  expect(pendingCount(deleted)).toBe(1);
});
test('same logical note with different comments at the same version requires a choice, with no false Sent from the other branch', () => {
  const base = canonicalReview({...emptyReview(), markers: [note]}, 'device-a'),
    a = {...base, markers: [{...base.markers[0], version: 2, comment: 'Less breath.'}]},
    b = {...base, markers: [{...base.markers[0], version: 2, comment: 'Keep this breath.'}]},
    cloud = canonicalReview(
      {
        ...b,
        receipts: [{id: 'cloud-send', created: 1, revision: 0, notes: [{id: '1', version: 2}], snapshot: b.markers}],
      },
      'device-b',
    );
  const waiting = mergeReview(base, a, cloud);
  expect(waiting.ready).toBe(false);
  const key = waiting.conflicts[0].id,
    local = mergeReview(base, a, cloud, {[key]: 'local'});
  expect(noteStatus(local.review, local.review.markers[0])).toBe('Changed since sent');
  const chosen = mergeReview(base, a, cloud, {[key]: 'remote'});
  expect(noteStatus(chosen.review, chosen.review.markers[0])).toBe('Sent');
  const both = mergeReview(base, a, cloud, {[key]: 'both'});
  expect(both.review.markers).toHaveLength(2);
  expect(new Set(both.review.markers.map(m => m.entityId)).size).toBe(2);
  expect(noteStatus(both.review, both.review.markers[1])).toBe('Unsent');
});
test('canonicalization does not rewrite an uncertain Send payload and incompatible packages are an explicit conflict', () => {
  const payload = {
      clientId: 'a',
      deliveryId: 'pending-a',
      notes: [note],
      revision: 0,
      timeline: {duration: 2, muted: [], clips: []},
    },
    review = {
      ...emptyReview(),
      markers: [note],
      pending: {id: 'pending-a', attempted: true, payload, versions: [{id: '1', version: 1}]},
    },
    canonical = canonicalReview(review, 'a');
  expect(canonical.pending!.payload).toBe(payload);
  expect(canonical.pending!.entities!['1']).toBe(canonical.markers[0].entityId!);
  const remote = {
    ...emptyReview(),
    pending: {...canonical.pending!, id: 'pending-b', payload: {...payload, deliveryId: 'pending-b'}},
  };
  const waiting = mergeReview(emptyReview(), canonical, remote);
  expect(waiting.ready).toBe(false);
  expect(waiting.conflicts[0].kind).toBe('Pending Send package');
  expect(() => mergeReview(emptyReview(), canonical, remote, {'delivery:pending': 'both'})).toThrow('Keep both');
  expect(() => mergeReview(emptyReview(), canonical, emptyReview(), {'delivery:pending': 'local'})).toThrow('stale');
});
