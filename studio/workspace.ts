import {playbackIndex} from './playback-index';
import type {Project, Segment, Bin, EpisodeMarker} from './model';
declare const scheduler: {yield(): Promise<void>};
import {
  emptyReview,
  projection,
  noteStatus,
  pendingCount,
  deliveryIndex,
  isEmptyNote,
  noteDeliveries,
  type DeliveryIndex,
  type Review,
} from './review';
import {isDemoSource} from './demo';
import {lineLabel, scriptLineOf} from './line-label';
export {emptyReview, type Review, type Marker} from './review';
/** A moment as the transport shows it: 0:11, or 1:02:05 past an hour. */
export function clockLabel(seconds: number) {
  const s = Math.max(0, Math.floor(seconds)),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    r = s % 60;
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(r).padStart(2, '0')}`;
}
/** When notes were sent, in the person's own time zone and locale. One formatter serves every label: making one
 * costs far more than formatting, and a review lists a label per receipt. */
let sentFormat: Intl.DateTimeFormat | undefined;
export function sentLabel(created: number) {
  sentFormat ??= new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return sentFormat.format(new Date(created));
}
// A sent or ready-to-send note in editor language: who and when ("Maya · 0:11"); the take,
// source window and listening revision stay in the package the agent receives.
function sentNote(m: import('./review').Marker, review?: Review, index?: DeliveryIndex) {
  const speakers = [...new Set(m.anchor?.references.map(r => r.speaker) || [])],
    place = speakers.length ? speakers.join(' & ') : m.anchor?.listening?.playing ? 'Silence' : '';
  return {
    change: review
      ? m.deleted
        ? 'Withdrawn'
        : noteDeliveries(review, m, index).length > 0
          ? 'Updated'
          : 'New'
      : 'Delivered',
    id: m.id,
    kind: m.kind,
    comment: m.comment,
    quote: m.anchor?.references.map(a => a.text).join(' / ') || '',
    reference: place ? `${place} · ${clockLabel(m.at)}` : clockLabel(m.at),
    deleted: !!m.deleted,
  };
}
type Sample = {at: number; height: number};
type Geometry = {path: string; peak: number; peakLabel: string};
// Only frozen inputs are memoized; parsed source points are bounded independently
// of the number of media assets retained by history.
const stableBins = new WeakSet<Bin[]>(),
  samplesLRU = new Map<Bin[], Sample[]>();
const geometryCache = new WeakMap<Segment, {bins: Bin[]; value: Geometry}>();
function immutableBins(bins: Bin[]) {
  if (stableBins.has(bins)) return true;
  if (Object.isFrozen(bins) && bins.every(Object.isFrozen)) {
    stableBins.add(bins);
    return true;
  }
  return false;
}
function sourceSamples(bins: Bin[], parsed: () => void) {
  const stable = immutableBins(bins),
    hit = stable ? samplesLRU.get(bins) : undefined;
  if (hit) {
    samplesLRU.delete(bins);
    samplesLRU.set(bins, hit);
    return hit;
  }
  parsed();
  const points = bins.flatMap(bin =>
    Array.from(bin.path.matchAll(/M([\d.]+),([\d.]+)v([\d.]+)/g), m => ({
      at: bin.start + (Number(m[1]) / 100) * (bin.end - bin.start),
      height: Number(m[3]),
    })),
  );
  if (stable) {
    samplesLRU.set(bins, points);
    while (samplesLRU.size > 32) samplesLRU.delete(samplesLRU.keys().next().value!);
  }
  return points;
}
function clipRow(
  project: Project,
  review: Review,
  s: Segment,
  asset: Project['assets'][number],
  tint: string,
  noteCount: number,
  samples: () => Sample[],
) {
  const stable = Object.isFrozen(s) && immutableBins(asset.bins),
    known = stable ? geometryCache.get(s) : undefined;
  let geometry = known?.bins === asset.bins ? known.value : undefined;
  if (!geometry) {
    const peaks = samples().filter(p => p.at >= s.sourceStart && p.at <= s.sourceEnd),
      peak = peaks.reduce((max, p) => Math.max(max, p.height / 76), 0),
      stride = Math.max(1, Math.ceil(peaks.length / 160));
    const reduced = Array.from({length: Math.ceil(peaks.length / stride)}, (_, i) =>
      peaks.slice(i * stride, (i + 1) * stride).reduce((best, p) => (p.height > best.height ? p : best)),
    );
    const path = reduced
      .map(p => {
        const x = ((p.at - s.sourceStart) / Math.max(0.001, s.sourceEnd - s.sourceStart)) * 100;
        return `M${x.toFixed(2)},${(40 - p.height / 2).toFixed(2)}v${p.height.toFixed(2)}`;
      })
      .join(' ');
    geometry = {path, peak, peakLabel: peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)} dB` : 'Silence'};
    if (stable) geometryCache.set(s, {bins: asset.bins, value: geometry});
  }
  // Music clips play a library track, never a script line.
  const scriptLine = scriptLineOf(project, asset),
    line = s.role === 'music' ? '' : scriptLine;
  const {mix, role, ...visible} = s;
  return {
    ...visible,
    waveIndex: 0,
    noteCount,
    line,
    lineLabel: lineLabel(line, s.id),
    takeAvailable: (isDemoSource(project.src) && s.id === '1') || scriptLine !== '',
    takeLabel: asset.id.includes('@') && asset.id !== 'demo@original' ? 'Adopted performance' : 'Original performance',
    sourceDuration: asset.duration,
    path: geometry.path,
    tint,
    direction: review.directions[s.id] || '',
    peak: geometry.peak,
    peakLabel: geometry.peakLabel,
  };
}
export function buildWorkspace(project: Project, review: Review, include: (clip: Segment) => boolean = () => true) {
  const delivered = deliveryIndex(review);
  const segments = project.segments.filter(include),
    needed = new Set(segments.map(c => c.assetId));
  const active = review.markers.filter(m => !m.deleted),
    locations = new Map(active.map(m => [m.id, projection(project, m)])),
    counts = new Map<string, number>();
  for (const m of active) {
    const id = locations.get(m.id)?.clipId;
    if (id) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const speakerCounts = new Map<string, number>();
  for (const clip of project.segments) speakerCounts.set(clip.speaker, (speakerCounts.get(clip.speaker) || 0) + 1);
  const speakers = [...speakerCounts.keys()];
  const palette = [
    'track.mint',
    'track.blue',
    'track.coral',
    'track.lilac',
    'track.gold',
    'track.teal',
    'track.rose',
    'track.lime',
  ];
  const tintFor = (speaker: string) =>
    palette[
      speaker === 'Maya'
        ? 0
        : speaker === 'Eli'
          ? 1
          : [...speaker].reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) >>> 0, 0) % palette.length
    ];
  const tracks = speakers.map(speaker => ({
    id: speaker,
    speaker,
    count: speakerCounts.get(speaker)!,
    tint: tintFor(speaker),
  }));
  const samples = new Map(
    project.assets
      .filter(a => needed.has(a.id))
      .map(asset => [
        asset.id,
        asset.bins.flatMap(bin =>
          Array.from(bin.path.matchAll(/M([\d.]+),([\d.]+)v([\d.]+)/g), m => ({
            at: bin.start + (Number(m[1]) / 100) * (bin.end - bin.start),
            height: Number(m[3]),
          })),
        ),
      ]),
  );
  const assetsById = new Map(project.assets.map(a => [a.id, a])),
    tintsBySpeaker = new Map(tracks.map(t => [t.speaker, t.tint]));
  const clips = segments.map(s =>
    clipRow(
      project,
      review,
      s,
      assetsById.get(s.assetId)!,
      tintsBySpeaker.get(s.speaker)!,
      counts.get(s.id) || 0,
      () => samples.get(s.assetId)!,
    ),
  );
  // A note names the script line it is on ("L6"), as notes and agents refer to lines: the lines of the audio it
  // captured (a range over two lines reads "L6–L7"), so a music bed under the line, a split piece or copy, or an
  // earlier take whose clip is gone still names its line. Older notes without captured audio fall back to the clip
  // they land on. Music, the demo and recordings have no line.
  const lineByClip = new Map<string, string>();
  const noteLine = (note: import('./review').Marker, clipId: string) => {
    const captured = [
      ...new Set(
        (note.anchor?.references ?? []).map(r => Number(scriptLineOf(project, {id: r.assetId}))).filter(n => n > 0),
      ),
    ].sort((a, b) => a - b);
    if (captured.length)
      return captured.length === 1 ? `L${captured[0]}` : `L${captured[0]}–L${captured[captured.length - 1]}`;
    if (!clipId) return '';
    if (!lineByClip.size)
      for (const c of project.segments)
        lineByClip.set(c.id, c.role === 'music' ? '' : scriptLineOf(project, assetsById.get(c.assetId) ?? {id: ''}));
    const line = lineByClip.get(clipId) ?? '';
    return line && lineLabel(line, line);
  };
  const step = project.duration > 60 ? Math.ceil(project.duration / 60) * 10 : 5;
  const ticks = Array.from({length: Math.floor(project.duration / step) + 1}, (_, i) => i * step);
  return {
    source: project.src,
    revision: project.revision,
    scoreRows: scoreRows(clips, project.markers),
    episodeMarkers: episodeMarkers(project),
    tracks,
    clips,
    ticks,
    markers: active.map((m, index) => {
      const projected = locations.get(m.id)!;
      return {
        previousId: active[index - 1]?.id || '',
        nextId: active[index + 1]?.id || '',
        id: m.id,
        at: projected.at,
        end: projected.end,
        kind: m.kind,
        comment: m.comment,
        context: projected.context,
        previous: projected.previous,
        anchorLabel: projected.anchorLabel,
        clipId: projected.clipId,
        lineLabel: noteLine(m, projected.clipId),
        quote: m.anchor?.references.map(r => r.text).join(' / ') || '',
        delivery: noteStatus(review, m, delivered),
        version: m.version || 1,
        last: index === active.length - 1,
        referenceAvailable: !!m.anchor,
        empty: isEmptyNote(m),
      };
    }),
    muted: project.muted,
    unsent: pendingCount(review, delivered),
    deletedCount: review.markers.filter(m => m.deleted).length,
    emptyCount: active.filter(isEmptyNote).length,
    lastReceipt: (review.receipts || []).at(-1)?.created || 0,
    deliveryCount: (review.receipts || []).length,
    receipts: (review.receipts || []).map(r => ({
      id: r.id,
      revision: r.revision,
      label: `${r.notes.length} ${r.notes.length === 1 ? 'note' : 'notes'}`,
      sent: sentLabel(r.created),
      notes: (r.snapshot || []).map(m => sentNote(m)),
    })),
    pendingNotes: (review.pending?.payload.notes || []).map((m: import('./review').Marker) =>
      sentNote(m, review, delivered),
    ),
    pendingRevision: review.pending?.payload.revision ?? -1,
    pendingDelivery: !!review.pending,
    pendingAttempted: !!review.pending?.attempted,
    pendingId: review.pending?.id || '',
  };
}

