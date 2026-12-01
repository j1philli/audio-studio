import {test, expect} from 'bun:test';
import {parseScript, planCues, planScript, type ScriptCue} from '../script';
import {episodeProject} from '../episode-project';
import {openDocument, currentProject} from '../model';
import {packDocument, unpackDocument} from '../document-codec';
import {buildWorkspace, workspaceView} from '../workspace';
import {emptyReview} from '../review';

const THEME = '10000000-0000-4000-8000-000000000001',
  BED = '10000000-0000-4000-8000-000000000002',
  STING = '10000000-0000-4000-8000-000000000003',
  library = [
    {id: THEME, title: 'Theme'},
    {id: BED, title: 'Bed'},
    {id: STING, title: 'Sting'},
  ];
const cast = [
  {name: 'Maya', voiceId: 'v-maya', personality: ''},
  {name: 'Eli', voiceId: 'v-eli', personality: ''},
];
const SCRIPT = [
  '[MUSIC: Theme | intro | length 4 | overlap 1]',
  '[MUSIC: Bed | bed start | gain 0.25]',
  'Maya: Welcome.',
  '[CHAPTER: The interview]',
  'Eli: Glad to be here.',
  '[AD BREAK: Mid-roll one]',
  'Maya: We are back.',
  '[MUSIC: Bed | bed stop]',
  '[MUSIC: Sting | sting]',
  'Eli: Bye. [laughs]',
  '[MUSIC: Theme | outro | no duck]',
].join('\n');
const STRUCTURED = {
  script: 'Maya: Welcome.\nEli: Glad to be here.\nMaya: We are back.\nEli: Bye. [laughs]',
  cues: [
    {afterLine: 0, kind: 'music', music: {ref: 'Theme', action: 'intro', length: 4, overlap: 1}},
    {afterLine: 0, kind: 'music', music: {ref: 'Bed', action: 'bed start', gain: 0.25}},
    {afterLine: 1, kind: 'chapter', label: 'The interview'},
    {afterLine: 2, kind: 'ad_break', label: 'Mid-roll one'},
    {afterLine: 3, kind: 'music', music: {ref: 'Bed', action: 'bed_stop'}},
    {afterLine: 3, kind: 'music', music: {ref: 'Sting', action: 'sting'}},
    {afterLine: 4, kind: 'music', music: {ref: 'Theme', action: 'outro', duck: false}},
  ],
};
const strip = (cues: ScriptCue[]) => cues.map(({origin: _, ...c}) => c);

test('whole-line cues become ad breaks, chapters and music cues; they are never spoken or charged', () => {
  const plain = planScript('Maya: Welcome.\nEli: Glad to be here.\nMaya: We are back.\nEli: Bye. [laughs]', cast),
    cued = planScript(SCRIPT, cast, {library});
  expect(cued.issues).toEqual([]);
  expect(cued.lines).toEqual(plain.lines);
  expect(cued.reserved).toBe(plain.reserved);
  expect(cued.lines.at(-1)?.text).toBe('Bye. [laughs]');
  expect(strip(cued.cues)).toEqual([
    {
      kind: 'music',
      afterLine: 0,
      label: '',
      music: {ref: 'Theme', action: 'intro', length: 4, overlap: 1, id: THEME, title: 'Theme'},
    },
    {
      kind: 'music',
      afterLine: 0,
      label: '',
      music: {ref: 'Bed', action: 'bed_start', gain: 0.25, id: BED, title: 'Bed'},
    },
    {kind: 'chapter', afterLine: 1, label: 'The interview'},
    {kind: 'ad_break', afterLine: 2, label: 'Mid-roll one'},
    {kind: 'music', afterLine: 3, label: '', music: {ref: 'Bed', action: 'bed_stop', id: BED, title: 'Bed'}},
    {kind: 'music', afterLine: 3, label: '', music: {ref: 'Sting', action: 'sting', id: STING, title: 'Sting'}},
    {
      kind: 'music',
      afterLine: 4,
      label: '',
      music: {ref: 'Theme', action: 'outro', duck: null, id: THEME, title: 'Theme'},
    },
  ]);
  expect(cued.cues[2].origin).toBe('line 4');
  // Plain [AD BREAK], gain in decibels, duck floors and fades.
  const more = parseScript(
    'Maya: One.\n[AD BREAK]\n[ad break: lowercase]\n[MUSIC: Bed | bed start, gain -6dB, duck 0.1, fade in 2, fade out=4]\nEli: Two.',
  );
  expect(more.issues).toEqual([]);
  expect(more.cues.map(c => [c.kind, c.afterLine, c.label])).toEqual([
    ['ad_break', 1, ''],
    ['ad_break', 1, 'lowercase'],
    ['music', 1, ''],
  ]);
  expect(more.cues[2].music).toEqual({
    ref: 'Bed',
    action: 'bed_start',
    gain: 0.5012,
    duck: {floor: 0.1, attack: 0.3, release: 1.5, hold: 2},
    fadeIn: 2,
    fadeOut: 4,
  });
});

