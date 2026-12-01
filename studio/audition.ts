import {sliceRenderPlan, clipMix, validMasterGain, GAIN_LIMIT, type RenderPlan} from './mix-controls';
import {z} from 'zod';
import {MAX_CLIPS, changedClipIds, renderSpec, replaceTake, type Project, type Asset, type Document} from './model';
import type {Marker} from './review';

export type AudioPlan = RenderPlan;
export type Audition = {
  focusIds?: string[];
  project?: Project;
  plan: AudioPlan;
  windowStart: number;
  focusStart: number;
  focusEnd: number;
};
const sample = 1 / 44100;

export function windowPlan(project: Project, start: number, end: number, solo = ''): AudioPlan {
  if (![start, end].every(Number.isFinite)) throw new Error('Choose a valid listening range.');
  const first = Math.max(0, start),
    last = Math.min(project.duration, end);
  if (last - first < sample) throw new Error('This listening range has no audio.');
  return sliceRenderPlan(renderSpec(project, solo), first, last);
}

// Candidate audition is a temporary project. It never commits or publishes a choice.
// Both A and B replay the same lead-in; ripple matches the proposed adoption behavior.
export function performancePlan(
  project: Project,
  id: string,
  take: {asset: Asset; sourceStart: number; sourceEnd: number; text: string} | undefined,
  context: boolean,
  ripple: boolean,
  solo = '',
): Audition {
  const clip = project.segments.find(c => c.id === id);
  if (!clip) throw new Error('This passage is no longer in the episode.');
  const asset = take?.asset ?? project.assets.find(a => a.id === clip.assetId)!;
  const first = take?.sourceStart ?? clip.sourceStart,
    last = take?.sourceEnd ?? clip.sourceEnd;
  if (!context)
    return {
      focusIds: [id],
      project: {...project, assets: [...project.assets.filter(a => a.id !== asset.id), asset]},
      plan: {
        duration: last - first,
        clips: [{id: clip.id, src: asset.src, start: 0, sourceStart: first, sourceEnd: last, gain: 1}],
      },
      windowStart: clip.start,
      focusStart: 0,
      focusEnd: last - first,
    };
  let replacement: Project;
  try {
    replacement = take ? replaceTake(project, id, asset, first, last, take.text, ripple) : project;
  } catch (e) {
    if ((e as Error).message.includes('Undo the split'))
      throw new Error('This passage is split. Listen in Isolated voice, or undo the split to compare in the episode.');
    throw e;
  }
  const ordered = [...project.segments].sort((a, b) => a.start - b.start),
    index = ordered.findIndex(c => c.id === id);
  const start = Math.max(0, clip.start - 2, ordered[Math.max(0, index - 1)].start);
  const replaced = replacement.segments.find(c => c.id === id)!;
  const nextId = ordered[index + 1]?.id,
    next = replacement.segments.find(c => c.id === nextId);
  const end = Math.min(replacement.duration, Math.max(replaced.end, next?.end ?? replaced.end), replaced.end + 2);
  return {
    focusIds: [id],
    project: replacement,
    plan: windowPlan(replacement, start, end, solo),
    windowStart: start,
    focusStart: clip.start - start,
    focusEnd: replaced.end - start,
  };
}

export function referencePlan(doc: Document, note: Marker): Audition {
  const anchor = note.anchor;
  if (!anchor) throw new Error('This note has no captured audio revision.');
  const snapshot = doc.states.find(s => s.id === anchor.revision)?.project;
  if (!snapshot) throw new Error('The heard audio revision is unavailable.');
  for (const ref of anchor.references) {
    const clip = snapshot.segments.find(c => c.id === ref.clipId),
      asset = snapshot.assets.find(a => a.id === clip?.assetId);
    if (
      !clip ||
      asset?.src !== ref.src ||
      ref.sourceStart < clip.sourceStart - sample ||
      ref.sourceEnd > clip.sourceEnd + sample
    )
      throw new Error('The captured reference does not match its audio revision.');
  }
  const project = {
    ...snapshot,
    muted: anchor.listening?.muted ?? snapshot.muted,
    segments: snapshot.segments.map(c => ({
      ...c,
      gain: anchor.listening?.gains.find(g => g.clipId === c.id)?.gain ?? c.gain,
    })),
  };
  const start = Math.max(0, note.at - 0.75),
    end = Math.min(snapshot.duration, Math.max(note.end, note.at) + 1.25);
  return {
    focusIds: anchor.references.map(r => r.clipId),
    project,
    plan: windowPlan(project, start, end, anchor.listening?.solo ?? ''),
    windowStart: start,
    focusStart: note.at - start,
    focusEnd: note.end - start,
  };
}

