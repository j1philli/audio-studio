import type {Asset} from './model';
import type {AudioPlan} from './audition';
declare const scheduler: {yield(): Promise<void>};
export type WaveLane = {id: string; label: string; path: string; missing: boolean};
type Point = {at: number; height: number};
const pointCache = new WeakMap<Asset, Point[]>();
function pointsFor(asset: Asset) {
  let points = pointCache.get(asset);
  if (!points) {
    points = asset.bins
      .flatMap(bin =>
        Array.from(bin.path.matchAll(/M([\d.]+),(-?[\d.]+)v([\d.]+)/g), m => ({
          at: bin.start + (Number(m[1]) / 100) * (bin.end - bin.start),
          height: Number(m[3]),
        })),
      )
      .sort((a, b) => a.at - b.at);
    pointCache.set(asset, points);
  }
  return points;
}
function lowerBound(points: Point[], at: number) {
  let lo = 0,
    hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (points[mid].at < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Recording envelopes, never an exact PCM sum. Non-overlapping clips can share a
 * speaker lane; simultaneous clips always keep separate lanes. */
function collector(
  plan: AudioPlan,
  assets: ReadonlyMap<string, Asset>,
  labels: ReadonlyMap<string, string>,
  focus?: {start: number; end: number},
  priority: ReadonlySet<string> = new Set(),
) {
  const samples = new Map<string, Point[]>(),
    lanes: {
      id: string;
      label: string;
      until: number;
      first: number;
      coverage: number;
      focused: number;
      priority: boolean;
      missing: boolean;
      peaks: Map<number, Point>;
    }[] = [];
  return {
    add(clip: AudioPlan['clips'][number]) {
      const label = labels.get(clip.id) || 'Recording';
      let lane = lanes.find(l => l.label === label && l.until <= clip.start + 0.000001);
      if (!lane) {
        lane = {
          id: clip.id,
          label,
          until: 0,
          first: clip.start,
          coverage: 0,
          focused: 0,
          priority: false,
          missing: false,
          peaks: new Map(),
        };
        lanes.push(lane);
      }
      lane.until = clip.start + clip.sourceEnd - clip.sourceStart;
      lane.priority ||= priority.has(clip.id);
      if (clip.gain > 0) {
        lane.coverage += lane.until - clip.start;
        if (focus) lane.focused += Math.max(0, Math.min(lane.until, focus.end) - Math.max(clip.start, focus.start));
      }
      const asset = assets.get(clip.src);
      if (!asset || !asset.bins.length) lane.missing = true;
      if (!samples.has(clip.src)) samples.set(clip.src, asset ? pointsFor(asset) : []);
      const points = samples.get(clip.src)!;
      for (let i = lowerBound(points, clip.sourceStart); i < points.length && points[i].at <= clip.sourceEnd; i++) {
        const point = points[i];
        const at = ((clip.start + point.at - clip.sourceStart) / plan.duration) * 100,
          height = point.height * clip.gain,
          bucket = Math.min(239, Math.floor(at * 2.4)),
          known = lane.peaks.get(bucket);
        if (!known || known.height < height) lane.peaks.set(bucket, {at, height});
      }
    },
    finish(): WaveLane[] {
      return lanes
        .sort(
          (a, b) =>
            Number(b.priority) - Number(a.priority) ||
            (focus ? b.focused - a.focused : 0) ||
            b.coverage - a.coverage ||
            a.first - b.first ||
            a.id.localeCompare(b.id),
        )
        .map(l => ({
          id: l.id,
          label: l.label,
          missing: l.missing,
          path: [...l.peaks.values()]
            .sort((a, b) => a.at - b.at)
            .map(p => `M${p.at.toFixed(3)},${(40 - p.height / 2).toFixed(2)}v${p.height.toFixed(2)}`)
            .join(' '),
        }));
    },
  };
}
const ordered = (plan: AudioPlan) => [...plan.clips].sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
export function auditionWaves(
  plan: AudioPlan,
  assets: ReadonlyMap<string, Asset>,
  labels: ReadonlyMap<string, string> = new Map(),
  focus?: {start: number; end: number},
  priority: ReadonlySet<string> = new Set(),
): WaveLane[] {
  const result = collector(plan, assets, labels, focus, priority);
  for (const clip of ordered(plan)) result.add(clip);
  return result.finish();
}
export async function auditionWavesAsync(
  plan: AudioPlan,
  assets: ReadonlyMap<string, Asset>,
  labels: ReadonlyMap<string, string> = new Map(),
  focus?: {start: number; end: number},
  priority: ReadonlySet<string> = new Set(),
): Promise<WaveLane[]> {
  const result = collector(plan, assets, labels, focus, priority),
    clips = ordered(plan);
  for (let i = 0; i < clips.length; i++) {
    result.add(clips[i]);
    if (i % 24 === 23 && typeof scheduler !== 'undefined') await scheduler.yield();
  }
  return result.finish();
}
