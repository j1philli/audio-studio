/** Offline proposal inbox. Server acknowledgements follow local durable decisions. */
import {z} from 'zod';
import {
  proposalSchema,
  projectIdentity,
  acceptProposal,
  approvalPolicySchema,
  assessmentSchema,
  autoApprovalSchema,
  authorizationSchema,
  readAuthorization,
} from './proposals';
import {currentProject, type Document} from './model';
import {gate} from './gates';
import {stateFs} from './state-files';
/** "Ducking: hold 2 s, recover 1 s" for a duck operation (only the fields it changes). */
export function duckLabel(o: {floor?: number; attack?: number; release?: number; hold?: number}) {
  const parts = [
    ...(o.floor === undefined ? [] : [`level ${Math.round(o.floor * 100)}%`]),
    ...(o.attack === undefined ? [] : [`dip ${o.attack} s`]),
    ...(o.release === undefined ? [] : [`recover ${o.release} s`]),
    ...(o.hold === undefined ? [] : [`hold ${o.hold} s`]),
  ];
  return `Ducking: ${parts.join(', ')}`;
}
export type MailStorage = {
  fs: {
    readFile(path: string): Promise<ArrayBuffer>;
    atomicWriteFile(path: string, bytes: Uint8Array): Promise<unknown>;
  };
};
const decision = z
  .object({
    requestKey: z.string().min(1),
    choice: z.enum(['accepted', 'rejected']),
    revision: z.number().int().nonnegative().nullable(),
    result: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    autoApproval: autoApprovalSchema.optional(),
  })
  .strict();
