import {test, expect} from 'bun:test';
import {packDocument, unpackDocumentForEditing} from '../document-codec';
import {historyContent, historyContentAsync} from '../sync-origins';
import {makeProject, openDocument, commit, editGain, currentProject, stepHistory} from '../model';
import {capture, emptyReview} from '../review';
import {importBranchHistory, importBranchHistoryAsync, heardDocument, noteContextKey} from '../sync-history';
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
test('a delivered note takes its cloud history only when this device does not hold that delivery already', () => {
  const p = {...makeProject(), src: 'episode:' + crypto.randomUUID()},
    local = commit(openDocument(p), editGain(p, '1', 0.2), 'Local'),
    remote = commit(openDocument(p), editGain(p, '1', 0.8), 'Remote'),
    note = {
      ...capture(currentProject(remote), 1, 1, 1, 'fix', true, false, ''),
      id: '1',
      entityId: crypto.randomUUID(),
    },
    receipts = ['a', 'b', 'c'].map(id => ({
      id,
      created: 1,
      revision: 1,
      notes: [{id: '1', version: 1}],
      snapshot: [note],
    })),
    theirs = {...emptyReview(), markers: [note], receipts},
    copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)),
    keys = (mine: typeof theirs, review = theirs) =>
      Object.keys(importBranchHistory(local, remote, review, mine, theirs).review.contexts ?? {}).sort();
  // None held here: the note and every delivery take the cloud's revision.
  expect(keys({...emptyReview(), markers: [], receipts: []})).toHaveLength(4);
  // Held as they are (the same objects, as an automatic update passes them): nothing is taken.
  expect(keys(theirs)).toEqual([]);
  // Held as equal copies: the same answer.
  expect(keys(copy(theirs), theirs)).toEqual([]);
  // One delivery differs here: only it, and nothing else, takes the cloud's.
  const mine = copy(theirs);
  mine.receipts[1].created = 2;
  expect(keys(mine)).toHaveLength(1);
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

test('async history checks shared audio and parents but never expands unrelated archived layouts', async () => {
  const p = makeProject(),
    local = commit(openDocument(p), editGain(p, '1', 0.5), 'Local'),
    remote = commit(openDocument(p), editGain(p, '1', 0.5), 'Remote'),
    common = 'c'.repeat(64),
    mine = {...emptyReview(), origins: {[common]: local.states[1].id, ['a'.repeat(64)]: local.states[0].id}},
    theirs = {...emptyReview(), origins: {[common]: remote.states[1].id, ['b'.repeat(64)]: remote.states[0].id}},
    run = () => importBranchHistoryAsync(local, remote, mine, mine, theirs, 'd');
  expect(await run()).toEqual(importBranchHistory(local, remote, mine, mine, theirs, 'd'));
  remote.states[0].project = editGain(p, '1', 0.3);
  await expect(run()).rejects.toThrow('different audio');
  remote.states[0].project = p;
  remote.states[1].project = editGain(p, '1', 0.4);
  await expect(run()).rejects.toThrow('different audio');
  delete theirs.origins[common];
  theirs.origins['d'.repeat(64)] = remote.states[1].id;
  Object.defineProperty(remote.states[1].project, 'segments', {
    get() {
      throw new Error('unrelated layout expanded');
    },
  });
  expect((await run()).document.states).toHaveLength(4);
});

test('editing projects keep cached history identities immutable down to automation points and splices', async () => {
  const p = makeProject();
  p.segments[0].mix = {
    fadeIn: 0,
    fadeOut: 0,
    automation: [{at: 0, gainDb: -1, ramp: 0}],
    splice: {from: 0, to: 1, in: 0, out: 0},
  };
  const project = currentProject(unpackDocumentForEditing(packDocument(openDocument(p)))),
    mix = project.segments[0].mix!;
  expect(Object.isFrozen(mix.automation)).toBe(true);
  expect(Object.isFrozen(mix.automation![0])).toBe(true);
  expect(Object.isFrozen(mix.splice)).toBe(true);
  const shallow = Object.freeze({...p});
  expect(await historyContentAsync(project)).toBe(historyContent(p));
  const first = await historyContentAsync(shallow);
  shallow.segments[0].mix!.automation![0].gainDb = -2;
  expect(await historyContentAsync(shallow)).not.toBe(first);
});
