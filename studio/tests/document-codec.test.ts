import {test, expect} from 'bun:test';
import {makeProject, openDocument, commit, restore, editGain, replaceTake, currentProject, splitClip} from '../model';
import {packDocument, unpackDocument} from '../document-codec';
test('interned history roundtrips every branch, source, order and undo position', () => {
  const p = makeProject();
  let doc = commit(openDocument(p), editGain(p, '2', 0.5), 'Quiet Eli');
  doc = commit(restore(doc, 0), splitClip(p, '1', 2), 'Split another branch');
  const asset = {...p.assets[0], id: 'new-take', src: 'another.wav'};
  doc = commit(doc, replaceTake(currentProject(doc), '2', asset, 0, 2, 'Alternate', true), 'Take');
  const raw = JSON.stringify(packDocument(doc)),
    restored = unpackDocument(JSON.parse(raw));
  expect(restored).toEqual(doc);
  expect(restored.states[0].project.assets[0]).toBe(restored.states[1].project.assets[0]);
  expect(restored.states[0].project.segments[0]).toBe(restored.states[1].project.segments[0]);
  const broken = JSON.parse(raw);
  broken.layouts[broken.states[0].layout].full[0][0] = 'missing';
  expect(() => unpackDocument(broken)).toThrow('preserved');
});
test('500 revisions share large immutable waveform content rather than serializing it 500 times', () => {
  const p = makeProject();
  let doc = openDocument(p);
  for (let i = 0; i < 500; i++) doc = commit(doc, editGain(currentProject(doc), '2', i % 2 ? 0.5 : 0.6), 'Volume');
  const expanded = JSON.stringify(doc).length,
    packed = packDocument(doc),
    compact = JSON.stringify(packed).length;
  expect(Object.keys(packed.assets)).toHaveLength(1);
  expect(Object.keys(packed.bins)).toHaveLength(1);
  expect(compact).toBeLessThan(expanded / 10);
  expect(unpackDocument(packed)).toEqual(doc);
  console.log(JSON.stringify({revisions: doc.states.length, expandedBytes: expanded, packedBytes: compact}));
});
test('a two-thousand-clip five-hundred-state archive retains structure within a bounded serialized size', () => {
  const p = makeProject(),
    base = {...p, segments: Array.from({length: 2000}, (_, i) => ({...p.segments[i % 4], id: String(i + 1)}))};
  let doc = openDocument(base);
  for (let i = 0; i < 500; i++) doc = commit(doc, editGain(currentProject(doc), '2', i % 2 ? 0.5 : 0.6), 'Volume');
  const start = performance.now(),
    packed = packDocument(doc),
    serialized = JSON.stringify(packed),
    decoded = unpackDocument(JSON.parse(serialized));
  expect(serialized.length).toBeLessThan(10_000_000);
  expect(decoded.states).toHaveLength(501);
  expect(currentProject(decoded).segments).toHaveLength(2000);
  expect(decoded.states[0].project.segments[1].gain).toBe(1);
  console.log(
    JSON.stringify({
      clips: 2000,
      revisions: 501,
      archiveBytes: serialized.length,
      roundtripMs: Math.round(performance.now() - start),
    }),
  );
});

test('ripple-heavy mixed history stores timing deltas and bounded checkpoint chains', async () => {
  const {workbenchFixture} = await import('../workbench-fixture');
  const {editTiming, appendAsset} = await import('../model');
  const {packDocumentAsync, unpackDocumentAsync} = await import('../document-codec');
  let doc = openDocument(workbenchFixture(60));
  for (let i = 0; i < 500; i++) {
    const p = currentProject(doc);
    const next =
      i % 10 < 7
        ? replaceTake(p, '1', {...p.assets[0], id: `take-${i}`}, 0, i % 2 ? 5.5 : 6, `Performance ${i}`, true)
        : i % 10 === 7
          ? editTiming(p, '2', p.segments[1].start + 0.125, p.segments[1].sourceStart, p.segments[1].sourceEnd)
          : i % 10 === 8
            ? editGain(p, '2', p.segments[1].gain === 0.4 ? 0.6 : 0.4)
            : appendAsset(p, {...p.assets[0], id: `import-${i}`}, `Import ${i}`);
    doc = commit(doc, next, 'Mixed edit');
  }
  let yielded = false;
  (globalThis as any).scheduler = {
    yield: async () => {
      yielded = true;
    },
  };
  try {
    const encoded = await packDocumentAsync(doc),
      body = JSON.stringify(encoded),
      decoded = await unpackDocumentAsync(JSON.parse(body));
    expect(yielded).toBe(true);
    expect(body.length).toBeLessThan(4_000_000);
    expect(decoded.states).toHaveLength(501);
    expect(currentProject(decoded)).toEqual(currentProject(doc));
    expect(decoded.states[200].project).toEqual(doc.states[200].project);
    expect(Object.getOwnPropertyDescriptor(decoded.states[200].project, 'segments')?.get).toBeDefined();
    const repacked = packDocument(decoded);
    expect(unpackDocument(repacked).states[0].project).toEqual(doc.states[0].project);
    expect(currentProject(decoded)).toEqual(currentProject(doc));
    for (const layout of Object.values(encoded.layouts)) {
      let l = layout,
        depth = 0;
      while ('base' in l) {
        l = encoded.layouts[l.base];
        depth++;
      }
      expect(depth).toBeLessThan(50);
    }
    console.log(
      JSON.stringify({
        fixture: '500 mixed ripple, move, volume and import edits',
        clips: currentProject(doc).segments.length,
        revisions: 501,
        archiveBytes: body.length,
        contentRecords: Object.keys(encoded.clips).length,
        layouts: Object.keys(encoded.layouts).length,
      }),
    );
  } finally {
    delete (globalThis as any).scheduler;
  }
}, 30000);

