import {test, expect} from 'bun:test';
import {makeProject} from '../model';
import {buildWorkspace, emptyReview} from '../workspace';
test('speaker lanes preserve real clip timing and measured waveforms', () => {
  const project = makeProject();
  const view = buildWorkspace(project, emptyReview());
  expect(view.tracks.map(t => t.speaker)).toEqual(['Maya', 'Eli']);
  expect(view.clips.map(c => [c.start, c.end])).toEqual(project.segments.map(c => [c.start, c.end]));
  expect(view.clips.every(c => c.path.startsWith('M') && c.peak > 0 && c.peak <= 1)).toBe(true);
  const review = {...emptyReview(), directions: {'2': 'More space before the last sentence'}, muted: ['Eli']};
  const edited = buildWorkspace({...project, muted: ['Eli']}, review);
  expect(edited.clips[1].direction).toBe(review.directions['2']);
  expect(edited.muted).toEqual(['Eli']);
  expect(project.segments[1].gain).toBe(1);
});
