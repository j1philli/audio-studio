/** Round 3 item 3: music-to-voice level matching, the pure rules (studio/music-levels.ts, cue syntax, layout). */
import {expect, test} from 'bun:test';
import {levelGain, speechAverage, wantedLevel} from '../music-levels';
import {MAX_GAIN} from '../mix-controls';
import {cueLevel, CUE_MUSIC_DEFAULTS, episodeProject} from '../episode-project';
import {CUE_DUCK, planScript} from '../script';

test('the speech average is the duration-weighted power mean; unmeasured lines make it unknown', () => {
  expect(speechAverage([{duration: 2, integrated: -20}])).toBe(-20);
  // Equal durations at −20 and −30 LUFS: 10·log10((0.01 + 0.001)/2) = −22.6.
  expect(
    speechAverage([
      {duration: 1, integrated: -20},
      {duration: 1, integrated: -30},
    ]),
  ).toBe(-22.6);
  // A silent line (null) is left out; an unmeasured one (undefined) makes the average unknown.
  expect(
    speechAverage([
      {duration: 3, integrated: -18},
      {duration: 1, integrated: null},
    ]),
  ).toBe(-18);
  expect(
    speechAverage([
      {duration: 3, integrated: -18},
      {duration: 1, integrated: undefined},
    ]),
  ).toBeNull();
  expect(speechAverage([])).toBeNull();
});

test('a level puts the music that many LU from the speech average under speech, clamped to +12 dB', () => {
  // Speech −16, track −10, 18 LU under, no duck: −34 − (−10) = −24 dB.
  expect(levelGain({speech: -16, track: -10, relativeLU: -18})).toEqual({
    gain: 0.0631,
    gainDb: -24,
    relativeLU: -18,
    target: -34,
    clamped: false,
  });
  // A ducking bed's floor counts toward the level under speech: a 0.25 floor (−12.04 dB) raises the gain.
  expect(levelGain({speech: -16, track: -10, relativeLU: -18, duckFloor: 0.25}).gainDb).toBe(-11.96);
  // Too quiet a track for the level: held at +12 dB and flagged. Far too loud: muted and flagged.
  expect(levelGain({speech: -16, track: -50, relativeLU: -6})).toMatchObject({gainDb: 12, clamped: true});
  expect(levelGain({speech: -40, track: -5, relativeLU: -40})).toMatchObject({gain: 0, gainDb: null, clamped: true});
  // auto takes the default (18) or the show/episode musicLevel; a plain bed is auto only under a musicLevel.
  expect(wantedLevel({level: 'auto'}, true, null)).toBe(-18);
  expect(wantedLevel({level: 'auto'}, false, {belowSpeechLU: 22})).toBe(-22);
  expect(wantedLevel({level: -9}, false, null)).toBe(-9);
  expect(wantedLevel({}, true, null)).toBeUndefined();
  expect(wantedLevel({}, true, {belowSpeechLU: 20})).toBe(-20);
  expect(wantedLevel({gain: 0.5}, true, {belowSpeechLU: 20})).toBeUndefined();
  expect(wantedLevel({}, false, {belowSpeechLU: 20})).toBeUndefined();
  // Unmeasured: the cue keeps its default gain and says so.
  expect(cueLevel({level: 'auto'}, true, {speech: null, track: -10, defaults: null, duck: CUE_DUCK})).toMatchObject({
    status: 'unmeasured',
    gain: CUE_MUSIC_DEFAULTS.bedGain,
    relativeLU: -18,
    target: null,
  });
});

