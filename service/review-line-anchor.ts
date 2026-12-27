/**
 * DEV-84: where a new review note about script lines sits in a project, and the audio it is about.
 * Pure: the caller reads the project, parses the lines and times, and stores the note.
 */
import {reviewLineClips} from '../studio/line-label';
import type {Project} from '../studio/model';
import {capture, type NoteAnchor} from '../studio/review';
import {cloudMarker} from '../studio/sync-format';
import {Invalid} from './errors';

/** One sample: less than this is rounding, not audio. */
const SAMPLE = 1 / 44100;
/** The delivery format's clip id limit (`feedbackInput`), shorter than the sync format's. */
const CLIP_ID_MAX = 128;

/**
 * The range and heard-audio anchor of a note on `lineIds` ("12", as Pod Bot counts them), as if the owner had marked
 * that range while paused. Without a range (or with a point, which may be a stale time) it runs from the first
 * line's start to the last one's end. A range may be part of the lines or add context around them, but must
 * reach every line; it stops at the episode's end.
 */
export function reviewLineAnchor(
  project: Project,
  lineIds: string[],
  times: {at?: number; end?: number},
): {at: number; end: number; anchor: NoteAnchor} {
  const lines = [...new Set(lineIds)];
  if (!lines.length) throw new Invalid('Name at least one script line.', {code: 'no_lines'});
  const range = explicitRange(times),
    {selected: clips} = reviewLineClips(project, lines, range?.at);
  const missing = lines.filter(line => !clips.get(line)!.length);
  if (missing.length)
    throw new Invalid(`Not in this episode's timeline: line ${missing.join(', ')}.`, {
      code: 'line_not_in_timeline',
      details: {lineIds: missing},
    });

  const spoken = [...clips.values()].flat(),
    start = range?.at ?? Math.min(...spoken.map(c => c.start)),
    end = Math.min(project.duration, range?.end ?? Math.max(...spoken.map(c => c.end)));
  const missed = lines.filter(
    line => !clips.get(line)!.some(c => Math.min(c.end, end) - Math.max(c.start, start) > SAMPLE),
  );
  if (missed.length)
    throw new Invalid(`The range does not reach line ${missed.join(', ')}. Leave out at and end to use whole lines.`, {
      code: 'range_misses_line',
      details: {
        lines: missed.map(line => ({lineId: line, clips: clips.get(line)!.map(c => ({start: c.start, end: c.end}))})),
      },
    });

  const note = capture(project, start, start, end, 'fix', false, true),
    anchor = withinClips(project, note.anchor!);
  // A note that the devices' strict formats refuse would block their sync, so it is never made.
  const checked = cloudMarker.safeParse({...note, id: 'note', anchor});
  if (!checked.success || anchor.listening!.gains.some(g => g.clipId.length > CLIP_ID_MAX))
    throw new Invalid('The audio of these lines cannot be kept with a note.', {
      code: 'invalid_anchor',
      cause: checked.error,
    });
  return {at: note.at, end: note.end, anchor};
}

/** The caller's range, or null for none or a point. */
function explicitRange({at, end}: {at?: number; end?: number}) {
  if (at === undefined && end === undefined) return null;
  if (at === undefined || !Number.isFinite(at) || at < 0 || (end !== undefined && !(Number.isFinite(end) && end >= at)))
    throw new Invalid('Give at, in seconds from the episode start, and an end that is not before it.', {
      code: 'invalid_range',
    });
  return end === undefined || end - at <= SAMPLE ? null : {at, end};
}

/**
 * The anchor without rounding noise. A neighbour touched by less than a sample was not heard, and would name a
 * wrong line. Clip and source lengths may differ by up to three samples, but a reference may pass its clip's
 * source by only one.
 */
function withinClips(project: Project, anchor: NoteAnchor): NoteAnchor {
  const clips = new Map(project.segments.map(c => [c.id, c])),
    references = anchor.references
      .map(r => {
        const c = clips.get(r.clipId)!;
        return {...r, sourceEnd: Math.min(r.sourceEnd, c.sourceEnd)};
      })
      .filter(r => r.sourceEnd - r.sourceStart > SAMPLE),
    kept = new Set(references.map(r => r.clipId));
  return {
    ...anchor,
    references,
    heard: {...anchor.heard!, clips: anchor.heard!.clips.filter(c => c.sourceEnd - c.sourceStart > SAMPLE)},
    listening: {...anchor.listening!, gains: anchor.listening!.gains.filter(g => kept.has(g.clipId))},
  };
}
