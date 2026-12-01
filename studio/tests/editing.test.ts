import {test, expect} from 'bun:test';
import {
  makeProject,
  editGain,
  editTiming,
  splitClip,
  duplicateClip,
  removeClip,
  appendAsset,
  renderSpec,
  openDocument,
  commit,
  currentProject,
  restore,
  stepHistory,
} from '../model';
import {buildWorkspace, emptyReview} from '../workspace';

test('clip-adding edits respect the native mixer limit without changing the document', () => {
  const initial = makeProject(),
    project = {
      ...initial,
      segments: Array.from({length: 2000}, (_, i) => ({...initial.segments[0], id: String(i + 1)})),
    };
  const doc = openDocument(project),
    before = JSON.stringify(doc);
  expect(() => splitClip(project, '1', 1)).toThrow('2,000 clips');
  expect(() => duplicateClip(project, '1')).toThrow('2,000 clips');
  expect(() => appendAsset(project, {...initial.assets[0], id: 'extra'}, 'Guest.wav')).toThrow('2,000 clips');
  expect(JSON.stringify(doc)).toBe(before);
  expect(splitClip({...project, segments: project.segments.slice(0, 1999)}, '1', 1).segments).toHaveLength(2000);
});

test('trims use source coordinates, moves preserve source samples, split partitions them', () => {
  const initial = makeProject(),
    clip = initial.segments[1];
  const moved = editTiming(initial, clip.id, 1, clip.sourceStart + 0.2, clip.sourceEnd - 0.3);
  expect(moved.segments[1].start).toBe(1);
  expect(moved.segments[1].end - moved.segments[1].start).toBeCloseTo(clip.end - clip.start - 0.5, 4);
  expect(initial.segments[1]).toEqual(clip);
  const split = splitClip(moved, clip.id, 2);
  const halves = split.segments.filter(s => s.assetId === clip.assetId && [clip.id, '5'].includes(s.id));
  expect(halves[0].sourceEnd).toBe(halves[1].sourceStart);
  expect(halves[0].end).toBe(halves[1].start);
  expect(halves[1].sourceEnd).toBe(moved.segments[1].sourceEnd);
  const before = buildWorkspace(initial, emptyReview()).clips[1];
  const after = buildWorkspace(editTiming(initial, clip.id, 0, clip.sourceStart, clip.sourceEnd), emptyReview())
    .clips[1];
  expect(before.path).toBe(after.path);
  expect(() => editTiming(initial, clip.id, -1, 0, 1)).toThrow();
  expect(() => editTiming(initial, clip.id, 0, 0, 100000)).toThrow();
  expect(() => splitClip(initial, clip.id, clip.start)).toThrow();
});

test('independent imported assets overlap, gain/mute/solo determine the renderer inputs', () => {
  const initial = makeProject(),
    asset = {...initial.assets[0], id: 'second', src: 'app:/data/second.wav'};
  const imported = appendAsset(initial, asset, 'Guest.wav');
  expect(imported.segments.at(-1)!.start).toBe(0);
  expect(renderSpec(imported).clips.at(-1)!.src).toBe(asset.src);
  const duplicate = duplicateClip(imported, '1');
  expect(duplicate.segments.at(-1)!.speaker).toBe('Maya copy');
  const muted = {...duplicate, muted: ['Maya']};
  expect(
    renderSpec(muted, 'Guest')
      .clips.filter(c => c.gain > 0)
      .map(c => c.src),
  ).toEqual([asset.src]);
  expect(removeClip(duplicate, '1').assets).toEqual(duplicate.assets);
  expect(() => appendAsset(initial, {...asset, duration: NaN}, 'invalid')).toThrow();
});

test('history retains every branch and undo returns to the edit parent after a restore', () => {
  let doc = openDocument();
  doc = commit(doc, duplicateClip(currentProject(doc), '1'), 'Duplicate');
  doc = commit(doc, removeClip(currentProject(doc), '2'), 'Remove');
  doc = restore(doc, 0);
  doc = commit(doc, editTiming(currentProject(doc), '1', 1, 0, currentProject(doc).segments[0].sourceEnd), 'Move');
  expect(doc.states).toHaveLength(4);
  doc = stepHistory(doc, 'undo');
  expect(currentProject(doc).revision).toBe(0);
  doc = stepHistory(doc, 'redo');
  expect(currentProject(doc).revision).toBe(3);
  doc = restore(doc, 2);
  expect(currentProject(doc).segments.some(s => s.id === '2')).toBe(false);
});

test('new clips never reuse IDs or attached drafts from another history branch', () => {
  let doc = openDocument();
  doc = commit(doc, duplicateClip(currentProject(doc), '1'), 'First branch');
  const firstId = currentProject(doc).segments.at(-1)!.id;
  doc = restore(doc, 0);
  doc = commit(doc, duplicateClip(currentProject(doc), '1'), 'Second branch');
  expect(currentProject(doc).segments.at(-1)!.id).not.toBe(firstId);
  const legacy = {...makeProject(), revision: 7};
  const migrated = openDocument(legacy);
  expect(migrated.states[0].id).toBe(7);
  expect(commit(migrated, editGain(legacy, '1', 0.5), 'New edit').states.at(-1)!.id).toBe(8);
});

test('reapplying the current value does not create a misleading whole-episode history entry', () => {
  const doc = openDocument();
  expect(commit(doc, editGain(currentProject(doc), '1', 1), 'No change')).toBe(doc);
  expect(commit(doc, editGain(currentProject(doc), '1', 0.5), 'Real change').states).toHaveLength(2);
});
