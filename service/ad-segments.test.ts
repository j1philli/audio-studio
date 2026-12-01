// R3 item 6: ad-break spacing. Pure warnings, then estimates at prepare, exact segments after
// generation and on render. Fixture tones only; Fish is never called.
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia} from './media';
import {AD_POLICY_DEFAULTS, adPolicy, adSegments, adWarnings, mergeAdPolicy, naturalSeams} from './ad-segments';

const seams = (every: number, end: number) =>
  Array.from({length: Math.floor(end / every) - 1}, (_, i) => ({at: (i + 1) * every, afterLine: i + 1}));

test('a 14:41 first segment is flagged with a balancing break; short segments and tails suggest a move', () => {
  const policy = adPolicy();
  expect(policy).toEqual({maxSegmentMinutes: 12, minSegmentMinutes: 4, minTailMinutes: 3});
  // The run report's shape: the first break at 14:41 of 25:00.
  const long = adWarnings(1500, [881], policy, seams(30, 1500), false);
  expect(long.map(w => [w.kind, w.segment, w.minutes, w.limitMinutes])).toEqual([
    ['ad_segment_too_long', 0, 14.68, 12],
  ]);
  expect(long[0].suggestion).toEqual({action: 'add', at: 450, afterLine: 15, minutes: [7.5, 7.18], seam: 'none'});
  expect(long[0].message).toBe(
    'The first segment runs 14:41 (0:00–14:41), over the show’s 12-minute maximum. An [AD BREAK] after line 15 (≈7:30) would split it into 7:30 and 7:11.',
  );
  expect(adSegments(1500, [881])).toEqual([
    {start: 0, end: 881, minutes: 14.68},
    {start: 881, end: 1500, minutes: 10.32},
  ]);
  // A tail of 1:40 (minimum 3): move the last break earlier, keeping at least 3 minutes after it.
  const tail = adWarnings(1500, [700, 1400], policy, seams(30, 1500), true);
  expect(tail.map(w => w.kind)).toEqual(['ad_tail_too_short']);
  expect(tail[0].suggestion).toEqual({
    action: 'move',
    breakIndex: 1,
    at: 1110,
    afterLine: 37,
    minutes: [6.83, 6.5],
    seam: 'none',
  });
  expect(tail[0].message).toContain('runs about 1:40');
  // A 1:40 middle segment: move the break that ends it.
  const middle = adWarnings(1300, [600, 700], policy, seams(30, 1300), false);
  expect(middle.map(w => [w.kind, w.segment])).toEqual([['ad_segment_too_short', 1]]);
  expect(middle[0].suggestion).toMatchObject({action: 'move', breakIndex: 1, at: 960});
  // A 25-minute segment needs two breaks; no breaks at all means no warnings.
  expect(adWarnings(2400, [1500], policy, seams(30, 2400), false)[0].message).toContain('it needs 2 breaks in all');
  expect(adWarnings(3000, [], policy, seams(30, 3000), false)).toEqual([]);
  // Policy saves merge over the stored values and stay consistent.
  expect(mergeAdPolicy(undefined, {maxSegmentMinutes: 15})).toEqual({...AD_POLICY_DEFAULTS, maxSegmentMinutes: 15});
  expect(() => mergeAdPolicy({...AD_POLICY_DEFAULTS}, {maxSegmentMinutes: 3})).toThrow('minSegmentMinutes');
});

const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
let fishCalls = 0;
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        required: ['text', 'voice_id'],
        properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
        additionalProperties: false,
      },
    },
  ],
  call: async () => {
    fishCalls++;
    throw new Error('These tests must never call Fish.');
  },
  begin: offline,
  finish: offline,
};
const sentence = (n: number, word = 'word') => Array.from({length: n}, () => word).join(' ') + '.';

