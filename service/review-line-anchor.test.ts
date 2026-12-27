import {test, expect} from 'bun:test';
import type {Project, Segment} from '../studio/model';
import {scriptLineOf, reviewLineSpan} from '../studio/line-label';
import {duplicateClip, splitClip} from '../studio/model';
import {projection} from '../studio/review';
import {cloudMarker} from '../studio/sync-format';
import {Invalid} from './errors';
import {feedbackInput} from './production';
import {reviewLineAnchor} from './review-line-anchor';

const uuid = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  BED = uuid(99);
const speech = (id: string, start: number, end: number, extra: Partial<Segment> = {}): Segment => ({
  id,
  speaker: Number(id) % 2 ? 'Maya' : 'Jace',
  text: `Line ${id}.`,
  start,
  end,
  gain: 1,
  assetId: id,
  sourceStart: 0,
  sourceEnd: end - start,
  ...extra,
});
/** Lines 1 to 4 at 1–3, 3–5, 6–8 and 9–11, over a music bed whose clip id (5) looks like a line. */
function episode(segments?: Segment[]): Project {
  const lines = segments ?? [speech('1', 1, 3), speech('2', 3, 5), speech('3', 6, 8), speech('4', 9, 11)];
  return {
    showId: 'show',
    title: 'Test',
    episode: 'Test',
    provenance: '',
    duration: 12,
    src: 'episode:' + uuid(0),
    revision: 7,
    bins: [],
    muted: [],
    assets: [...new Set([...lines.map(s => s.assetId), BED])].map((id, i) => ({
      id,
      src: `app:/data/${id === BED ? BED : uuid(i + 1)}.wav`,
      duration: 20,
      bins: [],
    })),
    segments: [
      ...lines,
      speech('5', 0, 12, {
        speaker: 'Music',
        text: 'Bed',
        assetId: BED,
        role: 'music',
        gain: 0.3,
        mix: {fadeIn: 1, fadeOut: 1, duck: {floor: 0.3, attack: 0.2, release: 0.5}},
      }),
    ],
  };
}
/** The script lines an anchor's audio speaks, by asset as the app reads them. */
const heardLines = ({anchor}: ReturnType<typeof reviewLineAnchor>) => [
  ...new Set(anchor.references.map(r => scriptLineOf(episode(), {id: r.assetId})).filter(Boolean)),
];
const refused = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(Invalid);
    return error as Invalid;
  }
  throw new Error('Expected a refusal.');
};
/** Both strict formats take the note as it is, also after JSON. */
function accepted(result: ReturnType<typeof reviewLineAnchor>) {
  const note = JSON.parse(JSON.stringify({id: 'n', kind: 'fix', comment: 'x', version: 1, deleted: false, ...result}));
  expect(cloudMarker.parse(note)).toEqual(note);
  expect(feedbackInput.parse({notes: [note], revision: 7}).notes[0]).toEqual(note);
}

test('one line: its whole span, with the bed under it, as a paused mark', () => {
  const project = episode(),
    before = structuredClone(project),
    result = reviewLineAnchor(project, ['2'], {});
  expect([result.at, result.end]).toEqual([3, 5]);
  expect(result.anchor.revision).toBe(7);
  expect(result.anchor.references).toEqual([
    {
      clipId: '2',
      assetId: '2',
      src: `app:/data/${uuid(2)}.wav`,
      sourceStart: 0,
      sourceEnd: 2,
      speaker: 'Jace',
      text: 'Line 2.',
      jobId: uuid(2),
    },
    expect.objectContaining({clipId: '5', assetId: BED, sourceStart: 3, sourceEnd: 5, speaker: 'Music'}),
  ]);
  expect(result.anchor.listening).toMatchObject({playing: false, solo: '', muted: []});
  expect(result.anchor.heard?.clips.map(c => c.id)).toContain('5');
  expect(heardLines(result)).toEqual(['2']);
  expect(projection(project, {id: 'n', kind: 'fix', comment: '', ...result})).toMatchObject({
    at: 3,
    end: 5,
    previous: false,
  });
  expect(project).toEqual(before);
  accepted(result);
});

test('several lines: the union, whatever their order, with what lies between', () => {
  const result = reviewLineAnchor(episode(), ['3', '1', '3'], {});
  expect([result.at, result.end]).toEqual([1, 8]);
  expect(heardLines(result)).toEqual(['1', '2', '3']);
  accepted(result);
});

test('a retaken, split and moved line is found by its asset', () => {
  let project = episode([
    speech('1', 1, 3),
    speech('2', 3, 5, {assetId: `2@${uuid(50)}`, sourceStart: 1, sourceEnd: 3}),
    speech('3', 6, 8),
  ]);
  project = splitClip(project, '2', 4);
  const piece = project.segments.find(c => c.assetId.startsWith('2@') && c.id !== '2')!;
  project = {
    ...project,
    segments: project.segments.map(c => (c.id === piece.id ? {...c, start: 9, end: 10} : c)),
  };
  const result = reviewLineAnchor(project, ['2'], {});
  expect([result.at, result.end]).toEqual([3, 10]);
  expect(result.anchor.references.filter(r => r.assetId.startsWith('2@')).map(r => r.clipId)).toEqual(['2', piece.id]);
  accepted(result);
  // A range on one piece reaches the line.
  expect(heardLines(reviewLineAnchor(project, ['2'], {at: 9.2, end: 9.8}))).toEqual(['2']);
});

test('a clip that only has a line’s number is not the line', () => {
  expect(refused(() => reviewLineAnchor(episode(), ['5'], {}))).toMatchObject({
    code: 'line_not_in_timeline',
    details: {lineIds: ['5']},
  });
  // A line's clip id now holding another line's audio follows the audio.
  const project = episode([speech('1', 1, 3, {assetId: '2'}), speech('2', 3, 5, {assetId: '1'})]);
  expect(reviewLineAnchor(project, ['1'], {}).at).toBe(3);
});

