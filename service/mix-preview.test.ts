import {test, expect} from 'bun:test';
import {makeProject, renderSpec} from '../studio/model';
import {mixDraft} from '../studio/mix-preview';
import {answer} from '../studio/app';
import type {Storage, Store} from '../studio/app.contract.d.ts';
test('a draft envelope and contextual A/B audition share mixer settings without saving an edit', async () => {
  const p = makeProject(),
    draft = mixDraft(p, '1', 'music', '1', '2', true, '25', '.2', '.6', 2);
  expect(draft.path.match(/[ML]/g)).toHaveLength(401);
  expect(draft.duration).toBe(p.segments[0].end - p.segments[0].start);
  expect(draft.project.segments[0].mix?.fadeIn).toBe(1);
  expect(p.segments[0].mix).toBeUndefined();
  const store = {get: () => null, set: () => {}} as unknown as Store,
    storage = {
      fs: {
        readFile: async () => {
          throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        },
      },
    } as unknown as Storage,
    a = await answer(
      'buildAudition',
      [p.src, 0, '1', draft.config, 'mix-current', true, false, '', '', '', 1],
      store,
      storage,
    ),
    b = await answer(
      'buildAudition',
      [p.src, 0, '1', draft.config, 'mix-preview', true, false, '', '', '', 2],
      store,
      storage,
    );
  expect(a.ok).toBe(true);
  expect(b.ok).toBe(true);
  expect(a.windowStart).toBe(b.windowStart);
  expect(a.duration).toBe(b.duration);
  expect(JSON.parse(b.spec).clips.find((c: any) => c.id === '1').mix.duck.floor).toBe(0.25);
  expect(JSON.parse(a.spec).clips.find((c: any) => c.id === '1').mix).toBeUndefined();
  expect((await answer('project', [], store, storage)).revision).toBe(0);
  expect(() => mixDraft(p, '1', 'music', 'bad', '2', true, '25', '.2', '.6', 2)).toThrow('finite');
});

test('the envelope, Solo invalidation and A/B share the exact effective speech and gain plan', async () => {
  const {client} = await import('./testing/review-client'),
    {openDocument} = await import('../studio/model'),
    {mixGain} = await import('../studio/mix-controls'),
    c = client(),
    base = makeProject(),
    p = {
      ...base,
      src: c.source,
      duration: 5,
      segments: [
        {...base.segments[0], start: 0, end: 5, sourceStart: 0, sourceEnd: 5},
        {...base.segments[1], start: 2, end: 4, sourceStart: 0, sourceEnd: 2},
        {
          ...base.segments[0],
          id: 'bed',
          speaker: 'Music',
          role: 'music' as const,
          start: 0,
          end: 5,
          sourceStart: 0,
          sourceEnd: 5,
        },
      ],
    };
  c.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(openDocument(p))));
  for (const solo of ['', 'Music', 'Maya', 'Eli']) {
    const draft = mixDraft(p, 'bed', 'music', '0', '0', true, '25', '.2', '.6', 0, solo),
      plan = renderSpec(draft.project, solo),
      clip = plan.clips.find(v => v.id === 'bed')!,
      points = Array.from(draft.path.matchAll(/[ML]([\d.]+),([\d.]+)/g));
    expect(points).toHaveLength(401);
    for (let i = 0; i < points.length; i++) {
      const time = draft.start + ((draft.end - draft.start) * i) / 400,
        relative = (76 - Number(points[i][2])) / 72;
      expect(relative).toBeCloseTo(
        mixGain(clip.mix!, time - clip.start, plan.speech ?? [], plan.origin ?? 0, clip.start),
        3,
      );
    }
    expect(draft.level).toBe(clip.gain);
    const result = await c.call('buildAudition', [
      p.src,
      0,
      'bed',
      draft.config,
      'mix-preview',
      false,
      false,
      solo,
      '',
      '',
      iTicket(solo),
    ]);
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.spec).speech).toEqual(plan.speech);
    expect(JSON.parse(result.spec).clips.map((v: any) => v.gain)).toEqual(plan.clips.map(v => v.gain));
  }
  const args = [p.src, 'bed', 'music', '0', '0', true, '25', '.2', '.6', '0', 0, '', 0] as [
      string,
      string,
      string,
      string,
      string,
      boolean,
      string,
      string,
      string,
      string,
      number,
      string,
      number,
    ],
    full = await c.call('clipMixPreview', args),
    solo = await c.call('clipMixPreview', [...args.slice(0, 11), 'Music', 0] as typeof args);
  expect(solo.path).not.toBe(full.path);
  expect(solo.config).not.toBe(full.config);
  const stale = await c.call('buildAudition', [
    p.src,
    0,
    'bed',
    full.config,
    'mix-preview',
    false,
    false,
    'Music',
    '',
    '',
    9,
  ]);
  expect(stale.ok).toBe(false);
  function iTicket(solo: string) {
    return ['', 'Music', 'Maya', 'Eli'].indexOf(solo) + 1;
  }
});
