import {CUE_MUSIC_DEFAULTS, loopCrossfade, seamPlan} from '../studio/episode-project';
import {mergedSpeech} from '../studio/mix-controls';
import {MAX_CLIPS, peakBins, type Project, type Segment} from '../studio/model';
import {loopRegion} from '../studio/music-loops';
import {stableJSON} from '../studio/stable-json';
import {Conflict, Invalid} from './errors';
import type {MusicCatalog} from './production';

type Track = NonNullable<ReturnType<MusicCatalog['record']>>;
const near = (a: number, b: number) => Math.abs(a - b) <= 2 / 44100;
function envelope(s: Segment) {
  const {clock: _, splice: __, ...mix} = s.mix ?? {fadeIn: 0, fadeOut: 0};
  return mix;
}

/** Loop pieces restart at the same in point. A manual split shares the clock but continues in the source. */
export function musicBed(project: Project, target: {clip?: string; at?: number; fromTrack?: string}) {
  const {clip, at, fromTrack} = target;
  if ((clip === undefined) === (at === undefined)) throw new Invalid('Pass exactly one of clip or at.');
  const hits = project.segments.filter(s =>
    clip !== undefined ? s.id === clip : s.role === 'music' && s.start <= at! && s.end > at!,
  );
  const chosen = hits[0];
  if (!chosen) {
    if (clip !== undefined) throw new Invalid('That clip is absent from live.', {code: 'clip_not_in_live'});
    throw new Invalid('No music plays at that second.', {code: 'no_music_at'});
  }
  if (chosen.role !== 'music') throw new Invalid('Choose a music clip.', {code: 'not_music'});
  const clock = chosen.mix?.clock;
  const bed = clock
    ? project.segments
        .filter(
          s =>
            s.role === 'music' &&
            s.assetId === chosen.assetId &&
            s.speaker === chosen.speaker &&
            s.mix?.clock &&
            near(s.mix.clock.span, clock.span) &&
            near(s.start - s.mix.clock.offset, chosen.start - clock.offset) &&
            near(s.sourceStart, chosen.sourceStart),
        )
        .sort((a, b) => a.start - b.start)
    : [chosen];
  if (hits.some(s => !bed.includes(s)))
    throw new Invalid('More than one cue plays here. Pass clip instead.', {code: 'ambiguous_clip'});
  if (fromTrack && chosen.assetId !== fromTrack)
    throw new Conflict('The selected clip uses a different track.', {code: 'wrong_track'});
  // Do not fill deliberate holes, flatten per-piece edits or discard an outer crossfade.
  const first = bed[0],
    last = bed.at(-1)!;
  if (
    first.mix?.splice?.in ||
    last.mix?.splice?.out ||
    bed.some((s, i) => {
      const splice = s.mix?.splice,
        offset = s.mix?.clock?.offset ?? 0;
      if (
        splice &&
        ((splice.in && !near(splice.from, offset)) || (splice.out && !near(splice.to, offset + s.end - s.start)))
      )
        return true;
      if (!i) return false;
      const prev = bed[i - 1],
        overlap = prev.end - s.start;
      return (
        !near(overlap, prev.mix?.splice?.out ?? 0) ||
        !near(overlap, s.mix?.splice?.in ?? 0) ||
        s.end <= prev.end ||
        s.gain !== first.gain ||
        stableJSON(envelope(s)) !== stableJSON(envelope(first))
      );
    })
  )
    throw new Conflict(
      'The bed has separate piece edits or broken seams. Restore a continuous, consistently mixed bed before replacing it.',
      {code: 'edited_music_bed'},
    );
  return bed;
}

const MIN_PIECE = 0.05;

