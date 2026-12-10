import {test, expect} from 'bun:test';
import {makeProject, replaceTake, type Asset, type Project} from '../model';
import {performancePlan} from '../audition';

// Teferi 3 line 6, take a76bfeff: the stored asset was written as {duration, id, src, bins}, while the app builds a
// downloaded take as {id, src, duration, bins} (app-audition.ts). The same take must not read as "changed".
function withStoredTake(): {project: Project; stored: Asset; rebuilt: Asset} {
  const project = makeProject(),
    bins = project.assets[0].bins.slice(0, 4),
    stored = {duration: 2, id: '6@a76bfeff', src: 'app:/data/a76bfeff.wav', bins} as Asset,
    rebuilt: Asset = {id: '6@a76bfeff', src: 'app:/data/a76bfeff.wav', duration: 2, bins};
  expect(Object.keys(stored)).toEqual(['duration', 'id', 'src', 'bins']);
  expect(Object.keys(rebuilt)).toEqual(['id', 'src', 'duration', 'bins']);
  return {project: {...project, assets: [...project.assets, stored]}, stored, rebuilt};
}

test('adopting a take whose stored asset has another key order is not an immutable-asset change', () => {
  const {project, rebuilt} = withStoredTake(),
    clip = project.segments[1];
  const adopted = replaceTake(project, clip.id, rebuilt, 0, 2, 'Line six.', true);
  expect(adopted.segments.find(s => s.id === clip.id)?.assetId).toBe('6@a76bfeff');
  // The stored asset is kept as it was; no duplicate is appended.
  expect(adopted.assets.filter(a => a.id === '6@a76bfeff')).toHaveLength(1);
});

test('listening to that take in the episode (A/B) does not raise the refresh banner', () => {
  const {project, rebuilt} = withStoredTake(),
    clip = project.segments[1];
  const plan = performancePlan(project, clip.id, {asset: rebuilt, sourceStart: 0, sourceEnd: 2, text: 'x'}, true, true);
  expect(plan.plan.clips.find(c => c.id === clip.id)?.src).toBe('app:/data/a76bfeff.wav');
});

test('a take asset whose content really changed is still refused', () => {
  const {project, rebuilt} = withStoredTake(),
    clip = project.segments[1],
    message = 'An immutable take asset changed. Refresh before adopting it.';
  for (const changed of [
    {...rebuilt, src: 'app:/data/other.wav'},
    {...rebuilt, duration: 2.5},
    {...rebuilt, bins: rebuilt.bins.slice(1)},
  ])
    expect(() => replaceTake(project, clip.id, changed, 0, 2, 'Line six.', true)).toThrow(message);
});
