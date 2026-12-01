/** A local signal check certifies one exact playback plan, never a voice performance. */
import {z} from 'zod';
import {renderSpec, type Project} from './model';
import {syncHashAsync} from './sync-hash';
const window = z
  .object({start: z.number().finite().nonnegative(), end: z.number().finite().positive()})
  .strict()
  .refine(w => w.end > w.start);
export const signalCheck = z
  .object({
    ok: z.literal(true),
    specHash: z.string().regex(/^[a-f0-9]{64}$/),
    duration: z.number().finite().positive().max(7200),
    frames: z.number().int().positive(),
    samplePeak: z.number().finite().nonnegative(),
    clippedSamples: z.number().int().nonnegative(),
    rms: z.number().finite().nonnegative(),
    rmsDBFS: z.number().finite(),
    silenceDBFS: z.number().min(-120).max(0),
    minimumSilence: z.number().min(0.1).max(60),
    silenceWindows: z.array(window).max(500),
    clippingWindows: z.array(window).max(500),
    silenceResolution: z.literal(0.1),
    clippingResolution: z.number().positive(),
    windowsTruncated: z.boolean(),
    measurement: z.string().max(300),
  })
  .strict();
export type SignalCheck = z.infer<typeof signalCheck>;
export type QualityFinding = {
  id: string;
  kind: 'clipping' | 'silence';
  start: number;
  end: number;
  label: string;
  clipId: string;
};
export type QualityRecord = {
  format: 1;
  source: string;
  revision: number;
  planHash: string;
  created: number;
  check: SignalCheck;
};
export async function qualityPlan(project: Project) {
  const spec = renderSpec(project);
  return {spec, hash: await syncHashAsync(spec)};
}
export async function keepSignalCheck(
  project: Project,
  result: unknown,
  planHash: string,
  created = 0,
): Promise<QualityRecord> {
  const check = signalCheck.parse(result),
    plan = await qualityPlan(project);
  if (
    !Number.isFinite(created) ||
    created < 0 ||
    plan.hash !== planHash ||
    check.specHash !== planHash ||
    Math.abs(check.duration - project.duration) > 1 / 44100 ||
    Math.abs(check.frames - Math.round(check.duration * 44100)) > 1 ||
    [...check.silenceWindows, ...check.clippingWindows].some(w => w.end > check.duration + 1 / 44100)
  )
    throw new Error('The mix changed or the measured result is incomplete. Run the audio check again.');
  return {format: 1, source: project.src, revision: project.revision, planHash, created, check};
}
export async function signalView(project: Project, record: QualityRecord | null) {
  if (!record || record.source !== project.src) return {current: false, record: null, findings: [] as QualityFinding[]};
  const plan = await qualityPlan(project),
    current = record.planHash === plan.hash && record.check.specHash === plan.hash,
    check = record.check,
    findings: QualityFinding[] = [
      ...check.clippingWindows.map((w, i) => ({
        id: 'clipping:' + i,
        kind: 'clipping' as const,
        ...w,
        label: 'Clipping · overlapping voices or high level',
      })),
      ...check.silenceWindows.map((w, i) => ({
        id: 'silence:' + i,
        kind: 'silence' as const,
        ...w,
        label: 'Quiet stretch · listen before changing pacing',
      })),
    ]
      .sort((a, b) => a.start - b.start)
      .map(f => ({...f, clipId: project.segments.find(c => c.end > f.start && c.start < f.end)?.id ?? ''}));
  return {current, record, findings};
}

export const qualityRecord = z
  .object({
    format: z.literal(1),
    source: z.string(),
    revision: z.number().int().nonnegative(),
    planHash: z.string().regex(/^[a-f0-9]{64}$/),
    created: z.number().finite().nonnegative(),
    check: signalCheck,
  })
  .strict();
export async function qualityView(project: Project, record: QualityRecord | null) {
  const state = await signalView(project, record);
  return {
    source: project.src,
    checked: !!record,
    current: state.current,
    revision: record?.revision ?? -1,
    created: record?.created ?? 0,
    peak: record?.check.samplePeak ?? 0,
    clipped: record?.check.clippedSamples ?? 0,
    rmsDBFS: record?.check.rmsDBFS ?? -160,
    truncated: record?.check.windowsTruncated ?? false,
    silenceDBFS: record?.check.silenceDBFS ?? -45,
    minimumSilence: record?.check.minimumSilence ?? 1.2,
    findings: state.findings,
  };
}

/** One row of the service's checks in Review: a flagged line or a mix-audit finding (W12). */
export type ServiceCheckRow = {
  id: string;
  title: string;
  detail: string;
  severity: 'high' | 'medium' | 'low';
  clipId: string;
  start: number;
  end: number;
};
const clock = (seconds: number) => {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
};
type LinePayload = {
  recognizer?: {available?: boolean; name?: string};
  checked?: number;
  pending?: number;
  flagged?: number;
  lines?: {
    lineId: string;
    speaker: string;
    jobId: string;
    verdict: string | null;
    summary: string;
    findings?: {at: number | null}[];
    /** Show pronunciation terms heard in the line (R3 name pass). */
    names?: {
      term: string;
      heard: string;
      promptedHeard?: string;
      flag: string;
      start: number | null;
      end: number | null;
    }[];
  }[];
};
/** Seconds of audio kept around a name when auditioning it (matches the service's name clips). */
export const NAME_CLIP_PADDING = 0.3;
type AuditPayload = {
  status?: string;
  findings?: {kind: string; severity: string; start: number; end: number; label: string}[];
  truncated?: boolean;
} | null;
/**
 * Review rows for the service's stored checks (`GET /v1/episodes/:id/checks`): flagged lines first
 * (placed on the clip that plays their take, at the first finding when the recognizer timed it), then
 * the mix audit's findings by severity. Pure.
 */
