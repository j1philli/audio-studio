// Round 6 #2: the stale-pronunciation finder's pure matching (exact, whole-word, dash included).
import {test, expect} from 'bun:test';
import {canonicalText, findStaleForms, staleForms, staleSnapshot, type AuditEntry} from '../pronunciation-audit';

const ugin: AuditEntry = {
    id: 'u',
    term: 'Ugin',
    chosen: 'OOgin',
    alternatives: ['OO-gin', 'OOgin', 'Ugin'],
    earlier: ['OO-gin'],
  },
  beleren: AuditEntry = {
    id: 'b',
    term: 'Beleren',
    chosen: 'Bellerin',
    alternatives: ['Bell-er-in', 'Bellerin'],
    earlier: [],
  },
  ajani: AuditEntry = {id: 'a', term: 'Ajani', chosen: 'AhJahnee', alternatives: ['AhJahnee'], earlier: ['UhJahnee']};

test('sent text looks for non-chosen and earlier renderings; script text for every rendering', () => {
  expect(staleForms(ugin, 'sent-text')).toEqual(['OO-gin']);
  // The term itself is never a stale form, even when an alternative spells it.
  expect(staleForms(ugin, 'line-text')).toEqual(['OO-gin', 'OOgin']);
  expect(staleForms(ajani, 'sent-text')).toEqual(['UhJahnee']);
  expect(staleForms(ajani, 'line-text')).toEqual(['AhJahnee', 'UhJahnee']);
});

test('matching is exact and whole-word: dash included, case-insensitive, possessives allowed', () => {
  const entries = [ugin, beleren, ajani];
  expect(findStaleForms('OO-gin slept.', entries, 'sent-text').map(h => [h.term, h.found])).toEqual([
    ['Ugin', 'OO-gin'],
  ]);
  // OOgin is the current pick: fine in sent text, but a respelling written into a script.
  expect(findStaleForms('OOgin slept.', entries, 'sent-text')).toEqual([]);
  expect(findStaleForms('OOgin slept.', entries, 'line-text').map(h => h.found)).toEqual(['OOgin']);
  // OO-gin ≠ OOgin, and neither matches inside a longer word or dashed compound.
  expect(findStaleForms('OOgins and XOO-gin and OO-gin-like', entries, 'sent-text')).toEqual([]);
  expect(findStaleForms('the OO-ginx', entries, 'sent-text')).toEqual([]);
  expect(findStaleForms("oo-GIN’s claws, Bell-er-in's mind", entries, 'sent-text').map(h => h.found)).toEqual([
    'oo-GIN',
    'Bell-er-in',
  ]);
  // Counted once per form, with every occurrence.
  const twice = findStaleForms('UhJahnee, uhjahnee!', entries, 'sent-text');
  expect(twice.map(h => [h.found, h.occurrences])).toEqual([['UhJahnee', 2]]);
  // The term (Ugin, Beleren) is never flagged.
  expect(findStaleForms('Ugin and Beleren and Ajani.', entries, 'line-text')).toEqual([]);
});

test('canonicalText writes the term back over every found form, keeping possessives and tags', () => {
  const text = '<slow>The dragon</slow> OO-gin’s eye met Bell-er-in. [pause] oo-gin again.',
    hits = findStaleForms(text, [ugin, beleren], 'line-text');
  expect(canonicalText(text, hits)).toBe('<slow>The dragon</slow> Ugin’s eye met Beleren. [pause] Ugin again.');
  expect(canonicalText('Nothing here.', [])).toBe('Nothing here.');
});

test('an episode snapshot is stale when its rendering is not the current pick', () => {
  expect(staleSnapshot({id: 'u', rendering: 'OO-gin'}, ugin)).toBe(true);
  expect(staleSnapshot({id: 'u', rendering: 'OOgin'}, ugin)).toBe(false);
  // A cleared pick makes any captured rendering stale.
  expect(staleSnapshot({id: 'u', rendering: 'OOgin'}, {...ugin, chosen: null})).toBe(true);
});