test('malformed current archives reject identity, timing, membership and source errors without writes', async () => {
  const {unpackDocumentAsync} = await import('../document-codec');
  const valid = packDocument(openDocument(makeProject())),
    mutations = [
      (v: any) => (v.nextClipId = 1),
      (v: any) =>
        Object.values(v.clips).forEach((c: any) => {
          c.assetId = 'missing';
        }),
      (v: any) =>
        Object.values(v.clips).forEach((c: any) => {
          c.sourceEnd = -1;
        }),
      (v: any) => (v.layouts[v.states[0].layout].full[0][1] = -1),
      (v: any) => (v.states[0].header.duration = null),
      (v: any) => (v.assets = null),
      (v: any) => (v.undo = [999999]),
    ];
  for (const change of mutations) {
    const value = JSON.parse(JSON.stringify(valid));
    change(value);
    await expect(unpackDocumentAsync(value)).rejects.toThrow('preserved');
  }
});

test('structural split and remove histories use bounded splice checkpoints', async () => {
  const {workbenchFixture} = await import('../workbench-fixture'),
    {removeClip} = await import('../model');
  for (const operation of ['split', 'remove']) {
    let doc = openDocument(workbenchFixture(60));
    for (let i = 0; i < 500; i++) {
      const p = currentProject(doc),
        clip = p.segments.find(c => c.end - c.start >= 0.3)!;
      doc = commit(
        doc,
        operation === 'split' ? splitClip(p, clip.id, (clip.start + clip.end) / 2) : removeClip(p, clip.id),
        operation,
      );
    }
    const packed = packDocument(doc),
      body = JSON.stringify(packed),
      decoded = unpackDocument(JSON.parse(body));
    expect(Object.values(packed.layouts).filter(l => 'full' in l).length).toBeLessThanOrEqual(11);
    expect(body.length).toBeLessThan(3_000_000);
    expect(currentProject(decoded)).toEqual(currentProject(doc));
    expect(decoded.states[200].project).toEqual(doc.states[200].project);
    console.log(
      JSON.stringify({operation, states: 501, clips: currentProject(doc).segments.length, bytes: body.length}),
    );
  }
});
test('digest collisions compare actual layouts and branch parents reconstruct after eviction', () => {
  const p = makeProject();
  let doc = openDocument(p);
  for (let i = 0; i < 90; i++) doc = commit(doc, editGain(currentProject(doc), '2', i % 2 ? 0.3 : 0.7), 'Gain');
  doc = commit(restore(doc, 20), splitClip(doc.states[20].project, '1', 2), 'Old branch');
  const imul = Math.imul;
  let packed;
  try {
    Math.imul = () => 0;
    packed = packDocument(doc);
  } finally {
    Math.imul = imul;
  }
  expect(unpackDocument(packed!)).toEqual(doc);
});

test('malformed splice, ancestry and overlapping timing updates preserve the original archive', () => {
  const p = makeProject(),
    doc = commit(openDocument(p), splitClip(p, '1', 2), 'Split'),
    valid = packDocument(doc);
  const mutations = [
    (v: any) => (v.layouts[v.states[1].layout].base = v.states[1].layout),
    (v: any) => (v.layouts[v.states[1].layout].splice.at = -1),
    (v: any) => (v.layouts[v.states[1].layout].splice.remove = 9999),
    (v: any) => (v.layouts[v.states[1].layout].splice.insert[0][0] = 'missing'),
    (v: any) => (v.layouts[v.states[1].layout].shift = [{start: 0, end: 0, indices: [0]}]),
    (v: any) => (v.states[1].parent = 1),
    (v: any) => v.assetLists[v.states[1].assets].push(v.assetLists[v.states[1].assets][0]),
    (v: any) => (v.states[1].label = null),
  ];
  for (const mutate of mutations) {
    const value = JSON.parse(JSON.stringify(valid));
    mutate(value);
    expect(() => unpackDocument(value)).toThrow('preserved');
  }
});

test('a saved clip at +12 dB rounded to 4 places (3.9811) still opens; louder still is refused', () => {
  const at = (gain: number) => {
    const project = makeProject();
    return openDocument({...project, segments: project.segments.map((c, i) => (i ? c : {...c, gain}))});
  };
  expect(unpackDocument(JSON.parse(JSON.stringify(packDocument(at(3.9811))))).states[0].project.segments[0].gain).toBe(
    3.9811,
  );
  expect(() => unpackDocument(JSON.parse(JSON.stringify(packDocument(at(3.99)))))).toThrow('incomplete');
});
