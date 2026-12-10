import {segmentMix, mergedSpeech, GAIN_LIMIT, type ClipMix, type RenderPlan} from './mix-controls';
import {dbToGain, rebaseSplice, type MasterConfig} from './mix-controls';
import type {MusicCredit} from './creative-resources';
import fixture from './fixture.json';
import {unpackDocument, type PackedDocument} from './document-codec';
import {DEMO_SOURCE} from './demo';
import {nextTurn} from './turns';
import {stableJSON} from './stable-json';

export type Bin = {id: number; start: number; end: number; path: string};
export type Asset = {id: string; src: string; duration: number; bins: Bin[]; credit?: MusicCredit};
export type Segment = {
  id: string;
  speaker: string;
  text: string;
  start: number;
  end: number;
  gain: number;
  assetId: string;
  sourceStart: number;
  sourceEnd: number;
  role?: 'speech' | 'music' | 'sound';
  mix?: ClipMix;
};
/**
 * Episode-level point markers from script cues: mid-roll ad seams, chapters and true-silence gaps. Exports
 * read them from the project: chapters become MP3 chapters, ad breaks are listed separately (`adBreaks`).
 */
export type EpisodeMarker = {
  id: string;
  kind: 'ad_break' | 'chapter' | 'gap';
  at: number;
  label: string;
  gap?: number;
};
export type Project = {
  showId: string;
  title: string;
  episode: string;
  provenance: string;
  duration: number;
  src: string;
  revision: number;
  segments: Segment[];
  bins: Bin[];
  assets: Asset[];
  muted: string[];
  /** Absent on projects without cues, so their bytes and hashes are unchanged. */
  markers?: EpisodeMarker[];
  /** R4a: master (bus) gain on the summed mix. Absent is 0 dB, so older projects keep their bytes and hashes. */
  master?: MasterConfig;
};
export type Snapshot = {
  id: number;
  label: string;
  project: Project;
  parent?: number;
  focus?: {start: number; end: number};
  musicImport?: {requestKey: string; asset: string; clip: string; catalog: string};
  agentProposal?: {
    id: string;
    digest: string;
    autoApproval?: {grantId: string; policyRevision: number; kind: 'structural-level-v1'};
  };
};
export type Document = {
  version: 2;
  cursor: number;
  nextId: number;
  nextClipId?: number;
  states: Snapshot[];
  undo: number[];
  redo: number[];
};
export const MAX_CLIPS = 2000;
export function assertClipCapacity(project: Project, adding = 1) {
  if (project.segments.length + adding > MAX_CLIPS)
    throw new Error(
      'This episode has reached 2,000 clips. Remove a clip before splitting, duplicating or importing another recording.',
    );
}

