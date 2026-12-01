import {test, expect} from 'bun:test';
import {makeProject, editGain} from '../studio/model';
import {qualityPlan, keepSignalCheck, signalView, signalCheck} from '../studio/quality';
function measured(p = makeProject()) {
  return {
    ok: true,
    specHash: 'a'.repeat(64),
    duration: p.duration,
    frames: Math.round(p.duration * 44100),
    samplePeak: 1.2,
    clippedSamples: 60,
    rms: 0.15,
    rmsDBFS: 20 * Math.log10(0.15),
    silenceDBFS: -45,
    minimumSilence: 1.2,
    silenceWindows: [{start: 1, end: 3}],
    clippingWindows: [{start: 4, end: 4.1}],
    silenceResolution: 0.1,
    clippingResolution: 4096 / 44100,
    windowsTruncated: false,
    measurement: 'Sample peak and audible RMS, not LUFS',
  };
}
test('audio findings certify the exact mix and become stale after a level change', async () => {
  const p = makeProject(),
    hash = (await qualityPlan(p)).hash,
    record = await keepSignalCheck(p, {...measured(p), specHash: hash}, hash),
    current = await signalView(p, record);
  expect(current.current).toBe(true);
  expect(current.findings.map(f => f.kind)).toEqual(['silence', 'clipping']);
  expect((await signalView(editGain(p, '1', 0.5), record)).current).toBe(false);
  await expect(keepSignalCheck(editGain(p, '1', 0.5), measured(p), record.planHash)).rejects.toThrow('mix changed');
});
test('invalid windows, mismatched duration and nonfinite measurements never certify an export', async () => {
  const p = makeProject(),
    hash = (await qualityPlan(p)).hash;
  await expect(keepSignalCheck(p, measured(p), hash)).rejects.toThrow('mix changed');
  await expect(keepSignalCheck(p, {...measured(p), specHash: hash, duration: p.duration - 1}, hash)).rejects.toThrow();
  await expect(
    keepSignalCheck(p, {...measured(p), specHash: hash, silenceWindows: [{start: 0, end: 7200}]}, hash),
  ).rejects.toThrow();
  expect(() => signalCheck.parse({...measured(p), samplePeak: Infinity})).toThrow();
  expect(() => signalCheck.parse({...measured(p), silenceWindows: [{start: 3, end: 1}]})).toThrow();
});

test('a quality audition crops the measured full mix regardless of editor Solo, including music ducking', async () => {
  const {client} = await import('./testing/review-client'),
    {openDocument} = await import('../studio/model'),
    {sliceRenderPlan} = await import('../studio/mix-controls'),
    c = client(),
    base = makeProject(),
    p = {
      ...base,
      src: c.source,
      segments: [
        {...base.segments[0], start: 0, end: 4, sourceStart: 0, sourceEnd: 4},
        {...base.segments[1], start: 0, end: 4, sourceStart: 0, sourceEnd: 4},
        {
          ...base.segments[0],
          id: 'bed',
          speaker: 'Music',
          start: 0,
          end: 4,
          sourceStart: 0,
          sourceEnd: 4,
          role: 'music' as const,
          mix: {fadeIn: 1, fadeOut: 1, duck: {floor: 0.2, attack: 0.2, release: 0.6}},
        },
      ],
      duration: 4,
    },
    plan = await qualityPlan(p),
    record = await keepSignalCheck(
      p,
      {...measured(p), specHash: plan.hash, clippingWindows: [{start: 1, end: 2}], silenceWindows: []},
      plan.hash,
    );
  c.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(openDocument(p))));
  c.files.set(
    'app:/data/quality-' + encodeURIComponent(p.src) + '.json',
    new TextEncoder().encode(JSON.stringify(record)),
  );
  const result = await c.call('buildAudition', [
    p.src,
    0,
    '1',
    'clipping:0',
    'quality',
    false,
    false,
    'Maya',
    '',
    '',
    1,
  ]);
  expect(result.ok).toBe(true);
  expect(JSON.parse(result.spec)).toEqual(sliceRenderPlan(plan.spec, 0.75, 2.25));
  expect(JSON.parse(result.spec).clips.filter((v: any) => v.gain > 0)).toHaveLength(3);
});
