import {test, expect} from 'bun:test';
import {parseScript, planScript} from '../script';
import {episodeProject} from '../episode-project';
import {makeProject, splitClip, duplicateClip, removeClip, appendAsset, type Project} from '../model';
import {buildWorkspace, emptyReview} from '../workspace';
import {capture} from '../review';
import {contextFor, panelFor} from '../takes';
import {lineLabel, lineRuns, scriptLineOf} from '../line-label';

const uuid = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  THEME = uuid(900);
const cast = [
  {name: 'Maya', voiceId: 'v-maya', personality: ''},
  {name: 'Eli', voiceId: 'v-eli', personality: ''},
];
// Blank lines, a continuation line and whole-line cues are not spoken turns.
const SCRIPT = [
  '[MUSIC: Theme | intro | length 2]',
  'Maya: Welcome.',
  '',
  'Eli: Glad to be here.',
  'It is a long way.',
  '[AD BREAK]',
  '',
  'Maya: We are back.',
  'Eli: Bye.',
].join('\n');
const library = [{id: THEME, title: 'Theme'}];
function generated(adopt: Record<number, string> = {}): Project {
  const plan = planScript(SCRIPT, cast, {library});
  expect(plan.issues).toEqual([]);
  return episodeProject({
    id: uuid(1),
    status: 'ready_for_review',
    title: 'Lines',
    show: {id: uuid(2), name: 'Show'},
    pause: 0.5,
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: adopt[i] ?? uuid(10 + i),
      originalJobId: uuid(10 + i),
      project: {duration: 2, peaks: [0.2, 0.3]},
    })),
    cues: plan.cues,
    music: [
      {
        id: THEME,
        src: `app:/data/recordings/${THEME}.wav`,
        duration: 4,
        peaks: [0.1, 0.4],
        credit: {
          id: THEME,
          catalog: 'owner' as const,
          title: 'Theme',
          creator: 'House band',
          source: '',
          license: 'Library blanket',
          licenseVersion: '',
          licenseURL: '',
          attribution: 'Music by the House band',
          retrieved: 1,
          ownerLicense: {licensor: 'Label', name: 'Library blanket', type: 'library' as const, excerpt: 'Podcast use.'},
        },
        audio: {hash: 'a'.repeat(64), bytes: 100, duration: 4, chunks: ['a'.repeat(64)]},
      },
    ],
  });
}
const clips = (project: Project) => buildWorkspace(project, emptyReview()).clips;
const labels = (project: Project) => clips(project).map(c => [c.id, c.speaker, c.line, c.lineLabel]);

test('speech clips carry the line number parseScript and the agents give them; music carries none', () => {
  const project = generated(),
    parsed = parseScript(SCRIPT);
  expect(parsed.lines.map(l => [l.id, l.speaker])).toEqual([
    ['1', 'Maya'],
    ['2', 'Eli'],
    ['3', 'Maya'],
    ['4', 'Eli'],
  ]);
  const rows = clips(project),
    speech = rows.filter(c => c.speaker !== 'Music');
  expect(speech.map(c => [c.line, c.lineLabel])).toEqual(parsed.lines.map(l => [l.id, `L${l.id}`]));
  expect(speech[1].text).toBe('Glad to be here.\nIt is a long way.');
  const music = rows.filter(c => c.speaker === 'Music');
  expect(music.length).toBeGreaterThan(0);
  expect(music.every(c => c.line === '' && c.lineLabel === '')).toBe(true);
  // A take job's audio keeps the line number, and the take context still names the same lineId.
  for (const c of speech) expect(contextFor(project, c.id).lineId).toBe(c.line);
});

test('an adopted retake keeps its line; split pieces and copies show their own clip id', () => {
  const retaken = generated({2: uuid(77)}),
    three = clips(retaken).find(c => c.line === '3')!;
  expect(retaken.segments.find(s => s.id === three.id)?.assetId).toBe(`3@${uuid(77)}`);
  expect(three.lineLabel).toBe('L3');
  expect(three.takeAvailable).toBe(true);
  expect(contextFor(retaken, three.id)).toMatchObject({lineId: '3', currentId: uuid(77)});

  const split = splitClip(retaken, three.id, (three.start + three.end) / 2),
    pieces = clips(split).filter(c => c.line === '3');
  expect(pieces.length).toBe(2);
  expect(pieces[0].lineLabel).toBe('L3');
  expect(pieces[1].id).not.toBe('3');
  expect(pieces[1].lineLabel).toBe(`L3 · clip ${pieces[1].id}`);
  expect(contextFor(split, pieces[1].id).lineId).toBe('3');

  const copied = duplicateClip(generated(), '3'),
    copy = clips(copied)
      .filter(c => c.line === '3')
      .find(c => c.id !== '3')!;
  expect(copy.lineLabel).toBe(`L3 · clip ${copy.id}`);
});

test('the demo, recordings and imported audio have no line numbers', () => {
  const demo = makeProject();
  expect(labels(demo).every(([, , line, label]) => line === '' && label === '')).toBe(true);
  const recording = {...demo, src: 'recording:interview'};
  expect(labels(recording).every(([, , line, label]) => line === '' && label === '')).toBe(true);
  const imported = appendAsset(generated(), {...demo.assets[0], id: 'guest-1'}, 'Guest.wav'),
    guest = clips(imported).find(c => c.assetId === 'guest-1')!;
  expect([guest.line, guest.lineLabel, guest.takeAvailable]).toEqual(['', '', false]);
  expect(scriptLineOf({src: 'assets/trial.wav'}, {id: '1'})).toBe('');
  expect(scriptLineOf({src: 'episode:x'}, {id: `12@${uuid(5)}`})).toBe('12');
  expect(scriptLineOf({src: 'episode:x'}, {id: '12@nope'})).toBe('');
  expect(lineLabel('', '4')).toBe('');
});