// Bins drawn from a peaks list, kept while that list lives: an open draws each line's twice (the
// layout, then its take) and may draw them ahead in short turns (`drawPeakBins`).
const drawnBins = new WeakMap<number[], Map<number, Bin[]>>();
export function peakBins(peaks: number[], duration: number): Bin[] {
  const drawn = drawnBins.get(peaks)?.get(duration);
  if (drawn) return drawn.map(b => ({...b}));
  const bins = drawBins(peaks, duration);
  if (!drawnBins.has(peaks)) drawnBins.set(peaks, new Map());
  drawnBins.get(peaks)!.set(duration, bins);
  return bins.map(b => ({...b}));
}
/** Draws the bins of many peak lists ahead of a layout that needs them, a few per turn. */
export async function drawPeakBins(lists: {peaks: number[]; duration: number}[]) {
  for (let i = 0; i < lists.length; i++) {
    peakBins(lists[i].peaks, lists[i].duration);
    if (i % 8 === 7) await nextTurn();
  }
}
function drawBins(peaks: number[], duration: number): Bin[] {
  return Array.from({length: 12}, (_, id) => {
    const values = peaks.slice(Math.floor((id * peaks.length) / 12), Math.floor(((id + 1) * peaks.length) / 12));
    const path = values
      .map((p, i) => {
        const h = Math.max(2, p * 76);
        return `M${((i * 100) / values.length).toFixed(2)},${(40 - h / 2).toFixed(2)}v${h.toFixed(2)}`;
      })
      .join(' ');
    return {id, start: (id * duration) / 12, end: ((id + 1) * duration) / 12, path};
  });
}
export function makeProject(data = fixture, src = DEMO_SOURCE): Project {
  const bins = peakBins(data.peaks, data.duration);
  return {
    showId: '1',
    title: data.title,
    episode: data.episode,
    provenance: data.provenance,
    duration: data.duration,
    src,
    revision: 0,
    bins,
    assets: [{id: 'original', src, duration: data.duration, bins}],
    muted: [],
    segments: data.segments.map(s => ({...s, assetId: 'original', sourceStart: s.start, sourceEnd: s.end})),
  };
}
export function migrateProject(value: Project): Project {
  return {
    ...value,
    showId: value.showId || '',
    muted: value.muted || [],
    assets: value.assets || [{id: 'original', src: value.src, duration: value.duration, bins: value.bins}],
    segments: value.segments.map(s => ({
      ...s,
      assetId: s.assetId || 'original',
      sourceStart: s.sourceStart ?? s.start,
      sourceEnd: s.sourceEnd ?? s.end,
    })),
  };
}
function clipCounter(projects: Project[]) {
  let next = 1;
  for (const p of projects) for (const c of p.segments) next = Math.max(next, (Number(c.id) || 0) + 1);
  return next;
}
export function openDocument(value?: Document | Project | PackedDocument): Document {
  if (value && 'version' in value && value.version === 4) return unpackDocument(value);
  if (value && 'states' in value)
    return {
      ...value,
      nextClipId: value.nextClipId ?? clipCounter(value.states.map(s => s.project)),
      states: value.states.map(s => ({...s, project: migrateProject(s.project)})),
    };
  const project = migrateProject(value || makeProject());
  return {
    version: 2,
    cursor: 0,
    nextId: project.revision + 1,
    nextClipId: clipCounter([project]),
    states: [{id: project.revision, label: 'Original session', project}],
    undo: [],
    redo: [],
  };
}
export const currentProject = (doc: Document) => doc.states[doc.cursor].project;
function sameSegment(a: Segment, b: Segment) {
  return (
    a.id === b.id &&
    a.speaker === b.speaker &&
    a.text === b.text &&
    a.assetId === b.assetId &&
    a.start === b.start &&
    a.end === b.end &&
    a.sourceStart === b.sourceStart &&
    a.sourceEnd === b.sourceEnd &&
    a.gain === b.gain &&
    a.role === b.role &&
    JSON.stringify(a.mix) === JSON.stringify(b.mix)
  );
}
function sameProject(a: Project, b: Project) {
  return (
    a.src === b.src &&
    a.showId === b.showId &&
    a.title === b.title &&
    a.episode === b.episode &&
    a.provenance === b.provenance &&
    a.duration === b.duration &&
    a.assets === b.assets &&
    a.bins === b.bins &&
    a.muted.length === b.muted.length &&
    a.muted.every((m, i) => m === b.muted[i]) &&
    (a.master?.gainDb ?? 0) === (b.master?.gainDb ?? 0) &&
    // Round 6: a marker edit (an ad break moved) is a change, so a markers-only version is taken, not dropped.
    (a.markers === b.markers || JSON.stringify(a.markers ?? []) === JSON.stringify(b.markers ?? [])) &&
    a.segments.length === b.segments.length &&
    a.segments.every((c, i) => sameSegment(c, b.segments[i]))
  );
}
export function changedClipIds(before: Project, after: Project) {
  const old = new Map(before.segments.map(c => [c.id, c])),
    next = new Map(after.segments.map(c => [c.id, c]));
  return new Set(
    [...old.keys(), ...next.keys()].filter(id => {
      const a = old.get(id),
        b = next.get(id),
        speaker = a?.speaker || b!.speaker;
      return !a || !b || !sameSegment(a, b) || before.muted.includes(speaker) !== after.muted.includes(speaker);
    }),
  );
}
export function affectedRange(before: Project, after: Project) {
  const changed = changedClipIds(before, after),
    clips = [...before.segments, ...after.segments].filter(c => changed.has(c.id));
  return {
    start: clips.length ? Math.min(...clips.map(c => c.start)) : 0,
    end: clips.length ? Math.max(...clips.map(c => c.end)) : after.duration,
  };
}
export function historyEntries(doc: Document) {
  const children = new Map<number, Snapshot[]>();
  for (const s of doc.states)
    if (s.parent !== undefined) {
      let list = children.get(s.parent);
      if (!list) {
        list = [];
        children.set(s.parent, list);
      }
      list.push(s);
    }
  return doc.states.map(s => ({
    id: s.id,
    previousId: s.parent ?? -1,
    children: (children.get(s.id) || []).map(c => ({id: c.id, label: c.label})),
    branch: s.parent !== undefined && (children.get(s.parent) || []).length > 1,
    label: s.label,
    active: s.id === currentProject(doc).revision,
    parent: s.parent ?? -1,
    start: s.focus?.start ?? 0,
    end: s.focus?.end ?? s.project.duration,
    duration: s.project.duration,
  }));
}
export function commit(doc: Document, project: Project, label: string, preserveImportedIds = false): Document {
  assertClipCapacity(project, 0);
  if (sameProject(currentProject(doc), project)) return doc;
  const id = doc.nextId;
  const previousIds = new Set(currentProject(doc).segments.map(s => s.id));
  let clipId = doc.nextClipId ?? clipCounter(doc.states.map(s => s.project));
  // Sync imports already resolved competing identities and retain their original IDs.
  const segments = project.segments.map(s =>
    preserveImportedIds || previousIds.has(s.id) ? s : {...s, id: String(clipId++)},
  );
  if (preserveImportedIds) clipId = Math.max(clipId, clipCounter([project]));
  return {
    ...doc,
    cursor: doc.states.length,
    nextId: id + 1,
    nextClipId: clipId,
    undo: [...doc.undo, doc.states[doc.cursor].id],
    redo: [],
    states: [
      ...doc.states,
      {
        id,
        label,
        parent: currentProject(doc).revision,
        focus: affectedRange(currentProject(doc), {...project, segments}),
        project: {...project, segments, revision: id},
      },
    ],
  };
}
// A new edit after restoring history preserves the abandoned branch as a snapshot.
export function restore(doc: Document, id: number): Document {
  const cursor = doc.states.findIndex(s => s.id === id);
  if (cursor < 0) throw new Error('That revision is unavailable.');
  return {...doc, cursor, undo: [...doc.undo, doc.states[doc.cursor].id], redo: []};
}
export function stepHistory(doc: Document, direction: string): Document {
  const stack = direction === 'undo' ? doc.undo : doc.redo;
  if (!stack.length) return doc;
  const cursor = doc.states.findIndex(s => s.id === stack[stack.length - 1]);
  const current = doc.states[doc.cursor].id;
  return {
    ...doc,
    cursor,
    undo: direction === 'undo' ? doc.undo.slice(0, -1) : [...doc.undo, current],
    redo: direction === 'redo' ? doc.redo.slice(0, -1) : [...doc.redo, current],
  };
}
function clipFor(project: Project, id: string): Segment {
  const clip = project.segments.find(s => s.id === id);
  if (!clip) throw new Error('Select an audio clip first.');
  return clip;
}
const finite = (n: number) => Number.isFinite(n);
const roundTime = (n: number) => Math.round(n * 44100) / 44100;
function withClips(project: Project, segments: Segment[]): Project {
  return {...project, segments, duration: Math.max(0.1, ...segments.map(s => s.end))};
}
export function editGain(project: Project, id: string, gain: number): Project {
  clipFor(project, id);
  if (!finite(gain) || gain < 0 || gain > GAIN_LIMIT) throw new Error('Volume must be between 0% and +12 dB (398%).');
  return {
    ...project,
    revision: project.revision + 1,
    segments: project.segments.map(s => (s.id === id ? {...s, gain} : s)),
  };
}
export function editTiming(
  project: Project,
  id: string,
  start: number,
  sourceStart: number,
  sourceEnd: number,
): Project {
  const clip = clipFor(project, id),
    asset = project.assets.find(a => a.id === clip.assetId)!;
  if (
    ![start, sourceStart, sourceEnd].every(finite) ||
    start < 0 ||
    sourceStart < 0 ||
    sourceEnd > asset.duration + 0.0001 ||
    sourceEnd - sourceStart < 0.05 ||
    start + sourceEnd - sourceStart > 7200
  )
    throw new Error(
      'Use a nonnegative position and a source range of at least 0.05 seconds within the recording. Sessions can be up to 2 hours.',
    );
  const roundedStart = roundTime(start),
    roundedIn = roundTime(sourceStart),
    roundedOut = roundTime(Math.min(asset.duration, sourceEnd));
  const duration = roundedOut - roundedIn,
    oldOffset = clip.mix?.clock?.offset ?? 0,
    offset = Math.max(0, oldOffset + roundedIn - clip.sourceStart),
    span = Math.max(clip.mix?.clock?.span ?? duration, offset + duration),
    mix = clip.mix?.clock ? {...clip.mix, clock: span <= 7200 ? {offset, span} : undefined} : undefined;
  // R4a: a loop seam on the piece's old edges follows the trimmed edges (rebaseSplice), keeping key order.
  if (mix?.splice) {
    const splice = rebaseSplice(
      mix.splice,
      {from: oldOffset, to: oldOffset + clip.sourceEnd - clip.sourceStart},
      {from: offset, to: offset + duration},
    );
    if (splice) mix.splice = splice;
    else delete mix.splice;
  }
  const next = {
    ...clip,
    start: roundedStart,
    end: roundTime(roundedStart + duration),
    sourceStart: roundedIn,
    sourceEnd: roundedOut,
    ...(mix ? {mix} : {}),
  };
  return withClips(
    project,
    project.segments.map(s => (s.id === id ? next : s)),
  );
}
const nextId = (p: Project) => String(Math.max(0, ...p.segments.map(s => Number(s.id) || 0)) + 1);
export function splitClip(project: Project, id: string, at: number): Project {
  assertClipCapacity(project);
  const clip = clipFor(project, id);
  if (!finite(at) || at - clip.start < 0.05 || clip.end - at < 0.05)
    throw new Error('Place the playhead inside the clip, at least 0.05 seconds from either edge.');
  const time = roundTime(at),
    sourceAt = clip.sourceStart + time - clip.start;
  return withClips(
    project,
    project.segments.flatMap(s =>
      s.id !== id
        ? [s]
        : [
            {
              ...s,
              end: time,
              sourceEnd: sourceAt,
              ...(s.mix
                ? {
                    mix: {
                      ...s.mix,
                      clock: {span: s.mix.clock?.span ?? s.end - s.start, offset: s.mix.clock?.offset ?? 0},
                    },
                  }
                : {}),
            },
            {
              ...s,
              id: nextId(project),
              start: time,
              sourceStart: sourceAt,
              text: `${s.text} (split continuation)`,
              ...(s.mix
                ? {
                    mix: {
                      ...s.mix,
                      clock: {
                        span: s.mix.clock?.span ?? s.end - s.start,
                        offset: (s.mix.clock?.offset ?? 0) + time - s.start,
                      },
                    },
                  }
                : {}),
            },
          ],
    ),
  );
}
export function duplicateClip(project: Project, id: string): Project {
  assertClipCapacity(project);
  const clip = clipFor(project, id);
  let speaker = `${clip.speaker} copy`,
    i = 2;
  while (project.segments.some(s => s.speaker === speaker)) speaker = `${clip.speaker} copy ${i++}`;
  return withClips(project, [...project.segments, {...clip, id: nextId(project), speaker}]);
}
export function removeClip(project: Project, id: string): Project {
  clipFor(project, id);
  if (project.segments.length === 1) throw new Error('Keep at least one clip in this session.');
  return withClips(
    project,
    project.segments.filter(s => s.id !== id),
  );
}
export function appendAsset(project: Project, asset: Asset, name: string): Project {
  assertClipCapacity(project);
  if (!finite(asset.duration) || asset.duration < 0.05 || asset.duration > 7200)
    throw new Error('Import a recording between 0.05 seconds and 2 hours.');
  let speaker = name.replace(/\.[^.]+$/, '').slice(0, 80) || 'Imported audio',
    i = 2;
  const base = speaker;
  while (project.segments.some(s => s.speaker === speaker)) speaker = `${base} ${i++}`;
  return withClips(
    {
      ...project,
      provenance: project.provenance.includes('imported audio')
        ? project.provenance
        : `${project.provenance} · includes imported audio`,
      assets: [...project.assets, asset],
    },
    [
      ...project.segments,
      {
        id: nextId(project),
        speaker,
        text: name,
        start: 0,
        end: asset.duration,
        gain: 1,
        assetId: asset.id,
        sourceStart: 0,
        sourceEnd: asset.duration,
      },
    ],
  );
}
export function renderSpec(project: Project, solo = ''): RenderPlan {
  const assets = new Map(project.assets.map(a => [a.id, a.src])),
    ducked = project.segments.some(c => c.role === 'music' && c.mix?.duck);
  return {
    duration: project.duration,
    ...(ducked ? {origin: 0, speech: mergedSpeech(project, solo)} : {}),
    ...(project.master?.gainDb ? {master: dbToGain(project.master.gainDb)} : {}),
    clips: project.segments.map(s => {
      const mix = segmentMix(s);
      return {
        id: s.id,
        src: assets.get(s.assetId)!,
        start: s.start,
        sourceStart: s.sourceStart,
        sourceEnd: s.sourceEnd,
        gain: project.muted.includes(s.speaker) || (solo && solo !== s.speaker) ? 0 : s.gain,
        ...(mix ? {mix} : {}),
      };
    }),
  };
}