test('every line must be there', () => {
  expect(refused(() => reviewLineAnchor(episode(), ['1', '8', '9'], {})).details).toEqual({lineIds: ['8', '9']});
  expect(refused(() => reviewLineAnchor(episode(), [''], {})).code).toBe('line_not_in_timeline');
  expect(refused(() => reviewLineAnchor(episode(), [], {})).code).toBe('no_lines');
  expect(refused(() => reviewLineAnchor({...episode(), src: 'assets/trial.wav'}, ['1'], {})).code).toBe(
    'line_not_in_timeline',
  );
});

test('a range inside or around the lines is kept; past the end it stops there', () => {
  const inside = reviewLineAnchor(episode(), ['2'], {at: 3.5, end: 4.25});
  expect([inside.at, inside.end]).toEqual([3.5, 4.25]);
  expect(inside.anchor.references[0]).toMatchObject({clipId: '2', sourceStart: 0.5, sourceEnd: 1.25});
  accepted(inside);
  const around = reviewLineAnchor(episode(), ['1', '2'], {at: 0, end: 5.5});
  expect([around.at, around.end]).toEqual([0, 5.5]);
  accepted(around);
  const past = reviewLineAnchor(episode(), ['4'], {at: 10, end: 30});
  expect([past.at, past.end]).toEqual([10, 12]);
  accepted(past);
});

test('a range must reach every line, by more than touching it', () => {
  const error = refused(() => reviewLineAnchor(episode(), ['1', '3'], {at: 2, end: 6}));
  expect(error).toMatchObject({
    code: 'range_misses_line',
    details: {lines: [{lineId: '3', clips: [{start: 6, end: 8}]}]},
  });
  expect(refused(() => reviewLineAnchor(episode(), ['1'], {at: 40, end: 50})).code).toBe('range_misses_line');
});

test('a point, even a stale one, means the whole lines', () => {
  for (const times of [{at: 3.5}, {at: 3.5, end: 3.5}, {at: 0, end: 0}, {at: 500, end: 500}])
    expect(reviewLineAnchor(episode(), ['2'], times)).toMatchObject({at: 3, end: 5});
});

test('bad times are refused', () => {
  for (const times of [{end: 4}, {at: 4, end: 3}, {at: -1, end: 4}, {at: NaN}, {at: 3, end: Infinity}])
    expect(refused(() => reviewLineAnchor(episode(), ['2'], times)).code).toBe('invalid_range');
});

test('rounding neither names a neighbour line nor passes a clip’s source', () => {
  const project = episode([
      speech('1', 1, 3 + 1e-9),
      speech('2', 3, 5 + 1e-9, {sourceEnd: 2 - 2 / 44100}),
      speech('3', 5, 7),
    ]),
    result = reviewLineAnchor(project, ['2'], {});
  expect(heardLines(result)).toEqual(['2']);
  expect(result.anchor.references[0].sourceEnd).toBe(2 - 2 / 44100);
  expect(result.anchor.listening!.gains.map(g => g.clipId)).toEqual(['2', '5']);
  accepted(result);
});

test('muted voices stay referenced at gain 0', () => {
  const result = reviewLineAnchor({...episode(), muted: ['Jace']}, ['2'], {});
  expect(heardLines(result)).toEqual(['2']);
  expect(result.anchor.listening).toMatchObject({muted: ['Jace']});
  expect(result.anchor.listening!.gains[0]).toEqual({clipId: '2', gain: 0});
  accepted(result);
});

test('audio the sync formats refuse makes no note', () => {
  const project = episode();
  project.assets[1] = {...project.assets[1], src: 'https://example.com/a.wav'};
  expect(refused(() => reviewLineAnchor(project, ['2'], {})).code).toBe('invalid_anchor');
  const long = 'x'.repeat(129);
  expect(refused(() => reviewLineAnchor(episode([speech(long, 1, 3, {assetId: '1'})]), ['1'], {})).code).toBe(
    'invalid_anchor',
  );
});

test('a duplicated teaser is a separate occurrence, never a range to the later reading', () => {
  const p = duplicateClip(episode(), '1'),
    copy = p.segments.find(c => c.speaker.endsWith(' copy'))!;
  copy.start = 9;
  copy.end = 11;
  const original = reviewLineAnchor(p, ['1'], {});
  expect(original).toMatchObject({at: 1, end: 3});
  expect(reviewLineSpan(p, [1], original, [])).toMatchObject({start: 1, end: 3});
  const teaser = reviewLineAnchor(p, ['1'], {at: 9, end: 11});
  expect(reviewLineSpan(p, [1], teaser, [])).toMatchObject({start: 9, end: 11, clipId: copy.id});
});

test('each targeted line needs its own most recent linked take', () => {
  const project = episode([
      speech('1', 1, 3, {assetId: '1@' + uuid(10)}),
      speech('2', 6, 8, {assetId: '2@' + uuid(11)}),
    ]),
    links = [
      {line: 1, takeId: uuid(10)},
      {line: 2, takeId: uuid(12)},
    ];
  expect(reviewLineSpan(project, [1, 2], {at: 1}, links)).toMatchObject({start: 1, end: 8, takeMissing: true});
  links.push({line: 2, takeId: uuid(11)});
  expect(reviewLineSpan(project, [1, 2], {at: 1}, links)).toMatchObject({start: 1, end: 8, takeMissing: false});
  expect(reviewLineSpan(project, [1, 2, 3], {at: 1}, links)).toBeNull();
});
