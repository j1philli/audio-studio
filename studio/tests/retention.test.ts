import {test, expect} from 'bun:test';
import {candidateRetention, referencedAudio, withoutDownloadedAssets} from '../retention';
import type {TakeCache, Candidate} from '../takes';
const src = (n: number) => 'app:/data/00000000-0000-4000-8000-' + String(n).padStart(12, '0') + '.wav',
  take = (n: number, extra: Partial<Candidate> = {}): Candidate => ({
    id: String(n),
    text: 'Performance',
    direction: '',
    created: n,
    status: 'succeeded',
    error: '',
    reserved: 0,
    duration: 1,
    adopted: false,
    sourceStart: 0,
    sourceEnd: 1,
    asset: {id: String(n), src: src(n), duration: 1, bins: []},
    ...extra,
  });
test('Last 3 evicts only old unreferenced downloaded alternatives and Everything keeps all', () => {
  const cache: TakeCache = {
      nextRequest: 1,
      entries: {
        one: {
          audioRevision: 0,
          total: 8,
          takes: [take(1, {original: true}), take(2), take(3), take(4), take(5), take(6), take(7), take(8)],
        },
      },
    },
    stats = new Map(Array.from({length: 8}, (_, i) => [src(i + 1), {size: 100, modifiedMs: 0}])),
    refs = referencedAudio({revision: {assets: [{src: src(2)}]}, heard: {references: [{src: src(3)}]}}),
    plan = candidateRetention(cache, 3, refs, stats, 172800000);
  expect(plan.files.map(f => f.id)).toEqual(['4', '5']);
  expect(plan.bytes).toBe(200);
  expect(candidateRetention(cache, 0, refs, stats, 172800000).files).toHaveLength(0);
  const pruned = withoutDownloadedAssets(cache, new Set(plan.files.map(f => f.src)));
  expect(pruned.entries.one.takes[3].asset).toBeUndefined();
  expect(pruned.entries.one.takes[3].text).toBe('Performance');
  expect(cache.entries.one.takes[3].asset).toBeDefined();
});
test('recent downloads, active auditions and cross-entry references override eviction', () => {
  const cache: TakeCache = {
      nextRequest: 1,
      entries: {
        one: {audioRevision: 0, total: 5, takes: [1, 2, 3, 4, 5].map(n => take(n))},
        two: {audioRevision: 0, total: 1, takes: [take(1, {adopted: true})]},
      },
    },
    stats = new Map([1, 2, 3, 4, 5].map(n => [src(n), {size: 100, modifiedMs: n === 2 ? 172800000 : 0}]));
  expect(candidateRetention(cache, 1, new Set([src(3)]), stats, 172800000).files.map(f => f.id)).toEqual(['4']);
  expect(referencedAudio({[src(5)]: true}).has(src(5))).toBe(true);
});

test('protected newest takes do not consume the allowance for unused alternatives', () => {
  const cache: TakeCache = {
      nextRequest: 1,
      entries: {one: {audioRevision: 0, total: 7, takes: [1, 2, 3, 4, 5, 6, 7].map(n => take(n, {adopted: n === 7}))}},
    },
    stats = new Map([1, 2, 3, 4, 5, 6, 7].map(n => [src(n), {size: 10, modifiedMs: 0}]));
  expect(candidateRetention(cache, 3, new Set([src(5), src(6)]), stats, 172800000).files.map(f => f.id)).toEqual(['1']);
});
