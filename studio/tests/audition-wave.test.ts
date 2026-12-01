import {test, expect} from 'bun:test';
import {auditionWaves} from '../audition-wave';
import {makeProject, type Asset} from '../model';
test('listening envelopes respect source trims, window timing and gain without summing overlaps', () => {
  const asset: Asset = {
    id: 'a',
    src: 'voice.wav',
    duration: 10,
    bins: [{id: 0, start: 0, end: 10, path: 'M10,30v20 M30,20v40 M50,10v60 M70,0v80'}],
  };
  const waves = auditionWaves(
    {
      duration: 10,
      clips: [
        {id: 'one', src: asset.src, start: 2, sourceStart: 3, sourceEnd: 5, gain: 0.5},
        {id: 'two', src: asset.src, start: 2, sourceStart: 1, sourceEnd: 3, gain: 1},
      ],
    },
    new Map([[asset.src, asset]]),
    new Map([
      ['one', 'Maya'],
      ['two', 'Eli'],
    ]),
  );
  expect(waves).toHaveLength(2);
  expect(waves[0].label).toBe('Maya');
  expect(waves[0].path).toBe('M20.000,30.00v20.00 M40.000,25.00v30.00');
  expect(waves[1].path).toBe('M20.000,30.00v20.00 M40.000,20.00v40.00');
  expect(auditionWaves({duration: 2, clips: []}, new Map())).toEqual([]);
});

test('hour-scale envelopes share speaker lanes, stay bounded and separate simultaneous recordings', async () => {
  const {auditionWavesAsync} = await import('../audition-wave');
  const asset: Asset = {
    id: 'a',
    src: 'voice.wav',
    duration: 10,
    bins: [{id: 0, start: 0, end: 10, path: 'M10,30v20 M30,20v40 M50,10v60 M70,0v80'}],
  };
  const clips = Array.from({length: 600}, (_, i) => ({
      id: String(i),
      src: asset.src,
      start: i * 6,
      sourceStart: 0,
      sourceEnd: 5,
      gain: 1,
    })),
    labels = new Map(clips.map((c, i) => [c.id, `Speaker ${i % 8}`]));
  const waves = await auditionWavesAsync({duration: 3600, clips}, new Map([[asset.src, asset]]), labels);
  expect(waves).toHaveLength(8);
  expect(waves.every(w => [...w.path.matchAll(/M/g)].length <= 240)).toBe(true);
  const overlap = auditionWaves(
    {duration: 10, clips: [clips[0], {...clips[0], id: 'other'}]},
    new Map([[asset.src, asset]]),
    new Map([
      ['0', 'Maya'],
      ['other', 'Maya'],
    ]),
  );
  expect(overlap).toHaveLength(2);
});

test('unavailable envelope data is explicit and cooperative construction really yields', async () => {
  const {auditionWavesAsync} = await import('../audition-wave');
  let yielded = false;
  (globalThis as any).scheduler = {
    yield: async () => {
      yielded = true;
    },
  };
  try {
    const clips = Array.from({length: 30}, (_, i) => ({
      id: String(i),
      src: 'missing.wav',
      start: i,
      sourceStart: 0,
      sourceEnd: 0.5,
      gain: 1,
    }));
    const lanes = await auditionWavesAsync({duration: 30, clips}, new Map());
    expect(yielded).toBe(true);
    expect(lanes[0].missing).toBe(true);
    expect(lanes[0].path).toBe('');
  } finally {
    delete (globalThis as any).scheduler;
  }
});

test('focus coverage puts the edited speaker ahead of many overlapping imports inside the visible cap', () => {
  const p = makeProject(),
    asset = p.assets[0],
    plan = {
      duration: 100,
      clips: [
        ...Array.from({length: 20}, (_, i) => ({
          id: 'import-' + i,
          src: asset.src,
          start: 0,
          sourceStart: 0,
          sourceEnd: asset.duration,
          gain: 1,
        })),
        {id: 'focused', src: asset.src, start: 15, sourceStart: 0, sourceEnd: 6, gain: 1},
      ],
    };
  const labels = new Map([...plan.clips.map(c => [c.id, c.id] as [string, string])]),
    lanes = auditionWaves(plan, new Map([[asset.src, asset]]), labels, {start: 15, end: 21}, new Set(['focused']));
  expect(lanes).toHaveLength(21);
  expect(lanes[0].label).toBe('focused');
  expect(lanes[0].path).not.toBe('');
});
