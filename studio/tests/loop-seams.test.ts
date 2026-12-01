/**
 * Round 6 #4: loop seams on new layouts (loopLayout 2) get a longer crossfade, moved back into a line gap;
 * existing episodes (no loopLayout) keep their layout byte for byte. Pure: synthetic manifests only.
 */
import {expect, test} from 'bun:test';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {episodeProject, type MusicCueReport} from '../episode-project';
import {encodeLevels, type TrackEnvelope} from '../music-loops';
import {planScript} from '../script';
import type {Project} from '../model';

const BED = '20000000-0000-4000-8000-000000000001',
  PAD = '20000000-0000-4000-8000-000000000002',
  HIT = '20000000-0000-4000-8000-000000000003',
  cast = [{name: 'Josh', voiceId: 'josh', personality: ''}],
  library = [
    {id: BED, title: 'Last and First Light', duration: 300},
    {id: PAD, title: 'Pad', duration: 40},
    {id: HIT, title: 'Hit', duration: 4},
  ];
const credit = (id: string, title: string) => ({
  id,
  catalog: 'owner' as const,
  title,
  creator: 'Owner',
  source: '',
  license: 'Owned',
  licenseVersion: '',
  licenseURL: '',
  attribution: '',
  retrieved: 1,
  ownerLicense: {licensor: 'Owner', name: 'Owned', type: 'owned' as const, excerpt: 'Podcast use.'},
});
/** An envelope from [seconds, momentary LUFS, true peak dBTP] pieces. */
function envelope(pieces: [number, number, number][]): TrackEnvelope {
  const total = pieces.reduce((s, p) => s + p[0], 0),
    at = (t: number) => {
      let end = 0;
      for (const p of pieces) {
        end += p[0];
        if (t < end) return p;
      }
      return pieces.at(-1)!;
    },
    frames = Math.round(total / 0.1),
    loudness: number[] = [],
    peak: number[] = [];
  for (let k = 0; k < frames; k++) {
    loudness.push(at(Math.max(0, (k + 1) * 0.1 - 0.2))[1]);
    peak.push(at(k * 0.1 + 0.05)[2]);
  }
  return {step: 0.1, loudness: encodeLevels(loudness), peak: encodeLevels(peak)};
}
type Track = {duration: number; integrated: number; envelope?: TrackEnvelope};
/** A generated-episode manifest: line `i` is `durations[i]` seconds, ids `L<first + i>`. */
function manifest(
  script: string,
  durations: number[],
  tracks: Record<string, Track>,
  extra: Record<string, unknown> = {},
  first = 60,
) {
  const lines = durations.map((_, i) => `Josh: Line ${first + i}.`),
    plan = planScript([...script.split('\n').filter(Boolean), ...lines].join('\n'), cast, {library});
  expect(plan.issues).toEqual([]);
  return {
    id: '10000000-0000-4000-8000-000000000001',
    status: 'ready_for_review',
    title: 'Jace 3',
    show: {id: '10000000-0000-4000-8000-000000000002', name: 'MTG Lore'},
    pause: 0.3,
    speechLoudness: -20,
    lines: durations.map((d, i) => ({
      id: `L${first + i}`,
      speaker: 'Josh',
      text: `Line ${first + i}.`,
      jobId: `10000000-0000-4000-8000-0000000${String(1000 + i).padStart(5, '0')}`,
      originalJobId: `10000000-0000-4000-8000-0000000${String(1000 + i).padStart(5, '0')}`,
      project: {duration: d, peaks: [0.2]},
    })),
    cues: plan.cues,
    music: Object.entries(tracks).map(([title, t]) => {
      const id = library.find(l => l.title === title)!.id;
      return {
        id,
        src: `app:/data/recordings/${id}.wav`,
        duration: t.duration,
        peaks: [0.4],
        credit: credit(id, title),
        loudness: {integrated: t.integrated, truePeak: -3},
        ...(t.envelope ? {envelope: t.envelope} : {}),
      };
    }),
    ...extra,
  };
}
/** Inserts a script cue line before the line with index `i` (in a script whose spoken lines come last). */
function layout(m: ReturnType<typeof manifest>) {
  const report: MusicCueReport[] = [];
  return {project: episodeProject(m, undefined, report), report};
}
const voices = (p: Project) => p.segments.filter(s => s.role === undefined || s.role === 'speech');
const music = (p: Project, asset = BED) => p.segments.filter(s => s.role === 'music' && s.assetId === asset);
const under = (p: Project, t: number) => voices(p).find(s => s.start < t && s.end > t)?.id ?? null;

