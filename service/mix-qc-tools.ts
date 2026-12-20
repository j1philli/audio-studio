import {createHash} from 'node:crypto';
import {review} from './mix-review';
import {NeuralAudit} from './neural-audit';
import type {Env} from './env';
import {Invalid} from './errors';
import {defineTool, out, sha256, uuid, z, type ToolContext, type ToolDefinition} from './mcp/registry';
import {analyze, checks, compare, mixRange, type Analysis, type MixSource, type Check} from './mix-analysis';
import {HourlyWindow, quotaExceeded, RENDER_QUOTAS} from './quotas';
import type {LineChecks} from './line-checks';
import type {Renders} from './renders';
import type {ScopeTarget} from './resource-scope';

type SourceArgs = {episodeId?: string; versionId?: string};
type Job = {result: Promise<Analysis>; expires: number; principal: string};
const sourceArgs = {episodeId: uuid().optional(), versionId: sha256().optional()};
const neuralArg = z
  .boolean()
  .optional()
  .describe(
    'Set true for local CPU AADD checks for noise, reverb, bandwidth loss and clipping distortion. Requires a configured detector. Off by default.',
  );
const neuralResult = z.looseObject({
  model: z.string(),
  device: z.string(),
  reusedBatches: z.number(),
  computedBatches: z.number(),
  scoresSha256: z.string(),
});
const time = z.number().min(0).max(7200);
const rangeArgs = {start: time.optional(), end: time.optional()};
const annotations = {readOnlyHint: true, idempotentHint: true, openWorldHint: false};
function scope(v: SourceArgs) {
  const targets: ScopeTarget[] = [];
  if (v.episodeId) targets.push({episode: v.episodeId});
  if (v.versionId) targets.push({version: v.versionId});
  if (!targets.length) throw new Invalid('Pass episodeId or versionId.', {code: 'missing_source'});
  return targets;
}
const common =
  ' Uses a versionId or the episodeId’s published head (otherwise generated audio). Times are episode seconds. Grouped by issue, priority 1 first. Preview recommendations before editing. Local, no export or credits. If running, repeat the call with the same version and range.';
const status = {
  status: z.enum(['running', 'checked']),
  episodeId: z.string(),
  next: z.string(),
  truncated: z.boolean().optional(),
};
const finding = z.looseObject({
  kind: z.string(),
  check: z.enum(checks),
  start: z.number(),
  end: z.number(),
  severity: z.string(),
  score: z.number().optional(),
  label: z.string(),
  priority: z.number().int().min(1).max(3),
  occurrences: z.number(),
  related: z.record(z.string(), z.number()),
  recommendation: z.object({
    action: z.string(),
    operation: z
      .union([
        z.object({kind: z.literal('gain'), clip: z.string(), gain: z.number()}),
        z.object({kind: z.literal('duck'), clip: z.string(), hold: z.number()}),
      ])
      .optional(),
  }),
  clips: z.array(z.looseObject({clipId: z.string(), sourceSeconds: z.number()})),
});
const output = out({
  ...status,
  versionId: z.string().nullable(),
  start: z.number(),
  end: z.number(),
  neural: neuralResult.optional(),
  metrics: z.looseObject({}).optional(),
  pcmSha256: z.string().optional(),
  speakers: z.array(z.looseObject({speaker: z.string()})).optional(),
  lines: z.array(z.looseObject({clipId: z.string()})).optional(),
  findings: z.array(finding).optional(),
});
const measurement =
  'Clip and speaker levels are RMS dBFS including pauses, after clip controls and before master. Peak is sample peak before the master guard. PCM is stereo 44.1 kHz after the guard, before export normalization. Findings are review cues.';