test('delivery tags inside lines and lowercase tag lines stay spoken text', () => {
  const p = parseScript('Maya: Hello [AD BREAK] there.\n[pause]\n[Laughs]\nEli: [CHAPTER: not a cue] Fine.');
  expect(p.issues).toEqual([]);
  expect(p.cues).toEqual([]);
  expect(p.lines.map(l => l.text)).toEqual([
    'Hello [AD BREAK] there.\n[pause]\n[Laughs]',
    '[CHAPTER: not a cue] Fine.',
  ]);
});

test('malformed and unknown cues are reported clearly and do not swallow lines', () => {
  const p = parseScript(
    [
      'Maya: One.',
      '[SFX: door slam]',
      '[MUSIC: Theme]',
      '[MUSIC: Theme | fade away]',
      '[MUSIC: Theme | sting | volume 3]',
      '[MUSIC: Theme | sting | gain 5]',
      '[CHAPTER]',
      'Eli: Two.',
    ].join('\n'),
  );
  expect(p.lines.map(l => l.text)).toEqual(['One.', 'Two.']);
  expect(p.cues).toEqual([]);
  expect(p.issues).toEqual([
    'Line 2: unknown cue [SFX: door slam]. Use [AD BREAK], [AD BREAK: label], [CHAPTER: title], [MUSIC: track | action], [GAP seconds] or [PAUSE seconds].',
    'Line 3: [MUSIC: …] needs a track and an action, for example [MUSIC: Theme | bed start] or [MUSIC: Theme | sting].',
    'Line 4: unknown music action "fade away". Use bed start, bed stop, sting, intro, outro, swell or dip (for example "swell +6dB over 2").',
    'Line 5: music setting "volume 3" is not supported. Use gain, level, duck, no duck, attack, release, hold, fade, fade in, fade out, length, overlap, in, out, crossfade, loop xfade, loop end or music up.',
    'Line 6: music setting "gain 5" needs a level between 0 and 3.98, or decibels up to +12dB.',
    'Line 7: [CHAPTER] needs a title, for example [CHAPTER: The interview].',
  ]);
});

test('structured cues are equivalent to inline cues', () => {
  const inline = planScript(SCRIPT, cast, {library}),
    structured = planScript(STRUCTURED.script, cast, {cues: STRUCTURED.cues, library});
  expect(structured.issues).toEqual([]);
  expect(strip(structured.cues)).toEqual(strip(inline.cues));
  expect(structured.cues[0].origin).toBe('cues[0]');
  const bad = planCues(parseScript('Maya: One.'), {
    cues: [
      {afterLine: 3, kind: 'ad_break'},
      {afterLine: 1, kind: 'music'},
      {afterLine: 1, kind: 'chapter'},
      {afterLine: 0, kind: 'music', music: {ref: 'Theme', action: 'crescendo'}},
      {afterLine: 0, kind: 'chapter', label: 'x', music: {ref: 'Theme', action: 'sting'}},
    ],
  });
  expect(bad.cues).toEqual([]);
  expect(bad.issues[0]).toBe('cues[0]: afterLine 3 is past the last of 1 spoken lines.');
  expect(bad.issues[1]).toContain('cues[1]: a music cue needs music');
  expect(bad.issues[2]).toBe('cues[2]: a chapter needs a label (its title).');
  expect(bad.issues[3]).toContain('cues[3]: music.action');
  expect(bad.issues[4]).toBe('cues[4]: only a music cue carries music.');
});