/**
 * The L72/L79 shape: a 275 s region ("out 4:35") of a 300 s bed under 26 long lines (pause 0.3 s, under the
 * 0.4 s a seam needs). Two [PAUSE 1.6]s and a [GAP 3] give the seams somewhere to go.
 */
const LINES = Array.from({length: 26}, (_, i) => (i === 20 ? 6 : 23.7 + ((i * 7) % 5) * 0.9));
function jace(extra: Record<string, unknown> = {}, settings = '', cues: Record<number, string> = {}) {
  const tracks = {'Last and First Light': {duration: 300, integrated: -16}};
  // Cues sit before a spoken line: rebuild the script with each cue at its seam.
  const lines = LINES.map((_, i) => `Josh: Line ${60 + i}.`),
    script = [`[MUSIC: Last and First Light | bed start | out 4:35${settings}]`];
  lines.forEach((line, i) => {
    if (cues[i]) script.push(cues[i]);
    script.push(line);
  });
  const plan = planScript(script.join('\n'), cast, {library});
  expect(plan.issues).toEqual([]);
  return {...manifest('', LINES, tracks, extra), cues: plan.cues};
}
// A 3 s pause before L70 is in the first seam's window (the arithmetic seam is under L70); a [GAP 3] before
// L80 and a later 1.6 s pause before L81 are both in the second's (the arithmetic one is under L81).
const GAPS = {10: '[PAUSE 3]', 20: '[GAP 3]', 21: '[PAUSE 1.6]'};

test('loopLayout 2: a 275 s bed under long lines gets 4 s crossfades with both seams snapped into gaps', () => {
  const legacy = layout(jace({}, '', GAPS)),
    snapped = layout(jace({loopLayout: 2}, '', GAPS));
  // Legacy: 0.25 s splices at the arithmetic seams, both under a line (the v5 L72/L79 jumps).
  const old = legacy.report[0].loop!.joins!;
  expect(old.map(j => [j.crossfade, j.snapped, j.moved])).toEqual([
    [0.25, false, 0],
    [0.25, false, 0],
  ]);
  for (const j of old) expect(j.underLine).not.toBeNull();
  expect(old[0].at).toBeCloseTo(275 - 0.25, 6);
  // New layout: 4 s crossfades, each midpoint moved earlier into a gap of at least 0.4 s.
  const joins = snapped.report[0].loop!.joins!,
    pieces = music(snapped.project);
  expect(joins).toHaveLength(2);
  expect(pieces).toHaveLength(3);
  for (const [i, j] of joins.entries()) {
    expect(j).toMatchObject({from: pieces[i].id, to: pieces[i + 1].id, crossfade: 4, snapped: true, underLine: null});
    expect(j.moved).toBeGreaterThan(0);
    expect(j.moved).toBeLessThanOrEqual(15 + 1e-9);
    expect(under(snapped.project, j.at + j.crossfade / 2)).toBeNull();
    // The pieces overlap by exactly the crossfade, spliced equal-power on the bed's clock.
    expect(pieces[i + 1].start).toBeCloseTo(j.at, 6);
    expect(pieces[i].end).toBeCloseTo(j.at + 4, 6);
    expect(pieces[i].mix?.splice?.out).toBe(4);
    expect(pieces[i + 1].mix?.splice?.in).toBe(4);
  }
  // The second seam prefers the [GAP 3] over the later 1.6 s pause.
  const gap = snapped.project.markers!.find(m => m.kind === 'gap')!,
    mid = joins[1].at + 2;
  expect(mid).toBeGreaterThanOrEqual(gap.at - 1e-9);
  expect(mid).toBeLessThanOrEqual(gap.at + gap.gap! + 1e-9);
  // Each piece still plays from the in point; the clock is continuous (offset = start − bed start).
  for (const p of pieces) {
    expect(p.sourceStart).toBe(0);
    expect(p.mix?.clock?.offset).toBeCloseTo(p.start, 6);
    expect(p.sourceEnd - p.sourceStart).toBeLessThanOrEqual(275 + 1e-9);
  }
  expect(pieces.at(-1)!.end).toBeCloseTo(legacy.project.duration, 6);
});