export function replaceTake(
  project: Project,
  id: string,
  asset: Asset,
  sourceStart: number,
  sourceEnd: number,
  text: string,
  ripple: boolean,
): Project {
  const clip = clipFor(project, id),
    duration = sourceEnd - sourceStart;
  const base = (value: string) => value.replace(/(?: \(split continuation\))+$/, '');
  if (
    project.segments.some(
      s =>
        s.id !== id &&
        s.assetId === clip.assetId &&
        s.speaker === clip.speaker &&
        base(s.text) === base(clip.text) &&
        (s.text.endsWith(' (split continuation)') || clip.text.endsWith(' (split continuation)')),
    )
  )
    throw new Error('Undo the split or remove its other pieces before replacing the full performance.');
  if (
    ![asset.duration, sourceStart, sourceEnd].every(finite) ||
    sourceStart < 0 ||
    duration < 0.05 ||
    sourceEnd > asset.duration + 0.0001
  )
    throw new Error('The selected take has invalid audio bounds.');
  const existing = project.assets.find(a => a.id === asset.id);
  // Key order is not identity: a stored take asset may list its fields in another order than the app builds them.
  if (existing && stableJSON(existing) !== stableJSON(asset))
    throw new Error('An immutable take asset changed. Refresh before adopting it.');
  const delta = duration - (clip.end - clip.start);
  const segments = project.segments.map(s =>
    s.id === id
      ? {...s, assetId: asset.id, sourceStart, sourceEnd, end: roundTime(s.start + duration), text}
      : ripple && s.start >= clip.end
        ? {...s, start: roundTime(s.start + delta), end: roundTime(s.end + delta)}
        : s,
  );
  if (segments.some(s => s.end > 7200)) throw new Error('This take would extend the session beyond 2 hours.');
  return withClips({...project, assets: existing ? project.assets : [...project.assets, asset]}, segments);
}
