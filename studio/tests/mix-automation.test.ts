/** W10 (round 2, items 4–7): duck hold, gain automation, gaps/pauses, in-points, boosts and point markers. */
import {test, expect} from 'bun:test';
import {parseScript, planCues, planScript, parseSeconds, defaultDuck, CUE_DUCK} from '../script';
import {episodeProject} from '../episode-project';
import {currentProject, editGain, makeProject, openDocument, renderSpec, type Project} from '../model';
import {
  automationDb,
  dbToGain,
  duckGain,
  editAutomation,
  editClipMix,
  MAX_GAIN,
  mixGain,
  softClip,
  SOFT_CLIP_THRESHOLD,
} from '../mix-controls';
import {packDocument, unpackDocument} from '../document-codec';
import {proposalPlan, projectIdentity} from '../proposals';
import {buildWorkspace, workspaceView} from '../workspace';
import {emptyReview} from '../review';
import {mixDraft} from '../mix-preview';

const BED = '10000000-0000-4000-8000-000000000002',
  STING = '10000000-0000-4000-8000-000000000003',
  library = [
    {id: BED, title: 'Bed', duration: 20},
    {id: STING, title: 'Sting', duration: 5},
  ];
const cast = [{name: 'Maya', voiceId: 'v-maya', personality: ''}];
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
});
function manifest(plan: ReturnType<typeof planScript>, durations: number[], extra: Record<string, unknown> = {}) {
  return {
    id: uuid(1),
    status: 'ready_for_review',
    title: 'Cued',
    show: {id: uuid(2), name: 'Show'},
    pause: 0.75,
    lines: plan.lines.map((l, i) => ({
      ...l,
      jobId: uuid(10 + i),
      originalJobId: uuid(10 + i),
      project: {duration: durations[i], peaks: [0.2, 0.3]},
    })),
    cues: plan.cues,
    music: [track(BED, 'Bed', 20), track(STING, 'Sting', 5)],
    ...extra,
  };
}
const strip = <T extends {origin: string}>(cues: T[]) => cues.map(({origin: _, ...c}) => c);

test('seconds parse as plain numbers, suffixed seconds and clock times', () => {
  expect([parseSeconds('12'), parseSeconds('13.2'), parseSeconds('12s'), parseSeconds('0:13')]).toEqual([
    12, 13.2, 12, 13,
  ]);
  expect([parseSeconds('1:02.5'), parseSeconds('1:02:03'), parseSeconds('2 sec')]).toEqual([62.5, 3723, 2]);
  expect([parseSeconds('0:75'), parseSeconds('abc'), parseSeconds('-1'), parseSeconds('')].every(Number.isNaN)).toBe(
    true,
  );
});

test('[GAP n] and [PAUSE n] lines, and a trailing [PAUSE n], are cues that are never spoken or charged', () => {
  const plain = parseScript('Maya: One.\nMaya: Two.\nMaya: Three.'),
    p = parseScript('Maya: One. [PAUSE 0.8]\n[GAP 12]\nMaya: Two.\n[gap: 0:02.5]\n[PAUSE 2]\nMaya: Three.');
  expect(p.issues).toEqual([]);
  expect(p.lines).toEqual(plain.lines);
  expect(p.reserved).toBe(plain.reserved);
  expect(strip(p.cues)).toEqual([
    {kind: 'pause', afterLine: 1, label: '', seconds: 0.8},
    {kind: 'gap', afterLine: 1, label: '', seconds: 12},
    {kind: 'gap', afterLine: 2, label: '', seconds: 2.5},
    {kind: 'pause', afterLine: 2, label: '', seconds: 2},
  ]);
  expect(p.cues[0].origin).toBe('line 1');
  // Delivery tags stay text: lowercase [pause] on its own line or inside a line.
  const tags = parseScript('Maya: Wait [pause] for it. [pause]\n[pause]\nMaya: Done.');
  expect(tags.cues).toEqual([]);
  expect(tags.lines[0].text).toBe('Wait [pause] for it. [pause]\n[pause]');
  const bad = parseScript('Maya: One. [PAUSE 40]\n[GAP]\n[GAP 0]\n[GAP 700]\nMaya: Two [PAUSE 1] more.\n[PAUSE]');
  expect(bad.issues).toEqual([
    'Line 1: [PAUSE] needs seconds between 0 and 30, for example [PAUSE 0.8].',
    'Line 2: [GAP] needs seconds of silence above 0 and at most 600, for example [GAP 12] or [GAP 0:12].',
    'Line 3: [GAP] needs seconds of silence above 0 and at most 600, for example [GAP 12] or [GAP 0:12].',
    'Line 4: [GAP] needs seconds of silence above 0 and at most 600, for example [GAP 12] or [GAP 0:12].',
    'Line 5: [PAUSE n] goes at the end of a line (or on its own line), not inside it.',
    'Line 6: [PAUSE] needs seconds between 0 and 30, for example [PAUSE 0.8].',
  ]);
  expect(bad.lines.map(l => l.text)).toEqual(['One.', 'Two [PAUSE 1] more.']);
});

