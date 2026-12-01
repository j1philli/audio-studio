import type {Project} from './model';
import {buildWorkspace, buildWorkspaceAsync, type Review} from './workspace';
export function windowBounds(duration: number, start: number, span: number) {
  const length = Math.max(0.05, Math.min(duration, Number.isFinite(span) ? span : duration));
  const first = Math.max(0, Math.min(duration - length, Number.isFinite(start) ? start : 0));
  return {start: first, end: first + length, span: length};
}
declare const scheduler: {yield(): Promise<void>};
type Clip = ReturnType<typeof buildWorkspace>['clips'][number];
function timelineClip(clip: Clip, bounds: ReturnType<typeof windowBounds>) {
  const first = Math.max(clip.start, bounds.start),
    last = Math.min(clip.end, bounds.end);
  // Overview uses accurate event geometry; local detail adds the cropped envelope.
  const path =
    bounds.span > 120
      ? ''
      : Array.from(clip.path.matchAll(/M([\d.]+),([\d.]+)v([\d.]+)/g), m => ({
          at: clip.start + (Number(m[1]) / 100) * (clip.end - clip.start),
          y: m[2],
          height: m[3],
        }))
          .filter(p => p.at >= first && p.at <= last)
          .map(p => `M${(((p.at - first) / (last - first)) * 100).toFixed(2)},${p.y}v${p.height}`)
          .join(' ');
  return {
    id: clip.id,
    clip: {...clip, path: ''},
    left: (first - bounds.start) / bounds.span,
    width: (last - first) / bounds.span,
    path,
  };
}
function arrangementView(
  project: Project,
  workspace: ReturnType<typeof buildWorkspace>,
  bounds: ReturnType<typeof windowBounds>,
  clips: ReturnType<typeof timelineClip>[],
) {
  const raw = bounds.span / 7,
    power = 10 ** Math.floor(Math.log10(raw)),
    unit = raw / power,
    step = (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power;
  const ticks = Array.from(
    {length: Math.ceil(bounds.span / step) + 1},
    (_, i) => Math.round((Math.ceil(bounds.start / step) + i) * step * 44100) / 44100,
  ).filter(t => t <= bounds.end + 0.00001);
  return {
    ...bounds,
    clips,
    ticks,
    largeTicks: ticks.filter((_, i) => i % 3 === 0),
    lanes: workspace.tracks.map(t => ({...t, clips: clips.filter(c => c.clip.speaker === t.speaker)})),
    total: project.segments.length,
  };
}
export function buildArrangement(project: Project, review: Review, start: number, span: number) {
  const bounds = windowBounds(project.duration, start, span),
    workspace = buildWorkspace(project, review, c => c.end > bounds.start && c.start < bounds.end);
  return arrangementView(
    project,
    workspace,
    bounds,
    workspace.clips.map(c => timelineClip(c, bounds)),
  );
}
export async function buildArrangementAsync(project: Project, review: Review, start: number, span: number) {
  const bounds = windowBounds(project.duration, start, span),
    workspace = await buildWorkspaceAsync(project, review, c => c.end > bounds.start && c.start < bounds.end),
    clips: ReturnType<typeof timelineClip>[] = [];
  for (let i = 0; i < workspace.clips.length; i++) {
    clips.push(timelineClip(workspace.clips[i], bounds));
    if (i % 24 === 23 && typeof scheduler !== 'undefined') await scheduler.yield();
  }
  return arrangementView(project, workspace, bounds, clips);
}
export function dragTiming(
  clip: {start: number; sourceStart: number; sourceEnd: number; sourceDuration: number},
  kind: string,
  delta: number,
) {
  if (!Number.isFinite(delta)) throw new Error('Invalid clip movement.');
  const length = clip.sourceEnd - clip.sourceStart;
  if (kind === 'move')
    return {
      start: Math.max(0, Math.min(7200 - length, clip.start + delta)),
      sourceStart: clip.sourceStart,
      sourceEnd: clip.sourceEnd,
    };
  if (kind === 'in') {
    const sourceStart = Math.max(
      Math.max(0, clip.sourceStart - clip.start),
      Math.min(clip.sourceEnd - 0.05, clip.sourceStart + delta),
    );
    return {start: clip.start + sourceStart - clip.sourceStart, sourceStart, sourceEnd: clip.sourceEnd};
  }
  if (kind === 'out')
    return {
      start: clip.start,
      sourceStart: clip.sourceStart,
      sourceEnd: Math.max(
        clip.sourceStart + 0.05,
        Math.min(clip.sourceDuration, 7200 - clip.start + clip.sourceStart, clip.sourceEnd + delta),
      ),
    };
  throw new Error('Choose a clip edge or move handle.');
}

/** Native lanes reference the one clip array instead of serializing it twice. */
export function compactArrangement(value: Awaited<ReturnType<typeof buildArrangementAsync>>) {
  const positions = new Map(value.clips.map((c, i) => [c.id, i]));
  return {
    ...value,
    lanes: value.lanes.map(({clips, ...lane}) => ({...lane, clipIndices: clips.map(c => positions.get(c.id)!)})),
  };
}