test('prepare estimates segments; get_episode and get_render report exact ones with balancing suggestions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-ad-segments-'));
  const app = createService({
    dir,
    token: 'ads-owner',
    origin: 'http://127.0.0.1:4318',
    fish: fish as any,
    providerKeys: {},
    providerTransport: offline,
    musicTransport: offline,
    musicDownload: offline,
    voiceUpload: offline,
  });
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'ads'})) as any;
  try {
    const cast = [{name: 'Maya', voiceId: 'maya', personality: ''}];
    const created = (await call('save_show', {name: 'Ads', cast})).structuredContent;
    expect(created.adPolicy).toBeUndefined();
    // Short minutes keep the fixture audio small: segments 0.5–1.5 minutes, at least 15 s after the last break.
    const saved = await call('save_show', {
      showId: created.id,
      expectedRevision: created.revision,
      name: 'Ads',
      cast,
      adPolicy: {maxSegmentMinutes: 1.5, minSegmentMinutes: 0.5, minTailMinutes: 0.25},
    });
    expect(saved.structuredContent.adPolicy).toEqual({
      maxSegmentMinutes: 1.5,
      minSegmentMinutes: 0.5,
      minTailMinutes: 0.25,
    });
    const bad = await call('save_show', {
      showId: created.id,
      expectedRevision: saved.structuredContent.revision,
      name: 'Ads',
      cast,
      adPolicy: {minSegmentMinutes: 2},
    });
    expect(bad.isError).toBe(true);
    // Four 75-word lines (30 s each at 150 wpm) before the break: about 2:01, over 1:30.
    const script = [
      `Maya: ${sentence(75)}`,
      `Maya: ${sentence(75)}`,
      `Maya: ${sentence(75)}`,
      `Maya: ${sentence(75)}`,
      '[AD BREAK: Mid-roll]',
      `Maya: ${sentence(12)}`,
      `Maya: ${sentence(12)}`,
    ].join('\n');
    const prepared = (await call('prepare_episode', {requestKey: 'ads-1', showId: created.id, title: 'One', script}))
      .structuredContent;
    expect(prepared.adSegmentsEstimated).toBe(true);
    expect(prepared.speechRates).toEqual([{speaker: 'Maya', wpm: 150, source: 'default'}]);
    expect(prepared.adSegments.map((s: any) => s.minutes)).toEqual([2.02, 0.17]);
    expect(prepared.warnings.map((w: any) => [w.kind, w.estimated])).toEqual([
      ['ad_segment_too_long', true],
      ['ad_tail_too_short', true],
    ]);
    expect(prepared.warnings[0].suggestion).toMatchObject({action: 'add', afterLine: 2});
    expect(prepared.warnings[0].message).toContain('runs about 2:01');

    // Generate; the voice reads faster than estimated (20 s per long line, 5 s per short one).
    await app.production.generate(prepared.id, prepared.revision);
    const lines = app.production.episode(prepared.id).lines;
    for (const [i, l] of lines.entries()) {
      const seconds = i < 4 ? 20 : 5,
        path = join(dir, l.jobId + '.wav');
      await runMedia([
        'ffmpeg',
        '-v',
        'error',
        '-nostdin',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `aevalsrc=exprs=0.2*sin(2*PI*220*t):c=mono:s=8000:d=${seconds}`,
        '-c:a',
        'pcm_s16le',
        path,
      ]);
      app.store.update(l.jobId!, 'succeeded', {result: {project: {duration: seconds, peaks: [0.2]}}});
    }
    const read = (await call('get_episode', {episodeId: prepared.id})).structuredContent;
    expect(read.status).toBe('ready_for_review');
    expect(read.adSegmentsEstimated).toBe(false);
    expect(read.speechRates).toBeUndefined();
    // Lines at 0, 20.35, 40.7, 61.05 (20 s each, 0.35 s pauses); the break's 0.35 s gap is centred at 81.225.
    expect(read.adSegments).toEqual([
      {start: 0, end: 81.225, minutes: 1.35},
      {start: 81.225, end: 91.75, minutes: 0.18},
    ]);
    expect(read.warnings).toHaveLength(1);
    expect(read.warnings[0]).toMatchObject({
      kind: 'ad_tail_too_short',
      segment: 1,
      limitMinutes: 0.25,
      estimated: false,
      suggestion: {action: 'move', breakIndex: 0, at: 40.35, afterLine: 2, minutes: [0.67, 0.86]},
    });
    expect(read.warnings[0].message).toBe(
      'The last segment runs 0:11 (1:21–1:32), under the show’s 0.25-minute minimum after the last break. Moving ad break 1 after line 2 (≈0:40) would give 0:40 and 0:51.',
    );

    // A later episode for the same voice is estimated from its history: 324 words in 90 s = 216 wpm.
    const next = (await call('prepare_episode', {requestKey: 'ads-2', showId: created.id, title: 'Two', script}))
      .structuredContent;
    expect(next.speechRates).toEqual([{speaker: 'Maya', wpm: 216, source: 'history'}]);
    // At that rate the first segment fits (about 1:24); only the short tail is left.
    expect(next.warnings.map((w: any) => w.kind)).toEqual(['ad_tail_too_short']);

    // The render reports the same exact segments, with suggestions at the ends of speech in the mix.
    const started = (await call('render_episode_mix', {episodeId: prepared.id, format: 'wav'})).structuredContent;
    let render = started;
    for (let i = 0; i < 200 && !['succeeded', 'failed'].includes(render.status); i++) {
      await app.renders.drain();
      render = (await call('get_render', {renderId: started.renderId})).structuredContent;
    }
    expect(render.status).toBe('succeeded');
    expect(render.adSegments).toEqual(read.adSegments);
    expect(render.warnings.map((w: any) => [w.kind, w.suggestion?.at])).toEqual([['ad_tail_too_short', 40.35]]);
    expect(fishCalls).toBe(0);
  } finally {
    await app.renders.stop();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 60000);