test('music cues take in/out points, duck attack/release/hold, boosts and swell/dip moves', () => {
  const p = planScript(
    [
      '[MUSIC: Bed | bed start | gain +4dB | duck 0.12 | attack 0.3 | release 1.2 | hold 2 | in 0:13]',
      'Maya: One.',
      '[MUSIC: Bed | swell +6dB over 2 | hold 4 | back over 2]',
      '[MUSIC: Bed | dip 8dB over 1.5]',
      '[MUSIC: Bed | swell 0dB, back]',
      'Maya: Two.',
      '[MUSIC: Bed | bed stop]',
      '[MUSIC: Sting | sting | in 2.5 | out 4 | gain 2]',
      '[MUSIC: Sting | outro | hold 1.5]',
    ].join('\n'),
    cast,
    {library},
  );
  expect(p.issues).toEqual([]);
  expect(p.cues.map(c => c.music)).toEqual([
    {
      ref: 'Bed',
      action: 'bed_start',
      gain: 1.5849,
      duck: {floor: 0.12, attack: 0.3, release: 1.2, hold: 2},
      inPoint: 13,
      id: BED,
      title: 'Bed',
    },
    {ref: 'Bed', action: 'swell', gainDb: 6, ramp: 2, hold: 4, back: 2, id: BED, title: 'Bed'},
    {ref: 'Bed', action: 'dip', gainDb: -8, ramp: 1.5, id: BED, title: 'Bed'},
    {ref: 'Bed', action: 'swell', gainDb: 0, ramp: 1, back: 1, id: BED, title: 'Bed'},
    {ref: 'Bed', action: 'bed_stop', id: BED, title: 'Bed'},
    {ref: 'Sting', action: 'sting', inPoint: 2.5, outPoint: 4, gain: 2, id: STING, title: 'Sting'},
    // Timing alone turns ducking on with the default floor.
    {ref: 'Sting', action: 'outro', duck: {...CUE_DUCK, hold: 1.5}, id: STING, title: 'Sting'},
  ]);
  const bad = planScript(
    [
      '[MUSIC: Bed | swell +6dB | hold 2]',
      'Maya: One.',
      '[MUSIC: Bed | swell]',
      '[MUSIC: Bed | bed start | no duck | hold 2]',
      '[MUSIC: Bed | bed start | gain +13dB]',
      '[MUSIC: Bed | swell +3dB | gain 0.5]',
      '[MUSIC: Sting | sting | in 4.99]',
      '[MUSIC: Sting | sting | in 2 | out 1]',
      '[MUSIC: Sting | sting | out 9]',
      '[MUSIC: Bed | dip -3dB | fade 2]',
      '[MUSIC: Sting | swell +2dB over 1]',
    ].join('\n'),
    cast,
    {library},
  );
  expect(bad.issues).toEqual([
    'Line 1: a swell hold needs "back over <seconds>" to return.',
    'Line 3: a swell needs a level, for example "swell +6dB over 2".',
    'Line 4: duck attack, release or hold needs ducking on; remove "no duck".',
    'Line 5: music setting "gain +13dB" needs a level between 0 and 3.98, or decibels up to +12dB.',
    'Line 6: music setting "gain 0.5" is not supported on a swell. Use hold (seconds, line, N lines or cue) or back over.',
    'Line 8: the out point must be at least 0.05 seconds after the in point.',
    'Line 10: music setting "fade 2" is not supported on a dip. Use hold (seconds, line, N lines or cue) or back over.',
    // Reference checks (track length, a playing bed) follow the line-by-line syntax checks.
    'Line 7: the in point 4.99s is past the end of "Sting" (5.00s).',
    'Line 9: the out point 9s is past the end of "Sting" (5.00s).',
    'Line 11: a swell changes a playing bed; there is no "Sting" bed playing.',
  ]);
});

