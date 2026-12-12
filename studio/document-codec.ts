import {nextTurn} from './turns';
import {clipMix, masterConfig, GAIN_LIMIT, MAX_MARKER_GAP} from './mix-controls';
import {musicCredit} from './creative-resources';
import {MAX_CLIPS, type Document, type Project, type Segment, type Asset, type Bin, type Snapshot} from './model';
declare const scheduler: {yield(): Promise<void>};
// A saved clip's gain may be +12 dB rounded to 4 places (3.9811): layouts made before `levelGain`
// clamped its rounding (and cloud edits built from them) carry it, and must still open.
const STORED_GAIN_LIMIT = GAIN_LIMIT + 5e-5;
type Content = Omit<Segment, 'start' | 'end'>;
type Entry = [string, number, number];
type Layout =
  | {full: Entry[]}
  | {
      base: string;
      splice?: {at: number; remove: number; insert: Entry[]};
      set: [number, string, number, number][];
      shift: {start: number; end: number; indices: number[]}[];
    };
type Header = Omit<Project, 'segments' | 'assets' | 'bins' | 'revision'> & {binsRef: string};
type StoredAsset = Omit<Asset, 'bins'> & {binsRef: string};
type StoredState = Omit<Snapshot, 'project'> & {header: Header; layout: string; assets: string};
export type PackedDocument = {
  version: 4;
  cursor: number;
  nextId: number;
  nextClipId: number;
  undo: number[];
  redo: number[];
  states: StoredState[];
  clips: Record<string, Content>;
  layouts: Record<string, Layout>;
  assetLists: Record<string, string[]>;
  assets: Record<string, StoredAsset>;
  bins: Record<string, Bin[]>;
};
const message = 'This history archive is incomplete. Its original file has been preserved.';
const fail = (): never => {
  throw new Error(message);
};
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const record = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (s: unknown): s is string => typeof s === 'string' && s.length > 0;
const sample = 3 / 44100;
type EditingContext = {packed: PackedDocument; expanded: Map<string, Segment[]>; canonical: Map<string, string[]>};
type Certificate = {states: Set<StoredState>; expanded: [string, Segment[]][]};
// Reuse is internal to fully validated, immutable editing projects. A certificate
// contains exact stored-state identities, never a claim supplied by file contents.
// Every compact save rebinds project getters to its new decoder: old reader closures
// and their full pool dictionaries must not accumulate across editing generations.
const editingProjects = new WeakMap<Project, {context: EditingContext; stored: StoredState}>();
/** Only projects issued by the immutable editing decoder can share cached content across turns. */
export const isEditingProject = (project: Project) => editingProjects.has(project);
const segmentRecords = new WeakMap<Segment, {content: Content; ref: string}>();
const canonicalRecords = new WeakMap<PackedDocument, Map<string, string[]>>();
const nextRef = (records: object) => Object.keys(records).length;
function encoder(doc: Document, incremental = false) {
  const candidate = incremental ? editingProjects.get(doc.states[0].project)?.context : undefined;
  const seed =
    candidate &&
    doc.states.every(s => !editingProjects.has(s.project) || editingProjects.get(s.project)!.context === candidate)
      ? candidate
      : undefined;
  const clips: Record<string, Content> = {...seed?.packed.clips},
    assets: Record<string, StoredAsset> = {...seed?.packed.assets},
    bins: Record<string, Bin[]> = {...seed?.packed.bins},
    assetLists: Record<string, string[]> = {...seed?.packed.assetLists},
    layouts: Record<string, Layout> = {...seed?.packed.layouts};
  const reused = new Set<StoredState>();
  let work = 0;
  function pool<T extends object>(records: Record<string, T>) {
    const identities = new WeakMap<T, string>(),
      contents = new Map<string, string>();
    let next = nextRef(records);
    for (const [ref, value] of Object.entries(records)) {
      identities.set(value, ref);
      contents.set(JSON.stringify(value), ref);
    }
    return (value: T) => {
      const known = identities.get(value);
      if (known !== undefined) return known;
      const body = JSON.stringify(value);
      let ref = contents.get(body);
      if (ref === undefined) {
        while (Object.hasOwn(records, next.toString(36))) next++;
        ref = (next++).toString(36);
        contents.set(body, ref);
        records[ref] = value;
      }
      identities.set(value, ref);
      return ref;
    };
  }
  const binRef = pool(bins),
    assetRecord = pool(assets),
    assetList = pool(assetLists),
    clipRecord = pool(clips),
    assetRefs = new WeakMap<Asset, string>(),
    clipRefs = new WeakMap<Segment, string>();
  const assetRef = (asset: Asset) => {
    let ref = assetRefs.get(asset);
    if (ref === undefined) {
      const {bins, ...fields} = asset;
      ref = assetRecord({...fields, binsRef: binRef(bins)});
      assetRefs.set(asset, ref);
    }
    return ref;
  };
  const clipRef = (clip: Segment) => {
    const known = segmentRecords.get(clip);
    if (seed && known && Object.hasOwn(clips, known.ref) && clips[known.ref] === known.content) return known.ref;
    let ref = clipRefs.get(clip);
    if (ref === undefined) {
      const {start, end, ...fields} = clip;
      ref = clipRecord(fields);
      clipRefs.set(clip, ref);
    }
    return ref;
  };
  const depths = new Map<string, number>(),
    canonical = new Map<string, string[]>([...(seed?.canonical ?? [])].map(([key, refs]) => [key, refs.slice()])),
    byState = new Map<number, string>(),
    expanded = new Map<string, Entry[]>();
  let nextLayout = nextRef(layouts);
  const depthOf = (ref: string): number => {
    const known = depths.get(ref);
    if (known !== undefined) return known;
    const stored = layouts[ref],
      depth = 'full' in stored ? 0 : depthOf(stored.base) + 1;
    depths.set(ref, depth);
    return depth;
  };
  const remember = (ref: string, entries: Entry[]) => {
    expanded.delete(ref);
    expanded.set(ref, entries);
    while (expanded.size > 4) expanded.delete(expanded.keys().next().value!);
    return entries;
  };
  const expand = (ref: string): Entry[] => {
    const known = expanded.get(ref);
    if (known) return remember(ref, known);
    const stored = layouts[ref];
    if ('full' in stored) return remember(ref, stored.full);
    const result = expand(stored.base).slice();
    if (stored.splice) result.splice(stored.splice.at, stored.splice.remove, ...stored.splice.insert);
    for (const [i, r, start, end] of stored.set) result[i] = [r, start, end];
    for (const shift of stored.shift)
      for (const i of shift.indices) {
        const old = result[i];
        result[i] = [old[0], old[1] + shift.start, old[2] + shift.end];
      }
    return remember(ref, result);
  };
  const digest = (entries: Entry[]) => {
    const body = JSON.stringify(entries);
    let a = 2166136261,
      b = 2246822519;
    for (let i = 0; i < body.length; i++) {
      const c = body.charCodeAt(i);
      a = Math.imul(a ^ c, 16777619);
      b = Math.imul(b ^ c, 3266489917);
    }
    return (a >>> 0).toString(36) + '.' + (b >>> 0).toString(36);
  };
  const equal = (a: Entry[], b: Entry[]) =>
    a.length === b.length && a.every((e, i) => e[0] === b[i][0] && e[1] === b[i][1] && e[2] === b[i][2]);
  const state = (snapshot: Snapshot): StoredState => {
    const known = seed ? editingProjects.get(snapshot.project) : undefined,
      s = known?.stored;
    const metadataKeys = Object.keys(snapshot).filter(k => k !== 'project');
    const storedKeys = s ? Object.keys(s).filter(k => !['header', 'layout', 'assets'].includes(k)) : [];
    if (
      known?.context === seed &&
      s &&
      metadataKeys.length === storedKeys.length &&
      metadataKeys.every(
        k =>
          Object.hasOwn(s, k) &&
          (s as unknown as Record<string, unknown>)[k] === (snapshot as unknown as Record<string, unknown>)[k],
      )
    ) {
      byState.set(snapshot.id, s.layout);
      reused.add(s);
      return s;
    }
    work++;
    const {project, ...meta} = snapshot,
      {segments, assets, bins, revision, ...fields} = project,
      entries: Entry[] = segments.map(c => [clipRef(c), c.start, c.end]),
      key = digest(entries),
      parentRef = byState.get(snapshot.parent ?? -1);
    let ref = canonical.get(key)?.find(r => equal(entries, expand(r))),
      depth = 0;
    if (ref === undefined) {
      while (Object.hasOwn(layouts, nextLayout.toString(36))) nextLayout++;
      ref = (nextLayout++).toString(36);
      if (parentRef === undefined || depthOf(parentRef) >= 49) layouts[ref] = {full: entries};
      else {
        const old = expand(parentRef),
          aligned = old.slice();
        let prefix = 0,
          suffix = 0;
        while (
          prefix < old.length &&
          prefix < entries.length &&
          clips[old[prefix][0]].id === clips[entries[prefix][0]].id
        )
          prefix++;
        while (
          suffix < old.length - prefix &&
          suffix < entries.length - prefix &&
          clips[old[old.length - 1 - suffix][0]].id === clips[entries[entries.length - 1 - suffix][0]].id
        )
          suffix++;
        const remove = old.length - prefix - suffix,
          insert = entries.slice(prefix, entries.length - suffix),
          splice = remove || insert.length ? {at: prefix, remove, insert} : undefined;
        if (splice) aligned.splice(prefix, remove, ...insert);
        const set: [number, string, number, number][] = [],
          groups = new Map<string, {start: number; end: number; indices: number[]}>();
        entries.forEach((entry, i) => {
          const before = aligned[i];
          if (entry[0] !== before[0]) set.push([i, ...entry]);
          else if (entry[1] !== before[1] || entry[2] !== before[2]) {
            const start = entry[1] - before[1],
              end = entry[2] - before[2];
            if (before[1] + start !== entry[1] || before[2] + end !== entry[2]) set.push([i, ...entry]);
            else {
              const key = JSON.stringify([start, end]);
              let group = groups.get(key);
              if (!group) {
                group = {start, end, indices: []};
                groups.set(key, group);
              }
              group.indices.push(i);
            }
          }
        });
        layouts[ref] = {base: parentRef, ...(splice ? {splice} : {}), set, shift: [...groups.values()]};
        depth = depthOf(parentRef) + 1;
      }
      const bucket = canonical.get(key);
      if (bucket) bucket.push(ref);
      else canonical.set(key, [ref]);
      depths.set(ref, depth);
      remember(ref, entries);
    }
    byState.set(snapshot.id, ref);
    return {...meta, header: {...fields, binsRef: binRef(bins)}, layout: ref, assets: assetList(assets.map(assetRef))};
  };
  return {
    state,
    get work() {
      return work;
    },
    certificate: (): Certificate => ({
      states: reused,
      expanded: seed ? [...seed.expanded].filter(([ref]) => layouts[ref] === seed.packed.layouts[ref]) : [],
    }),
    finish: (states: StoredState[]): PackedDocument => {
      let nextClipId = doc.nextClipId || 1;
      if (!doc.nextClipId)
        for (const clip of Object.values(clips)) nextClipId = Math.max(nextClipId, (Number(clip.id) || 0) + 1);
      const packed: PackedDocument = {
        version: 4,
        cursor: doc.cursor,
        nextId: doc.nextId,
        nextClipId,
        undo: doc.undo,
        redo: doc.redo,
        states,
        clips,
        layouts,
        assetLists,
        assets,
        bins,
      };
      canonicalRecords.set(packed, canonical);
      return packed;
    },
  };
}
export function packDocument(doc: Document): PackedDocument {
  const e = encoder(doc);
  return e.finish(doc.states.map(e.state));
}
export async function packDocumentAsync(doc: Document): Promise<PackedDocument> {
  const e = encoder(doc),
    states: StoredState[] = [];
  for (let i = 0; i < doc.states.length; i++) {
    states.push(e.state(doc.states[i]));
    if (i % 4 === 3 && typeof scheduler !== 'undefined') await scheduler.yield();
  }
  return e.finish(states);
}
function decoder(v: PackedDocument, editing = false, certificate?: Certificate) {
  if (
    !v ||
    v.version !== 4 ||
    !Array.isArray(v.states) ||
    !v.states.length ||
    !Number.isSafeInteger(v.cursor) ||
    v.cursor < 0 ||
    v.cursor >= v.states.length ||
    !Number.isSafeInteger(v.nextId) ||
    !Number.isSafeInteger(v.nextClipId) ||
    !record(v.clips) ||
    !record(v.assets) ||
    !record(v.bins) ||
    !record(v.layouts) ||
    !record(v.assetLists)
  )
    return fail();
  const ids = new Set(v.states.map(s => s.id));
  let maximum = -1;
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id < 0) return fail();
    maximum = Math.max(maximum, id);
  }
  if (
    ids.size !== v.states.length ||
    v.nextId <= maximum ||
    v.nextClipId < 1 ||
    !Array.isArray(v.undo) ||
    !Array.isArray(v.redo) ||
    !v.undo.every(id => ids.has(id)) ||
    !v.redo.every(id => ids.has(id))
  )
    return fail();
  const get = <T>(records: Record<string, T>, ref: string): T =>
    typeof ref === 'string' && Object.hasOwn(records, ref) ? records[ref] : fail();
  for (const points of Object.values(v.bins))
    if (
      !Array.isArray(points) ||
      points.some(
        p =>
          !record(p) ||
          !finite(p.start) ||
          !finite(p.end) ||
          p.start < 0 ||
          p.end < p.start ||
          typeof p.path !== 'string',
      )
    )
      return fail();
  let maximumClip = 0;
  for (const clip of Object.values(v.clips)) {
    if (
      !record(clip) ||
      !text(clip.id) ||
      !text(clip.assetId) ||
      typeof clip.speaker !== 'string' ||
      typeof clip.text !== 'string' ||
      ![clip.sourceStart, clip.sourceEnd, clip.gain].every(finite) ||
      clip.sourceStart < 0 ||
      clip.sourceEnd <= clip.sourceStart ||
      clip.gain < 0 ||
      clip.gain > STORED_GAIN_LIMIT
    )
      return fail();
    if (clip.role !== undefined && !['speech', 'music', 'sound'].includes(clip.role)) return fail();
    if (clip.mix !== undefined) {
      const parsed = clipMix.parse(clip.mix);
      if (clip.role !== 'music' && parsed.duck) return fail();
    }
    const numeric = Number(clip.id);
    if (Number.isFinite(numeric)) maximumClip = Math.max(maximumClip, numeric);
  }
  if (v.nextClipId <= maximumClip) return fail();
  const assets: Record<string, Asset> = {};
  for (const [ref, a] of Object.entries(v.assets)) {
    if (!record(a) || !text(a.id) || !text(a.src) || !finite(a.duration) || a.duration <= 0 || a.duration > 7200)
      return fail();
    const {binsRef, ...fields} = a,
      points = get(v.bins, binsRef);
    if (points.some(b => b.end > a.duration + sample)) return fail();
    assets[ref] = {
      ...fields,
      ...(a.credit === undefined ? {} : {credit: Object.freeze(musicCredit.parse(a.credit))}),
      bins: points,
    };
  }
  const lists = new Map<string, Asset[]>(),
    expanded = new Map<string, Segment[]>(certificate?.expanded ?? []),
    checked = new Set<string>(),
    certified = certificate?.states;
  // The new LRU owns these four entries. Retaining the copied list in the getter's
  // environment would otherwise pin four obsolete layouts per save generation.
  if (certificate) certificate.expanded = [];
  if (editing) {
    for (const points of Object.values(v.bins)) {
      for (const point of points) Object.freeze(point);
      Object.freeze(points);
    }
    for (const asset of Object.values(assets)) Object.freeze(asset);
  }
  const assetList = (ref: string) => {
    let list = lists.get(ref);
    if (!list) {
      const refs = get(v.assetLists, ref);
      if (!Array.isArray(refs)) return fail();
      list = refs.map(r => get(assets, r));
      if (new Set(list.map(a => a.id)).size !== list.length) return fail();
      if (editing) Object.freeze(list);
      lists.set(ref, list);
    }
    return list;
  };
  const segment = (entry: Entry): Segment => {
    if (!Array.isArray(entry) || entry.length !== 3) return fail();
    const result = {...get(v.clips, entry[0]), start: entry[1], end: entry[2]};
    if (result.mix) {
      const parsed = clipMix.parse(result.mix);
      if (editing && parsed.automation) {
        for (const point of parsed.automation) Object.freeze(point);
        Object.freeze(parsed.automation);
      }
      if (editing && parsed.splice) Object.freeze(parsed.splice);
      result.mix = Object.freeze({
        ...parsed,
        ...(parsed.duck ? {duck: Object.freeze(parsed.duck)} : {}),
        ...(parsed.clock ? {clock: Object.freeze(parsed.clock)} : {}),
      });
    }
    segmentRecords.set(result, {content: get(v.clips, entry[0]), ref: entry[0]});
    if (editing) Object.freeze(result);
    return result;
  };
  const layout = (ref: string, depth = 0): Segment[] => {
    const known = expanded.get(ref);
    if (known) {
      expanded.delete(ref);
      expanded.set(ref, known);
      return known;
    }
    if (depth >= 50) return fail();
    const stored = get(v.layouts, ref);
    let result: Segment[];
    if ('full' in stored) {
      if (!Array.isArray(stored.full) || stored.full.length > MAX_CLIPS) return fail();
      result = stored.full.map(segment);
    } else {
      result = layout(stored.base, depth + 1).slice();
      if (stored.splice) {
        const sp = stored.splice;
        if (
          !record(sp) ||
          !Number.isInteger(sp.at) ||
          !Number.isInteger(sp.remove) ||
          sp.at < 0 ||
          sp.at > result.length ||
          sp.remove < 0 ||
          sp.remove > result.length - sp.at ||
          !Array.isArray(sp.insert) ||
          result.length - sp.remove + sp.insert.length > MAX_CLIPS
        )
          return fail();
        result.splice(sp.at, sp.remove, ...sp.insert.map(segment));
      }
      const touched = new Set<number>();
      const index = (i: number) => {
        if (!Number.isInteger(i) || i < 0 || i >= result.length || touched.has(i)) return fail();
        touched.add(i);
        return i;
      };
      if (!Array.isArray(stored.set) || !Array.isArray(stored.shift)) return fail();
      for (const [i, r, start, end] of stored.set) result[index(i)] = segment([r, start, end]);
      for (const shift of stored.shift) {
        if (!finite(shift.start) || !finite(shift.end) || !Array.isArray(shift.indices)) return fail();
        for (const i of shift.indices) {
          const at = index(i),
            old = result[at],
            next = {...old, start: old.start + shift.start, end: old.end + shift.end};
          const known = segmentRecords.get(old);
          if (known) segmentRecords.set(next, known);
          if (editing) Object.freeze(next);
          result[at] = next;
        }
      }
    }
    if (
      new Set(result.map(c => c.id)).size !== result.length ||
      result.some(
        c =>
          ![c.start, c.end].every(finite) ||
          c.start < 0 ||
          c.end <= c.start ||
          c.end > 7200 + sample ||
          Math.abs(c.end - c.start - (c.sourceEnd - c.sourceStart)) > sample,
      )
    )
      return fail();
    if (editing) Object.freeze(result);
    expanded.set(ref, result);
    while (expanded.size > 4) expanded.delete(expanded.keys().next().value!);
    return result;
  };
  const source = v.states[0]?.header?.src;
  if (!text(source)) return fail();
  const state = (s: StoredState): Snapshot => {
    if (
      typeof s.label !== 'string' ||
      !record(s.header) ||
      !['title', 'episode', 'provenance', 'showId'].every(k => typeof (s.header as any)[k] === 'string') ||
      (s.parent !== undefined && (!ids.has(s.parent) || s.parent >= s.id))
    )
      return fail();
    const {binsRef, ...fields} = s.header,
      project: Project = {
        ...fields,
        revision: s.id,
        bins: get(v.bins, binsRef),
        get segments() {
          return layout(s.layout);
        },
        assets: assetList(s.assets),
      };
    if (
      project.src !== source ||
      !finite(project.duration) ||
      project.duration <= 0 ||
      project.duration > 7200 ||
      !Array.isArray(project.muted) ||
      project.muted.some(m => typeof m !== 'string') ||
      (project.markers !== undefined &&
        (!Array.isArray(project.markers) ||
          project.markers.length > 2000 ||
          project.markers.some(
            m =>
              !record(m) ||
              Object.keys(m).some(k => !['id', 'kind', 'at', 'label', 'gap'].includes(k)) ||
              !text(m.id) ||
              m.id.length > 64 ||
              (m.kind !== 'ad_break' && m.kind !== 'chapter' && m.kind !== 'gap') ||
              !finite(m.at) ||
              m.at < 0 ||
              m.at > 7200 + sample ||
              typeof m.label !== 'string' ||
              m.label.length > 160 ||
              (m.gap !== undefined && (!finite(m.gap) || m.gap < 0 || m.gap > MAX_MARKER_GAP)),
          ))) ||
      (project.master !== undefined && !masterConfig.safeParse(project.master).success)
    )
      return fail();
    const key = JSON.stringify([s.layout, s.assets, project.duration]);
    if (!certified?.has(s) && !checked.has(key)) {
      const owned = new Map(project.assets.map(a => [a.id, a]));
      for (const c of project.segments) {
        const a = owned.get(c.assetId);
        if (!a || c.sourceEnd > a.duration + sample || c.end > project.duration + sample) return fail();
      }
      checked.add(key);
    }
    if (
      s.focus &&
      (!finite(s.focus.start) ||
        !finite(s.focus.end) ||
        s.focus.start < 0 ||
        s.focus.end < s.focus.start ||
        s.focus.end > 7200 + sample)
    )
      return fail();
    if (
      s.musicImport !== undefined &&
      (!record(s.musicImport) ||
        Object.keys(s.musicImport).some(k => !['requestKey', 'asset', 'clip', 'catalog'].includes(k)) ||
        !text(s.musicImport.requestKey) ||
        s.musicImport.requestKey.length > 128 ||
        !text(s.musicImport.asset) ||
        !/^[a-f0-9-]{36}$/.test(s.musicImport.asset) ||
        !text(s.musicImport.clip) ||
        s.musicImport.clip.length > 160 ||
        !text(s.musicImport.catalog) ||
        !/^[a-f0-9-]{36}$/.test(s.musicImport.catalog))
    )
      return fail();
    if (
      s.agentProposal !== undefined &&
      (!record(s.agentProposal) ||
        Object.keys(s.agentProposal).some(k => !['id', 'digest', 'autoApproval'].includes(k)) ||
        typeof s.agentProposal.id !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s.agentProposal.id) ||
        typeof s.agentProposal.digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(s.agentProposal.digest))
    )
      return fail();
    if (s.agentProposal?.autoApproval !== undefined) {
      const a = s.agentProposal.autoApproval;
      if (
        !record(a) ||
        Object.keys(a).some(k => !['grantId', 'policyRevision', 'kind'].includes(k)) ||
        typeof a.grantId !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(a.grantId) ||
        !Number.isSafeInteger(a.policyRevision) ||
        a.policyRevision < 0 ||
        a.kind !== 'structural-level-v1'
      )
        return fail();
    }
    if (editing) {
      project.muted = project.muted.slice();
      Object.freeze(project.muted);
      if (project.markers) project.markers = Object.freeze(project.markers.map(m => Object.freeze({...m}))) as any;
      if (project.master) project.master = Object.freeze({...project.master});
      Object.freeze(project);
    }
    const {header, layout: _, assets: __, ...meta} = s;
    const snapshot = {...meta, project};
    if (editing) {
      if (snapshot.focus) Object.freeze(snapshot.focus);
      if (snapshot.musicImport) Object.freeze(snapshot.musicImport);
      if (snapshot.agentProposal) {
        if (snapshot.agentProposal.autoApproval) Object.freeze(snapshot.agentProposal.autoApproval);
        Object.freeze(snapshot.agentProposal);
      }
      Object.freeze(snapshot);
    }
    return snapshot;
  };
  return {
    state,
    finish: (states: Snapshot[]): Document => {
      if (editing) {
        const context: EditingContext = {packed: v, expanded, canonical: canonicalRecords.get(v) ?? new Map()};
        for (let i = 0; i < states.length; i++) editingProjects.set(states[i].project, {context, stored: v.states[i]});
      }
      return {
        version: 2,
        cursor: v.cursor,
        nextId: v.nextId,
        nextClipId: v.nextClipId,
        undo: v.undo,
        redo: v.redo,
        states,
      };
    },
  };
}
export function unpackDocument(v: PackedDocument): Document {
  try {
    const d = decoder(v);
    return d.finish(v.states.map(d.state));
  } catch {
    return fail();
  }
}
export async function unpackDocumentAsync(v: PackedDocument): Promise<Document> {
  try {
    const d = decoder(v),
      states: Snapshot[] = [];
    for (let i = 0; i < v.states.length; i++) {
      states.push(d.state(v.states[i]));
      if (i % 16 === 15 && typeof scheduler !== 'undefined') await scheduler.yield();
    }
    return d.finish(states);
  } catch {
    return fail();
  }
}
/** Internal owned-input path: the caller relinquishes its packed records. External
 * files always receive full validation before any reuse certificate is available. */