export function validatePlan(value: string, allowedAssets: ReadonlyMap<string, number>): AudioPlan {
  const p = JSON.parse(value) as AudioPlan;
  if (
    !Number.isFinite(p.duration) ||
    p.duration <= 0 ||
    p.duration > 7200 ||
    !Array.isArray(p.clips) ||
    p.clips.length > MAX_CLIPS
  )
    throw new Error('Invalid audition plan.');
  if (
    new Set(p.clips.map(c => c.id)).size !== p.clips.length ||
    p.clips.some(
      c =>
        typeof c.id !== 'string' ||
        !c.id ||
        !['start', 'sourceStart', 'sourceEnd', 'gain'].every(k => Number.isFinite((c as any)[k])) ||
        c.start < 0 ||
        c.sourceStart < 0 ||
        c.sourceEnd <= c.sourceStart ||
        c.gain < 0 ||
        c.gain > GAIN_LIMIT ||
        c.start + c.sourceEnd - c.sourceStart > p.duration + sample ||
        !allowedAssets.has(c.src) ||
        c.sourceEnd > allowedAssets.get(c.src)! + 2 * sample,
    )
  )
    throw new Error('Invalid audition source or timing.');
  const origin = p.origin ?? 0;
  if (!Number.isFinite(origin) || origin < 0 || origin + p.duration > 7200 + 2 * sample)
    throw new Error('Invalid audition clock.');
  if (!validMasterGain(p.master)) throw new Error('Invalid audition master gain.');
  if (p.speech !== undefined) {
    if (
      !Array.isArray(p.speech) ||
      p.speech.length > 2000 ||
      p.speech.some(
        r =>
          !Number.isFinite(r.start) ||
          !Number.isFinite(r.end) ||
          r.start < 0 ||
          r.end <= r.start ||
          r.end > 7200 + 2 * sample,
      )
    )
      throw new Error('Invalid scheduled voice regions.');
  }
  const controls = z
    .object({
      ...clipMix.shape,
      span: z.number().finite().positive().max(7200),
      offset: z.number().finite().nonnegative().max(7200),
    })
    .strict();
  for (const c of p.clips)
    if (c.mix) {
      c.mix = controls.parse(c.mix);
      if (
        c.mix.offset + c.sourceEnd - c.sourceStart > c.mix.span + 2 * sample ||
        c.mix.fadeIn > c.mix.span ||
        c.mix.fadeOut > c.mix.span ||
        (c.mix.duck && p.speech === undefined)
      )
        throw new Error('Invalid clip mix context.');
    }
  return p;
}

function paddedWindow(project: Project, start: number, end: number): AudioPlan {
  if (![start, end].every(Number.isFinite) || start < 0 || end - start < sample || end > 7200)
    throw new Error('Choose a valid history interval.');
  return sliceRenderPlan(renderSpec(project), start, end);
}
export function historyPlan(doc: Document, id: number, before: boolean, context: boolean): Audition {
  const revision = doc.states.find(s => s.id === id),
    parent = doc.states.find(s => s.id === revision?.parent),
    snapshot = before ? parent : revision;
  if (!revision || !snapshot) throw new Error('This history state is unavailable.');
  const extent = Math.max(revision.project.duration, parent?.project.duration ?? 0),
    first = revision.focus?.start ?? 0,
    last = revision.focus?.end ?? extent;
  const start = context && revision.focus ? Math.max(0, first - 2) : 0,
    end = context && revision.focus ? Math.min(extent, Math.max(first + sample, last) + 2, start + 20) : extent;
  return {
    focusIds: parent ? [...changedClipIds(parent.project, revision.project)] : [],
    project: snapshot.project,
    plan: paddedWindow(snapshot.project, start, end),
    windowStart: start,
    focusStart: Math.max(0, Math.min(end - start, first - start)),
    focusEnd: Math.max(0, Math.min(end - start, last - start)),
  };
}
