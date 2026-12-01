import {test, expect} from 'bun:test';
import {buildWorkspace, buildWorkspaceAsync, emptyReview} from '../workspace';
import {makeProject, editGain} from '../model';
import {capture} from '../review';
test('review typing reuses waveform geometry and still updates all review metadata', async () => {
  const p = makeProject();
  let reads = 0;
  const bin = p.assets[0].bins[0],
    path = bin.path;
  Object.defineProperty(bin, 'path', {
    get() {
      reads++;
      return path;
    },
    enumerable: true,
  });
  const blank = emptyReview();
  await buildWorkspaceAsync(p, blank);
  const initial = reads;
  const marker = {...capture(p, 1, 1, 2, 'fix', false, true, ''), id: '1'},
    review = {...blank, markers: [marker], directions: {'1': 'Warm'}};
  const changed = await buildWorkspaceAsync(p, review);
  expect(reads).toBe(initial);
  expect(changed.clips[0].direction).toBe('Warm');
  expect(changed.clips[0].noteCount).toBe(1);
  expect(changed).toEqual(buildWorkspace(p, review));
  const next = editGain(p, '1', 0.5);
  expect((await buildWorkspaceAsync(next, review)).clips[0].gain).toBe(0.5);
  expect(reads).toBeGreaterThan(initial);
});
