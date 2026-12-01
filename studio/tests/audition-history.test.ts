import {test, expect} from 'bun:test';
import {makeProject, openDocument, commit, removeClip, editTiming} from '../model';
import {historyPlan} from '../audition';
function source() {
  const p = makeProject();
  return {
    ...p,
    duration: 105,
    segments: [
      {...p.segments[0], start: 0, end: 5, sourceStart: 0, sourceEnd: 5},
      {...p.segments[1], start: 100, end: 105, sourceStart: 0, sourceEnd: 5},
    ],
  };
}
test('distant tail removal keeps Before at the removed audio and After is aligned silence', () => {
  const p = source(),
    doc = commit(openDocument(p), removeClip(p, '2'), 'Remove');
  const a = historyPlan(doc, 1, true, true),
    b = historyPlan(doc, 1, false, true);
  expect(a.windowStart).toBe(98);
  expect(a.plan.duration).toBe(7);
  expect(a.plan.clips[0].id).toBe('2');
  expect(a.plan.clips[0].start).toBe(2);
  expect(b.windowStart).toBe(a.windowStart);
  expect(b.plan.duration).toBe(a.plan.duration);
  expect(b.plan.clips).toEqual([]);
});
test('shortening a tail take leaves silence in its former end; distant moves retain a common bounded interval', () => {
  const p = source(),
    short = commit(openDocument(p), editTiming(p, '2', 100, 0, 2), 'Shorter');
  const a = historyPlan(short, 1, true, true),
    b = historyPlan(short, 1, false, true);
  expect(a.windowStart).toBe(b.windowStart);
  expect(a.plan.duration).toBe(b.plan.duration);
  expect(b.plan.clips[0].sourceEnd).toBe(2);
  expect(b.plan.duration).toBe(7);
  const moved = commit(openDocument(p), editTiming(p, '2', 200, 0, 5), 'Move');
  const c = historyPlan(moved, 1, true, true),
    d = historyPlan(moved, 1, false, true);
  expect(c.windowStart).toBe(98);
  expect(c.plan.duration).toBe(20);
  expect(d.windowStart).toBe(c.windowStart);
  expect(d.plan.duration).toBe(c.plan.duration);
  expect(historyPlan(moved, 1, false, false).plan.clips[1].start).toBe(200);
});

test('the app audition answer uses the union interval and labels the deleted side as silence', async () => {
  const {answer} = await import('../app'),
    {packDocument} = await import('../document-codec');
  const p = source(),
    doc = commit(openDocument(p), removeClip(p, '2'), 'Remove distant tail');
  const body = new TextEncoder().encode(JSON.stringify(packDocument(doc)));
  const storage = {
    fs: {
      readFile: async (path: string) => {
        if (path === 'app:/data/project.json') return body;
        throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
      },
    },
  } as any;
  const secrets = {get: async () => null, set: async () => {}} as any;
  const before = await answer(
    'buildAudition',
    [p.src, 1, '', '1', 'history-before', true, false, '', '', '', 1],
    secrets,
    storage,
  );
  const after = await answer(
    'buildAudition',
    [p.src, 1, '', '1', 'history', true, false, '', '', '', 2],
    secrets,
    storage,
  );
  expect(before.ok).toBe(true);
  expect(before.windowStart).toBe(98);
  expect(JSON.parse(before.spec).clips[0].id).toBe('2');
  expect(after.ok).toBe(true);
  expect(after.windowStart).toBe(98);
  expect(after.duration).toBe(7);
  expect(JSON.parse(after.spec).clips).toEqual([]);
  expect(after.label).toContain('silence');
});

test('whole-revision comparison uses the union duration and retains a deleted tail as silence', () => {
  const p = source(),
    doc = commit(openDocument(p), removeClip(p, '2'), 'Remove tail');
  const a = historyPlan(doc, 1, true, false),
    b = historyPlan(doc, 1, false, false);
  expect(a.plan.duration).toBe(105);
  expect(b.plan.duration).toBe(a.plan.duration);
  expect(b.plan.clips.every(c => c.start + c.sourceEnd - c.sourceStart <= 5)).toBe(true);
});

test('actual history waveform keeps the edited clip ahead of imports even when all cover the focus', async () => {
  const {workbenchHistory} = await import('../workbench-fixture'),
    {editGain, currentProject} = await import('../model'),
    {packDocument} = await import('../document-codec'),
    {answer} = await import('../app');
  let doc = workbenchHistory(60, 100, 'mixed');
  doc = commit(doc, editGain(currentProject(doc), '2', 0.75), 'Change clip volume');
  const p = currentProject(doc),
    body = new TextEncoder().encode(JSON.stringify(packDocument(doc))),
    storage = {
      fs: {
        readFile: async (path: string) => {
          if (path === 'app:/data/project.json') return body;
          throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        },
      },
    } as any,
    store = {get: async () => null, set: async () => {}} as any;
  for (const context of [true, false]) {
    const result = await answer(
      'momentWave',
      [p.src, p.revision, 'history', String(p.revision), context],
      store,
      storage,
    );
    expect(result.ok).toBe(true);
    expect(result.focusIds).toContain('2');
    expect(result.lanes[0].label).toBe('Speaker 2');
  }
});