test('structured cues carry gaps, pauses, in points, automation and moves like inline cues', () => {
  const script = 'Maya: One.\nMaya: Two.',
    inline = planScript(
      [
        '[MUSIC: Bed | bed start | in 13 | out 18 | hold 2]',
        'Maya: One. [PAUSE 0.8]',
        '[GAP 12]',
        '[MUSIC: Bed | swell +6dB over 2 | hold 4 | back over 2]',
        'Maya: Two.',
      ].join('\n'),
      cast,
      {library},
    ),
    structured = planScript(script, cast, {
      library,
      cues: [
        {
          afterLine: 0,
          kind: 'music',
          music: {ref: 'Bed', action: 'bed start', inPoint: 13, outPoint: 18, duck: {floor: 0.25, hold: 2}},
        },
        {afterLine: 1, kind: 'pause', seconds: 0.8},
        {afterLine: 1, kind: 'gap', seconds: 12},
        {afterLine: 1, kind: 'music', music: {ref: 'Bed', action: 'swell', gainDb: 6, ramp: 2, hold: 4, back: 2}},
      ],
    });
  expect(structured.issues).toEqual([]);
  expect(strip(structured.cues)).toEqual(strip(inline.cues));
  const bad = planCues(parseScript(script), {
    cues: [
      {afterLine: 1, kind: 'gap'},
      {afterLine: 1, kind: 'pause', seconds: 31},
      {afterLine: 1, kind: 'chapter', label: 'x', seconds: 2},
      {afterLine: 1, kind: 'music', music: {ref: 'Bed', action: 'swell'}},
      {afterLine: 1, kind: 'music', music: {ref: 'Bed', action: 'sting', gainDb: 3}},
      {
        afterLine: 1,
        kind: 'music',
        music: {
          ref: 'Bed',
          action: 'sting',
          automation: [
            {at: 2, gainDb: 0, ramp: 0},
            {at: 1, gainDb: 0, ramp: 0},
          ],
        },
      },
      {afterLine: 1, kind: 'music', music: {ref: 'Bed', action: 'sting', gain: 4.5}},
    ],
  });
  expect(bad.cues).toEqual([]);
  expect(bad.issues.slice(0, 5)).toEqual([
    'cues[0]: a gap needs seconds, for example {afterLine: 3, kind: "gap", seconds: 12}.',
    'cues[1]: a pause is at most 30 seconds; use a gap for longer silence.',
    'cues[2]: only a gap or pause cue carries seconds.',
    'cues[3]: a swell needs a level, for example "swell +6dB over 2".',
    'cues[4]: gainDb belongs to a swell or dip cue.',
  ]);
  expect(bad.issues[5]).toContain('time order');
  expect(bad.issues[6]).toContain('cues[6]: music.gain');
});

