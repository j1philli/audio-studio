import {test, expect} from 'bun:test';
import {makeProject, openDocument, commit, restore, editGain, historyEntries, removeClip} from '../model';
test('history records actual parent and changed audio range while retaining abandoned branches', () => {
  const p = makeProject(),
    first = commit(openDocument(p), editGain(p, '2', 0.5), 'Quiet Eli');
  expect(first.states[1].parent).toBe(0);
  expect(first.states[1].focus).toEqual({start: p.segments[1].start, end: p.segments[1].end});
  const branch = commit(restore(first, 0), editGain(p, '3', 0.6), 'Quiet Maya');
  expect(branch.states).toHaveLength(3);
  expect(branch.states[2].parent).toBe(0);
  expect(branch.states[1].project.segments[1].gain).toBe(0.5);
  expect(historyEntries(branch).map(h => h.active)).toEqual([false, false, true]);
  const removed = commit(branch, removeClip(branch.states[2].project, '4'), 'Remove tail');
  expect(removed.states[3].focus).toEqual({start: p.segments[3].start, end: p.segments[3].end});
  expect(removed.states[3].project.duration).toBeLessThan(p.duration);
});

test('history traversal follows parents and explicit children, distinguishing linear edits and branches', () => {
  const p = makeProject(),
    first = commit(openDocument(p), editGain(p, '2', 0.5), 'Quiet Eli');
  expect(historyEntries(first)[1].branch).toBe(false);
  expect(historyEntries(first)[1].previousId).toBe(0);
  const branched = commit(restore(first, 0), editGain(p, '3', 0.6), 'Quiet Maya'),
    entries = historyEntries(branched);
  expect(entries[0].children.map(c => c.id)).toEqual([1, 2]);
  expect(entries[1].branch).toBe(true);
  expect(entries[2].branch).toBe(true);
  expect(entries[2].previousId).toBe(0);
  expect(entries[1].children).toEqual([]);
});

test('clip allocation stays monotonic without spreading a million historical clip IDs', () => {
  const p = makeProject(),
    historical = {...p, segments: Array.from({length: 2000}, (_, i) => ({...p.segments[0], id: String(i + 1)}))};
  const active = {...historical, revision: 499, segments: historical.segments.slice(0, 1999)};
  const doc = {
    version: 2 as const,
    cursor: 499,
    nextId: 500,
    nextClipId: 2001,
    states: Array.from({length: 500}, (_, id) => ({id, label: 'Snapshot', project: id === 499 ? active : historical})),
    undo: [],
    redo: [],
  };
  const next = commit(
    doc,
    {...active, segments: [...active.segments, {...active.segments[0], id: '2000'}]},
    'New clip',
  );
  expect(next.states).toHaveLength(501);
  expect(next.states[500].project.segments.at(-1)?.id).toBe('2001');
  expect(next.nextClipId).toBe(2002);
  expect(next.states[500].parent).toBe(499);
});
