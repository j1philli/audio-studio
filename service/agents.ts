import {clipMix, masterConfig, GAIN_LIMIT} from '../studio/mix-controls';
import {episodeMarker} from '../studio/episode-project';
import {musicCredit} from '../studio/creative-resources';
import {Database} from 'bun:sqlite';
import {z} from 'zod';
import {type Project, openDocument} from '../studio/model';
import {
  proposalSchema,
  projectIdentity,
  proposalPlan,
  acceptProposal,
  contextProject,
  autoApprovalSchema,
} from '../studio/proposals';
export {contextProject} from '../studio/proposals';
const text = (max: number) => z.string().max(max),
  id = text(160).min(1);
const clip = z
  .object({
    id: id,
    speaker: text(160),
    text: text(100000),
    assetId: id,
    start: z.number().min(0).max(7200),
    end: z.number().positive().max(7200),
    sourceStart: z.number().min(0).max(7200),
    sourceEnd: z.number().positive().max(7200),
    gain: z.number().min(0).max(GAIN_LIMIT),
    role: z.enum(['speech', 'music', 'sound']).optional(),
    mix: clipMix.optional(),
  })
  .strict();
const projectInput = z
  .object({
    showId: id,
    title: text(160),
    episode: text(160),
    provenance: text(4000),
    duration: z.number().positive().max(7200),
    src: text(1500).min(1),
    revision: z.number().int().nonnegative(),
    segments: z.array(clip).min(1).max(2000),
    assets: z
      .array(
        z
          .object({
            id: id,
            src: text(1500).min(1),
            duration: z.number().positive().max(7200),
            credit: musicCredit.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(4000),
    muted: z.array(text(160)).max(2000),
    markers: z.array(episodeMarker).max(2000).optional(),
    master: masterConfig.optional(),
  })
  .strict();
const contextInput = z.object({episode: z.string().uuid(), client: id, requestKey: id, project: projectInput}).strict();
const proposalInput = z
  .object({
    context: z.string().uuid(),
    requestKey: id,
    ...proposalSchema.pick({label: true, explanation: true, operations: true}).shape,
  })
  .strict();
const decisionInput = z
  .object({
    proposal: z.string().uuid(),
    requestKey: id,
    choice: z.enum(['accepted', 'rejected']),
    revision: z.number().int().nonnegative().nullable(),
    result: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    autoApproval: autoApprovalSchema.optional(),
  })
  .strict();
type ContextRow = {
  id: string;
  episode: string;
  client: string;
  request_key: string;
  payload: string;
  identity: string;
  created: number;
};
type ProposalRow = {
  id: string;
  episode: string;
  context: string;
  request_key: string;
  intent: string;
  payload: string;
  status: string;
  created: number;
  decision: string | null;
  range: string;
};
function expand(value: unknown): Project {
  const p = projectInput.parse(value),
    assets = p.assets.map(a => ({...a, bins: []})),
    owned = new Map(assets.map(a => [a.id, a]));
  if (owned.size !== assets.length || new Set(p.segments.map(c => c.id)).size !== p.segments.length)
    throw new Error('Episode context has duplicate recording or passage identities.');
  for (const c of p.segments) {
    const a = owned.get(c.assetId);
    if (
      !a ||
      c.end > p.duration + 3 / 44100 ||
      c.end <= c.start ||
      c.sourceEnd <= c.sourceStart ||
      c.sourceEnd > a.duration + 3 / 44100 ||
      Math.abs(c.end - c.start - (c.sourceEnd - c.sourceStart)) > 3 / 44100
    )
      throw new Error('Episode context has an invalid recording range.');
  }
  return {...p, assets, bins: []};
}
export class Agents {
  declineAuthorization?: (id: string) => void;
  readAuthorization?: (id: string) => unknown;
  verifyAutomatic?: (id: string, meta: z.infer<typeof autoApprovalSchema>) => void;
  constructor(
    readonly db: Database,
    private readonly assertEpisode: (id: string) => void,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_contexts(id TEXT PRIMARY KEY,episode TEXT NOT NULL,client TEXT NOT NULL,request_key TEXT NOT NULL,payload TEXT NOT NULL,identity TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(episode,client,request_key));
  CREATE TABLE IF NOT EXISTS agent_proposals(id TEXT PRIMARY KEY,episode TEXT NOT NULL,context TEXT NOT NULL,request_key TEXT NOT NULL,intent TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,created INTEGER NOT NULL,decision TEXT,range TEXT NOT NULL,UNIQUE(episode,request_key));
  CREATE TABLE IF NOT EXISTS agent_activity(sequence INTEGER PRIMARY KEY,episode TEXT NOT NULL,kind TEXT NOT NULL,target TEXT NOT NULL,data TEXT NOT NULL,created INTEGER NOT NULL);`);
  }
  recordAuthorization(episode: string, id: string, meta: unknown) {
    this.assertEpisode(episode);
    this.event(episode, 'automatic_edit_authorized', id, meta);
  }
  recordRevocation(episode: string, id: string, meta: unknown) {
    this.assertEpisode(episode);
    this.event(episode, 'authorization_revoked', id, meta);
  }
  private event(episode: string, kind: string, target: string, data: unknown) {
    this.db
      .query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)')
      .run(episode, kind, target, JSON.stringify(data), this.now());
  }
  private contextRow(id: string) {
    const row = this.db.query('SELECT * FROM agent_contexts WHERE id=?').get(id) as ContextRow | null;
    if (!row) throw new Error('Episode context was not found.');
    this.assertEpisode(row.episode);
    return row;
  }
  private proposalRow(id: string) {
    const row = this.db.query('SELECT * FROM agent_proposals WHERE id=?').get(id) as ProposalRow | null;
    if (!row) throw new Error('Proposal was not found.');
    this.assertEpisode(row.episode);
    return row;
  }
  saveContext(value: unknown) {
    const input = contextInput.parse(value);
    this.assertEpisode(input.episode);
    const project = expand(input.project);
    if (project.src !== 'episode:' + input.episode) throw new Error('Episode context belongs to another source.');
    const payload = JSON.stringify(contextProject(project));
    if (Buffer.byteLength(payload) > 2 * 1024 * 1024) throw new Error('Episode context exceeds its size limit.');
    return this.db
      .transaction(() => {
        const old = this.db
          .query('SELECT * FROM agent_contexts WHERE episode=? AND client=? AND request_key=?')
          .get(input.episode, input.client, input.requestKey) as ContextRow | null;
        if (old) {
          if (old.payload !== payload) throw new Error('Context request key already names different edits.');
          return this.context(old.id);
        }
        const uuid = crypto.randomUUID();
        this.db
          .query('INSERT INTO agent_contexts VALUES (?,?,?,?,?,?,?)')
          .run(uuid, input.episode, input.client, input.requestKey, payload, projectIdentity(project), this.now());
        this.event(input.episode, 'context_saved', uuid, {client: input.client, revision: project.revision});
        return this.context(uuid);
      })
      .immediate();
  }
  project(id: string) {
    return expand(JSON.parse(this.contextRow(id).payload));
  }
  context(id: string) {
    const row = this.contextRow(id);
    return {
      id: row.id,
      episode: row.episode,
      client: row.client,
      identity: row.identity,
      created: row.created,
      project: JSON.parse(row.payload) as ReturnType<typeof contextProject>,
    };
  }
  contexts(episode: string, before = Number.MAX_SAFE_INTEGER) {
    this.assertEpisode(episode);
    if (!Number.isSafeInteger(before) || before < 1) throw new Error('Invalid context page.');
    const rows = this.db
      .query(
        'SELECT rowid AS sequence,id,client,identity,created FROM agent_contexts WHERE episode=? AND rowid<? ORDER BY rowid DESC LIMIT 51',
      )
      .all(episode, before) as {sequence: number; id: string; client: string; identity: string; created: number}[];
    return {items: rows.slice(0, 50), hasMore: rows.length > 50, next: rows.slice(0, 50).at(-1)?.sequence ?? before};
  }
  propose(value: unknown, internal = false) {
    const input = proposalInput.parse(value);
    if (!internal && input.requestKey.startsWith('assistant-task:'))
      throw new Error('That proposal key prefix is reserved for the episode assistant.');
    const context = this.contextRow(input.context),
      intent = JSON.stringify(input),
      project = expand(JSON.parse(context.payload));
    return this.db
      .transaction(() => {
        const old = this.db
          .query('SELECT * FROM agent_proposals WHERE episode=? AND request_key=?')
          .get(context.episode, input.requestKey) as ProposalRow | null;
        if (old) {
          if (old.intent !== intent) throw new Error('Proposal request key already names different changes.');
          return this.proposal(old.id);
        }
        const uuid = crypto.randomUUID(),
          proposal = proposalSchema.parse({
            id: uuid,
            source: project.src,
            revision: project.revision,
            base: context.identity,
            label: input.label,
            explanation: input.explanation,
            operations: input.operations,
          });
        acceptProposal(openDocument(project), proposal); // Validate the whole edit, including no-op and capacity checks; do not publish it.
        const range = proposalPlan(project, proposal).range;
        this.db
          .query("INSERT INTO agent_proposals VALUES (?,?,?,?,?,?,'pending',?,NULL,?)")
          .run(
            uuid,
            context.episode,
            input.context,
            input.requestKey,
            intent,
            JSON.stringify(proposal),
            this.now(),
            JSON.stringify(range),
          );
        this.event(context.episode, 'proposal_created', uuid, {
          context: context.id,
          label: proposal.label,
          revision: project.revision,
        });
        return this.proposal(uuid);
      })
      .immediate();
  }
  proposal(id: string) {
    const row = this.proposalRow(id),
      proposal = proposalSchema.parse(JSON.parse(row.payload)),
      context = this.contextRow(row.context),
      plan = proposalPlan(expand(JSON.parse(context.payload)), proposal);
    return {
      id: row.id,
      episode: row.episode,
      context: row.context,
      status: row.status === 'pending' && this.readAuthorization?.(row.id) ? 'authorized' : row.status,
      created: row.created,
      proposal,
      authorization: this.readAuthorization?.(row.id) ?? null,
      range: plan.range,
      decision: row.decision ? JSON.parse(row.decision) : null,
      acceptedContext:
        (
          this.db
            .query("SELECT id FROM agent_contexts WHERE episode=? AND client='accepted-proposal' AND request_key=?")
            .get(row.episode, 'accepted:' + row.id) as {id: string} | null
        )?.id ?? null,
    };
  }
  proposals(episode: string, before = Number.MAX_SAFE_INTEGER) {
    this.assertEpisode(episode);
    if (!Number.isSafeInteger(before) || before < 1) throw new Error('Invalid proposal page.');
    const rows = this.db
      .query(
        'SELECT rowid AS sequence,* FROM agent_proposals WHERE episode=? AND rowid<? ORDER BY rowid DESC LIMIT 101',
      )
      .all(episode, before) as (ProposalRow & {sequence: number})[];
    const items = rows.slice(0, 100).map(row => {
      const p = proposalSchema.parse(JSON.parse(row.payload));
      return {
        id: row.id,
        context: row.context,
        status: row.status === 'pending' && this.readAuthorization?.(row.id) ? 'authorized' : row.status,
        created: row.created,
        label: p.label,
        explanation: p.explanation,
        revision: p.revision,
        range: JSON.parse(row.range),
        operationCount: p.operations.length,
      };
    });
    return {items, hasMore: rows.length > 100, next: rows.slice(0, 100).at(-1)?.sequence ?? before};
  }
  decide(value: unknown) {
    const input = decisionInput.parse(value),
      payload = JSON.stringify(input);
    return this.db
      .transaction(() => {
        const row = this.proposalRow(input.proposal);
        if (row.decision) {
          const previous = decisionInput.parse(JSON.parse(row.decision));
          if (
            previous.choice !== input.choice ||
            previous.revision !== input.revision ||
            previous.result !== input.result
          )
            throw new Error('This proposal already has a different decision.');
          return this.proposal(row.id);
        }
        if (input.choice === 'rejected' && this.readAuthorization?.(row.id)) {
          if (!this.declineAuthorization) throw new Error('Owner authorization control is unavailable.');
          this.declineAuthorization(row.id);
        }
        if (input.autoApproval) {
          if (input.choice !== 'accepted' || !this.verifyAutomatic)
            throw new Error('Automatic decisions require trusted owner rules.');
          this.verifyAutomatic(row.id, input.autoApproval);
        }
        let confirmed: Project | undefined;
        if (input.choice === 'accepted') {
          const p = proposalSchema.parse(JSON.parse(row.payload)),
            context = this.contextRow(row.context),
            plan = proposalPlan(expand(JSON.parse(context.payload)), p);
          if (
            input.revision === null ||
            input.revision <= p.revision ||
            input.result !== projectIdentity({...plan.after, revision: input.revision})
          )
            throw new Error('The accepted state does not match this proposal.');
          confirmed = {...plan.after, revision: input.revision};
        } else if (input.revision !== null || input.result !== null)
          throw new Error('A rejected proposal cannot claim an applied state.');
        this.db.query('UPDATE agent_proposals SET status=?,decision=? WHERE id=?').run(input.choice, payload, row.id);
        this.event(row.episode, 'proposal_' + input.choice, row.id, {
          revision: input.revision,
          ...(input.autoApproval ? {autoApproval: input.autoApproval} : {}),
        });
        if (confirmed)
          this.saveContext({
            episode: row.episode,
            client: 'accepted-proposal',
            requestKey: 'accepted:' + row.id,
            project: contextProject(confirmed),
          });
        return this.proposal(row.id);
      })
      .immediate();
  }
  /** W11: also admits a deleted (tombstoned) episode, so its activity log stays auditable. */
  assertAuditable?: (id: string) => void;
  activity(episode: string, after = 0, limit = 100) {
    (this.assertAuditable ?? this.assertEpisode)(episode);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200)
      throw new Error('Invalid activity page.');
    const rows = this.db
      .query('SELECT * FROM agent_activity WHERE episode=? AND sequence>? ORDER BY sequence LIMIT ?')
      .all(episode, after, limit + 1) as {
      sequence: number;
      kind: string;
      target: string;
      data: string;
      created: number;
    }[];
    const events = rows.slice(0, limit).map(row => ({...row, data: JSON.parse(row.data)}));
    return {events, hasMore: rows.length > limit, next: events.at(-1)?.sequence ?? after};
  }
}