const library = [
  {id: '20000000-0000-4000-8000-000000000001', title: 'Bed', duration: 30},
  {id: '20000000-0000-4000-8000-000000000002', title: 'Hit', duration: 4},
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
const cast = [{name: 'Maya', voiceId: 'maya', personality: ''}];

test('level cue settings: inline and structured, and their issues', () => {
  const inline = planScript(
      '[MUSIC: Bed | bed start | level auto]\nMaya: One.\n[MUSIC: Hit | sting | level -6LU]\n[MUSIC: Hit | sting | level -9.5 lu]',
      cast,
      {library},
    ),
    structured = planScript('Maya: One.', cast, {
      library,
      cues: [
        {afterLine: 0, kind: 'music', music: {ref: 'Bed', action: 'bed_start', level: 'auto'}},
        {afterLine: 1, kind: 'music', music: {ref: 'Hit', action: 'sting', level: -6}},
        {afterLine: 1, kind: 'music', music: {ref: 'Hit', action: 'sting', level: -9.5}},
      ],
    });
  expect(inline.issues).toEqual([]);
  expect(inline.cues.map(c => c.music?.level)).toEqual(['auto', -6, -9.5]);
  expect(structured.cues.map(c => c.music)).toEqual(inline.cues.map(c => c.music));
  const bad = planScript(
    '[MUSIC: Bed | bed start | level auto | gain 0.4]\nMaya: One.\n[MUSIC: Hit | sting | level loud]\n[MUSIC: Bed | swell +3dB over 1 | level auto]',
    cast,
    {library},
  );
  expect(bad.issues).toEqual([
    'Line 1: set gain or level, not both: level computes the gain from measured loudness.',
    'Line 3: music setting "level loud" is not supported. Use gain, level, duck, no duck, attack, release, hold, fade, fade in, fade out, length, overlap, in, out, crossfade, loop xfade, loop end or music up.',
    'Line 4: music setting "level auto" is not supported on a swell. Use hold (seconds, line, N lines or cue) or back over.',
  ]);
});

test('the episode layout applies measured levels; unmeasured episodes keep the default gains', () => {
  const plan = planScript(
      '[MUSIC: Bed | bed start]\nMaya: One.\n[MUSIC: Hit | sting | level -6LU]\nMaya: Two.\n[MUSIC: Bed | bed stop]',
      cast,
      {library},
    ),
    manifest = (extra: Record<string, unknown>) => ({
      id: '10000000-0000-4000-8000-000000000001',
      status: 'ready_for_review',
      title: 'Levels',
      show: {id: '10000000-0000-4000-8000-000000000002', name: 'Show'},
      pause: 0.5,
      lines: plan.lines.map((l, i) => ({
        ...l,
        jobId: `10000000-0000-4000-8000-00000000010${i}`,
        originalJobId: `10000000-0000-4000-8000-00000000010${i}`,
        project: {duration: 2, peaks: [0.2]},
      })),
      cues: plan.cues,
      music: library.map((m, i) => ({
        id: m.id,
        src: `app:/data/recordings/${m.id}.wav`,
        duration: m.duration,
        peaks: [0.4],
        credit: credit(m.id, m.title),
        loudness: {integrated: [-12, -8][i]},
      })),
      ...extra,
    }),
    gains = (extra: Record<string, unknown>) =>
      episodeProject(manifest(extra))
        .segments.filter(s => s.role === 'music')
        .map(s => [s.text, s.gain]);
  expect(plan.issues).toEqual([]);
  // No speech measurement: the bed keeps 0.3, the sting asked for a level but keeps the one-shot 0.8.
  expect(gains({})).toEqual([
    ['Bed', 0.3],
    ['Hit', 0.8],
  ]);
  // Speech −20 LUFS: the sting sits 6 LU under it (−26 − (−8) = −18 dB). The plain bed stays fixed …
  expect(gains({speechLoudness: -20})).toEqual([
    ['Bed', 0.3],
    ['Hit', 0.1259],
  ]);
  // … until the episode (or show) sets musicLevel: then it sits 20 LU under speech as heard under its 0.25 duck:
  // −40 − (−12) + 12.04 = −15.96 dB.
  expect(gains({speechLoudness: -20, musicLevel: {belowSpeechLU: 20}})).toEqual([
    ['Bed', 0.1592],
    ['Hit', 0.1259],
  ]);
  expect(gains({speechLoudness: -20, show: {...manifest({}).show, musicLevel: {belowSpeechLU: 20}}})[0]).toEqual([
    'Bed',
    0.1592,
  ]);
});

test('a level held at +12 dB never rounds above the gain a saved edit accepts (Jace 3 opening cue)', () => {
  // A quiet track 20 LU under where it should sit: the wanted gain is far above +12 dB.
  const level = levelGain({speech: -16, track: -50, relativeLU: -18});
  expect(level.clamped).toBe(true);
  expect(level.gainDb).toBe(12);
  expect(level.gain).toBeLessThanOrEqual(MAX_GAIN);
  expect(level.gain).toBeCloseTo(MAX_GAIN, 4);
});
