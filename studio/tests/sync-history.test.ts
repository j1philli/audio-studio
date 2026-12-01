import {test, expect} from 'bun:test';
import {makeProject, openDocument, commit, editGain, currentProject, stepHistory} from '../model';
import {capture, emptyReview} from '../review';
import {importBranchHistory, heardDocument, noteContextKey} from '../sync-history';
import {referencePlan} from '../audition';
import {syncAudition} from '../sync-workbench';
test('imported histories cannot alias local revisions or change exactly heard and delivered notes', () => {
  const p = {...makeProject(), src: 'episode:' + crypto.randomUUID()},
    local = commit(openDocument(p), editGain(p, '1', 0.2), 'Local'),
    remote = commit(openDocument(p), editGain(p, '1', 0.8), 'Remote'),
    note = {
      ...capture(currentProject(remote), 1, 1, 1, 'fix', true, false, ''),
      id: '1',
      entityId: crypto.randomUUID(),
    },
    receipt = {id: 'delivered', created: 1, revision: 1, notes: [{id: '1', version: 1}], snapshot: [note]},
    theirs = {...emptyReview(), markers: [note], receipts: [receipt]},
    result = importBranchHistory(local, remote, theirs, emptyReview(), theirs);
  expect(new Set(result.document.states.map(s => s.id)).size).toBe(4);
  expect(result.review.markers[0]).toEqual(note);
  expect(result.review.receipts?.[0]).toEqual(receipt);
  expect(result.review.contexts?.[noteContextKey(note)]).not.toBe(1);
  const heard = heardDocument(result.document, result.review, note),
    plan = referencePlan(heard, note);
  expect(plan.plan.clips.find(c => c.id === '1')?.gain).toBe(0.8);
  const adopted = commit(result.document, currentProject(remote), 'Adopt');
  expect(currentProject(adopted).revision).toBeGreaterThan(3);
  expect(currentProject(stepHistory(adopted, 'undo')).segments[0].gain).toBe(0.2);
  expect(referencePlan(heardDocument(adopted, result.review, note, 'delivered'), note).plan).toEqual(plan.plan);
});
test('common sync windows keep moved destinations and deleted tails audible as aligned silence', () => {
  const p = makeProject(),
    remote = {
      ...p,
      duration: 65,
      segments: p.segments.map(c => (c.id === '1' ? {...c, start: 60, end: 60 + c.end - c.start} : c)),
    },
    a = syncAudition(p, remote, null, 'local'),
    b = syncAudition(p, remote, null, 'remote');
  expect(a.plan.duration).toBe(65);
  expect(b.plan.duration).toBe(65);
  expect(b.plan.clips[0].start).toBe(60);
  expect(syncAudition(p, remote, null, 'remote', '1').windowStart).toBe(0);
  expect(() => syncAudition(p, remote, null, 'merged')).toThrow('Resolve');
});
test('distant moves have distinct origin and destination A/B windows instead of clipping away the destination', () => {
  const local = makeProject(),
    remote = {
      ...local,
      duration: 65,
      segments: local.segments.map(c => (c.id === '1' ? {...c, start: 60, end: 60 + c.end - c.start} : c)),
    },
    origin = JSON.stringify(['1', 'local']),
    destination = JSON.stringify(['1', 'remote']),
    a = syncAudition(local, remote, null, 'local', destination),
    b = syncAudition(local, remote, null, 'remote', destination);
  expect(a.windowStart).toBe(58);
  expect(b.windowStart).toBe(58);
  expect(a.plan.duration).toBe(b.plan.duration);
  expect(a.plan.clips).toHaveLength(0);
  expect(b.plan.clips[0].start).toBe(2);
  expect(syncAudition(local, remote, null, 'remote', origin).plan.clips.some(c => c.id === '1')).toBe(false);
});
test('alternating device exchanges add only new history instead of doubling the shared past', () => {
  const p = {...makeProject(), src: 'episode:' + crypto.randomUUID()};
  let a = openDocument(p),
    b = openDocument(p),
    ar = emptyReview(),
    br = emptyReview();
  for (let i = 0; i < 20; i++) {
    const remote = commit(b, editGain(currentProject(b), '1', i % 2 ? 0.6 : 0.4), 'Device B edit ' + i),
      imported = importBranchHistory(a, remote, br, ar, br, 'device-a');
    a = commit(imported.document, currentProject(remote), 'Adopt B ' + i);
    ar = imported.review;
    const back = importBranchHistory(remote, a, ar, br, ar, 'device-b');
    b = back.document;
    br = back.review;
  }
  expect(a.states.length).toBeLessThan(85);
  expect(b.states.length).toBeLessThan(85);
  expect(currentProject(a).segments[0].gain).toBe(0.6);
});