type ScoreRowSource<T> = {id: string; kind: string; clip: T; markerIndex?: number};
/** Intro, passages with episode markers (ad breaks, chapters, gaps) before the passage they precede, footer. */
function scoreRows<T extends {id: string; start: number}>(
  clips: T[],
  markers: EpisodeMarker[] = [],
): ScoreRowSource<T>[] {
  if (!clips.length) return [];
  const rows: ScoreRowSource<T>[] = [{id: 'intro', kind: 'intro', clip: clips[0]}];
  let next = 0;
  const flush = (until: number) => {
    while (next < markers.length && markers[next].at <= until + 1e-6) {
      rows.push({id: `m-${markers[next].id}`, kind: markers[next].kind, clip: clips[0], markerIndex: next});
      next++;
    }
  };
  for (const clip of clips) {
    flush(clip.start);
    rows.push({id: `p${clip.id}`, kind: 'passage', clip});
  }
  flush(Infinity);
  rows.push({id: 'footer', kind: 'footer', clip: clips[0]});
  return rows;
}
function episodeMarkers(project: Project) {
  return (project.markers ?? []).map(m => ({
    id: m.id,
    kind: m.kind,
    label: m.label,
    at: m.at,
    gap: m.gap ?? 0,
    title:
      m.kind === 'ad_break'
        ? m.label
          ? `Ad break · ${m.label}`
          : 'Ad break'
        : m.kind === 'gap'
          ? `Silence · ${Number((m.gap ?? 0).toFixed(2))} s`
          : `Chapter · ${m.label}`,
  }));
}
async function buildUncachedWorkspaceAsync(
  project: Project,
  review: Review,
  include: (clip: Segment) => boolean = () => true,
) {
  const segments = project.segments.filter(include);
  if (segments.length <= 32) return buildWorkspace(project, review, include);
  const metadata = buildWorkspace(project, review, () => false),
    clips: ReturnType<typeof buildWorkspace>['clips'] = [];
  const assets = new Map(project.assets.map(a => [a.id, a])),
    tints = new Map(metadata.tracks.map(t => [t.speaker, t.tint])),
    counts = new Map<string, number>();
  for (const note of metadata.markers) if (note.clipId) counts.set(note.clipId, (counts.get(note.clipId) || 0) + 1);
  const localSamples = new Map<Bin[], Sample[]>();
  let rows = 0,
    parsed = 0;
  for (const segment of segments) {
    const asset = assets.get(segment.assetId)!;
    const samples = () => {
      let known = localSamples.get(asset.bins);
      if (!known) {
        known = sourceSamples(asset.bins, () => {
          parsed++;
        });
        localSamples.set(asset.bins, known);
        while (localSamples.size > 32) localSamples.delete(localSamples.keys().next().value!);
      } else {
        localSamples.delete(asset.bins);
        localSamples.set(asset.bins, known);
      }
      return known;
    };
    clips.push(
      clipRow(project, review, segment, asset, tints.get(segment.speaker)!, counts.get(segment.id) || 0, samples),
    );
    // Bound a turn for many distinct recordings as well as repeated-source scores.
    if (++rows >= 128 || parsed >= 24) {
      if (typeof scheduler !== 'undefined') await scheduler.yield();
      rows = 0;
      parsed = 0;
    }
  }
  return {...metadata, clips, scoreRows: scoreRows(clips, project.markers)};
}