// Josh, Dec 9: "I expected it to be like L23 syntax in audio studio": the Review notes list and the Takes panel
// name the line too. Notes refer to lines the same way (L6 is the line whose audio is asset "6").
test('review notes name the script line they are on; notes off a line, music and the demo name none', () => {
  const project = generated(),
    rows = clips(project),
    three = rows.find(c => c.line === '3')!,
    music = rows.find(c => c.speaker === 'Music')!;
  const note = (id: string, at: number) => ({id, ...capture(project, at, at, at, 'fix', false, false), comment: id});
  const review = {
    ...emptyReview(),
    markers: [note('on-3', (three.start + three.end) / 2), note('on-music', music.start + 0.1)],
  };
  const markers = buildWorkspace(project, review).markers;
  expect(markers.find(m => m.id === 'on-3')?.lineLabel).toBe('L3');
  expect(markers.find(m => m.id === 'on-music')?.lineLabel).toBe('');
  // A note with no anchor (an older note at an absolute time) names no line.
  const loose = buildWorkspace(project, {
    ...emptyReview(),
    markers: [{id: 'loose', at: 1, end: 1, kind: 'fix', comment: 'x'}],
  });
  expect(loose.markers[0].lineLabel).toBe('');
  // A note on a split piece still names its line, not the piece's clip id.
  const split = splitClip(project, three.id, (three.start + three.end) / 2),
    piece = clips(split).filter(c => c.line === '3')[1];
  const onPiece = {
    ...emptyReview(),
    markers: [{id: 'piece', ...capture(split, piece.start + 0.05, 0, 0, 'fix', false, false)}],
  };
  expect(buildWorkspace(split, onPiece).markers[0].lineLabel).toBe('L3');
  const demo = makeProject(),
    demoNote = {id: 'd', ...capture(demo, 1, 1, 1, 'fix', false, false)};
  expect(buildWorkspace(demo, {...emptyReview(), markers: [demoNote]}).markers[0].lineLabel).toBe('');
});

test('a note names the lines of the audio it captured, not just the first clip it lands on', () => {
  const project = generated(),
    rows = clips(project),
    music = rows.find(c => c.speaker === 'Music')!,
    three = project.segments.find(s => s.id === '3')!;
  // L3 moved under the music bed, which comes first: the note still names L3 (Sol's review, Dec 9).
  const underBed = {
    ...project,
    segments: [
      ...project.segments.filter(s => s.id !== '3'),
      {...three, start: music.start, end: music.start + (three.end - three.start)},
    ],
  };
  const bedNote = {id: 'bed', ...capture(underBed, music.start + 0.1, 0, 0, 'fix', true, false)};
  expect(bedNote.anchor!.references.map(r => r.speaker)).toEqual(['Music', 'Maya']);
  expect(buildWorkspace(underBed, {...emptyReview(), markers: [bedNote]}).markers[0].lineLabel).toBe('L3');
  // A range over two lines names both.
  const one = rows.find(c => c.line === '1')!,
    two = rows.find(c => c.line === '2')!;
  const range = {id: 'range', ...capture(project, one.start, one.start + 0.1, two.start + 0.1, 'fix', false, true)};
  expect(buildWorkspace(project, {...emptyReview(), markers: [range]}).markers[0].lineLabel).toBe('L1–L2');
  // A range whose lines skip one (line 3 removed) does not name the missing line (Grok's review, Dec 9).
  const gapped = removeClip(project, '3'),
    four = clips(gapped).find(c => c.line === '4')!,
    across = {id: 'across', ...capture(gapped, one.start, one.start + 0.1, four.start + 0.1, 'fix', false, true)};
  expect(buildWorkspace(gapped, {...emptyReview(), markers: [across]}).markers[0].lineLabel).toBe('L1–L2, L4');
  // A note on an earlier take whose clip is gone still names its line.
  const earlier = {id: 'gone', ...capture(project, (three.start + three.end) / 2, 0, 0, 'fix', false, false)},
    removed = buildWorkspace(removeClip(project, '3'), {...emptyReview(), markers: [earlier]}).markers[0];
  expect(removed.previous).toBe(true);
  expect(removed.lineLabel).toBe('L3');
});

test('the takes panel names its script line; the demo names none', () => {
  const project = generated(),
    empty = {nextRequest: 1, entries: {}};
  expect(panelFor(project, '3', 3, empty, '').lineLabel).toBe('L3');
  const line3 = project.segments.find(s => s.id === '3')!,
    split = splitClip(project, '3', (line3.start + line3.end) / 2),
    piece = clips(split).filter(c => c.line === '3')[1];
  expect(panelFor(split, piece.id, 3, empty, '').lineLabel).toBe('L3');
  expect(panelFor(makeProject(), '1', 3, empty, '').lineLabel).toBe('');
});

test('line runs: one line, a run, and runs with gaps', () => {
  expect(lineRuns([])).toBe('');
  expect(lineRuns([6])).toBe('L6');
  expect(lineRuns([6, 7])).toBe('L6–L7');
  expect(lineRuns([4, 1, 2, 2])).toBe('L1–L2, L4');
  expect(lineRuns([2, 5, 6, 7, 9])).toBe('L2, L5–L7, L9');
});