test('music references resolve by id, catalog id or title, and unresolved, ambiguous or unbalanced cues are issues', () => {
  const lib = [...library, {id: '10000000-0000-4000-8000-000000000009', title: 'theme', catalog: 'cat-1'}];
  const plan = planScript(
    [
      '[MUSIC: Missing Song | sting]',
      '[MUSIC: Theme | sting]',
      `[MUSIC: ${BED} | sting]`,
      '[MUSIC: cat-1 | sting]',
      '[MUSIC: Sting | bed stop]',
      'Maya: One.',
      '[MUSIC: Bed | bed start]',
      '[MUSIC: bed | bed start]',
    ].join('\n'),
    cast,
    {library: lib},
  );
  expect(plan.issues).toEqual([
    'Line 1: music cue names "Missing Song", which is not in the music library. Import it first (import_owner_music for your own licensed track, or find_music_sources then import_music_source), then cite its id or title (list_music_library).',
    `Line 2: music cue names "Theme", which matches 2 music library items. Cite one by id: ${THEME}, 10000000-0000-4000-8000-000000000009.`,
    'Line 5: there is no "Sting" bed playing to stop.',
    'Line 8: the "bed" bed is already playing; stop it before starting it again.',
  ]);
  expect(plan.cues.map(c => c.music?.id)).toEqual([BED, '10000000-0000-4000-8000-000000000009', BED]);
});

const uuid = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const credit = (id: string, title: string) => ({
  id,
  catalog: 'owner' as const,
  title,
  creator: 'House band',
  source: '',
  license: 'Library blanket',
  licenseVersion: '',
  licenseURL: '',
  attribution: 'Music by the House band',
  retrieved: 1,
  ownerLicense: {licensor: 'Label', name: 'Library blanket', type: 'library' as const, excerpt: 'Podcast use.'},
});
const track = (id: string, title: string, duration: number) => ({
  id,
  src: `app:/data/recordings/${id}.wav`,
  duration,
  peaks: [0.1, 0.4, 0.2],
  credit: credit(id, title),
  audio: {hash: 'a'.repeat(64), bytes: 100, duration, chunks: ['a'.repeat(64)]},
});
function manifest(plan: ReturnType<typeof planScript>, durations: number[], extra: Record<string, unknown> = {}) {
  return {
    id: uuid(1),
    status: 'ready_for_review',
    title: 'Cued',
    show: {id: uuid(2), name: 'Show'},
    pause: 0.5,
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: uuid(10 + i),
      originalJobId: uuid(10 + i),
      project: {duration: durations[i], peaks: [0.2, 0.3]},
    })),
    cues: plan.cues,
    music: [track(THEME, 'Theme', 10), track(BED, 'Bed', 6), track(STING, 'Sting', 1.5)],
    ...extra,
  };
}

