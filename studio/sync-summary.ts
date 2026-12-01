/** Plain-language summaries of what one version changes relative to another (no ids, no hashes). */
import type {Project, Segment} from './model';
import {markerChanges} from './markers';

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const db = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(Math.round(value * 10) / 10)} dB`;
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** `m:ss` for a time in seconds. */
export function clock(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** e.g. "Master −6 dB · 6 lines re-recorded · 2 clips quieter". */
export function changeSummary(before: Project, after: Project) {
  const parts: string[] = [];
  const from = before.master?.gainDb ?? 0,
    to = after.master?.gainDb ?? 0;
  if (Math.abs(from - to) > 1e-6) parts.push(from === 0 ? `Master ${db(to)}` : `Master ${db(from)} → ${db(to)}`);
  const old = new Map(before.segments.map(c => [c.id, c])),
    now = new Map(after.segments.map(c => [c.id, c]));
  let rerecorded = 0,
    louder = 0,
    quieter = 0,
    moved = 0,
    mixed = 0,
    edited = 0;
  for (const [id, b] of old) {
    const a = now.get(id);
    if (!a) continue;
    if (a.assetId !== b.assetId) rerecorded++;
    else if (timing(a) !== timing(b)) moved++;
    if (a.gain > b.gain + 1e-6) louder++;
    else if (a.gain < b.gain - 1e-6) quieter++;
    if (!same(a.mix, b.mix) || a.role !== b.role) mixed++;
    if (a.speaker !== b.speaker || (a.text !== b.text && a.assetId === b.assetId)) edited++;
  }
  const added = [...now.keys()].filter(id => !old.has(id)).length,
    removed = [...old.keys()].filter(id => !now.has(id)).length;
  if (rerecorded) parts.push(plural(rerecorded, 'line') + ' re-recorded');
  if (louder) parts.push(plural(louder, 'clip') + ' louder');
  if (quieter) parts.push(plural(quieter, 'clip') + ' quieter');
  if (mixed) parts.push(`Ducking or fades on ${plural(mixed, 'clip')}`);
  if (moved) parts.push(plural(moved, 'clip') + ' moved or trimmed');
  if (edited) parts.push(plural(edited, 'line') + ' relabelled');
  if (added) parts.push(plural(added, 'clip') + ' added');
  if (removed) parts.push(plural(removed, 'clip') + ' removed');
  const muted = after.muted.filter(s => !before.muted.includes(s)),
    unmuted = before.muted.filter(s => !after.muted.includes(s));
  if (muted.length) parts.push('Muted ' + muted.join(', '));
  if (unmuted.length) parts.push('Unmuted ' + unmuted.join(', '));
  if (before.title !== after.title) parts.push('Renamed');
  parts.push(...markerChanges(before, after));
  return parts.length ? parts.join(' · ') : 'No change to the timeline';
}
const timing = (c: Segment) => JSON.stringify([c.start, c.end, c.sourceStart, c.sourceEnd]);

/** "Maya · 0:03 · Volume" for one merge conflict. */
export function conflictLabel(group: string, clip: string, ...projects: Project[]) {
  const title = group.charAt(0).toUpperCase() + group.slice(1);
  for (const p of projects) {
    const c = p.segments.find(s => s.id === clip);
    if (c) return `${c.speaker} · ${clock(c.start)} · ${title}`;
  }
  return title;
}
