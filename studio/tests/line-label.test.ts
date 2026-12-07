import {test, expect} from 'bun:test';
import {parseScript, planScript} from '../script';
import {episodeProject} from '../episode-project';
import {makeProject, splitClip, duplicateClip, appendAsset, type Project} from '../model';
import {buildWorkspace, emptyReview} from '../workspace';
import {contextFor} from '../takes';
import {lineLabel, scriptLineOf} from '../line-label';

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