test('loopLayout 2 with no gap in the window keeps the seam, still with the longer crossfade', () => {
  const {report, project} = layout(jace({loopLayout: 2})),
    joins = report[0].loop!.joins!;
  expect(joins.map(j => [j.crossfade, j.snapped, j.moved])).toEqual([
    [4, false, 0],
    [4, false, 0],
  ]);
  expect(joins[0].at).toBeCloseTo(271, 6);
  expect(joins[1].at).toBeCloseTo(542, 6);
  expect(joins[0].underLine).toBe(under(project, 273));
});

test('an explicit loop xfade wins on new layouts; short loops keep 0.25 s', () => {
  const quarter = layout(jace({loopLayout: 2}, ' | loop xfade 0.25', GAPS)).report[0].loop!.joins!;
  expect(quarter.map(j => j.crossfade)).toEqual([0.25, 0.25]);
  for (const j of quarter) expect(j.snapped).toBe(true);
  // A 12 s loop region (under the 16 s threshold) keeps the 0.25 s default.
  const short = layout(
    manifest(
      '[MUSIC: Pad | bed start | out 0:12]',
      [10, 10, 10],
      {Pad: {duration: 40, integrated: -16}},
      {loopLayout: 2},
    ),
  ).report[0].loop!.joins!;
  expect(short.length).toBeGreaterThan(0);
  for (const j of short) expect(j.crossfade).toBe(0.25);
  // A 30 s region gets min(4, 30/3) = 4; a 18 s region min(4, 6) = 4; 0 butts the loops (no splice, no snap needed).
  const butt = layout(jace({loopLayout: 2}, ' | loop xfade 0', GAPS));
  expect(butt.report[0].loop!.joins!.map(j => j.crossfade)).toEqual([0, 0]);
  expect(music(butt.project)[0].mix?.splice).toBeUndefined();
});

test('music-ups map through the real piece offsets when snapped pieces differ in length', () => {
  // A 60 s region: 20 s at −14 LUFS, then 40 s at −30. The first seam moves 7.4 s back into the 1.5 s pause after
  // L61 (its middle 0.2 s inside), so the [GAP 6] after L62 hears 20.7–26.7 s of the second piece (quiet); the
  // legacy pieces, 59.75 s apart, put 9.55–15.55 s (loud) there.
  const env = envelope([
      [20, -14, -2],
      [40, -30, -20],
      [240, -14, -2],
    ]),
    tracks = {'Last and First Light': {duration: 300, integrated: -14, envelope: env}},
    lines = [20, 29, 18.2, 20, 20, 20],
    build = (loopLayout?: number) => {
      const spoken = lines.map((_, i) => `Josh: Line ${60 + i}.`),
        text = [
          '[MUSIC: Last and First Light | bed start | out 1:00 | loop end file | level auto | fade 0]',
          spoken[0],
          spoken[1],
          '[PAUSE 1.5]',
          spoken[2],
          '[GAP 6]',
          ...spoken.slice(3),
        ];
      const plan = planScript(text.join('\n'), cast, {library});
      expect(plan.issues).toEqual([]);
      return layout({
        ...manifest('', lines, tracks, {
          musicLevel: {belowSpeechLU: 18, musicUpLU: -2},
          ...(loopLayout ? {loopLayout} : {}),
        }),
        cues: plan.cues,
      });
    };
  const v2 = build(2),
    pieces = music(v2.project),
    [up] = v2.report[0].musicUps,
    gap = v2.project.markers!.find(m => m.kind === 'gap')!;
  expect(gap.at).toBeCloseTo(69.3, 6);
  expect(v2.report[0].loop!.joins!.map(j => [j.snapped, j.moved])).toEqual([
    [true, 7.4],
    [false, 0],
  ]);
  // Three pieces of different lengths: 52.6, 60 and the rest.
  expect(pieces.map(p => Math.round((p.end - p.start) * 1000) / 1000)).toEqual([52.6, 60, 31.3]);
  // The piece playing the gap, and where in its source, come from the placed pieces themselves.
  const playing = pieces.filter(p => p.start <= gap.at + 1e-9 && p.end > gap.at).at(-1)!;
  expect(playing.sourceStart + gap.at - playing.start).toBeCloseTo(20.7, 6);
  expect(up).toMatchObject({heardLoudness: -30, status: 'applied'});
  // The legacy layout keeps arithmetic pieces, so the same gap hears the loud stretch.
  const v1 = build(),
    old = music(v1.project);
  expect(old.slice(0, -1).map(p => p.end - p.start)).toEqual([60, 60]);
  expect(old[1].start).toBeCloseTo(59.75, 6);
  expect(v1.report[0].musicUps[0].heardLoudness).toBe(-14);
});

