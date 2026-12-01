import {test, expect} from 'bun:test';
import {prepareDocumentSave} from '../document-save';
import {workbenchHistory} from '../workbench-fixture';
import {currentProject, commit, editGain, editTiming, restore, splitClip, stepHistory} from '../model';
import {capture} from '../review';
import {referencePlan} from '../audition';
test('sustained saves compact newly edited arrays while retaining branches and heard references', async () => {
  let doc = (await prepareDocumentSave(workbenchHistory(60, 100, 'mixed'))).document;
  const initial = currentProject(doc),
    note = {...capture(initial, 18, 18, 20, 'fix', false, true, ''), id: 'heard'};
  for (let i = 0; i < 30; i++) {
    const p = currentProject(doc),
      clip = p.segments.find(c => c.id === '2')!;
    doc = commit(
      doc,
      i % 3 === 0
        ? editGain(p, '2', clip.gain === 0.4 ? 0.6 : 0.4)
        : i % 3 === 1
          ? editTiming(p, '2', clip.start + 0.1, clip.sourceStart, clip.sourceEnd)
          : splitClip(
              p,
              p.segments.find(c => c.end - c.start > 0.5)!.id,
              p.segments.find(c => c.end - c.start > 0.5)!.start + 0.2,
            ),
      'Sustained edit',
    );
    doc = (await prepareDocumentSave(doc)).document;
    expect(
      doc.states.every(s => typeof Object.getOwnPropertyDescriptor(s.project, 'segments')?.get === 'function'),
    ).toBe(true);
  }
  const count = doc.states.length,
    latest = currentProject(doc);
  doc = restore(doc, 100);
  doc = commit(doc, editGain(currentProject(doc), '2', 0.25), 'Branch');
  doc = (await prepareDocumentSave(doc)).document;
  expect(doc.states.length).toBe(count + 1);
  expect(doc.states.find(s => s.id === latest.revision)?.project).toEqual(latest);
  expect(referencePlan(doc, note).plan.clips.length).toBeGreaterThan(0);
  const undone = stepHistory(doc, 'undo');
  expect(currentProject(undone).revision).toBe(100);
  expect(currentProject(stepHistory(undone, 'redo')).segments.find(c => c.id === '2')!.gain).toBe(0.25);
}, 30000);