/**
 * Compact score rows reference the single clip array, carrying each envelope once. `spoken` names the clips
 * playback follows (the spoken lines): in a pause between lines the playing passage stays the line just heard,
 * not the music bed under it, so the score does not jump to the music and back at every line.
 */
export function workspaceView(workspace: Awaited<ReturnType<typeof buildWorkspaceAsync>>, spoken?: Set<string>) {
  const waves: string[] = [],
    indices = new Map<string, number>();
  const clips = workspace.clips.map(clip => {
    let waveIndex = indices.get(clip.path);
    if (waveIndex === undefined) {
      waveIndex = waves.length;
      waves.push(clip.path);
      indices.set(clip.path, waveIndex);
    }
    return {...clip, path: '', waveIndex};
  });
  return {
    ...workspace,
    clips,
    waves,
    playback: playbackIndex(
      spoken?.size ? clips.filter(c => spoken.has(c.id)) : clips,
      Math.max(0, ...clips.map(c => c.end)),
    ),
    scoreRows: (() => {
      let passage = 0;
      return workspace.scoreRows.map(r => ({
        id: r.id,
        kind: r.kind,
        clipIndex: r.kind === 'passage' ? passage++ : 0,
        markerIndex: r.markerIndex ?? 0,
      }));
    })(),
  };
}

const allClips = (_clip: Segment) => true;
const audioRows = new WeakMap<Project, Promise<ReturnType<typeof buildWorkspace>>>();
/** Review typing reuses immutable audio geometry; only note/direction metadata changes. */
export async function buildWorkspaceAsync(
  project: Project,
  review: Review,
  include: (clip: Segment) => boolean = allClips,
) {
  if (include !== allClips) return buildUncachedWorkspaceAsync(project, review, include);
  let pending = audioRows.get(project);
  if (!pending) {
    pending = buildUncachedWorkspaceAsync(project, emptyReview());
    audioRows.set(project, pending);
    const own = pending;
    void pending.catch(() => {
      if (audioRows.get(project) === own) audioRows.delete(project);
    });
  }
  const base = await pending,
    metadata = buildWorkspace(project, review, () => false),
    counts = new Map<string, number>();
  for (const note of metadata.markers) if (note.clipId) counts.set(note.clipId, (counts.get(note.clipId) || 0) + 1);
  const clips = base.clips.map(c => ({
    ...c,
    noteCount: counts.get(c.id) || 0,
    direction: review.directions[c.id] || '',
  }));
  return {...metadata, clips, scoreRows: scoreRows(clips, project.markers)};
}
