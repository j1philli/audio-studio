import {test, expect} from 'bun:test';
import {answer} from '../app';
import {makeProject, openDocument} from '../model';
import type {Storage, Store} from '../app.contract.d.ts';
import {wroteBehind} from '../../service/testing/external-write';
import {storedPacked} from '../../service/testing/stored-reviews';
function memory() {
  const locks = new Map<string, Promise<void>>(),
    files = new Map<string, Uint8Array>();
  const put = (p: string, v: unknown) => (
    files.set(p, new TextEncoder().encode(JSON.stringify(v))), wroteBehind(storage, p)
  );
  const storage = {
    fs: {
      flock: async (key: string) => {
        const prior = locks.get(key) || Promise.resolve();
        let release!: () => void;
        locks.set(key, new Promise<void>(r => (release = r)));
        await prior;
        return {unlock: async () => release()};
      },
      readFile: async (p: string) => {
        const v = files.get(p);
        if (!v) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return v;
      },
      stat: async (p: string) => {
        if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return {size: files.get(p)!.length};
      },
      atomicWriteFile: async (p: string, v: Uint8Array) => {
        files.set(p, v.slice());
      },
    },
  } as unknown as Storage;
  const store = {get: () => null, set: () => {}, forget: () => {}} as unknown as Store;
  return {files, put, storage, store};
}

test('building an audition swaps actual cached sources without adopting or mutating history', async () => {
  const m = memory(),
    p = makeProject();
  const a = await answer(
    'buildAudition',
    [p.src, 0, '1', 'current', 'current', true, false, '', '', '', 7],
    m.store,
    m.storage,
  );
  const b = await answer(
    'buildAudition',
    [p.src, 0, '1', 'demo-alternate', 'candidate', true, false, '', '', '', 8],
    m.store,
    m.storage,
  );
  expect(a.ok).toBe(true);
  expect(b.ok).toBe(true);
  expect(a.windowStart).toBe(b.windowStart);
  expect(JSON.parse(a.spec).clips.find((c: any) => c.id === '1').src).toBe('assets/trial.wav');
  expect(JSON.parse(b.spec).clips.find((c: any) => c.id === '1').src).toBe('assets/maya-alternate.wav');
  expect(b.ticket).toBe(8);
  expect(b.revision).toBe(0);
  expect(b.source).toBe(p.src);
  expect((await answer('workspace', [true], m.store, m.storage)).history).toHaveLength(1);
  expect((await answer('workspace', [false], m.store, m.storage)).clips[0].assetId).toBe('original');
  await answer('adoptLocalTake', [p.src, 0, '1', 'demo-alternate', false, '', ''], m.store, m.storage);
  const original = await answer(
    'buildAudition',
    [p.src, 1, '1', 'original', 'original', false, false, '', '', '', 9],
    m.store,
    m.storage,
  );
  expect(original.ok).toBe(true);
  expect(JSON.parse(original.spec).clips[0].src).toBe('assets/trial.wav');
});

test('native preparation validates the episode, known asset set and a stable audition identity across Pause', async () => {
  const m = memory(),
    p = makeProject(),
    requests: any[] = [];
  const native = {
    available: true,
    later: async (request: any) => {
      requests.push(request);
      return {ok: true, error: '', source: request.source, ready: true, generation: 1};
    },
  } as any;
  const b = await answer(
    'buildAudition',
    [p.src, 0, '1', 'demo-alternate', 'candidate', false, false, '', '', '', 7],
    m.store,
    m.storage,
  );
  const target = `audition:${p.src}:7`;
  expect((await answer('preparePlayback', [p.src, 0, '', target, b.spec, 7], m.store, m.storage, native)).ok).toBe(
    true,
  );
  expect((await answer('preparePlayback', [p.src, 0, '', target, b.spec, 8], m.store, m.storage, native)).ok).toBe(
    true,
  );
  expect(requests[0].spec.clips[0].src).toBe('assets/maya-alternate.wav');
  const illegal = JSON.stringify({
    ...JSON.parse(b.spec),
    clips: [{...JSON.parse(b.spec).clips[0], src: 'app:/data/unknown.wav'}],
  });
  expect((await answer('preparePlayback', [p.src, 0, '', target, illegal, 9], m.store, m.storage, native)).ok).toBe(
    false,
  );
  expect(
    (await answer('preparePlayback', [p.src, 0, '', 'some-other-owner', b.spec, 10], m.store, m.storage, native)).ok,
  ).toBe(false);
  expect((await answer('preparePlayback', [p.src, 1, '', target, b.spec, 11], m.store, m.storage, native)).ok).toBe(
    false,
  );
  expect(requests).toHaveLength(2);
});

test('a delayed plan is rejected if a newer audio edit lands during asset validation', async () => {
  const m = memory(),
    p = makeProject();
  p.src = 'local:guarded';
  p.assets[0].src = 'app:/data/known.wav';
  m.files.set(p.assets[0].src, new Uint8Array([1]));
  m.put('app:/data/project.json', openDocument(p));
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(r => (release = r)),
    ready = new Promise<void>(r => (started = r));
  let first = true;
  const original = m.storage.fs.stat;
  m.storage.fs.stat = async (...args: any[]) => {
    if (first) {
      first = false;
      started();
      await held;
    }
    return (original as any)(...args);
  };
  const pending = Promise.resolve(
    answer('buildAudition', [p.src, 0, '1', 'current', 'current', true, false, '', '', '', 1], m.store, m.storage),
  );
  await Promise.race([
    ready,
    pending.then(r => {
      throw new Error('Plan finished before the asset check: ' + r.error);
    }),
  ]);
  expect((await answer('setGain', [p.src, '1', 0.5], m.store, m.storage)).ok).toBe(true);
  release();
  const result = await pending;
  expect(result.ok).toBe(false);
  expect(result.error).toContain('changed during preparation');
  expect((await answer('workspace', [true], m.store, m.storage)).history).toHaveLength(2);
});