test('the episode project places markers at their seams and music clips on a ducked music lane', () => {
  const plan = planScript(SCRIPT, cast, {library}),
    project = episodeProject(manifest(plan, [2, 3, 2, 1], {adBreakGap: 2}));
  const spoken = project.segments.filter(s => s.role === undefined);
  expect(spoken.map(s => [s.id, s.start, s.end])).toEqual([
    ['1', 3, 5],
    ['2', 5.5, 8.5],
    ['3', 10.5, 12.5],
    ['4', 14.5, 15.5],
  ]);
  expect(project.markers).toEqual([
    {id: 'chapter-1', kind: 'chapter', at: 5.5, label: 'The interview'},
    {id: 'ad-2', kind: 'ad_break', at: 9.5, label: 'Mid-roll one', gap: 2},
  ]);
  const music = project.segments.filter(s => s.role === 'music');
  expect(music.every(s => s.speaker === 'Music')).toBe(true);
  expect(music.map(s => [s.id, s.assetId, s.start, s.end, s.sourceEnd, s.gain])).toEqual([
    ['5', THEME, 0, 4, 4, 0.8],
    ['6', BED, 3, 9, 6, 0.25],
    ['7', BED, 8.75, 13, 4.25, 0.25],
    ['8', STING, 13, 14.5, 1.5, 0.8],
    ['9', THEME, 15.5, 25.5, 10, 0.8],
  ]);
  expect(music[0].mix).toEqual({fadeIn: 0, fadeOut: 1});
  expect(music[1].mix).toEqual({
    fadeIn: 1,
    fadeOut: 3,
    duck: {floor: 0.25, attack: 0.3, release: 1.5, hold: 2},
    // The loop seam: the second loop starts 0.25 s early and the two pieces splice with equal-power fades.
    splice: {from: 0, to: 6, in: 0, out: 0.25},
    clock: {offset: 0, span: 10},
  });
  expect(music[2].mix?.clock).toEqual({offset: 5.75, span: 10});
  expect(music[2].mix?.splice).toEqual({from: 5.75, to: 10, in: 0.25, out: 0});
  expect(music[4].mix).toEqual({fadeIn: 0, fadeOut: 0});
  expect(project.duration).toBe(25.5);
  expect(project.assets.filter(a => a.credit).map(a => a.id)).toEqual([THEME, BED, STING]);
  expect(project.provenance).toContain('licensed music');
  // Structured cues build the identical project.
  const structured = planScript(STRUCTURED.script, cast, {cues: STRUCTURED.cues, library});
  expect(episodeProject(manifest(structured, [2, 3, 2, 1], {adBreakGap: 2}))).toEqual(project);
  // Markers survive the packed editing archive and reach the timeline and score.
  const reopened = currentProject(unpackDocument(packDocument(openDocument(project))));
  expect(reopened.markers).toEqual(project.markers);
  const view = workspaceView(buildWorkspace(reopened, emptyReview()));
  expect(view.episodeMarkers.map(m => [m.title, m.at])).toEqual([
    ['Chapter · The interview', 5.5],
    ['Ad break · Mid-roll one', 9.5],
  ]);
  expect(view.scoreRows.map(r => r.id).slice(0, 5)).toEqual(['intro', 'p1', 'm-chapter-1', 'p2', 'm-ad-2']);
  expect(view.scoreRows.find(r => r.id === 'p3')?.clipIndex).toBe(2);
  expect(view.scoreRows.find(r => r.id === 'm-ad-2')?.markerIndex).toBe(1);
});

test('ad-break gaps default to the pause, and an episode without cues keeps its original layout bytes', () => {
  const plan = planScript('Maya: One.\n[AD BREAK]\nEli: Two.', cast, {library}),
    project = episodeProject(manifest(plan, [1.1, 2.2]));
  expect(project.markers).toEqual([{id: 'ad-1', kind: 'ad_break', at: 1.35, label: '', gap: 0.5}]);
  expect(project.segments[1].start).toBe(1.6);
  const plain = planScript('Maya: One.\nEli: Two.\nMaya: Three.', cast),
    built = episodeProject({...manifest(plain, [1.1, 2.2, 0.3]), cues: undefined, music: undefined});
  expect('markers' in built).toBe(false);
  let at = 0;
  const legacy = [1.1, 2.2, 0.3].map(d => {
    const start = at;
    at += d + 0.5;
    return start;
  });
  expect(built.segments.map(s => s.start)).toEqual(legacy);
  expect(built.duration).toBe(at - 0.5);
  expect(built.provenance).toBe('Voices by Fish Audio');
  // A music cue without a resolved track cannot be built.
  const unresolved = planScript('[MUSIC: Theme | intro]\nMaya: One.', cast);
  expect(() => episodeProject(manifest(unresolved, [1]))).toThrow('missing from this episode');
});