export function unpackDocumentForEditing(v: PackedDocument): Document {
  try {
    const d = decoder(v, true);
    return d.finish(v.states.map(d.state));
  } catch {
    return fail();
  }
}
export async function unpackDocumentForEditingAsync(v: PackedDocument): Promise<Document> {
  try {
    const d = decoder(v, true),
      states: Snapshot[] = [];
    for (let i = 0; i < v.states.length; i++) {
      states.push(d.state(v.states[i]));
      if (i % 16 === 15 && typeof scheduler !== 'undefined') await scheduler.yield();
    }
    return d.finish(states);
  } catch {
    return fail();
  }
}
async function encodeForEditing(doc: Document) {
  const e = encoder(doc, true),
    states: StoredState[] = [];
  for (const state of doc.states) {
    const before = e.work;
    states.push(e.state(state));
    if (e.work > before && e.work % 4 === 0 && typeof scheduler !== 'undefined') await scheduler.yield();
  }
  return {packed: e.finish(states), certificate: e.certificate()};
}
export async function serializeDocumentAsync(doc: Document) {
  return JSON.stringify((await encodeForEditing(doc)).packed);
}
export async function prepareEditingSave(doc: Document) {
  // Encoding and checking a long episode are each a turn of their own (`turns.ts`). The app database keeps the packed
  // form row by row (document-store.ts), so no whole-document text is made; `body` makes it only when asked.
  const {packed, certificate} = await encodeForEditing(doc);
  await nextTurn();
  const d = decoder(packed, true, certificate),
    states: Snapshot[] = [];
  for (let i = 0; i < packed.states.length; i++) {
    states.push(d.state(packed.states[i]));
    if (!certificate.states.has(packed.states[i]) && i % 16 === 15 && typeof scheduler !== 'undefined')
      await scheduler.yield();
  }
  return {
    packed,
    document: d.finish(states),
    get body() {
      return JSON.stringify(packed);
    },
  };
}

/** Exact immutable editing archives can be fingerprinted without expanding every layout. */
export function archiveForSync(doc: Document): PackedDocument {
  const context = editingProjects.get(doc.states[0]?.project)?.context;
  if (
    context &&
    context.packed.states.length === doc.states.length &&
    doc.states.every(s => {
      const known = editingProjects.get(s.project);
      return (
        Object.isFrozen(s) &&
        known?.context === context &&
        Object.keys(s).filter(k => k !== 'project').length ===
          Object.keys(known.stored).filter(k => !['header', 'layout', 'assets'].includes(k)).length &&
        Object.keys(s)
          .filter(k => k !== 'project')
          .every(
            k =>
              (s as unknown as Record<string, unknown>)[k] === (known.stored as unknown as Record<string, unknown>)[k],
          )
      );
    })
  )
    return {
      ...context.packed,
      cursor: doc.cursor,
      nextId: doc.nextId,
      nextClipId: doc.nextClipId ?? context.packed.nextClipId,
      undo: doc.undo.slice(),
      redo: doc.redo.slice(),
    };
  return packDocument(doc);
}
