import {test, expect} from 'bun:test';
import {makeProject, splitClip, duplicateClip, editTiming} from '../model';
import {segmentMix, mixGain, editClipMix} from '../mix-controls';
import {packDocument, unpackDocument} from '../document-codec';
import {openDocument, currentProject} from '../model';
test('splits preserve the original bed envelope even inside fade-in or fade-out', () => {
  const p = makeProject(),
    first = p.segments[0],
    project = {
      ...p,
      segments: [
        {
          ...first,
          start: 0,
          end: 10,
          sourceStart: 0,
          sourceEnd: 10,
          role: 'music' as const,
          mix: {fadeIn: 4, fadeOut: 3},
        },
      ],
      duration: 10,
    };
  for (const cut of [0.5, 3, 5, 8.5]) {
    const split = splitClip(project, first.id, cut),
      original = segmentMix(project.segments[0])!;
    for (let at = 0.01; at < 9.99; at += 0.07) {
      const s = split.segments.find(s => s.start <= at && at < s.end)!;
      expect(mixGain(segmentMix(s)!, at - s.start, [], 0, s.start)).toBeCloseTo(mixGain(original, at, [], 0, 0), 9);
    }
    const copy = duplicateClip(split, split.segments[1].id).segments.at(-1)!;
    expect(segmentMix(copy)).toEqual(segmentMix(split.segments[1]));
    expect(currentProject(unpackDocument(packDocument(openDocument(split)))).segments.map(c => c.mix)).toEqual(
      split.segments.map(c => c.mix),
    );
    const same = editClipMix(split, split.segments[1].id, 'music', {fadeIn: 4, fadeOut: 3});
    expect(same.segments[1].mix?.clock).toEqual(split.segments[1].mix?.clock);
    const extended = editTiming(split, split.segments[1].id, cut, split.segments[1].sourceStart, 11);
    expect(segmentMix(extended.segments[1])!.span).toBeGreaterThanOrEqual(11);
  }
});
