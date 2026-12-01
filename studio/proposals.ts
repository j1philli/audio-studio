/** Revision-qualified proposal kernel. Both auditions are derived from one validated base. */
import {z} from 'zod';
import {GAIN_LIMIT, automationList, duckedLaneClips, editDuck} from './mix-controls';
import {MAX_MASTER_DB, MAX_SPLICE, MIN_MASTER_DB} from './mix-controls';
import {crossfadeClips, editClipAutomation, editMaster} from './mix-edits';
import {sha256Hex} from './hash';
const digestText = sha256Hex;
import {
  editGain,
  editTiming,
  removeClip,
  splitClip,
  commit,
  currentProject,
  affectedRange,
  type Document,
  type Project,
} from './model';
import {windowPlan, type Audition} from './audition';
const clipId = z.string().min(1).max(128);
const operation = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('gain'), clip: clipId, gain: z.number().min(0).max(GAIN_LIMIT)}).strict(),
  z
    .object({
      kind: z.literal('timing'),
      clip: clipId,
      start: z.number().nonnegative(),
      sourceStart: z.number().nonnegative(),
      sourceEnd: z.number().nonnegative(),
    })
    .strict(),
  z.object({kind: z.literal('remove'), clip: clipId}).strict(),
  /** Splits a clip at timeline second `at`; the right-hand piece gets the next numeric clip id. */
  z.object({kind: z.literal('split'), clip: clipId, at: z.number().nonnegative()}).strict(),
  z.object({kind: z.literal('automation'), clip: clipId, automation: automationList}).strict(),
  /** Changes a placed music clip's duck; fields left out keep its current values (R3a). */
  z
    .object({
      kind: z.literal('duck'),
      clip: clipId,
      floor: z.number().finite().min(0).max(1).optional(),
      attack: z.number().finite().min(0).max(5).optional(),
      release: z.number().finite().min(0).max(10).optional(),
      hold: z.number().finite().min(0).max(30).optional(),
    })
    .strict(),
  /** R4a: the master (bus) gain on the summed mix, before the soft-clip guard. 0 dB removes it. */
  z.object({kind: z.literal('master'), gainDb: z.number().finite().min(MIN_MASTER_DB).max(MAX_MASTER_DB)}).strict(),
  /** R4a: an equal-power crossfade from one placed music clip into the next (as the script's `crossfade N`). */
  z
    .object({
      kind: z.literal('crossfade'),
      from: clipId,
      to: clipId,
      seconds: z.number().finite().positive().max(MAX_SPLICE),
    })
    .strict(),
]);
type Operation = z.infer<typeof operation>;
/** The clips one operation changes: none for the master gain, both sides of a crossfade. */
export function operationClips(op: Operation): string[] {
  return op.kind === 'master' ? [] : op.kind === 'crossfade' ? [op.from, op.to] : [op.clip];
}
/** Applies one validated edit operation. */
function applyOperation(project: Project, op: Operation): Project {
  if (op.kind === 'gain') return editGain(project, op.clip, op.gain);
  if (op.kind === 'timing') return editTiming(project, op.clip, op.start, op.sourceStart, op.sourceEnd);
  if (op.kind === 'split') return splitClip(project, op.clip, op.at);
  if (op.kind === 'automation') return editClipAutomation(project, op.clip, op.automation);
  if (op.kind === 'master') return editMaster(project, op.gainDb);
  if (op.kind === 'crossfade') return crossfadeClips(project, op.from, op.to, op.seconds);
  if (op.kind === 'duck') {
    const {kind: _, clip, ...patch} = op;
    return editDuck(project, clip, patch);
  }
  return removeClip(project, op.clip);
}
/**
 * Expands lane-wide duck operations (`{kind: "duck", lane: "Music", …}`) into one clip operation per
 * ducked music clip on that lane, in order, against the state earlier operations leave. Other operations
 * pass through unchanged. Proposals and branches only ever store clip operations.
 */