test('R4: suggestions prefer natural seams near the balanced point and say why (a Jace 3-like episode)', async () => {
  // Pure: a chapter 26 s past the balanced line wins; a music-up beats a farther chapter; out of reach → none.
  const policy = adPolicy(),
    lineSeams = seams(26, 1900),
    natural = naturalSeams([
      {kind: 'chapter', afterLine: 5, label: 'The Strike on New Phyrexia'},
      {kind: 'chapter', afterLine: 14, label: 'Home'},
      {kind: 'gap', afterLine: 18, seconds: 16},
      {kind: 'music', afterLine: 18, music: {action: 'bed_start', ref: 'Falling Together'}},
      {kind: 'pause', afterLine: 30, seconds: 1.55},
      {kind: 'pause', afterLine: 31, seconds: 0.75},
      {kind: 'chapter', afterLine: 55, label: 'Unafraid'},
    ]);
  expect(natural.get(18)).toEqual({kind: 'music change', label: 'Falling Together'});
  expect(natural.get(30)).toEqual({kind: 'scene break'});
  expect(natural.has(31)).toBe(false);
  const kinded = lineSeams.map(s => ({...s, ...natural.get(s.afterLine)}));
  const [first, second] = adWarnings(1900, [897], policy, kinded, false);
  expect(first.suggestion).toMatchObject({afterLine: 18, seam: 'music change', seamLabel: 'Falling Together'});
  expect(first.message).toContain('after line 18 (≈7:48), at a music change (Falling Together)');
  expect(second.suggestion).toMatchObject({afterLine: 55, seam: 'chapter', seamLabel: 'Unafraid'});
  expect(second.message).toContain('where the chapter “Unafraid” starts');
  // A natural seam that would leave a segment under the minimum (or is too far away) is not used.
  expect(adWarnings(1900, [897], {...policy, minSegmentMinutes: 9}, kinded, false)[1].suggestion).toMatchObject({
    seam: 'none',
  });
  expect(adWarnings(1900, [897], policy, lineSeams, false)[1].suggestion).toMatchObject({afterLine: 54, seam: 'none'});

  // Through prepare_episode: 74 lines of 64 words (≈25.6 s at 150 wpm), one mid-roll after line 34 as cued in
  // Jace 3, the [GAP 16] music-up after line 18 and the "Unafraid" chapter after line 55.
  const dir = mkdtempSync(join(tmpdir(), 'studio-ad-seams-'));
  const app = createService({
    dir,
    token: 'ads-owner',
    origin: 'http://127.0.0.1:4318',
    fish: fish as any,
    providerKeys: {},
    providerTransport: offline,
    musicTransport: offline,
    musicDownload: offline,
    voiceUpload: offline,
  });
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  try {
    const show = app.production.saveShow({name: 'MTG Lore', cast: [{name: 'Narrator', voiceId: 'v', personality: ''}]});
    const cues: Record<number, string[]> = {
      0: ['[CHAPTER: Cold open]'],
      5: ['[CHAPTER: The Strike on New Phyrexia]'],
      14: ['[CHAPTER: Home]'],
      18: ['[GAP 16]'],
      23: ['[CHAPTER: The Plan]'],
      34: ['[AD BREAK: Mid-roll 1]', '[CHAPTER: The Meditation Realm]'],
      41: ['[CHAPTER: The Theorist]'],
      55: ['[CHAPTER: Unafraid]'],
      63: ['[CHAPTER: Happy Birthday]'],
    };
    const script = Array.from({length: 74}, (_, i) => [...(cues[i] ?? []), `Narrator: ${sentence(64)}`])
      .flat()
      .join('\n');
    const prepared = app.production.prepare({
      requestKey: 'jace3',
      showId: show.id,
      title: 'The Theorist',
      script,
    }) as any;
    expect(prepared.issues).toEqual([]);
    expect(prepared.adSegmentsEstimated).toBe(true);
    expect(
      prepared.warnings.map((w: any) => [w.kind, w.suggestion?.afterLine, w.suggestion?.seam, w.suggestion?.seamLabel]),
    ).toEqual([
      ['ad_segment_too_long', 18, 'music-up', undefined],
      ['ad_segment_too_long', 55, 'chapter', 'Unafraid'],
    ]);
    expect(fishCalls).toBe(0);
  } finally {
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