// Short-lived, bounded memoization. Always resolve and authorize the requested version(s)
// before looking up any result. A range and delivery request can share the same mix pass.
export class MixQC {
  private detector: NeuralAudit;
  private jobs = new Map<string, Job>();
  private rates = new Map<string, HourlyWindow>();
  constructor(
    private renders: Renders,
    private lineChecks: LineChecks,
    config?: Env['aadd'],
  ) {
    this.detector = new NeuralAudit(config);
  }
  async stop() {
    await this.detector.stop();
    await Promise.allSettled([...this.jobs.values()].map(j => j.result));
    this.jobs.clear();
  }
  private run(source: MixSource, range: ReturnType<typeof mixRange>, c: ToolContext, neural = false) {
    const version = source.versionId ?? createHash('sha256').update(JSON.stringify(source.project)).digest('hex');
    const key = [source.episodeId, version, range.first, range.last, neural].join('/');
    for (const [id, job] of this.jobs) if (job.expires <= Date.now()) this.jobs.delete(id);
    const saved = this.jobs.get(key);
    if (saved) return saved.result;
    const principal = c.principal?.id ?? 'owner';
    const active = [...this.jobs.values()].filter(j => j.expires === Infinity);
    if (
      active.length >= RENDER_QUOTAS.totalActive ||
      active.filter(j => j.principal === principal).length >= RENDER_QUOTAS.principalActive
    )
      throw quotaExceeded('count', 'Audio checks are busy. Retry shortly.');
    if (!c.owner) {
      const rate = this.rates.get(principal) ?? new HourlyWindow(RENDER_QUOTAS.principalPerHour);
      rate.take('Mix analysis');
      this.rates.set(principal, rate);
    }
    if (this.jobs.size >= 12) {
      const oldest = [...this.jobs].find(([, job]) => job.expires !== Infinity);
      if (oldest) this.jobs.delete(oldest[0]);
    }
    const job: Job = {
      principal,
      expires: Infinity,
      result: neural
        ? this.detector.run(source.episodeId, stream => analyze(source, range, stream))
        : analyze(source, range),
    };
    this.jobs.set(key, job);
    job.result.then(
      () => {
        job.expires = Date.now() + 600_000;
      },
      () => {
        job.expires = Date.now() + 30_000;
      },
    );
    return job.result;
  }
  /** Only use existing recognition for this episode, clip and exact take. Never enqueue ASR. */
  private contextualize(source: MixSource, issue: Analysis['findings'][number]) {
    if (issue.kind !== 'internal_pause') return issue;
    const clip = source.project.segments.find(s => s.id === issue.clipId);
    const src = source.project.assets.find(a => a.id === clip?.assetId)?.src;
    const job = src && /^app:\/data\/([a-f0-9-]{36})\.wav$/i.exec(src)?.[1];
    if (!clip || !job) return issue;
    const stored = this.lineChecks.stored(source.episodeId, clip.id, job);
    const start = clip.sourceStart + issue.start - clip.start,
      end = start + issue.end - issue.start;
    const nearbyTerms = (stored?.names ?? [])
      .filter(
        n =>
          n.start !== null &&
          n.end !== null &&
          n.end > clip.sourceStart &&
          n.start < clip.sourceEnd &&
          n.start <= end + 0.35 &&
          n.end >= start - 0.35,
      )
      .slice(0, 4)
      .map(n => ({term: n.term, flag: n.flag}));
    return {
      ...issue,
      slowMarkupInScript: /<slow\b/i.test(clip.text),
      nearbyTerms,
      ...(nearbyTerms.length
        ? {suggestion: 'Audition the pronunciation boundary with list_name_occurrences if this take is current.'}
        : {}),
    };
  }
  private async inspect(
    v: SourceArgs & {start?: number; end?: number; checks?: Check[]; neural?: boolean},
    c: ToolContext,
    delivery = false,
  ) {
    const source = this.renders.analysisSource({episodeId: v.episodeId, versionId: v.versionId});
    const range = mixRange(source, v.start, v.end);
    const neural = v.neural === true || v.checks?.includes('neural') === true;
    const result = await poll(this.run(source, range, c, neural));
    if (!result)
      return {
        status: 'running',
        episodeId: source.episodeId,
        versionId: source.versionId,
        start: v.start ?? 0,
        end: v.end ?? source.project.duration,
        next: 'Retry with the same version and range.',
      };
    const selected: Check[] = delivery
      ? ['pauses', 'pacing', 'levels']
      : (v.checks ?? checks.filter(check => neural || check !== 'neural'));
    const findings = review(result.findings.filter(f => selected.includes(f.check)));
    const lines = result.lines.filter(l => !delivery || l.role === 'speech');
    return {
      ...result,
      status: 'checked',
      checks: selected,
      measurement,
      findings: findings.slice(0, 100).map(f => this.contextualize(source, f)),
      lines: lines.slice(0, 200),
      speakers: result.speakers.slice(0, 100),
      truncated: result.truncated || findings.length > 100 || lines.length > 200 || result.speakers.length > 100,
      next: 'Inspect the flagged ranges before editing. Narrow the range for truncated results.',
    };
  }
  tools(): ToolDefinition[] {
    return [
      defineTool({
        name: 'analyze_mix',
        access: 'read',
        scope,
        annotations,
        description:
          'Check stereo loss, polarity, hum, bass pops and sustained level dips. Measure per-speaker and per-clip RMS levels, speech over music, pumping, loop seams, silence and pre-guard headroom. Optional start and end.' +
          common,
        input: z.object({...sourceArgs, ...rangeArgs, neural: neuralArg}).strict(),
        output,
        handler: (v, c) => this.inspect(v, c),
      }),
      defineTool({
        name: 'audit_audio_range',
        access: 'read',
        scope,
        annotations,
        description:
          'Inspect up to 300 seconds with surrounding context. Returns overlapping issues with clip IDs and source offsets. Omit checks for standard checks. Include "neural" in checks to run CPU AADD for noise, reverb, bandwidth loss and clipping distortion.' +
          common,
        input: z
          .object({
            ...sourceArgs,
            start: time,
            end: time,
            checks: z.array(z.enum(checks)).min(1).max(checks.length).optional(),
          })
          .strict(),
        output,
        handler: (v, c) => {
          if (v.end - v.start > 300) throw new Invalid('Select a range of at most 300 seconds.');
          return this.inspect(v, c);
        },
      }),
      defineTool({
        name: 'analyze_speech_delivery',
        access: 'read',
        scope,
        annotations,
        description:
          'Find internal pauses, unusual estimated speaking rates and uneven dialogue levels, optionally between start and end. Uses script word counts and isolated speech energy. Includes nearby terms when word timings are cached. Cannot verify pronunciation or intent.' +
          common,
        input: z.object({...sourceArgs, ...rangeArgs}).strict(),
        output,
        handler: (v, c) => this.inspect(v, c, true),
      }),
      defineTool({
        name: 'compare_mix_versions',
        access: 'read',
        annotations,
        scope: v => [{version: v.beforeVersionId}, {version: v.afterVersionId}],
        description:
          'Compare two versions of one episode, optionally between start and end in seconds. Returns introduced and resolved findings, meter changes and exact PCM equality before export normalization. Repeat if running.',
        input: z
          .object({beforeVersionId: sha256(), afterVersionId: sha256(), ...rangeArgs, neural: neuralArg})
          .strict(),
        output: out({
          ...status,
          beforeVersionId: z.string(),
          afterVersionId: z.string(),
          neural: z.object({before: neuralResult, after: neuralResult}).optional(),
          identicalPcm: z.boolean().optional(),
          introduced: z.array(finding).optional(),
          resolved: z.array(finding).optional(),
        }),
        handler: async (v, c) => {
          const before = this.renders.analysisSource({versionId: v.beforeVersionId}),
            after = this.renders.analysisSource({versionId: v.afterVersionId});
          if (before.episodeId !== after.episodeId)
            throw new Invalid('Compare versions of the same episode.', {code: 'wrong_episode'});
          const a = mixRange(before, v.start, v.end),
            b = mixRange(after, v.start, v.end);
          const pair = await poll(Promise.all([this.run(before, a, c, v.neural), this.run(after, b, c, v.neural)]));
          if (!pair)
            return {
              beforeVersionId: v.beforeVersionId,
              afterVersionId: v.afterVersionId,
              status: 'running',
              episodeId: before.episodeId,
              next: 'Repeat this comparison.',
            };
          return {
            ...compare(pair[0], pair[1]),
            status: 'checked',
            measurement,
            next: 'Review introduced issues and confirm the intended changes.',
          };
        },
      }),
    ];
  }
}
async function poll<T>(job: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      job,
      new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), 4000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