export function resolveLaneOperations(project: Project, operations: readonly unknown[]): unknown[] {
  if (!operations.some(o => (o as {lane?: unknown})?.lane !== undefined)) return [...operations];
  const out: unknown[] = [];
  let current = project;
  for (const raw of operations) {
    const value = raw as {kind?: unknown; lane?: unknown; clip?: unknown};
    if (value?.lane === undefined) {
      const op = operation.parse(raw);
      current = applyOperation(current, op);
      out.push(op);
      continue;
    }
    if (value.kind !== 'duck' || typeof value.lane !== 'string' || value.clip !== undefined)
      throw new Error('lane applies only to a duck operation, in place of clip.');
    const {lane, ...settings} = value as {lane: string} & Record<string, unknown>,
      clips = duckedLaneClips(current, lane);
    if (!clips.length) {
      const lanes = [...new Set(current.segments.filter(c => c.role === 'music' && c.mix?.duck).map(c => c.speaker))];
      throw new Error(
        `Lane "${lane}" has no ducked music clips${lanes.length ? `; lanes with ducked music: ${lanes.join(', ')}` : ''}. Name a clip to turn ducking on for one clip.`,
      );
    }
    for (const clip of clips) {
      const op = operation.parse({...settings, clip: clip.id});
      current = applyOperation(current, op);
      out.push(op);
    }
  }
  if (out.length > 100)
    throw new Error(
      `This lane edit expands to ${out.length} clip operations; one call allows 100. Split it into several calls.`,
    );
  return out;
}
export const proposalSchema = z
  .object({
    id: z.string().uuid(),
    source: z.string().min(1).max(1500),
    revision: z.number().int().nonnegative(),
    base: z.string().regex(/^[a-f0-9]{64}$/),
    label: z.string().trim().min(1).max(160),
    explanation: z.string().max(4000),
    operations: z.array(operation).min(1).max(100),
  })
  .strict();
export type Proposal = z.infer<typeof proposalSchema>;
/** SHA-256 of canonical episode/edit identity. Waveform geometry and device-local show aliases are excluded; the global episode source still pins ownership. */
export function projectIdentity(project: Project): string {
  return digestText(
    JSON.stringify([
      project.src,
      project.revision,
      project.duration,
      project.title,
      project.episode,
      project.provenance,
      project.muted.slice().sort(),
      project.assets.map(a => [a.id, a.src, a.duration, a.credit ?? null]),
      project.segments.map(c => [
        c.id,
        c.speaker,
        c.text,
        c.assetId,
        c.start,
        c.end,
        c.sourceStart,
        c.sourceEnd,
        c.gain,
        c.role ?? null,
        c.mix ?? null,
      ]),
      // R4a: only projects with a master gain carry it, so older identities are unchanged.
      ...(project.master ? [project.master] : []),
    ]),
  );
}
export function proposalPlan(project: Project, value: unknown) {
  const p = proposalSchema.parse(value);
  if (p.source !== project.src || p.revision !== project.revision || p.base !== projectIdentity(project))
    throw new Error(
      'This proposal is based on a different episode state. Keep both versions and request a refreshed proposal.',
    );
  let after = project;
  for (const op of p.operations) after = applyOperation(after, op);
  return {proposal: p, before: project, after, range: affectedRange(project, after)};
}
type AcceptedState = Document['states'][number] & {agentProposal?: {id: string; digest: string}};
export function acceptProposal(doc: Document, value: unknown, automatic?: z.infer<typeof autoApprovalSchema>) {
  const proposal = proposalSchema.parse(value),
    digest = digestText(JSON.stringify(proposal));
  const recorded = (doc.states as AcceptedState[]).find(s => s.agentProposal?.id === proposal.id);
  if (recorded) {
    if (recorded.agentProposal!.digest !== digest)
      throw new Error('Proposal identity was already used with different changes.');
    const parent = doc.states.find(s => s.id === recorded.parent);
    if (!parent) throw new Error('Proposal receipt has no retained parent.');
    const plan = proposalPlan(parent.project, proposal);
    if (projectIdentity({...plan.after, revision: recorded.project.revision}) !== projectIdentity(recorded.project))
      throw new Error('Proposal receipt does not match its retained audio state.');
    return {document: doc, proposal, range: plan.range, acceptedRevision: recorded.id, replayed: true};
  }
  const plan = proposalPlan(currentProject(doc), proposal),
    accepted = commit(doc, plan.after, automatic ? `Auto-approved · ${proposal.label}` : proposal.label);
  if (accepted === doc) throw new Error('This proposal makes no change.');
  const states = accepted.states.map(s =>
    s.id === currentProject(accepted).revision
      ? {
          ...s,
          agentProposal: {
            id: proposal.id,
            digest,
            ...(automatic ? {autoApproval: autoApprovalSchema.parse(automatic)} : {}),
          },
        }
      : s,
  );
  return {
    document: {...accepted, states},
    proposal,
    range: plan.range,
    acceptedRevision: currentProject(accepted).revision,
    replayed: false,
  };
}
export const approvalPolicySchema = z
  .object({
    enabled: z.boolean(),
    minimumConfidence: z.number().min(0).max(1),
    maxChangedClips: z.number().int().min(1).max(100),
    maxAffectedSeconds: z.number().min(0.05).max(7200),
    allowRemoval: z.boolean(),
  })
  .strict();
export type ApprovalPolicy = z.infer<typeof approvalPolicySchema>;
export const assessmentSchema = z
  .object({
    proposalId: z.string().uuid(),
    base: z.string().regex(/^[a-f0-9]{64}$/),
    kind: z.literal('structural-level-v1'),
    confidence: z.number().min(0).max(1),
    passed: z.boolean(),
    checks: z.array(z.string().max(1000)).max(100),
    reasons: z.array(z.string().max(1000)).max(100),
  })
  .strict();
