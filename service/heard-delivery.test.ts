import {test, expect} from 'bun:test';
import {feedbackInput} from './production';
import {cloudReview} from '../studio/sync-format';
import {client} from './testing/review-client';
import {makeProject, openDocument, renderSpec} from '../studio/model';
import {capturedMix, heardPlan} from '../studio/review-audio';
import {emptyReview} from '../studio/review';
import {cacheTranscription, transcriptionBinding, transcriptionView} from '../studio/transcription';
import {storedReviews} from './testing/stored-reviews';
test('review delivery retains fades, ducking and the immutable heard clock after a later edit', async () => {
  const c = client(),
    p = {...makeProject(), src: c.source};
  p.segments[1] = {
    ...p.segments[1],
    role: 'music',
    mix: {fadeIn: 2, fadeOut: 2, duck: {floor: 0.2, attack: 0.3, release: 0.8}},
  };
  c.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(openDocument(p))));
  expect((await c.call('captureNote', [p.src, 0, 6, 6, 7, 'fix', false, true, '', ''])).ok).toBe(true);
  const before = await c.call('workspace', [true]);
  const getReview = async () => (await storedReviews(c.storage)).projects[p.src];
  const anchor = (await getReview()).markers[0].anchor;
  expect(anchor?.heard).toEqual(capturedMix(p, 6, 7, ''));
  expect(() => heardPlan.parse(anchor!.heard)).not.toThrow();
  expect(anchor!.heard.clips.some((clip: any) => clip.mix?.duck?.floor === 0.2)).toBe(true);
  expect((await c.call('setGain', [p.src, '2', 0.2])).ok).toBe(true);
  expect((await c.call('prepareReview', [p.src, '2026-11-18T00:00:00Z'])).ok).toBe(true);
  const review = await storedReviews(c.storage);
  const pending = review.projects[p.src].pending;
  expect(() => feedbackInput.parse(pending.payload)).not.toThrow();
  expect(() => cloudReview.parse(review.projects[p.src])).not.toThrow();
  expect(pending.payload.timeline.clips[1].role).toBe('music');
  expect(pending.payload.timeline.clips[1].mix).toEqual(p.segments[1].mix);
  expect(pending.payload.notes[0].anchor.heard).toEqual(anchor!.heard);
  expect(pending.payload.timeline.clips[1].gain).toBe(0.2);
});
test('transcript agreement is pinned to the reviewed source passages and refresh cannot certify newer edits', async () => {
  const c = client(),
    p = {...makeProject(), src: c.source},
    id = crypto.randomUUID(),
    value = {
      id,
      episode: c.source.slice(8),
      provider: 'xai' as const,
      reference: 'hello',
      src: p.assets[0].src,
      hash: 'a'.repeat(64),
      version: 'b'.repeat(64),
      complete: true,
      chunks: [{id: crypto.randomUUID(), index: 0, status: 'completed', offset: 0, seconds: 10}],
      completed: 1,
      pages: 1,
      page: 0,
      text: 'hello',
      alignment: 'none',
      comparison: null,
      comparisonError: '',
      boundaryNote: '',
    };
  await cacheTranscription(c.storage, c.source, value, p);
  const binding = await transcriptionBinding(c.storage, id);
  expect(transcriptionView(value, 0, p, binding).current).toBe(true);
  expect(
    transcriptionView(value, 99, {...p, segments: p.segments.map(s => ({...s, gain: 0.4}))}, binding).current,
  ).toBe(true);
  const changed = {...p, segments: p.segments.map((s, i) => (i ? s : {...s, text: 'new script'}))};
  expect(transcriptionView(value, 0, changed, binding).stale).toBe(true);
  await cacheTranscription(c.storage, c.source, value, changed);
  expect(await transcriptionBinding(c.storage, id)).toBe(binding);
  expect(transcriptionView(value, 99, changed, binding).page).toBe(0);
});
