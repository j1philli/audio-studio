import {test, expect} from 'bun:test';
import {answer} from '../app';
import type {Storage, Store, NativeModule} from '../app.contract.d.ts';
function memory() {
  const files = new Map<string, Uint8Array>();
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => files.set(p, b.slice()),
      flock: async () => ({unlock: async () => {}}),
    },
  } as unknown as Storage;
  const store = {get: () => null, set: () => {}} as unknown as Store;
  const calls: Record<string, unknown>[] = [];
  const native = {
    available: true,
    call: () => ({}),
    watch: () => {},
    later: async (request: Record<string, unknown>) => {
      calls.push(request);
      return {
        ok: true,
        error: '',
        source: request.source,
        ticket: request.ticket,
        ready: true,
        playing: false,
        at: 0,
        duration: 22.286,
        underruns: 0,
        buffered: 0,
        peak: 0,
        clipped: 0,
        generation: 1,
      };
    },
  } as NativeModule;
  return {files, storage, store, calls, native};
}
test('listening prepares a live spec and never renders a full mix in the background', async () => {
  const m = memory(),
    p = await answer('project', [], m.store, m.storage);
  const live = await answer('preparePlayback', [p.src, p.revision, '', p.src, '', 1], m.store, m.storage, m.native);
  expect(live.ok).toBe(true);
  expect(m.calls[0].command).toBe('configure');
  await answer('renderMix', [p.src, p.revision, '', false], m.store, m.storage, m.native);
  expect(m.calls).toHaveLength(1);
  await answer('renderMix', [p.src, p.revision, '', true], m.store, m.storage, m.native);
  expect(m.calls[1].op).toBe('render');
});
test('live volume previews respect track mute and solo while history commits only on release', async () => {
  const m = memory(),
    p = await answer('project', [], m.store, m.storage);
  for (const gain of [0.7, 0.6, 0.5])
    expect((await answer('previewGain', [p.src, '1', gain, ''], m.store, m.storage, m.native)).ok).toBe(true);
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(0);
  await answer('setGain', [(await answer('project', [], m.store, m.storage)).src, '1', 0.5], m.store, m.storage);
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(1);
  await answer('previewGain', [p.src, '1', 0.9, 'Eli'], m.store, m.storage, m.native);
  expect(m.calls.at(-1)?.gain).toBe(0);
  await answer('setMuted', [(await answer('project', [], m.store, m.storage)).src, 'Maya', true], m.store, m.storage);
  await answer('previewGain', [p.src, '1', 0.9, ''], m.store, m.storage, m.native);
  expect(m.calls.at(-1)?.gain).toBe(0);
});
test('stale or invalid live controls cannot target a different document or reach the audio graph', async () => {
  const m = memory();
  expect((await answer('previewGain', ['other', '1', 0.5, ''], m.store, m.storage, m.native)).ok).toBe(false);
  expect((await answer('previewGain', ['assets/trial.wav', '1', 5, ''], m.store, m.storage, m.native)).ok).toBe(false);
  expect((await answer('preparePlayback', ['other', 0, '', 'other', '', 1], m.store, m.storage, m.native)).ok).toBe(
    false,
  );
  expect(m.calls).toHaveLength(0);
});

import {buildArrangement, windowBounds, dragTiming} from '../arrangement';
import {buildWorkspace, emptyReview} from '../workspace';
import {workbenchFixture} from '../workbench-fixture';
import {makeProject, editTiming, openDocument, commit, currentProject, stepHistory} from '../model';
test('local arrangement windows bound rendered clips on 10- and 60-minute sessions with short turns and overlaps', () => {
  for (const minutes of [10, 60] as const) {
    const project = workbenchFixture(minutes),
      started = performance.now();
    const score = buildWorkspace(project, emptyReview()),
      window = buildArrangement(project, emptyReview(), project.duration / 2, 10);
    expect(score.clips).toHaveLength(minutes * 10);
    expect(score.scoreRows.length).toBe(minutes * 10 + 2);
    expect(window.clips.length).toBeLessThanOrEqual(4);
    expect(window.lanes).toHaveLength(8);
    expect(window.clips.every(c => c.left >= 0 && c.left + c.width <= 1.00001)).toBe(true);
    const overview = buildArrangement(project, emptyReview(), 0, project.duration);
    expect(overview.clips[0].width).toBeCloseTo(0.08 / project.duration, 9);
    expect(overview.clips.every(c => (c.path.match(/M/g) || []).length <= 160)).toBe(true);
    console.log(
      `WORKSPACE ${minutes}min ${score.clips.length} passages ${window.clips.length} local clips ${(performance.now() - started).toFixed(1)}ms`,
    );
  }
  expect(windowBounds(3600, 4000, 10)).toEqual({start: 3590, end: 3600, span: 10});
});
test('trim and movement preview constraints preserve source bounds and never move the left edge before zero', () => {
  const clip = {start: 0.1, sourceStart: 1, sourceEnd: 3, sourceDuration: 5};
  expect(dragTiming(clip, 'in', -10)).toEqual({start: 0, sourceStart: 0.9, sourceEnd: 3});
  expect(dragTiming(clip, 'out', 10).sourceEnd).toBe(5);
  expect(dragTiming(clip, 'move', -10).start).toBe(0);
  expect(dragTiming(clip, 'in', 10).sourceEnd - dragTiming(clip, 'in', 10).sourceStart).toBeCloseTo(0.05, 6);
  let doc = openDocument(makeProject());
  const original = currentProject(doc).segments[0],
    preview = dragTiming({...original, sourceDuration: 22.286}, 'out', -0.5);
  doc = commit(
    doc,
    editTiming(currentProject(doc), '1', preview.start, preview.sourceStart, preview.sourceEnd),
    'Trim clip end',
  );
  expect(doc.states).toHaveLength(2);
  expect(currentProject(stepHistory(doc, 'undo')).segments[0]).toEqual(original);
});
test('speaker identities keep the same color when clips are reordered', () => {
  const project = workbenchFixture(10),
    a = buildWorkspace(project, emptyReview()),
    b = buildWorkspace({...project, segments: [...project.segments].reverse()}, emptyReview());
  for (const track of a.tracks) expect(b.tracks.find(t => t.speaker === track.speaker)?.tint).toBe(track.tint);
});
