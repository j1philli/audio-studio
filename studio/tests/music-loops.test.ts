/**
 * Round 4 lane B: loop ends before silent tails and snapped seams, music-up levels in un-ducked gaps, level-auto
 * exclusion and the peak check, and swell/dip holds until the next line or cue. Pure: synthetic envelopes only.
 */
import {expect, test} from 'bun:test';
import {
  audibleEnd,
  decodeLevels,
  encodeLevels,
  loopRegion,
  snapSeam,
  spansLoudness,
  spansPeak,
  type TrackEnvelope,
} from '../music-loops';
import {musicUpLevel, wantedLevel} from '../music-levels';
import {episodeProject, type MusicCueReport} from '../episode-project';
import {planScript, type ScriptCue} from '../script';

/** An envelope from [seconds, momentary LUFS, true peak dBTP] pieces (each block takes its middle's level). */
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

test('envelopes round-trip at 0.1 dB; gated loudness and peaks of source spans', () => {
  expect(decodeLevels(encodeLevels([-23.04, -120.7, -Infinity, 3.2, 25]))).toEqual([-23, -120.7, -Infinity, 3.2, 20]);
  const env = envelope([
    [10, -20, -8],
    [10, -30, -14],
  ]);
  // Inside one level: that level. Across both: the gated power mean (the −30 half is within the −10 LU gate).
  expect(spansLoudness(env, [[1, 9]])).toBe(-20);
  expect(spansLoudness(env, [[11, 19]])).toBe(-30);
  expect(spansLoudness(env, [[0, 20]])).toBeCloseTo(-22.6, 1);
  // Two spans pool their blocks; a span shorter than one 0.4 s block has none.
  expect(
    spansLoudness(env, [
      [1, 3],
      [12, 14],
    ]),
  ).toBeCloseTo(-22.6, 1);
  expect(spansLoudness(env, [[1, 1.3]])).toBeNull();
  expect(spansPeak(env, [[12, 18]])).toEqual({peak: -14, at: 12});
  expect(spansPeak(env, [[5, 15]])).toEqual({peak: -8, at: 5});
  expect(spansLoudness(null, [[0, 1]])).toBeNull();
});

test('a bed without an out point loops before the trailing near-silence, at a snapped seam', () => {
  // 60 s of music at −16 LUFS, a quiet breath at 58.5–58.8, then 25 s of near-silent decay (−60 LUFS).
  const env = envelope([
      [58.5, -16, -3],
      [0.3, -40, -25],
      [1.2, -16, -3],
      [25, -60, -45],
    ]),
    track = {duration: 85, loudness: {integrated: -16, truePeak: -3}, envelope: env};
  expect(audibleEnd(track)).toBeCloseTo(59.9, 1);
  const auto = loopRegion({}, track);
  expect(auto).toMatchObject({endSource: 'audible', mode: 'auto', inPoint: 0});
  expect(auto.trailingQuiet).toBeCloseTo(25, 0);
  // Snapped into the quietest point of the half second before the audible end (never later, into the tail).
  expect(auto.end).toBeLessThanOrEqual(auto.requested);
  expect(auto.end).toBeGreaterThanOrEqual(auto.requested - 0.5);
  // An explicit out point snaps to the quiet breath within ±0.5 s (58.5–58.8 s).
  const out = loopRegion({outPoint: 59}, track);
  expect(out).toMatchObject({endSource: 'out', requested: 59});
  expect(out.end).toBeGreaterThanOrEqual(58.5);
  expect(out.end).toBeLessThanOrEqual(58.8);
  expect(out.snapped).toBeCloseTo(out.end - 59, 6);
  expect(snapSeam(env, 59, 0, 85)).toBe(out.end);
  // Opt-out: "loop end file" keeps the old region (the out point or the file's end), unsnapped.
  expect(loopRegion({loopEnd: 'file'}, track)).toMatchObject({end: 85, endSource: 'file', snapped: 0});
  expect(loopRegion({loopEnd: 'file', outPoint: 59}, track)).toMatchObject({end: 59, endSource: 'out', snapped: 0});
  // Not measured yet: the old region. A tail under a second is left alone.
  expect(loopRegion({}, {duration: 85, loudness: {integrated: -16}})).toMatchObject({end: 85, endSource: 'file'});
  const short = {
    duration: 30.5,
    loudness: {integrated: -16},
    envelope: envelope([
      [30, -16, -3],
      [0.5, -70, -60],
    ]),
  };
  expect(loopRegion({}, short)).toMatchObject({end: 30.5, endSource: 'file'});
});

