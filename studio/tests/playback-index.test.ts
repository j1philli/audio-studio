import {test, expect} from 'bun:test';
import {playbackIndex, indexedPassage} from '../playback-index';
test('transport buckets preserve overlapping, silence and tied passage selection at all boundaries', () => {
  const clips = Array.from({length: 200}, (_, i) => ({
      id: String(i),
      start: ((i * 37) % 180) / 3,
      end: ((i * 37) % 180) / 3 + 0.2 + (i % 17) / 2,
    })),
    duration = 70,
    index = playbackIndex(clips, duration);
  const times = [
    0,
    70,
    ...clips.flatMap(c => [c.start, c.start + 0.00001, c.end, c.end + 0.00001]),
    ...Array.from({length: 700}, (_, i) => i / 10),
  ];
  for (const at of times) {
    const active = clips.find(c => c.start <= at && c.end > at),
      fallback = clips
        .filter(c => c.start <= at)
        .sort((a, b) => a.start - b.start)
        .at(-1);
    expect(indexedPassage(index, at)).toBe((active ?? fallback)?.id ?? '');
  }
  expect(index).toHaveLength(15);
  expect(index.every(b => b.points.length < 100)).toBe(true);
});

test('invalid zero-length entries never stay active after their boundary', () => {
  const index = playbackIndex(
    [
      {id: 'zero', start: 1, end: 1},
      {id: 'valid', start: 3, end: 4},
    ],
    8,
  );
  expect(indexedPassage(index, 2)).toBe('');
  expect(indexedPassage(index, 3.5)).toBe('valid');
  expect(indexedPassage(index, 6)).toBe('valid');
});

test('in a pause between spoken lines the playing passage stays the line just heard, not the music bed', async () => {
  const {workspaceView, buildWorkspace} = await import('../workspace');
  const {makeProject} = await import('../model');
  const {emptyReview} = await import('../review');
  const base = makeProject(),
    line = base.segments[0],
    project = {
      ...base,
      segments: [
        {...line, id: 'a', start: 0, end: 12},
        {...line, id: 'b', start: 12.75, end: 30},
        {...line, id: 'bed', speaker: 'Music', role: 'music' as const, start: 0, end: 40},
      ],
    };
  const spoken = new Set(['a', 'b']),
    view = workspaceView(buildWorkspace(project, emptyReview()), spoken),
    at = (t: number) => indexedPassage(view.playback, t);
  expect([at(5), at(12.3), at(13), at(35)]).toEqual(['a', 'a', 'b', 'b']);
  // Without the spoken lines named, the bed would take over in the pause (the jump this prevents).
  const all = workspaceView(buildWorkspace(project, emptyReview()));
  expect(indexedPassage(all.playback, 12.3)).toBe('bed');
});