function placement(project: Project, start: number, seconds: number, available: number) {
  if (seconds <= available + 1e-9) return {seam: 0, offsets: [{offset: 0}]};
  // Leave room for both fades even when a gap moves a join earlier.
  const seam = Math.min(loopCrossfade(available), (available * (1 - CUE_MUSIC_DEFAULTS.seamWindowShare)) / 2);
  if (seam < MIN_PIECE) {
    // The usual trimmed tail can be shorter than the editor allows. Space full plays evenly
    // from the first to the last start, with no more than half a play overlapping on either side
    // of a middle piece. Two plays alone can overlap for longer.
    const distance = seconds - available,
      joins = Math.min(
        Math.ceil(distance / (available - seam)),
        Math.max(1, Math.floor((2 * distance + 1e-9) / available)),
      ),
      step = distance / joins;
    return {seam: available - step, offsets: Array.from({length: joins + 1}, (_, i) => ({offset: i * step}))};
  }
  const offsets = seamPlan(
    seconds,
    available,
    seam,
    mergedSpeech(project).map(v => [v.start - start, v.end - start]),
    (project.markers ?? []).filter(m => m.kind === 'gap').map(m => [m.at - start, m.at - start + (m.gap ?? 0)]),
  );
  return {seam, offsets};
}

/** Replace only this placement. Keep the original envelope clock even for a trimmed or split clip. */
export function replaceMusic(project: Project, bed: Segment[], track: Track, trackStart: number, gain: number) {
  const first = bed[0],
    start = first.start,
    end = bed.at(-1)!.end,
    seconds = end - start,
    sourceLimit = loopRegion({inPoint: trackStart}, track).end,
    // Subtracting the requested last 50 ms can leave e.g. 0.04999999999999982 seconds.
    sourceStart = sourceLimit - trackStart < MIN_PIECE ? Math.max(0, trackStart - 1e-12) : trackStart,
    available = sourceLimit - sourceStart;
  if (available < MIN_PIECE)
    throw new Invalid('Leave at least 0.05 seconds of track after trackStart.', {code: 'invalid_track_start'});
  const capacity = MAX_CLIPS - project.segments.length + bed.length;
  const tooMany = () =>
    new Invalid('This track would exceed the episode clip limit. Choose a longer region.', {code: 'too_many_clips'});
  if (seconds > capacity * available + 1e-9) throw tooMany();
  const {seam, offsets} = placement(project, start, seconds, available);
  if (offsets.length > capacity) throw tooMany();
  const looped = offsets.length > 1,
    origin = first.mix?.clock?.offset ?? 0,
    span = first.mix?.clock?.span ?? seconds,
    keepClock = looped || origin !== 0 || !near(span, seconds);
  const pieces = offsets.map(({offset}, i): Segment => {
    const next = offsets[i + 1],
      stop = next ? next.offset + seam : seconds;
    return {
      ...first,
      id: bed[i]?.id ?? '',
      assetId: track.id,
      text: track.credit.title,
      gain,
      start: start + offset,
      end: next ? start + stop : end,
      sourceStart,
      sourceEnd: stop - offset >= available - 1e-9 ? sourceLimit : sourceStart + (stop - offset),
      mix: {
        ...envelope(first),
        ...(keepClock ? {clock: {offset: origin + offset, span}} : {}),
        ...(looped ? {splice: {from: origin + offset, to: origin + stop, in: i ? seam : 0, out: next ? seam : 0}} : {}),
      },
    };
  });
  const removed = new Set(bed);
  const segments = project.segments.flatMap(s => (s === first ? pieces : removed.has(s) ? [] : [s]));
  const existing = project.assets.find(a => a.id === track.id);
  if (existing && existing.src !== track.src) throw new Conflict('That asset id already identifies another recording.');
  const assets = project.assets.filter(a => a.id !== first.assetId || segments.some(s => s.assetId === a.id));
  if (!existing)
    assets.push({
      id: track.id,
      src: track.src,
      duration: track.duration,
      bins: peakBins(track.peaks, track.duration),
      credit: track.credit,
    });
  return {
    project: {...project, assets, segments},
    index: segments.indexOf(pieces[0]),
    count: pieces.length,
    span: {start, end, seconds},
    looped,
    trimmed: !looped && seconds < available - 1e-9,
  };
}