/**
 * The legacy golden: a layout with no loopLayout (every existing episode) is byte-identical to the layout before
 * round 6. Regenerate only from the pre-round-6 code: UPDATE_LOOP_GOLDEN=1.
 */
test('loopLayout absent or 1 keeps the existing layout byte for byte (golden)', () => {
  const tail = envelope([
      [30, -16, -3],
      [10, -60, -45],
    ]),
    bed = envelope([
      [100, -18, -6],
      [100, -24, -9],
      [100, -14, -3],
    ]),
    tracks = {
      'Last and First Light': {duration: 300, integrated: -16, envelope: bed},
      Pad: {duration: 40, integrated: -18, envelope: tail},
      Hit: {duration: 4, integrated: -12},
    };
  // The line lengths the golden was recorded with (before L80 was shortened for the seam tests).
  const lines = Array.from({length: 26}, (_, i) => 23.7 + ((i * 7) % 5) * 0.9),
    spoken = lines.map((_, i) => `Josh: Line ${60 + i}.`),
    text = [
      '[MUSIC: Last and First Light | bed start | out 4:35 | level auto]',
      ...spoken.slice(0, 5),
      '[GAP 6]',
      ...spoken.slice(5, 9),
      '[MUSIC: Last and First Light | swell +4dB over 2 | hold line | back over 2]',
      ...spoken.slice(9, 12),
      '[PAUSE 1.6]',
      ...spoken.slice(12, 13),
      '[GAP 4]',
      ...spoken.slice(13, 14),
      '[AD BREAK]',
      ...spoken.slice(14, 16),
      '[MUSIC: Last and First Light | bed stop]',
      '[MUSIC: Pad | bed start | crossfade 3 | loop xfade 0.5]',
      ...spoken.slice(16, 20),
      '[MUSIC: Hit | sting]',
      ...spoken.slice(20),
    ];
  const plan = planScript(text.join('\n'), cast, {library});
  expect(plan.issues).toEqual([]);
  const base = {...manifest('', lines, tracks, {musicLevel: {belowSpeechLU: 18, musicUpLU: -2}}), cues: plan.cues};
  const golden = join(import.meta.dir, 'fixtures', 'loop-layout-legacy.json');
  const render = (m: unknown) => {
    const report: MusicCueReport[] = [];
    const project = episodeProject(m, undefined, report);
    // The joins report is new in round 6; the layout and the rest of the report are what must not move.
    return JSON.stringify({
      project,
      report: report.map(r => (r ? {...r, loop: r.loop ? {...r.loop, joins: undefined} : r.loop} : r)),
    });
  };
  const now = render(base);
  if (process.env.UPDATE_LOOP_GOLDEN === '1') writeFileSync(golden, now + '\n');
  expect(now + '\n').toBe(readFileSync(golden, 'utf8'));
  expect(render({...base, loopLayout: 1})).toBe(now);
  // And a new layout does change it (the golden covers the code path that matters).
  expect(render({...base, loopLayout: 2})).not.toBe(now);
});