test('the project places pauses, true-silence gaps, in points, bed automation and the default duck', () => {
  const plan = planScript(
      [
        '[MUSIC: Bed | bed start | gain 1 | fade 0 | in 13 | out 18]',
        'Maya: One. [PAUSE 0.5]',
        'Maya: Two.',
        '[MUSIC: Bed | swell +6dB over 0.5 | hold 0.5 | back over 0.5]',
        '[GAP 2]',
        'Maya: Three.',
        '[MUSIC: Bed | bed stop]',
        '[MUSIC: Sting | sting | in 3 | out 4 | gain 1]',
        '[GAP 1]',
        '[AD BREAK: Mid-roll 1]',
        '[CHAPTER: Outro]',
        'Maya: Four.',
      ].join('\n'),
      cast,
      {library},
    ),
    episodeDuck = {floor: 0.2, attack: 0, release: 0.1, hold: 1},
    project = episodeProject(manifest(plan, [1, 1, 1, 1], {adBreakGap: 1, duck: episodeDuck}));
  expect(plan.issues).toEqual([]);
  const spoken = project.segments.filter(s => s.role === undefined);
  // Pause 0.5 after line one (not 0.75); the gap's 2 s follow line two's 0.75 s pause; the ad-break seam
  // replaces its pause with the 1 s break after the sting and the 1 s gap.
  expect(spoken.map(s => [s.start, s.end])).toEqual([
    [0, 1],
    [1.5, 2.5],
    [5.25, 6.25],
    [9.25, 10.25],
  ]);
  expect(project.markers).toEqual([
    {id: 'gap-1', kind: 'gap', at: 3.25, label: '', gap: 2},
    {id: 'gap-2', kind: 'gap', at: 7.25, label: '', gap: 1},
    {id: 'ad-3', kind: 'ad_break', at: 8.75, label: 'Mid-roll 1', gap: 1},
    {id: 'chapter-4', kind: 'chapter', at: 9.25, label: 'Outro'},
  ]);
  const music = project.segments.filter(s => s.role === 'music');
  // The bed loops its 13–18 s region with the default 0.25 s equal-power loop seam (the second loop starts
  // 0.25 s before the first ends); the swell is automation on the bed's own clock.
  expect(music.map(s => [s.assetId, s.start, s.end, s.sourceStart, s.sourceEnd])).toEqual([
    [BED, 0, 5, 13, 18],
    [BED, 4.75, 6.25, 13, 14.5],
    [STING, 6.25, 7.25, 3, 4],
  ]);
  expect(music[0].mix).toEqual({
    fadeIn: 0,
    fadeOut: 0,
    duck: episodeDuck,
    automation: [
      {at: 3.25, gainDb: 6, ramp: 0.5},
      {at: 4.25, gainDb: 0, ramp: 0.5},
    ],
    splice: {from: 0, to: 5, in: 0, out: 0.25},
    clock: {offset: 0, span: 6.25},
  });
  expect(music[1].mix?.splice).toEqual({from: 4.75, to: 6.25, in: 0.25, out: 0});
  expect(music[1].mix?.automation).toEqual(music[0].mix?.automation);
  expect(music[2].mix).toEqual({fadeIn: 0, fadeOut: 0});
  expect(project.duration).toBe(10.25);
  // The app's own envelope: held through the 0.5 s pause, released in the long gap, swelled +6 dB.
  const rendered = renderSpec(project),
    bed = rendered.clips.find(c => c.id === music[0].id)!,
    level = (t: number) => mixGain(bed.mix!, t, rendered.speech!, 0, 0);
  // The regions before each [GAP] (at 3.25 s and 7.25 s) are open: the duck releases there whatever its hold.
  expect(rendered.speech).toEqual([
    {start: 0, end: 1},
    {start: 1.5, end: 2.5, open: true},
    {start: 5.25, end: 6.25, open: true},
    {start: 9.25, end: 10.25},
  ]);
  expect(level(1.25)).toBe(0.2);
  expect(level(3)).toBe(1);
  expect(level(3.5)).toBeCloseTo(dbToGain(3), 9);
  expect(level(4)).toBeCloseTo(dbToGain(6), 9);
  expect(level(4.5)).toBeCloseTo(dbToGain(3), 9);
  expect(level(4.75)).toBe(1);
  expect(level(4.875)).toBeCloseTo(Math.SQRT1_2, 9); // halfway through the loop seam (the piece fading out)
  // Markers survive the editing archive and reach the timeline and score as gap/break rows.
  const reopened = currentProject(unpackDocument(packDocument(openDocument(project))));
  expect(reopened.markers).toEqual(project.markers);
  expect(reopened.segments).toEqual(project.segments);
  const view = workspaceView(buildWorkspace(reopened, emptyReview()));
  expect(view.episodeMarkers.map(m => [m.kind, m.title, m.at, m.gap])).toEqual([
    ['gap', 'Silence · 2 s', 3.25, 2],
    ['gap', 'Silence · 1 s', 7.25, 1],
    ['ad_break', 'Ad break · Mid-roll 1', 8.75, 1],
    ['chapter', 'Chapter · Outro', 9.25, 0],
  ]);
  expect(view.scoreRows.map(r => r.id)).toEqual([
    'intro',
    'p1',
    'p2',
    'm-gap-1',
    'p3',
    'm-gap-2',
    'm-ad-3',
    'm-chapter-4',
    'p4',
    'p5',
    'p6',
    'p7',
    'footer',
  ]);
});

