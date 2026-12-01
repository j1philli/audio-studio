import {test, expect} from 'bun:test';
import {buildWorkspace as baseline} from '../workspace';
import {buildWorkspace, buildWorkspaceAsync, workspaceView, emptyReview} from '../workspace';
import {workbenchHistory} from '../workbench-fixture';
import {makeProject, commit, currentProject, removeClip, editGain, restore} from '../model';
import {packDocument, unpackDocumentForEditingAsync, prepareEditingSave} from '../document-codec';
import {capture} from '../review';
test('row memo output stays exactly equal through edits and restores', async () => {
  let doc = await unpackDocumentForEditingAsync(packDocument(workbenchHistory(60, 450, 'split', 1500)));
  const review = emptyReview(),
    timings: number[] = [];
  for (let i = 0; i < 10; i++) {
    const p = currentProject(doc),
      at = performance.now(),
      actual = await buildWorkspaceAsync(p, review);
    timings.push(performance.now() - at);
    expect(actual).toEqual(baseline(p, review));
    doc = (
      await prepareEditingSave(
        commit(doc, i % 2 ? editGain(p, '2', i % 4 ? 0.3 : 0.7) : removeClip(p, String(100 + i)), 'Edit'),
      )
    ).document;
  }
  doc = restore(doc, 100);
  expect(await buildWorkspaceAsync(currentProject(doc), review)).toEqual(baseline(currentProject(doc), review));
  console.log('workspace ms', JSON.stringify(timings.map(n => Math.round(n))));
}, 30000);
test('mutable source bins never reuse stale waveform geometry', async () => {
  const p = currentProject(workbenchHistory(10, 0, 'gain', 100));
  const first = await buildWorkspaceAsync(p, emptyReview(), () => true);
  p.assets[0].bins[0].path = 'M0,40v0';
  expect(await buildWorkspaceAsync(p, emptyReview(), () => true)).toEqual(baseline(p, emptyReview()));
  expect(JSON.stringify(first.clips)).not.toBe(
    JSON.stringify((await buildWorkspaceAsync(p, emptyReview(), () => true)).clips),
  );
});
test('cached geometry preserves latest review metadata and invalidates for replacement bins', async () => {
  const doc = await unpackDocumentForEditingAsync(packDocument(workbenchHistory(10, 0, 'gain', 100))),
    p = currentProject(doc);
  await buildWorkspaceAsync(p, emptyReview());
  const review = {
    ...emptyReview(),
    directions: {'2': 'Keep it warm'},
    markers: [{...capture(p, 6, 6, 8, 'fix', false, true, ''), id: 'note-1'}],
  };
  expect(await buildWorkspaceAsync(p, review)).toEqual(baseline(p, review));
  const bins = p.assets[0].bins.map(b => Object.freeze({...b, path: 'M0,39v2'}));
  Object.freeze(bins);
  const changed = {...p, assets: [{...p.assets[0], bins}]};
  expect(await buildWorkspaceAsync(changed, review)).toEqual(baseline(changed, review));
  expect((await buildWorkspaceAsync(changed, review)).clips[0].path).not.toBe(
    (await buildWorkspaceAsync(p, review)).clips[0].path,
  );
});
test('compact score-row references preserve every rendered clip and remove duplicate metadata', async () => {
  const p = currentProject(await unpackDocumentForEditingAsync(packDocument(workbenchHistory(60, 450, 'split', 1500))));
  const full = await buildWorkspaceAsync(p, emptyReview()),
    view = workspaceView(full);
  const rows = view.scoreRows.filter(r => r.kind === 'passage');
  expect(
    rows.map(r => {
      const c = view.clips[r.clipIndex];
      return {...c, path: view.waves[c.waveIndex], waveIndex: 0};
    }),
  ).toEqual(full.clips);
  expect(rows.map(r => r.id)).toEqual(full.clips.map(c => 'p' + c.id));
  const previous = {...full, clips: full.clips.map(c => ({...c, path: ''}))};
  expect(JSON.stringify(view).length).toBeLessThan(JSON.stringify(previous).length * 0.85);
  console.log(
    'workspace payload bytes',
    JSON.stringify({previous: JSON.stringify(previous).length, compact: JSON.stringify(view).length}),
  );
}, 30_000); // ffmpeg/heavy work: allow for a loaded machine

import {buildArrangement, compactArrangement} from '../arrangement';
test('native arrangement lanes share one clip array and preserve every lane position', () => {
  const p = makeProject(),
    full = buildArrangement(p, emptyReview(), 0, p.duration),
    compact = compactArrangement(full);
  for (let i = 0; i < full.lanes.length; i++)
    expect(compact.lanes[i].clipIndices.map(index => compact.clips[index])).toEqual(full.lanes[i].clips);
  expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(full).length);
});