const entry = z
  .object({
    proposal: proposalSchema,
    service: z.string().min(1),
    remote: z.enum(['pending', 'authorized', 'accepted', 'rejected']),
    decision: decision.nullable(),
    acknowledged: z.boolean(),
    authorization: authorizationSchema.optional(),
    eligibility: z
      .object({
        policyRevision: z.number().int().nonnegative(),
        policy: approvalPolicySchema,
        evidence: assessmentSchema,
        automatic: z.boolean(),
        reasons: z.array(z.string()),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ProposalEntry = z.infer<typeof entry>;
const schema = z.object({version: z.literal(1), source: z.string(), entries: z.array(entry)}).strict();
export type Mailbox = z.infer<typeof schema>;
const path = (source: string) => 'app:/data/proposals-' + encodeURIComponent(source) + '.json';
export async function readMailbox(storage: MailStorage, source: string): Promise<Mailbox> {
  try {
    const value = schema.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path(source)))));
    if (
      value.source !== source ||
      value.entries.some(e => e.proposal.source !== source) ||
      new Set(value.entries.map(e => e.proposal.id)).size !== value.entries.length
    )
      throw new Error('Proposal inbox belongs to another episode or repeats an identity.');
    return value;
  } catch (error) {
    if ((error as {code?: string}).code === 'ENOENT') return {version: 1, source, entries: []};
    throw error;
  }
}
export async function changeMailbox(storage: MailStorage, source: string, change: (box: Mailbox) => Mailbox) {
  const lock = await gate(storage, 'app:/data/proposals.lock');
  try {
    const box = change(await readMailbox(storage, source));
    schema.parse(box);
    await stateFs(storage).atomicWriteFile(path(source), new TextEncoder().encode(JSON.stringify(box)));
    return box;
  } finally {
    await lock.unlock();
  }
}
export function mergeProposal(box: Mailbox, value: unknown, service: string): Mailbox {
  const incoming = z
      .object({
        proposal: proposalSchema,
        status: z.enum(['pending', 'authorized', 'accepted', 'rejected']),
        authorization: z.unknown().optional(),
      })
      .passthrough()
      .parse(value),
    proposal = incoming.proposal;
  if (proposal.source !== box.source) throw new Error('This proposal belongs to another episode.');
  const old = box.entries.find(e => e.proposal.id === proposal.id);
  if (old && (old.service !== service || JSON.stringify(old.proposal) !== JSON.stringify(proposal)))
    throw new Error('The service changed a retained proposal. Keep the downloaded copy.');
  const authorization = incoming.authorization
    ? readAuthorization(incoming.authorization)
    : Object.hasOwn(incoming, 'authorization')
      ? undefined
      : old?.authorization;
  const next: ProposalEntry = {
    ...old,
    authorization,
    proposal,
    service,
    remote: incoming.status,
    decision: old?.decision ?? null,
    acknowledged: old?.acknowledged ?? false,
  };
  return {...box, entries: [...box.entries.filter(e => e.proposal.id !== proposal.id), next]};
}
export function localDecision(
  doc: Document,
  item: ProposalEntry,
  choice: 'accepted' | 'rejected',
  client: string,
  automatic?: z.infer<typeof autoApprovalSchema>,
) {
  const receipt = doc.states.find(s => s.agentProposal?.id === item.proposal.id);
  if (item.decision && item.decision.choice !== choice)
    throw new Error('This proposal already has a different local decision.');
  if (receipt && choice !== 'accepted') throw new Error('This proposal is already retained in episode history.');
  if (choice === 'accepted') {
    if (!receipt && !item.decision && ['accepted', 'rejected'].includes(item.remote))
      throw new Error('This proposal already has a service decision. Refresh its state before editing.');
    if (automatic && !receipt) {
      const grant = item.authorization;
      if (
        item.remote !== 'authorized' ||
        !grant ||
        grant.grantId !== automatic.grantId ||
        grant.policyRevision !== automatic.policyRevision ||
        grant.kind !== automatic.kind ||
        grant.proposalId !== item.proposal.id ||
        grant.base !== item.proposal.base
      )
        throw new Error('The unused authorization changed before this edit could apply.');
    }
    const accepted = acceptProposal(doc, item.proposal, automatic),
      state = accepted.document.states.find(s => s.id === accepted.acceptedRevision)!;
    const proposed = decision.parse({
      requestKey: `${client.slice(0, 60)}:proposal:${item.proposal.id}:accepted`,
      choice,
      revision: accepted.acceptedRevision,
      result: projectIdentity(state.project),
      ...(state.agentProposal?.autoApproval ? {autoApproval: state.agentProposal.autoApproval} : {}),
    });
    if (item.decision && (item.decision.revision !== proposed.revision || item.decision.result !== proposed.result))
      throw new Error('The saved decision does not match its retained history receipt.');
    return {document: accepted.document, decision: item.decision ?? proposed};
  }
  if (!['pending', 'authorized'].includes(item.remote) && !item.decision)
    throw new Error('This proposal already has a service decision. Refresh its status.');
  return {
    document: doc,
    decision:
      item.decision ??
      decision.parse({
        requestKey: `${client.slice(0, 60)}:proposal:${item.proposal.id}:rejected`,
        choice,
        revision: null,
        result: null,
      }),
  };
}
export function decisionEntry(box: Mailbox, id: string, value: ProposalEntry['decision'], acknowledged = false) {
  if (!box.entries.some(e => e.proposal.id === id)) throw new Error('Download this proposal before deciding.');
  return {
    ...box,
    entries: box.entries.map(e => {
      if (e.proposal.id !== id) return e;
      if (e.decision && JSON.stringify(e.decision) !== JSON.stringify(value))
        throw new Error('A saved proposal decision cannot be replaced.');
      return {...e, decision: value, acknowledged};
    }),
  };
}
export function mailboxView(doc: Document, box: Mailbox) {
  const p = currentProject(doc),
    identity = projectIdentity(p);
  return {
    source: box.source,
    items: box.entries
      .slice()
      .reverse()
      .map(e => {
        const receipt = doc.states.find(s => s.agentProposal?.id === e.proposal.id),
          status = receipt ? 'accepted' : (e.decision?.choice ?? e.remote);
        const candidate = doc.states.find(s => s.id === e.proposal.revision)?.project,
          base = candidate && projectIdentity(candidate) === e.proposal.base ? candidate : undefined;
        const gainLabel = (clip: string, gain: number) => {
          const before = base?.segments.find(c => c.id === clip)?.gain;
          if (before === undefined) return `Volume → ${Math.round(gain * 100)}%`;
          const db =
            before > 0 && gain > 0
              ? ` (${20 * Math.log10(gain / before) >= 0 ? '+' : ''}${(20 * Math.log10(gain / before)).toFixed(1)} dB)`
              : gain === 0
                ? ' (mute)'
                : ' (from silence)';
          return `Volume ${Math.round(before * 100)}% → ${Math.round(gain * 100)}%${db}`;
        };
        return {
          eligible:
            status === 'authorized' &&
            !!e.authorization &&
            e.proposal.revision === p.revision &&
            e.proposal.base === identity,
          eligibilityReason: e.eligibility?.reasons.join(' ') ?? '',
          automatic: !!receipt?.agentProposal?.autoApproval || !!e.decision?.autoApproval,
          acceptedRevision: receipt?.id ?? -1,
          id: e.proposal.id,
          label: e.proposal.label,
          explanation: e.proposal.explanation,
          revision: e.proposal.revision,
          operations: e.proposal.operations.length,
          status,
          ackPending: (!!receipt || !!e.decision) && !e.acknowledged,
          stale: e.proposal.revision !== p.revision || e.proposal.base !== identity,
          changes: e.proposal.operations.map((o, i) => ({
            id: String(i),
            clip: o.kind === 'master' ? '' : o.kind === 'crossfade' ? o.from : o.clip,
            label:
              o.kind === 'master'
                ? `Master level ${o.gainDb > 0 ? '+' : ''}${o.gainDb.toFixed(1)} dB`
                : o.kind === 'crossfade'
                  ? `Crossfade into passage ${o.to} over ${o.seconds} s`
                  : o.kind === 'gain'
                    ? gainLabel(o.clip, o.gain)
                    : o.kind === 'remove'
                      ? 'Remove passage'
                      : o.kind === 'split'
                        ? `Split at ${o.at.toFixed(3)}s`
                        : o.kind === 'automation'
                          ? o.automation.length
                            ? `${o.automation.length} volume ${o.automation.length === 1 ? 'move' : 'moves'}`
                            : 'Clear volume moves'
                          : o.kind === 'duck'
                            ? duckLabel(o)
                            : `Timing → ${o.start.toFixed(3)}s`,
            text:
              o.kind === 'master'
                ? 'Whole episode'
                : (base?.segments.find(c => c.id === (o.kind === 'crossfade' ? o.from : o.clip))?.text ??
                  'Passage retained in the agent’s original context'),
          })),
        };
      }),
  };
}