test('beds take the episode duck, else the show duck, else the 25% floor; cue settings start from it', () => {
  const script = '[MUSIC: Bed | bed start]\nMaya: One.\n[MUSIC: Bed | bed stop]',
    showDuck = defaultDuck({floor: 0.12, hold: 2}),
    plan = planScript(script, cast, {library}),
    duckOf = (extra: Record<string, unknown>) =>
      episodeProject(manifest(plan, [1], extra)).segments.find(s => s.role === 'music')!.mix!.duck;
  expect(showDuck).toEqual({floor: 0.12, attack: 0.3, release: 1.5, hold: 2});
  expect(duckOf({})).toEqual(CUE_DUCK);
  expect(duckOf({show: {id: uuid(2), name: 'Show', duck: showDuck}})).toEqual(showDuck);
  expect(duckOf({show: {id: uuid(2), name: 'Show', duck: showDuck}, duck: {...CUE_DUCK, hold: 3}})).toEqual({
    ...CUE_DUCK,
    hold: 3,
  });
  // A cue's own floor keeps the default's timing.
  const partial = planScript('[MUSIC: Bed | bed start | duck 0.3]\nMaya: One.', cast, {library, duck: showDuck});
  expect(partial.cues[0].music?.duck).toEqual({...showDuck, floor: 0.3});
  const structured = planScript('Maya: One.', cast, {
    library,
    duck: showDuck,
    cues: [{afterLine: 0, kind: 'music', music: {ref: 'Bed', action: 'bed_start', duck: 0.3}}],
  });
  expect(structured.cues[0].music?.duck).toEqual({...showDuck, floor: 0.3});
});

test('duck hold bridges only gaps shorter than hold; automation is linear in dB and interrupts cleanly', () => {
  const speech = [
      {start: 1, end: 2},
      {start: 2.5, end: 3},
      {start: 6, end: 7},
    ],
    duck = {floor: 0.2, attack: 0.5, release: 0.5};
  expect(duckGain(speech, 2.25, duck)).toBe(0.6);
  expect(duckGain(speech, 2.25, {...duck, hold: 1})).toBe(0.2);
  expect(duckGain(speech, 4, {...duck, hold: 1})).toBe(1);
  expect(duckGain(speech, 3.25, {...duck, hold: 1})).toBeCloseTo(0.6, 9);
  expect(duckGain(speech, 5.75, {...duck, hold: 1})).toBeCloseTo(0.6, 9);
  expect(duckGain(speech, 0.25, {...duck, hold: 5})).toBe(1);
  const points = [
    {at: 1, gainDb: 6, ramp: 2},
    {at: 2, gainDb: -6, ramp: 1},
    {at: 5, gainDb: 0, ramp: 0},
  ];
  expect(automationDb(points, 0.5)).toBe(0);
  expect(automationDb(points, 1.5)).toBe(1.5);
  // The dip interrupts the swell at +3 dB and ramps from there.
  expect(automationDb(points, 2)).toBe(3);
  expect(automationDb(points, 2.5)).toBe(-1.5);
  expect(automationDb(points, 4)).toBe(-6);
  expect(automationDb(points, 5)).toBe(0);
  expect(softClip(0.5)).toBe(0.5);
  expect(softClip(-SOFT_CLIP_THRESHOLD)).toBe(-SOFT_CLIP_THRESHOLD);
  expect(softClip(1.2)).toBeLessThan(1);
  expect(softClip(1.2)).toBeGreaterThan(softClip(1.0));
  expect(softClip(-1.5)).toBeGreaterThan(-1);
  expect(Math.abs(softClip(-30))).toBeLessThanOrEqual(1);
});

