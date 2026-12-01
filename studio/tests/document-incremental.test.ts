import {test, expect} from 'bun:test';
import {workbenchHistory} from '../workbench-fixture';
import {commit, currentProject, removeClip, editGain, restore, stepHistory} from '../model';
import {packDocument, unpackDocument, unpackDocumentForEditingAsync, prepareEditingSave} from '../document-codec';
test('owned cold decode and repeated structural saves preserve history and durable archives', async () => {
  let doc = await unpackDocumentForEditingAsync(packDocument(workbenchHistory(60, 450, 'split', 1500)));
  const before = doc.states[100].project.segments,
    latencies: number[] = [];
  for (let i = 0; i < 20; i++) {
    const next = commit(doc, removeClip(currentProject(doc), String(100 + i)), 'Remove clip'),
      at = performance.now(),
      saved = await prepareEditingSave(next);
    latencies.push(performance.now() - at);
    doc = saved.document;
    expect(doc.states.length).toBe(452 + i);
    expect(currentProject(doc).segments.length).toBe(1949 - i);
    expect(doc.states.every(s => !!Object.getOwnPropertyDescriptor(s.project, 'segments')?.get)).toBe(true);
    if (i === 19) {
      const disk = unpackDocument(JSON.parse(saved.body));
      expect(currentProject(disk)).toEqual(currentProject(doc));
      expect(disk.undo).toEqual(doc.undo);
      expect(disk.states[100].project.segments).toEqual(before);
    }
  }
  const old = restore(doc, 100),
    back = (await prepareEditingSave(old)).document;
  expect(currentProject(back).segments).toEqual(before);
  const branch = commit(back, editGain(currentProject(back), '100', 0.3), 'Branch'),
    saved = await prepareEditingSave(branch);
  expect(saved.document.states.at(-1)!.parent).toBe(100);
  expect(saved.document.states.length).toBe(472);
  expect(currentProject(stepHistory(stepHistory(saved.document, 'undo'), 'redo'))).toEqual(
    currentProject(saved.document),
  );
  console.log('incremental structural save ms', JSON.stringify(latencies.map(v => Math.round(v))));
}, 30000);
test('editing snapshots are immutable, while external disk input is fully checked', async () => {
  const packed = packDocument(workbenchHistory(10, 4, 'gain', 100)),
    doc = await unpackDocumentForEditingAsync(packed);
  expect(() => {
    currentProject(doc).segments[0].gain = 5;
  }).toThrow();
  expect(() => {
    currentProject(doc).segments.push({...currentProject(doc).segments[0], id: 'x'});
  }).toThrow();
  expect(() => {
    currentProject(doc).muted.push('Speaker 1');
  }).toThrow();
  const corrupt = JSON.parse(JSON.stringify(packed));
  corrupt.clips[Object.keys(corrupt.clips)[0]].gain = 5;
  await expect(unpackDocumentForEditingAsync(corrupt)).rejects.toThrow();
});
test('preparing an abandoned save cannot poison an earlier document or its counters', async () => {
  const base = await unpackDocumentForEditingAsync(packDocument(workbenchHistory(10, 8, 'gain', 100)));
  const failed = commit(base, editGain(currentProject(base), '2', 0.2), 'Not installed');
  await prepareEditingSave(failed);
  const actual = commit(base, editGain(currentProject(base), '2', 0.8), 'Installed');
  const result = await prepareEditingSave(actual);
  expect(currentProject(unpackDocument(JSON.parse(result.body))).segments.find(c => c.id === '2')!.gain).toBe(0.8);
  expect(result.document.states.length).toBe(base.states.length + 1);
  expect(currentProject(base).segments.find(c => c.id === '2')!.gain).not.toBe(0.2);
});
test('projects from another decoded archive cannot reuse a foreign pool certificate', async () => {
  const original = packDocument(workbenchHistory(10, 1, 'gain', 100)),
    base = await unpackDocumentForEditingAsync(JSON.parse(JSON.stringify(original)));
  let other = await unpackDocumentForEditingAsync(JSON.parse(JSON.stringify(original)));
  other = (await prepareEditingSave(commit(other, editGain(currentProject(other), '2', 0.2), 'Other archive')))
    .document;
  const mixed = {
    ...base,
    cursor: base.states.length,
    nextId: 1000,
    states: [...base.states, {id: 999, parent: 1, label: 'Imported state', project: currentProject(other)}],
  };
  const saved = await prepareEditingSave(mixed),
    reopened = unpackDocument(JSON.parse(saved.body));
  expect(currentProject(reopened).segments.find(c => c.id === '2')!.gain).toBe(0.2);
  expect(reopened.states[0].project.segments).toEqual(base.states[0].project.segments);
  expect(currentProject(reopened).revision).toBe(999);
});

test('an abandoned sibling segment preserves its own content when adopted into another save branch', async () => {
  const base = await unpackDocumentForEditingAsync(packDocument(workbenchHistory(10, 8, 'gain', 100)));
  const a = (await prepareEditingSave(commit(base, editGain(currentProject(base), '2', 0.123), 'Abandoned'))).document;
  const b = (await prepareEditingSave(commit(base, editGain(currentProject(base), '2', 0.321), 'Installed'))).document;
  const wanted = currentProject(a).segments.find(c => c.id === '2')!,
    p = currentProject(b);
  const mixed = commit(b, {...p, segments: p.segments.map(c => (c.id === '2' ? wanted : c))}, 'Adopt sibling');
  const result = await prepareEditingSave(mixed),
    disk = unpackDocument(JSON.parse(result.body));
  expect(currentProject(disk).segments.find(c => c.id === '2')!.gain).toBe(0.123);
  expect(currentProject(result.document).segments.find(c => c.id === '2')!.gain).toBe(0.123);
  expect(result.document.states.at(-2)!.project.segments.find(c => c.id === '2')!.gain).toBe(0.321);
});