export const autoApprovalSchema = z
  .object({
    grantId: z.string().uuid(),
    policyRevision: z.number().int().nonnegative(),
    kind: z.literal('structural-level-v1'),
  })
  .strict();
/** Assessment is produced by trusted evaluation, never accepted as agent tool input. */
export type VerifiedAssessment = {
  proposalId: string;
  base: string;
  confidence: number;
  passed: boolean;
  checks: string[];
};
export function approvalDecision(
  plan: ReturnType<typeof proposalPlan>,
  policy: ApprovalPolicy,
  evidence?: VerifiedAssessment,
) {
  const reasons: string[] = [];
  if (!policy.enabled) reasons.push('Automatic approval is off.');
  if (
    !Number.isFinite(policy.minimumConfidence) ||
    policy.minimumConfidence < 0 ||
    policy.minimumConfidence > 1 ||
    !Number.isSafeInteger(policy.maxChangedClips) ||
    policy.maxChangedClips < 1 ||
    !Number.isFinite(policy.maxAffectedSeconds) ||
    policy.maxAffectedSeconds <= 0
  )
    reasons.push('Approval limits are invalid.');
  if (
    !evidence ||
    evidence.proposalId !== plan.proposal.id ||
    evidence.base !== plan.proposal.base ||
    !evidence.passed ||
    !evidence.checks.length ||
    !Number.isFinite(evidence.confidence) ||
    evidence.confidence < 0 ||
    evidence.confidence > 1 ||
    evidence.confidence < policy.minimumConfidence
  )
    reasons.push('Verified evaluation has not met your threshold.');
  if (plan.proposal.operations.some(o => o.kind === 'master'))
    reasons.push('A master level change affects the whole episode and requires review.');
  if (new Set(plan.proposal.operations.flatMap(operationClips)).size > policy.maxChangedClips)
    reasons.push('Too many passages change.');
  if (plan.range.end - plan.range.start > policy.maxAffectedSeconds)
    reasons.push('The affected listening range exceeds your limit.');
  if (!policy.allowRemoval && plan.proposal.operations.some(o => o.kind === 'remove'))
    reasons.push('Removing a passage requires review.');
  return {automatic: reasons.length === 0, reasons};
}

/** Portable context excludes display-only waveform geometry. */
export function contextProject(project: Project) {
  const {bins, assets, ...header} = project;
  return {...header, assets: assets.map(({bins, ...asset}) => asset)};
}
/** Audition retained base and proposed state through the same time window, padded with silence. */
export function proposalAudition(doc: Document, value: unknown, before: boolean, clip = '', whole = false): Audition {
  const proposal = proposalSchema.parse(value),
    base = doc.states.find(
      s =>
        s.project.src === proposal.source &&
        s.project.revision === proposal.revision &&
        projectIdentity(s.project) === proposal.base,
    )?.project;
  if (!base)
    throw new Error(
      'The original state for this proposal is not available on this device. Sync its history before comparing.',
    );
  const change = proposalPlan(base, proposal),
    project = before ? base : change.after;
  if (clip && !proposal.operations.some(op => operationClips(op).includes(clip)))
    throw new Error('Choose a passage changed by this proposal.');
  const focused = [...base.segments, ...change.after.segments].filter(c => c.id === clip);
  const range = clip
    ? {start: Math.min(...focused.map(c => c.start)), end: Math.max(...focused.map(c => c.end))}
    : change.range;
  const start = whole ? 0 : Math.max(0, range.start - 2),
    end = whole
      ? Math.max(base.duration, change.after.duration)
      : Math.min(
          Math.max(base.duration, change.after.duration),
          Math.max(start + 1 / 44100, range.end + 2),
          start + 20,
        );
  const plan =
    start < project.duration
      ? windowPlan(project, start, Math.min(end, project.duration))
      : {duration: end - start, clips: []};
  return {
    project,
    plan: {...plan, duration: end - start},
    windowStart: start,
    focusStart: Math.max(0, range.start - start),
    focusEnd: Math.min(end - start, range.end - start),
    focusIds: clip ? [clip] : proposal.operations.flatMap(operationClips),
  };
}

export const assistantRequestKey = (project: Project, prompt: string, client: string) =>
  digestText(JSON.stringify([projectIdentity(project), prompt, client]));

export const authorizationSchema = autoApprovalSchema
  .extend({proposalId: z.string().uuid(), base: z.string().regex(/^[a-f0-9]{64}$/)})
  .strict();
export function readAuthorization(value: any) {
  return authorizationSchema.parse({
    grantId: value?.grantId,
    policyRevision: value?.policyRevision,
    kind: value?.kind,
    proposalId: value?.proposalId,
    base: value?.base,
  });
}
