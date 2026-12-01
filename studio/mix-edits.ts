/**
 * Round 4 (R4a) edit operations on placed audio: clip-relative gain automation, the master (bus) gain and a
 * crossfade between two placed music clips. Each produces ordinary project data (`ClipMix`, `Project.master`),
 * so the app kernel, the native kernel and the service kernel render them identically.
 */
import {
  automationDb,
  automationList,
  editAutomation,
  masterConfig,
  EQUAL_POWER,
  MAX_AUTOMATION_POINTS,
  MAX_SPLICE,
  type AutomationPoint,
  type ClipMix,
} from './mix-controls';
import {editTiming, type Project, type Segment} from './model';

const ROUND = (n: number) => Math.round(n * 1e6) / 1e6;
function clipOf(project: Project, id: string): Segment {
  const clip = project.segments.find(c => c.id === id);
  if (!clip) throw new Error(`Clip ${id} was not found. Read the version again for current clip ids.`);
  return clip;
}

/**
 * Replaces a clip's gain automation from points on the clip's own clock: `at` 0 is where the clip starts on the
 * timeline, whatever its history. A split piece or loop piece keeps its envelope on the original clip's clock
 * (`mix.clock`, so fades, seams and moves stay continuous across pieces); its clock offset is added here, so
 * the stored points are `at + mix.clock.offset`. An empty list clears the moves.
 */
export function editClipAutomation(project: Project, id: string, value: unknown): Project {
  const clip = clipOf(project, id),
    points = automationList.parse(value),
    offset = clip.mix?.clock?.offset ?? 0;
  return editAutomation(project, id, offset ? points.map(p => ({...p, at: ROUND(p.at + offset)})) : points);
}

/** Sets the master (bus) gain in dB (−24 to +12). 0 dB removes it, so the project keeps its original bytes. */
export function editMaster(project: Project, gainDb: number): Project {
  const config = masterConfig.parse({gainDb}),
    {master: _old, ...rest} = project;
  return Math.abs(config.gainDb) < 1e-9 ? rest : {...rest, master: config};
}

/**
 * Moves a clip's mix clock so its own start is clock 0, keeping what it plays: automation (with the level and
 * any ramp in progress at the old offset), the fade-out and the loop seam's fade-out. The fade-in and a seam
 * fade-in at the clip's start are left for the caller to replace.
 */
function startClockAtClip(mix: ClipMix): ClipMix {
  const offset = mix.clock?.offset ?? 0;
  if (!mix.clock || offset <= 0) return mix;
  const next: ClipMix = {...mix, clock: {offset: 0, span: ROUND(mix.clock.span - offset)}};
  if (mix.automation?.length) {
    const before = mix.automation.filter(p => p.at < offset),
      after = mix.automation.filter(p => p.at >= offset).map(p => ({...p, at: ROUND(p.at - offset)})),
      last = before.at(-1),
      level = automationDb(before, offset),
      lead: AutomationPoint[] = [];
    if (last && last.ramp > 0 && offset < last.at + last.ramp)
      lead.push(
        {at: 0, gainDb: level, ramp: 0},
        {at: 0, gainDb: last.gainDb, ramp: ROUND(last.at + last.ramp - offset)},
      );
    else if (Math.abs(level) > 1e-9) lead.push({at: 0, gainDb: level, ramp: 0});
    const automation = [...lead, ...after];
    if (automation.length > MAX_AUTOMATION_POINTS)
      throw new Error('This clip has too many volume moves to crossfade. Clear some moves first.');
    if (automation.length) next.automation = automation;
    else delete next.automation;
  }
  if (mix.splice) {
    const to = ROUND(mix.splice.to - offset);
    if (to <= 0.05) delete next.splice;
    else next.splice = {...mix.splice, from: ROUND(Math.max(0, mix.splice.from - offset)), to};
  }
  return next;
}

/**
 * Crossfades two placed music clips with equal-power fades of `seconds`, exactly as the script's
 * `[MUSIC: New | bed start | crossfade N]`: the incoming clip (`to`) keeps its start and fades in over `seconds`;
 * the outgoing clip (`from`) plays on to `seconds` past that start (extended from its source, or trimmed), fading
 * out. The clips must touch or overlap. Loop seams at the joined edges give way to the crossfade.
 */
export function crossfadeClips(project: Project, fromId: string, toId: string, seconds: number): Project {
  if (fromId === toId) throw new Error('A crossfade joins two different clips.');
  const a = clipOf(project, fromId),
    b = clipOf(project, toId);
  for (const c of [a, b])
    if (c.role !== 'music')
      throw new Error(`Clip ${c.id} is ${c.role ?? 'speech'}, not music. A crossfade joins two music clips.`);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_SPLICE)
    throw new Error(`A crossfade lasts more than 0 and at most ${MAX_SPLICE} seconds.`);
  if (b.start <= a.start) throw new Error(`Clip ${fromId} must start before clip ${toId} to crossfade into it.`);
  if (a.end < b.start - 0.05)
    throw new Error(
      `Clip ${fromId} ends ${(b.start - a.end).toFixed(2)} s before clip ${toId} starts. A crossfade joins touching or overlapping clips: move them together with a timing operation first.`,
    );
  if (b.end - b.start < seconds) throw new Error(`Clip ${toId} is shorter than the ${seconds} s crossfade.`);
  const asset = project.assets.find(x => x.id === a.assetId)!,
    sourceEnd = a.sourceStart + (b.start + seconds - a.start);
  if (sourceEnd > asset.duration + 1e-4)
    throw new Error(
      `Clip ${fromId} has only ${Math.max(0, asset.duration - a.sourceStart - (b.start - a.start)).toFixed(2)} s of audio after clip ${toId} starts; use a shorter crossfade.`,
    );
  // The outgoing clip: extend or trim it (timing keeps its clock and moves an edge seam), then end its clock there.
  const timed = editTiming(project, a.id, a.start, a.sourceStart, sourceEnd),
    out = clipOf(timed, a.id),
    outMix: ClipMix = {...(out.mix ?? {fadeIn: 0, fadeOut: 0}), fadeOut: seconds, curveOut: EQUAL_POWER};
  if (outMix.clock)
    outMix.clock = {offset: outMix.clock.offset, span: ROUND(outMix.clock.offset + out.sourceEnd - out.sourceStart)};
  if (outMix.splice) {
    const to = ROUND(outMix.clock?.span ?? out.end - out.start),
      fadeIn = Math.min(outMix.splice.in, to - outMix.splice.from);
    if (fadeIn > 0) outMix.splice = {...outMix.splice, to, in: ROUND(fadeIn), out: 0};
    else delete outMix.splice;
  }
  // The incoming clip: its clock starts at its own start, so the fade-in lands there.
  const inMix: ClipMix = {...startClockAtClip(b.mix ?? {fadeIn: 0, fadeOut: 0}), fadeIn: seconds, curveIn: EQUAL_POWER};
  if (inMix.splice && inMix.splice.from <= 1e-6) {
    if (inMix.splice.out > 0) inMix.splice = {...inMix.splice, in: 0};
    else delete inMix.splice;
  }
  return {
    ...timed,
    segments: timed.segments.map(c => (c.id === a.id ? {...c, mix: outMix} : c.id === b.id ? {...c, mix: inMix} : c)),
  };
}