export function serviceCheckView(project: Project, payload: {lines?: LinePayload; audit?: AuditPayload}) {
  const lines = payload.lines ?? {},
    audit = payload.audit ?? null,
    rows: ServiceCheckRow[] = [],
    srcOf = new Map(project.assets.map(a => [a.id, a.src]));
  const clipFor = (jobId: string) =>
    jobId ? project.segments.find(s => srcOf.get(s.assetId) === `app:/data/${jobId}.wav`) : undefined;
  const flagged = (lines.lines ?? [])
    .filter(l => l.verdict === 'fail' || l.verdict === 'warn')
    .sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === 'fail' ? -1 : 1));
  for (const line of flagged) {
    const clip = clipFor(line.jobId),
      at = line.findings?.find(f => f.at !== null)?.at ?? null,
      start = clip
        ? Math.min(clip.end, Math.max(clip.start, at === null ? clip.start : clip.start + at - clip.sourceStart))
        : 0;
    rows.push({
      id: 'line:' + line.lineId,
      title: `Line ${line.lineId} · ${line.speaker}`,
      detail: clip ? `${clock(start)} · ${line.summary}` : line.summary,
      severity: line.verdict === 'fail' ? 'high' : 'medium',
      clipId: clip?.id ?? '',
      start,
      end: clip ? clip.end : 0,
    });
  }
  const rank: Record<string, number> = {high: 0, medium: 1, low: 2};
  const findings = [...(audit?.status === 'checked' ? (audit.findings ?? []) : [])].sort(
    (a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3) || a.start - b.start,
  );
  for (const [i, f] of findings.entries())
    rows.push({
      id: `audit:${i}`,
      title: f.label,
      detail: `${clock(f.start)}${f.end > f.start ? `–${clock(f.end)}` : ''} · ${f.severity}`,
      severity: f.severity === 'high' ? 'high' : f.severity === 'medium' ? 'medium' : 'low',
      clipId: project.segments.find(s => s.end > f.start && s.start <= f.start)?.id ?? '',
      start: f.start,
      end: Math.max(f.end, f.start),
    });
  // Every show term occurrence (R3), grouped by term, in timeline order: a tap plays just the name.
  const nameRows: ServiceCheckRow[] = [];
  for (const line of lines.lines ?? [])
    for (const [i, n] of (line.names ?? []).entries()) {
      if (n.start === null || n.end === null) continue;
      const clip = clipFor(line.jobId);
      if (!clip) continue;
      const at = (t: number) => Math.min(clip.end, Math.max(clip.start, clip.start + t - clip.sourceStart)),
        start = at(n.start - NAME_CLIP_PADDING),
        end = at(Math.max(n.end, n.start) + NAME_CLIP_PADDING);
      if (end <= start) continue;
      const heard = n.promptedHeard || n.heard || 'nothing';
      nameRows.push({
        id: `name:${line.lineId}:${i}`,
        title: `${n.term} · heard “${heard}”`,
        detail: `${clock(start)} · ${line.speaker} · ${n.flag === 'mismatch' ? 'Heard as another word' : n.flag === 'heard' ? 'Spelled as written' : 'Listen'}`,
        severity: n.flag === 'mismatch' ? 'high' : n.flag === 'listen' ? 'medium' : 'low',
        clipId: clip.id,
        start,
        end,
      });
    }
  nameRows.sort((a, b) => {
    const ta = a.title.split(' · ')[0].toLocaleLowerCase(),
      tb = b.title.split(' · ')[0].toLocaleLowerCase();
    return ta < tb ? -1 : ta > tb ? 1 : a.start - b.start;
  });
  const terms = new Set(nameRows.map(r => r.title.split(' · ')[0])).size,
    differently = nameRows.filter(r => r.severity === 'high').length;
  const checked = lines.checked ?? 0,
    total = lines.lines?.length ?? 0;
  return {
    nameSummary: nameRows.length
      ? `Names: ${nameRows.length} ${nameRows.length === 1 ? 'occurrence' : 'occurrences'} of ${terms} ${terms === 1 ? 'term' : 'terms'}${differently ? ` · ${differently} heard as another word` : ''}`
      : '',
    nameRows: nameRows.slice(0, 300),
    available: !!lines.recognizer?.available,
    lineSummary: !lines.recognizer?.available
      ? checked
        ? `${checked} of ${total} lines checked`
        : ''
      : checked || lines.pending
        ? `Lines: ${checked} of ${total} checked${lines.pending ? `, ${lines.pending} running` : ''} · ${flagged.length} to listen to`
        : '',
    auditSummary:
      audit?.status === 'checked'
        ? findings.length
          ? `Mix audit: ${findings.length} finding${findings.length === 1 ? '' : 's'}${audit.truncated ? ' (first 200)' : ''}`
          : 'Mix audit: no duplicates, clicks, clipping or dropouts found'
        : '',
    rows: rows.slice(0, 60),
  };
}