const BED = '20000000-0000-4000-8000-000000000001',
  HIT = '20000000-0000-4000-8000-000000000002',
  cast = [{name: 'Maya', voiceId: 'maya', personality: ''}],
  library = [
    {id: BED, title: 'Bed', duration: 85},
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
/** A generated-episode manifest: every line `seconds` long, speech −20 LUFS unless overridden. */
function manifest(
  cues: ScriptCue[],
  lines: number,
  seconds: number,
  tracks: Record<string, {duration: number; integrated: number; truePeak?: number; envelope?: TrackEnvelope}>,
  extra: Record<string, unknown> = {},
) {
  return {
    id: '10000000-0000-4000-8000-000000000001',
    status: 'ready_for_review',
    title: 'Loops',
    show: {id: '10000000-0000-4000-8000-000000000002', name: 'Show'},
    pause: 0,
    speechLoudness: -20,
    lines: Array.from({length: lines}, (_, i) => ({
      id: `line-${i + 1}`,
      speaker: 'Maya',
      text: `Line ${i + 1}.`,
      jobId: `10000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      originalJobId: `10000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      project: {duration: seconds, peaks: [0.2]},
    })),
    cues,
    music: Object.entries(tracks).map(([title, t]) => {
      const id = title === 'Bed' ? BED : HIT;
      return {
        id,
        src: `app:/data/recordings/${id}.wav`,
        duration: t.duration,
        peaks: [0.4],
        credit: credit(id, title),
        loudness: {integrated: t.integrated, truePeak: t.truePeak ?? -3},
        ...(t.envelope ? {envelope: t.envelope} : {}),
      };
    }),
    ...extra,
  };
}
const tail = envelope([
  [60, -16, -3],
  [25, -60, -45],
]);
const script = (text: string, lines: number) =>
  planScript([...text.split('\n'), ...Array.from({length: lines}, (_, i) => `Maya: Line ${i + 1}.`)].join('\n'), cast, {
    library,
  });

test('the layout loops a bed at its audible end and reports the choice; "loop end file" opts out', () => {
  const run = (setting: string) => {
    const plan = script(`[MUSIC: Bed | bed start${setting}]`, 10),
      report: MusicCueReport[] = [];
    expect(plan.issues).toEqual([]);
    const project = episodeProject(
      manifest(plan.cues, 10, 10, {Bed: {duration: 85, integrated: -16, envelope: tail}}),
      undefined,
      report,
    );
    return {pieces: project.segments.filter(s => s.role === 'music'), loop: report[0].loop!};
  };
  const auto = run('');
  // 100 s of speech: the 60 s audible region loops once (two pieces); no piece plays the silent tail.
  expect(auto.loop.endSource).toBe('audible');
  expect(auto.pieces.length).toBe(2);
  expect(Math.max(...auto.pieces.map(p => p.sourceEnd))).toBeCloseTo(auto.loop.end, 6);
  expect(auto.loop.end).toBeLessThan(60.01);
  // The seam keeps the equal-power splice.
  expect(auto.pieces[0].mix?.splice).toMatchObject({out: 0.25});
  expect(auto.pieces[1].start).toBeCloseTo(auto.loop.end - 0.25, 6);
  for (const opt of [' | loop end file', ' | loop tail keep']) {
    const kept = run(opt);
    expect(kept.loop).toMatchObject({endSource: 'file', end: 85, mode: 'file'});
    expect(kept.pieces.map(p => p.sourceEnd)).toEqual([85, 15.25]);
  }
});

test('round 4 cue syntax: inline and structured agree; misplaced settings are issues', () => {
  const inline = planScript(
      [
        '[MUSIC: Bed | bed start | level off | gain 0.4 | music up -2LU | loop end file]',
        'Maya: One.',
        '[MUSIC: Bed | swell +4dB over 2 | hold line | back over 3]',
        '[MUSIC: Bed | dip -5dB over 1 | hold 3 lines | back over 2]',
        '[MUSIC: Bed | swell +2dB | hold until next cue | back over 1]',
        'Maya: Two.',
        '[MUSIC: Bed | bed stop]',
        '[MUSIC: Hit | sting | level off]',
      ].join('\n'),
      cast,
      {library},
    ),
    structured = planScript('Maya: One.\nMaya: Two.', cast, {
      library,
      cues: [
        {
          afterLine: 0,
          kind: 'music',
          music: {ref: 'Bed', action: 'bed_start', level: 'off', gain: 0.4, musicUp: -2, loopEnd: 'file'},
        },
        {afterLine: 1, kind: 'music', music: {ref: 'Bed', action: 'swell', gainDb: 4, ramp: 2, hold: 'line', back: 3}},
        {
          afterLine: 1,
          kind: 'music',
          music: {ref: 'Bed', action: 'dip', gainDb: -5, ramp: 1, hold: 'line', holdLines: 3, back: 2},
        },
        {afterLine: 1, kind: 'music', music: {ref: 'Bed', action: 'swell', gainDb: 2, hold: 'cue', back: 1}},
        {afterLine: 2, kind: 'music', music: {ref: 'Bed', action: 'bed_stop'}},
        {afterLine: 2, kind: 'music', music: {ref: 'Hit', action: 'sting', level: 'off'}},
      ],
    });
  expect(inline.issues).toEqual([]);
  expect(structured.issues).toEqual([]);
  expect(structured.cues.map(c => c.music)).toEqual(inline.cues.map(c => c.music));
  expect(inline.cues[0].music).toMatchObject({level: 'off', gain: 0.4, musicUp: -2, loopEnd: 'file'});
  expect(inline.cues.slice(1, 4).map(c => [c.music?.hold, c.music?.holdLines])).toEqual([
    ['line', undefined],
    ['line', 3],
    ['cue', undefined],
  ]);
  const bad = planScript(
    [
      '[MUSIC: Hit | sting | music up -2]',
      '[MUSIC: Hit | intro | loop end file]',
      '[MUSIC: Bed | bed start | music up loud]',
      'Maya: One.',
      '[MUSIC: Bed | swell +3dB | hold line]',
      '[MUSIC: Bed | swell +3dB | hold 2 cue | back over 1]',
      '[MUSIC: Bed | swell +3dB | music up -2 | back over 1]',
    ].join('\n'),
    cast,
    {library},
  );
  expect(bad.issues).toEqual([
    'Line 1: music up belongs to a bed start (it sets the bed in un-ducked gaps).',
    'Line 2: loop end belongs to a bed start.',
    'Line 3: music setting "music up loud" is not supported. Use gain, level, duck, no duck, attack, release, hold, fade, fade in, fade out, length, overlap, in, out, crossfade, loop xfade, loop end or music up.',
    'Line 5: a swell hold needs "back over <seconds>" to return.',
    'Line 6: music setting "hold 2 cue" takes no count: use hold cue.',
    'Line 7: music setting "music up -2" is not supported on a swell. Use hold (seconds, line, N lines or cue) or back over.',
  ]);
  const structuredBad = planScript('Maya: One.', cast, {
    library,
    cues: [{afterLine: 0, kind: 'music', music: {ref: 'Bed', action: 'bed_start', holdLines: 2}}],
  });
  expect(structuredBad.issues).toEqual(['cues[0]: holdLines belongs to a swell or dip cue.']);
});

test('level off keeps the fixed gain under a show default, without a music-up', () => {
  const defaults = {belowSpeechLU: 18, musicUpLU: -2};
  expect(wantedLevel({level: 'off'}, true, defaults)).toBeUndefined();
  expect(wantedLevel({}, true, defaults)).toBe(-18);
  expect(musicUpLevel({}, true, defaults)).toBe(-2);
  expect(musicUpLevel({level: 'off'}, true, defaults)).toBeUndefined();
  expect(musicUpLevel({level: 'off', musicUp: -4}, true, defaults)).toBe(-4);
  expect(musicUpLevel({musicUp: 'off'}, true, defaults)).toBeUndefined();
  expect(musicUpLevel({level: 'auto'}, false, defaults)).toBeUndefined();
  // A plain bed is fixed without a default; a musicUpLU-only default still makes plain beds automatic.
  expect(musicUpLevel({}, true, null)).toBeUndefined();
  expect(wantedLevel({}, true, {musicUpLU: -3})).toBe(-18);
  const plan = script('[MUSIC: Bed | bed start | level off]\n[GAP 6]', 2),
    report: MusicCueReport[] = [],
    project = episodeProject(
      manifest(plan.cues, 2, 5, {Bed: {duration: 85, integrated: -16, envelope: tail}}, {musicLevel: defaults}),
      undefined,
      report,
    );
  expect(project.segments.find(s => s.role === 'music')!.gain).toBe(0.3);
  expect(report[0].level.status).toBe('fixed');
  expect(report[0].musicUps).toEqual([]);
});

test('music-ups: the part heard in an un-ducked gap is moved to the music-up level', () => {
  // A quiet opening (the first 8 s at −30 LUFS), then the track proper at −14 LUFS.
  const opening = envelope([
      [8, -30, -20],
      [52, -14, -2],
    ]),
    plan = script('[MUSIC: Bed | bed start | level auto | fade 0]\n[GAP 6]', 3),
    report: MusicCueReport[] = [],
    project = episodeProject(
      manifest(
        plan.cues,
        3,
        5,
        {Bed: {duration: 60, integrated: -14, envelope: opening}},
        {
          musicLevel: {belowSpeechLU: 18, musicUpLU: -2},
        },
      ),
      undefined,
      report,
    ),
    bed = project.segments.find(s => s.role === 'music')!,
    [up] = report[0].musicUps;
  expect(plan.issues).toEqual([]);
  // Level auto matches the heard region (0–21 s: the opening is gated out as > 10 LU quieter): −38 + 14 + 12.04.
  expect(report[0].level.heardLoudness).toBe(-14);
  expect(report[0].level.gainDb).toBeCloseTo(-11.96, 2);
  // In the gap the bed plays its opening un-ducked: −30 − 11.96 = −41.96 LUFS, 21.96 LU under speech. It is
  // moved +19.96 dB, held at the +12 dB automation ceiling.
  expect(up).toMatchObject({at: 0, afterLine: 0, seconds: 6, heardLoudness: -30, targetLU: -2, status: 'applied'});
  expect(up.beforeLU).toBeCloseTo(-21.96, 2);
  expect(up.gainDb).toBe(12);
  expect(bed.mix?.automation).toEqual([
    {at: 0, gainDb: 12, ramp: 1},
    {at: 5, gainDb: 0, ramp: 1},
  ]);
  // A milder target is met exactly.
  const mild: MusicCueReport[] = [];
  episodeProject(
    manifest(
      plan.cues,
      3,
      5,
      {Bed: {duration: 60, integrated: -14, envelope: opening}},
      {
        musicLevel: {belowSpeechLU: 18, musicUpLU: -12},
      },
    ),
    undefined,
    mild,
  );
  expect(mild[0].musicUps[0].gainDb).toBeCloseTo(9.96, 2);
  // A gap the duck hold covers stays ducked; a swell in the gap owns it; no speech measurement, nothing moves.
  const status = (text: string, extra: Record<string, unknown> = {}) => {
    const out: MusicCueReport[] = [],
      p = script(text, 3);
    expect(p.issues).toEqual([]);
    episodeProject(
      manifest(
        p.cues,
        3,
        5,
        {Bed: {duration: 60, integrated: -14, envelope: opening}},
        {
          musicLevel: {musicUpLU: -2},
          ...extra,
        },
      ),
      undefined,
      out,
    );
    return out[0].musicUps.map(u => u.status);
  };
  // Round 5: a duck hold never bridges a [GAP] (a scene break), so its music-up applies even under hold 8.
  expect(status('[MUSIC: Bed | bed start | hold 8]\n[GAP 6]')).toEqual(['applied']);
  expect(status('[MUSIC: Bed | bed start]\n[MUSIC: Bed | swell +3dB over 1]\n[GAP 6]')).toEqual(['automation']);
  expect(status('[MUSIC: Bed | bed start]\n[GAP 6]', {speechLoudness: null})).toEqual(['unmeasured']);
  // Without a music-up level the layout is exactly as before (no gap moves).
  const plain: MusicCueReport[] = [];
  const before = episodeProject(
    manifest(
      plan.cues,
      3,
      5,
      {Bed: {duration: 60, integrated: -14, envelope: opening}},
      {
        musicLevel: {belowSpeechLU: 18},
      },
    ),
    undefined,
    plain,
  );
  expect(before.segments.find(s => s.role === 'music')!.mix?.automation).toBeUndefined();
  expect(plain[0].musicUps).toEqual([]);
});

test('the peak check flags placed music over the −1 dBFS ceiling, with the cue time', () => {
  // A hit whose loudest frame (−2 dBTP at 1.5–1.6 s) is far above its −32 LUFS loudness.
  const hit = envelope([
      [1.5, -32, -12],
      [0.1, -32, -2],
      [2.4, -32, -12],
    ]),
    plan = script('Maya: Lead.\n[MUSIC: Hit | sting | level -6LU | fade 0]', 1),
    report: MusicCueReport[] = [];
  episodeProject(
    manifest(plan.cues, 2, 3, {Hit: {duration: 4, integrated: -32, truePeak: -2, envelope: hit}}),
    undefined,
    report,
  );
  // Speech −20, level −6, track −32: +6 dB of gain, so the −2 dBTP frame lands at +4 dBTP, 1.5 s into the sting
  // (which starts at 3 s).
  const sting = report[0];
  expect(sting.level.gainDb).toBe(6);
  expect(sting.peak).toEqual({truePeak: 4, at: 4.5, ceiling: -1, over: true, estimated: false});
  // Without per-frame peaks the whole track's peak is used and the time is unknown.
  const estimate: MusicCueReport[] = [];
  episodeProject(manifest(plan.cues, 2, 3, {Hit: {duration: 4, integrated: -32, truePeak: -2}}), undefined, estimate);
  expect(estimate[0].peak).toEqual({truePeak: 4, at: null, ceiling: -1, over: true, estimated: true});
  // A quiet placement is under the ceiling.
  const quiet: MusicCueReport[] = [],
    low = script('Maya: Lead.\n[MUSIC: Hit | sting | level -20LU | fade 0]', 1);
  episodeProject(manifest(low.cues, 2, 3, {Hit: {duration: 4, integrated: -32, envelope: hit}}), undefined, quiet);
  expect(quiet[0].peak).toMatchObject({truePeak: -10, over: false});
});

test('swell and dip holds until the next line ends or the next cue, from the generated audio', () => {
  // Lines of 4, 6, 8 and 3 s with no pauses; the bed starts at 0 and the moves sit after line 1 (at 4 s).
  const plan = planScript(
      [
        '[MUSIC: Bed | bed start | fade 0]',
        'Maya: One.',
        '[MUSIC: Bed | swell +4dB over 2 | hold line | back over 3]',
        'Maya: Two.',
        'Maya: Three.',
        '[CHAPTER: Next]',
        'Maya: Four.',
      ].join('\n'),
      cast,
      {library},
    ),
    durations = [4, 6, 8, 3],
    build = (cues: ScriptCue[]) => {
      const m = manifest(cues, 4, 1, {Bed: {duration: 85, integrated: -16}});
      m.lines.forEach((l, i) => {
        l.project.duration = durations[i];
      });
      return episodeProject(m).segments.find(s => s.role === 'music')!.mix?.automation;
    };
  expect(plan.issues).toEqual([]);
  // hold line: up at 4 s over 2, back when line two ends (4 + 6 = 10 s) over 3.
  expect(build(plan.cues)).toEqual([
    {at: 4, gainDb: 4, ramp: 2},
    {at: 10, gainDb: 0, ramp: 3},
  ]);
  const swell = plan.cues[1];
  // hold 2 lines: back when line three ends (18 s). hold cue: back at the chapter after line three (18 s too) —
  // and a cue at the same seam does not count.
  expect(build(plan.cues.map(c => (c === swell ? {...c, music: {...c.music!, holdLines: 2}} : c)))).toEqual([
    {at: 4, gainDb: 4, ramp: 2},
    {at: 18, gainDb: 0, ramp: 3},
  ]);
  const cueHold = plan.cues.map(c => (c === swell ? {...c, music: {...c.music!, hold: 'cue' as const}} : c));
  expect(
    build([
      ...cueHold.slice(0, 2),
      {kind: 'chapter', afterLine: 1, label: 'Same seam', origin: 'x'},
      ...cueHold.slice(2),
    ]),
  ).toEqual([
    {at: 4, gainDb: 4, ramp: 2},
    {at: 18, gainDb: 0, ramp: 3},
  ]);
  // A hold that outlasts the line it waits for never goes back before its ramp is done.
  const slow = plan.cues.map(c => (c === swell ? {...c, music: {...c.music!, ramp: 9}} : c));
  expect(build(slow)).toEqual([
    {at: 4, gainDb: 4, ramp: 9},
    {at: 13, gainDb: 0, ramp: 3},
  ]);
  // Nothing after the move: it holds to the end.
  const last = planScript(
    '[MUSIC: Bed | bed start]\nMaya: One.\n[MUSIC: Bed | dip -6dB | hold cue | back over 2]\nMaya: Two.',
    cast,
    {
      library,
    },
  );
  const m = manifest(last.cues, 2, 5, {Bed: {duration: 85, integrated: -16}});
  expect(episodeProject(m).segments.find(s => s.role === 'music')!.mix?.automation).toEqual([
    {at: 5, gainDb: -6, ramp: 1},
  ]);
});
