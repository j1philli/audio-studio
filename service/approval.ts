/** Owner rules and deterministic checks; model-authored confidence is never accepted. */
import {z} from 'zod';
import {existsSync, statSync} from 'node:fs';
import {join} from 'node:path';
import {Store} from './store';
import {Agents} from './agents';
import {
  proposalPlan,
  operationClips,
  projectIdentity,
  approvalDecision,
  approvalPolicySchema,
  type ApprovalPolicy,
  type VerifiedAssessment,
} from '../studio/proposals';
export const approvalPolicy = approvalPolicySchema;
const defaults: ApprovalPolicy = {
  enabled: false,
  minimumConfidence: 1,
  maxChangedClips: 3,
  maxAffectedSeconds: 6,
  allowRemoval: false,
};
export class Approval {
  constructor(
    readonly store: Store,
    readonly agents: Agents,
    private readonly show: (episode: string) => string,
  ) {}
  policy(episode: string) {
    const id = this.show(episode),
      value = this.store.get<{revision: number; policy: ApprovalPolicy}>('approval-policy:' + id);
    return {
      showId: id,
      revision: value?.revision ?? 0,
      policy: approvalPolicy.parse(value?.policy ?? defaults),
      supportedChecks: ['structural-level-v1'],
    };
  }
  update(episode: string, value: unknown) {
    const v = z
      .object({expectedRevision: z.number().int().nonnegative(), policy: approvalPolicy})
      .strict()
      .parse(value);
    return this.store.db
      .transaction(() => {
        const current = this.policy(episode);
        if (current.revision !== v.expectedRevision)
          throw new Error('Approval rules changed on another device. Refresh before saving.');
        this.store.set('approval-policy:' + current.showId, {revision: current.revision + 1, policy: v.policy});
        const pending = this.store.db
          .query(
            "SELECT p.id FROM settings s JOIN agent_proposals p ON p.id=json_extract(s.value,'$.proposalId') WHERE s.key LIKE 'approval-pending:%' AND json_extract(s.value,'$.showId')=? AND p.status='pending'",
          )
          .all(current.showId) as {id: string}[];
        for (const item of pending) this.revoke(item.id, 'The owner changed automatic approval rules.');
        this.store.event(current.showId, 'approval_policy_updated');
        return this.policy(episode);
      })
      .immediate();
  }
  revoke(id: string, reason = 'The owner declined this automatic edit.') {
    const grant = this.store.get<any>('approval-pending:' + id);
    if (!grant) return;
    this.store.set('approval-grant:' + grant.grantId, {...grant, revoked: true, revocationReason: reason});
    this.store.remove('approval-pending:' + id);
    this.agents.recordRevocation(grant.episode, id, {grantId: grant.grantId, reason});
  }
  /** A narrow mathematical guarantee about unchanged recording ranges and safe gain
   * bounds. This is not a listening-quality or pronunciation confidence estimate. */
  authorization(id: string) {
    const grant = this.store.get<{
      grantId: string;
      policyRevision: number;
      kind: 'structural-level-v1';
      proposalId: string;
      base: string;
      episode: string;
      showId: string;
      policy: ApprovalPolicy;
      assessment: VerifiedAssessment;
    }>('approval-pending:' + id);
    if (!grant) return null;
    const current = this.policy(grant.episode);
    return current.policy.enabled && current.revision === grant.policyRevision ? grant : null;
  }
  grant(id: string, value: unknown) {
    const input = z.object({policyRevision: z.number().int().nonnegative().optional()}).strict().parse(value);
    return this.store.db
      .transaction(() => {
        const entry = this.agents.proposal(id);
        if (['accepted', 'rejected'].includes(entry.status))
          throw new Error('This proposal already has a decision. Refresh its state.');
        const existing = this.authorization(id);
        if (existing) {
          if (
            existing.base !== entry.proposal.base ||
            (input.policyRevision !== undefined && input.policyRevision !== existing.policyRevision)
          )
            throw new Error('Authorization base or policy changed.');
          return existing;
        }
        const rule = this.policy(entry.episode),
          evidence = this.assess(id),
          plan = proposalPlan(this.agents.project(entry.context), entry.proposal);
        if (rule.revision !== input.policyRevision || !approvalDecision(plan, rule.policy, evidence).automatic)
          throw new Error('Current owner rules and trusted checks do not authorize this automatic edit.');
        const grant = {
          grantId: crypto.randomUUID(),
          policyRevision: rule.revision,
          kind: 'structural-level-v1' as const,
          episode: entry.episode,
          showId: rule.showId,
          proposalId: id,
          base: entry.proposal.base,
          policy: rule.policy,
          assessment: evidence,
        };
        this.store.set('approval-grant:' + grant.grantId, grant);
        this.store.set('approval-pending:' + id, grant);
        this.agents.recordAuthorization(entry.episode, id, {
          grantId: grant.grantId,
          policyRevision: grant.policyRevision,
          kind: grant.kind,
        });
        return grant;
      })
      .immediate();
  }
  authorize(id: string, meta: {grantId: string; policyRevision: number; kind: string}) {
    const entry = this.agents.proposal(id),
      grant = this.store.get<{
        proposalId: string;
        base: string;
        policyRevision: number;
        kind: string;
        revoked?: boolean;
      }>('approval-grant:' + meta.grantId);
    if (
      !grant ||
      grant.revoked ||
      grant.proposalId !== id ||
      grant.base !== entry.proposal.base ||
      grant.policyRevision !== meta.policyRevision ||
      grant.kind !== meta.kind
    )
      throw new Error('A retained owner-policy authorization is required for this automatic decision.');
  }
  assess(id: string): VerifiedAssessment & {kind: string; reasons: string[]} {
    const entry = this.agents.proposal(id),
      context = this.agents.context(entry.context),
      project = this.agents.project(context.id),
      plan = proposalPlan(project, entry.proposal),
      reasons: string[] = [],
      checks: string[] = [];
    const fail = (reason: string) => {
      if (!reasons.includes(reason)) reasons.push(reason);
    };
    if (plan.proposal.operations.some(o => o.kind !== 'gain'))
      fail('Timing, removal, new performance and content edits still require audio review.');
    const before = new Map(project.segments.map(c => [c.id, c]));
    for (const op of plan.proposal.operations) {
      const id = operationClips(op)[0] ?? '',
        a = before.get(id),
        b = plan.after.segments.find(c => c.id === id);
      if (!a || !b || a.gain <= 0 || b.gain < 0.1 || b.gain > a.gain || Math.abs(20 * Math.log10(b.gain / a.gain)) > 6)
        fail(
          'Only level reductions of at most 6 dB, with gain at least 0.1, qualify without a new rendered-audio check.',
        );
    }
    for (const op of plan.proposal.operations) {
      const clip = project.segments.find(c => operationClips(op).includes(c.id));
      if (
        clip &&
        project.segments.some(c => c.id !== clip.id && c.end > clip.start - 4 / 44100 && c.start < clip.end + 4 / 44100)
      )
        fail(
          'An edited passage overlaps or touches another recording. Review the rendered mix before changing overlapping levels.',
        );
    }
    const peaks = new Map<string, number>();
    if (!reasons.length) {
      for (const asset of project.assets) {
        if (!project.segments.some(c => c.assetId === asset.id)) continue;
        const match = /^app:\/data\/([a-f0-9-]{36})\.wav$/i.exec(asset.src),
          job = match ? this.store.job(match[1]) : null,
          metadata = job?.result ? JSON.parse(job.result).project : null,
          path = match ? join(this.store.dir, match[1] + '.wav') : '';
        if (
          !job ||
          job.status !== 'succeeded' ||
          !metadata ||
          !Array.isArray(metadata.peaks) ||
          !metadata.peaks.length ||
          metadata.peaks.length > 480 ||
          Math.abs(metadata.duration - asset.duration) > 3 / 44100 ||
          metadata.peaks.some((v: unknown) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) ||
          !existsSync(path) ||
          statSync(path).size <= 44
        ) {
          fail('A referenced server recording or its validated peak metadata is unavailable.');
          break;
        }
        peaks.set(asset.id, Math.max(...metadata.peaks));
      }
    }
    if (!reasons.length) {
      const events = plan.after.segments
        .filter(c => !plan.after.muted.includes(c.speaker))
        .flatMap(c => [
          {at: c.start, delta: peaks.get(c.assetId)! * c.gain},
          {at: c.end, delta: -peaks.get(c.assetId)! * c.gain},
        ])
        .sort((a, b) => a.at - b.at || b.delta - a.delta);
      let peak = 0,
        ceiling = 0;
      for (const event of events) {
        peak += event.delta;
        ceiling = Math.max(ceiling, peak);
      }
      if (ceiling > 0.94) fail('The conservative overlapping-source peak bound exceeds 0.94. Review the mix manually.');
    }
    if (!reasons.length)
      checks.push(
        'Only gain changes; words, speakers, recording identities and source ranges are unchanged.',
        'Each gain is reduced by at most 6 dB and remains at least 0.1.',
        'Edited passages are separated from other recordings, so reducing their gain cannot increase existing mix peaks.',
        'Referenced server recordings retain validated metadata.',
        'The sum of overlapping source-peak bounds is at most 0.94.',
      );
    return {
      proposalId: id,
      base: projectIdentity(project),
      kind: 'structural-level-v1',
      confidence: reasons.length ? 0 : 1,
      passed: !reasons.length,
      checks,
      reasons,
    };
  }
}