test('late playback preparation revalidates the document before reaching the native engine', async () => {
  const m = memory(),
    p = makeProject();
  p.src = 'local:prepare-race';
  p.assets[0].src = 'app:/data/known.wav';
  m.files.set(p.assets[0].src, new Uint8Array([1]));
  m.put('app:/data/project.json', openDocument(p));
  let release!: () => void, started!: () => void;
  const held = new Promise<void>(r => (release = r)),
    ready = new Promise<void>(r => (started = r));
  let calls = 0;
  const native = {
    available: true,
    later: async (request: any) => {
      if (request.op === 'mediaStatus') {
        started();
        await held;
        return {mediaStatus: true, available: true};
      }
      calls++;
      return {ok: true};
    },
  } as any;
  const pending = Promise.resolve(answer('preparePlayback', [p.src, 0, '', p.src, '', 1], m.store, m.storage, native));
  await Promise.race([
    ready,
    pending.then(r => {
      throw new Error('Preparation finished before the asset check: ' + r.error);
    }),
  ]);
  expect((await answer('setGain', [p.src, '1', 0.5], m.store, m.storage)).ok).toBe(true);
  release();
  const reply = await pending;
  expect(reply.ok).toBe(false);
  expect(reply.error).toContain('changed during playback preparation');
  expect(calls).toBe(0);
});

test('decoded history cache observes external same-size rewrites and captured waveforms keep the heard gain', async () => {
  const m = memory(),
    p = makeProject();
  m.put('app:/data/project.json', openDocument(p));
  expect((await answer('captureNote', [p.src, 0, 2, 2, 3, 'fix', false, true, '', ''], m.store, m.storage)).ok).toBe(
    true,
  );
  const heard = await answer('momentWave', [p.src, 0, 'note', '1', true], m.store, m.storage);
  expect(heard.ok).toBe(true);
  expect(heard.lanes[0].path.length).toBeGreaterThan(0);
  await answer('setGain', [p.src, '1', 0.5], m.store, m.storage);
  const after = await answer('momentWave', [p.src, 1, 'note', '1', true], m.store, m.storage);
  expect(after.lanes).toEqual(heard.lanes);
  const text = JSON.stringify(await storedPacked(m.storage)),
    changed = text.replace('"gain":0.5', '"gain":0.6');
  expect(changed.length).toBe(text.length);
  expect(changed).not.toBe(text);
  m.files.set('app:/data/project.json', new TextEncoder().encode(changed));
  wroteBehind(m.storage, 'app:/data/project.json');
  expect((await answer('workspace', [false], m.store, m.storage)).clips[0].gain).toBe(0.6);
});

test('a take and its waveform reuse the validated snapshot without enumerating unrelated libraries', async () => {
  const m = memory(),
    p = makeProject(),
    reads: string[] = [];
  const read = m.storage.fs.readFile;
  m.storage.fs.readFile = async path => {
    reads.push(path);
    return read(path);
  };
  const plan = await answer(
    'buildAudition',
    [p.src, 0, '1', 'demo-alternate', 'candidate', true, false, '', '', '', 12],
    m.store,
    m.storage,
  );
  expect(plan.ok).toBe(true);
  const owner = `audition:${p.src}:12`;
  const native = {
    available: true,
    later: async () => ({ok: true, source: owner, ready: true}),
  } as any;
  const [ready, wave] = await Promise.all([
    answer('preparePlayback', [p.src, 0, '', owner, plan.spec, 13], m.store, m.storage, native),
    answer(
      'auditionWave',
      [p.src, 0, plan.spec, 'candidate', plan.id, owner, plan.focusStart, plan.focusEnd, plan.focusIds],
      m.store,
      m.storage,
    ),
  ]);
  expect(ready.ok).toBe(true);
  expect(wave.ok).toBe(true);
  expect(wave.lanes.some(lane => !lane.missing && lane.path.length > 0)).toBe(true);
  expect(reads.filter(path => path.includes('sync-audition-'))).toEqual([]);
  expect(reads.filter(path => path.endsWith('/takes.json'))).toHaveLength(1);
});

test('a validated audition still checks for files deleted before playback', async () => {
  const m = memory(),
    p = makeProject();
  p.src = 'local:removed';
  p.assets[0].src = 'app:/data/known.wav';
  m.files.set(p.assets[0].src, new Uint8Array([1]));
  m.put('app:/data/project.json', openDocument(p));
  const plan = await answer(
    'buildAudition',
    [p.src, 0, '1', 'current', 'current', true, false, '', '', '', 1],
    m.store,
    m.storage,
  );
  expect(plan.ok).toBe(true);
  m.files.delete(p.assets[0].src);
  const native = {
    available: true,
    later: async (request: any) => {
      expect(request.op).toBe('mediaStatus');
      return {mediaStatus: true, available: m.files.has(request.paths[0])};
    },
  } as any;
  const ready = await answer(
    'preparePlayback',
    [p.src, 0, '', `audition:${p.src}:1`, plan.spec, 2],
    m.store,
    m.storage,
    native,
  );
  expect(ready.ok).toBe(false);
  expect(ready.error).toContain('unavailable');
});