test('clip gain reaches +12 dB in the model and edit proposals, and automation edits are reversible', () => {
  const p = makeProject(),
    clip = p.segments[0].id;
  expect(editGain(p, clip, MAX_GAIN).segments[0].gain).toBe(MAX_GAIN);
  expect(() => editGain(p, clip, 4.5)).toThrow('+12 dB');
  const base = {source: p.src, revision: p.revision, base: projectIdentity(p), label: 'Boost', explanation: ''},
    boosted = proposalPlan(p, {
      ...base,
      id: crypto.randomUUID(),
      operations: [
        {kind: 'gain', clip, gain: 1.9953},
        {kind: 'automation', clip, automation: [{at: 0.5, gainDb: -6, ramp: 1}]},
      ],
    });
  expect(boosted.after.segments[0].gain).toBe(1.9953);
  expect(boosted.after.segments[0].mix).toEqual({fadeIn: 0, fadeOut: 0, automation: [{at: 0.5, gainDb: -6, ramp: 1}]});
  expect(() =>
    proposalPlan(p, {...base, id: crypto.randomUUID(), operations: [{kind: 'gain', clip, gain: 4.5}]}),
  ).toThrow();
  // Fade edits keep the automation; an empty automation list clears it.
  const faded = editClipMix(boosted.after, clip, 'speech', {fadeIn: 0.5, fadeOut: 0}),
    cleared = editAutomation(faded, clip, []);
  expect(faded.segments[0].mix?.automation).toEqual([{at: 0.5, gainDb: -6, ramp: 1}]);
  expect(cleared.segments[0].mix).toEqual({fadeIn: 0.5, fadeOut: 0});
  // Boosts and automation survive the packed archive.
  const saved = currentProject(unpackDocument(packDocument(openDocument(faded as Project))));
  expect(saved.segments[0].gain).toBe(1.9953);
  expect(saved.segments[0].mix).toEqual(faded.segments[0].mix);
});

test('the Mix tab preview keeps hold and automation, and scales a swell above unity into its frame', () => {
  const p = makeProject(),
    voice = {...p.segments[0], start: 2, end: 4, sourceStart: 0, sourceEnd: 2},
    bed = {...p.segments[1], id: 'bed', speaker: 'Music', start: 0, end: 8, sourceStart: 0, sourceEnd: 8},
    gap = {...p.segments[0], id: 'v2', start: 4.5, end: 6, sourceStart: 0, sourceEnd: 1.5},
    project = editAutomation({...p, duration: 8, segments: [voice, gap, bed]}, 'bed', [
      {at: 6.5, gainDb: 6, ramp: 0.5},
    ]),
    draft = mixDraft(project, 'bed', 'music', '0', '0', true, '25', '0.2', '0.6', 4, '', '1');
  const mix = draft.project.segments.find(c => c.id === 'bed')!.mix!;
  expect(mix.duck).toEqual({floor: 0.25, attack: 0.2, release: 0.6, hold: 1});
  expect(mix.automation).toEqual([{at: 6.5, gainDb: 6, ramp: 0.5}]);
  const ys = draft.path
    .split(/[ML]/)
    .filter(Boolean)
    .map(v => Number(v.split(',')[1]));
  expect(Math.min(...ys)).toBeCloseTo(4, 1);
  expect(Math.max(...ys)).toBeLessThanOrEqual(76);
});
