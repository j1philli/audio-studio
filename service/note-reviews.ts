/**
 * The review queue (docs/podbot-feedback-2026-11-19/review-queue/PLAN.md). The owner's notes are the focal point:
 * an agent links the takes and edits it made for a note and marks the note `addressed`; the owner listens and
 * marks it `fixed`, or `reopened` (needs review again). A note with no row here is `open` (a link alone makes an
 * `open` row, so the devices see the link).
 *
 * Suggestions start addressed at rev 1 without audio changes. Wait for Needs work before addressing one.
 * `rev` counts requests for an owner verdict: a verdict names the rev it judged (`expectedRev`) and is refused
 * once the agent changed the note again. Links and verdicts keep the rev. `seq` orders every change (per note and
 * per episode, `reviewSeq`), so a device keeps the newest state it has seen.
 *
 * State lives beside the note, keyed by its entityId, never on the note: notes travel in strict schemas (the
 * feedback package and synced versions, studio/sync-format.ts) that older builds would refuse a new field in.
 * Devices read it with the notes (`GET /v1/episodes/{id}/notes` adds `reviews` and `reviewSeq`).
 */
import type {Database} from 'bun:sqlite';
import {z} from 'zod';
import {Conflict, Forbidden, Invalid, NotFound} from './errors';
import {addNoteReviewTables} from './migrations';
import type {Production} from './production';
import {sha256HexJSON} from '../studio/hash';
import {isEmptyNote, type NoteAnchor} from '../studio/review';
import {lineRuns} from '../studio/line-label';
import {noteSummary} from './note-summary';

export const NOTE_REVIEW_STATES = ['open', 'addressed', 'fixed', 'reopened'] as const;
export type NoteReviewState = (typeof NOTE_REVIEW_STATES)[number];
export type NoteReviewActor = {kind: 'owner'; device?: string} | {kind: 'agent'; id: string; label: string};

/** How many events of a note `list` returns (newest last); the service keeps them all. */
const HISTORY = 20;
const LINKS_PER_NOTE = 50;

const entityId = z.string().min(1).max(160);
const requestKey = z.string().min(1).max(160);
export const reviewLinkInput = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('take'), takeId: z.string().uuid()}).strict(),
  z
    .object({
      kind: z.literal('edit'),
      versionId: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
]);
export type ReviewLinkInput = z.infer<typeof reviewLinkInput>;
export const linkInput = z
  .object({episodeId: z.string().uuid(), entityId, links: z.array(reviewLinkInput).min(1).max(20), requestKey})
  .strict();
export const addressInput = z
  .object({
    episodeId: z.string().uuid(),
    entityIds: z.array(entityId).min(1).max(50),
    summary: z.string().trim().min(1).max(1000),
    links: z.array(reviewLinkInput).max(20).default([]),
    requestKey,
    expectedSeqs: z
      .record(entityId, z.number().int().min(0))
      .optional()
      .describe(
        "Per note, the seq you read (0 for a note never reviewed); a note that moved since (including the owner's verdict) is refused.",
      ),
  })
  .strict();
export const verdictInput = z
  .object({
    episodeId: z.string().uuid(),
    entityId,
    verdict: z.enum(['fixed', 'reopened', 'addressed']),
    expectedRev: z.number().int().min(0).optional(),
    comment: z.string().trim().max(1000).default(''),
    requestKey,
  })
  .strict();

type ReviewRow = {
  entity: string;
  state: NoteReviewState;
  rev: number;
  summary: string;
  reply: string;
  updated: number;
  by_kind: string;
  by_label: string;
};
type LinkRow = {entity: string; kind: 'take' | 'edit'; target: string; line: string; by_label: string; created: number};
type EventRow = {
  seq: number;
  entity: string;
  rev: number;
  action: string;
  state: NoteReviewState;
  by_kind: string;
  by_label: string;
  detail: string;
  created: number;
};
// Older deliveries only have a device-local id. Give them a stable listing key, but never let a
// review write create a To check badge for a note that cannot sync to the owner's devices.
function legacyIdentity(client: string, id: string) {
  return {entityId: sha256HexJSON([client, id]), readOnly: true};
}

type FeedbackNote = {
  entityId: string;
  readOnly?: boolean;
  at: number;
  end: number;
  kind: 'fix' | 'keep';
  comment: string;
  deleted?: boolean;
  version?: number;
  anchor?: {references?: {clipId?: string; assetId?: string; speaker?: string; text?: string}[]} | null;
};

export function heardFields(anchor: FeedbackNote['anchor']) {
  const refs = anchor?.references ?? [];
  return {
    clipIds: [...new Set(refs.map(ref => ref.clipId ?? '').filter(Boolean))],
    heardText: refs.map(ref => ref.text ?? '').join(' / '),
  };
}

/** The script line a take or a note's heard audio speaks: asset "12" or "12@<job>" is line 12 (studio/line-label.ts). */
const SCRIPT_ASSET = /^(\d+)(?:@[a-f0-9-]{36})?$/;
/** The script lines (numbers) a note's captured audio spoke, in order, without repeats. */
export function noteLines(note: Pick<FeedbackNote, 'anchor'>): number[] {
  const lines: number[] = [];
  for (const ref of note.anchor?.references ?? []) {
    const n = Number(SCRIPT_ASSET.exec(ref.assetId ?? '')?.[1] ?? SCRIPT_ASSET.exec(ref.clipId ?? '')?.[1] ?? NaN);
    if (n > 0 && !lines.includes(n)) lines.push(n);
  }
  return lines;
}
const label = (lines: number[]) => lines.map(n => `L${n}`).join(', ');
const actorId = (a: NoteReviewActor) => (a.kind === 'agent' ? a.id : 'owner');
const actorLabel = (a: NoteReviewActor) => (a.kind === 'agent' ? a.label : 'Owner');
const linkTarget = (l: ReviewLinkInput) => (l.kind === 'take' ? l.takeId : l.versionId);

export class NoteReviews {
  constructor(
    private readonly db: Database,
    private readonly production: Production,
  ) {
    addNoteReviewTables(db);
  }

  /** The episode's owner notes from the feedback table, by entity (the newest row per entity wins). */
  private notes(episode: string, includeLegacy = false) {
    const notes = new Map<string, FeedbackNote>();
    for (const row of this.db
      .query('SELECT client,note,data FROM episode_feedback_v2 WHERE episode=? ORDER BY rowid')
      .all(episode) as {client: string; note: string; data: string}[]) {
      const n = JSON.parse(row.data) as FeedbackNote;
      if (!n.entityId) {
        if (!includeLegacy) continue;
        Object.assign(n, legacyIdentity(row.client, row.note));
      }
      if (n.kind === 'fix' || n.kind === 'keep') notes.set(n.entityId, n);
    }
    return notes;
  }
  private review(episode: string, entity: string) {
    return this.db
      .query(
        'SELECT entity,state,rev,summary,reply,updated,by_kind,by_label FROM note_reviews WHERE episode=? AND entity=?',
      )
      .get(episode, entity) as ReviewRow | null;
  }
  private seq(episode: string) {
    return (
      this.db.query('SELECT COALESCE(MAX(seq),0) AS n FROM note_review_events WHERE episode=?').get(episode) as {
        n: number;
      }
    ).n;
  }
  /** A note that exists and is not withdrawn, or a refusal naming why. */
  private live(episode: string, notes: Map<string, FeedbackNote>, entity: string) {
    const note = notes.get(entity);
    if (!note)
      throw new NotFound(
        'No shared review note has that entityId. See list_review_notes or promote_review_notes for agent comments.',
        {code: 'note_not_found', details: {entityId: entity}},
      );
    if (note.deleted)
      throw new Conflict('The owner deleted this note.', {code: 'note_deleted', details: {entityId: entity}});
    return note;
  }
  /** Checks a link names this episode's take or version; returns the line it speaks ('' for an edit). */
  private checkLink(episode: string, link: ReviewLinkInput) {
    if (link.kind === 'take') {
      const take = this.db.query('SELECT episode,line FROM episode_takes WHERE job=?').get(link.takeId) as {
        episode: string;
        line: string;
      } | null;
      const original = take
        ? null
        : (this.db.query('SELECT line FROM episode_lines WHERE episode=? AND job=?').get(episode, link.takeId) as {
            line: string;
          } | null);
      if (take && take.episode !== episode)
        throw new Invalid('That take belongs to another episode.', {code: 'take_other_episode'});
      if (!take && !original)
        throw new NotFound('This episode has no take with that id (list_line_takes).', {
          code: 'unknown_take',
          details: {takeId: link.takeId},
        });
      return take?.line ?? original!.line;
    }
    const version = this.db.query('SELECT episode FROM cloud_versions WHERE id=?').get(link.versionId) as {
      episode: string;
    } | null;
    if (!version)
      throw new NotFound('No cloud version has that id (get_episode_history).', {
        code: 'unknown_version',
        details: {versionId: link.versionId},
      });
    if (version.episode !== episode)
      throw new Invalid('That version belongs to another episode.', {code: 'version_other_episode'});
    return '';
  }
  /**
   * Runs `write` once per (episode, actor, requestKey): a repeat with the same request returns the first reply
   * (`replayed: true`); the same key with another request is refused.
   */
  private once<T extends object>(
    episode: string,
    actor: NoteReviewActor,
    key: string,
    request: unknown,
    write: () => T,
  ): T & {replayed: boolean} {
    const text = JSON.stringify(request);
    return this.db
      .transaction(() => {
        const prior = this.db
          .query('SELECT request,result FROM note_review_requests WHERE episode=? AND actor=? AND key=?')
          .get(episode, actorId(actor), key) as {request: string; result: string} | null;
        if (prior) {
          if (prior.request !== text)
            throw new Conflict('This requestKey already names a different request. Use a new requestKey.', {
              code: 'request_key_reused',
            });
          return {...(JSON.parse(prior.result) as T), replayed: true};
        }
        const result = write();
        this.db
          .query('INSERT INTO note_review_requests VALUES (?,?,?,?,?,?)')
          .run(episode, actorId(actor), key, text, JSON.stringify(result), Date.now());
        return {...result, replayed: false};
      })
      .immediate();
  }
  private event(
    episode: string,
    entity: string,
    rev: number,
    action: string,
    state: NoteReviewState,
    actor: NoteReviewActor,
    detail: string,
    now: number,
  ) {
    this.db
      .query(
        'INSERT INTO note_review_events(episode,entity,rev,action,state,by_kind,by_id,by_label,detail,created) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(episode, entity, rev, action, state, actor.kind, actorId(actor), actorLabel(actor), detail, now);
  }
  private put(episode: string, entity: string, row: Omit<ReviewRow, 'entity'>, actor: NoteReviewActor) {
    this.db
      .query(
        'INSERT INTO note_reviews(episode,entity,state,rev,summary,reply,updated,by_kind,by_id,by_label) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(episode,entity) DO UPDATE SET state=excluded.state,rev=excluded.rev,summary=excluded.summary,reply=excluded.reply,updated=excluded.updated,by_kind=excluded.by_kind,by_id=excluded.by_id,by_label=excluded.by_label',
      )
      .run(
        episode,
        entity,
        row.state,
        row.rev,
        row.summary,
        row.reply,
        row.updated,
        actor.kind,
        actorId(actor),
        actorLabel(actor),
      );
  }
  /** Adds links a note does not have yet; returns how many were new. */
  private addLinks(episode: string, entity: string, links: ReviewLinkInput[], actor: NoteReviewActor, now: number) {
    let added = 0;
    for (const link of links) {
      const line = this.checkLink(episode, link),
        result = this.db
          .query('INSERT OR IGNORE INTO note_review_links VALUES (?,?,?,?,?,?,?)')
          .run(episode, entity, link.kind, linkTarget(link), line, actorLabel(actor), now);
      added += result.changes;
    }
    const count = (
      this.db
        .query('SELECT COUNT(*) AS n FROM note_review_links WHERE episode=? AND entity=?')
        .get(episode, entity) as {
        n: number;
      }
    ).n;
    if (count > LINKS_PER_NOTE)
      throw new Conflict(`A note keeps at most ${LINKS_PER_NOTE} links.`, {code: 'too_many_links'});
    return added;
  }
  private activity(episode: string, kind: string, target: string, data: unknown, now: number) {
    this.db
      .query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)')
      .run(episode, kind, target, JSON.stringify(data), now);
  }
  private outcome(episode: string, entity: string, changed: boolean) {
    const row = this.review(episode, entity);
    // `seq` lets a device tell this reply from a newer state it already pulled (a replayed reply is the first one).
    return {
      entityId: entity,
      state: (row?.state ?? 'open') as NoteReviewState,
      rev: row?.rev ?? 0,
      seq: this.entitySeq(episode, entity),
      changed,
    };
  }
  /** The note's last change (0: never reviewed); it moves with every address, link and verdict. */
  private entitySeq(episode: string, entity: string) {
    return (
      this.db
        .query('SELECT COALESCE(MAX(seq),0) AS n FROM note_review_events WHERE episode=? AND entity=?')
        .get(episode, entity) as {n: number}
    ).n;
  }

  /** Called inside the agent note transaction. Line suggestions carry a capture of their source mix. */
  suggest(
    note: {
      episodeId: string;
      id: string;
      at: number;
      end: number;
      comment: string;
      lineId: string;
      lines: number[];
      anchor?: NoteAnchor;
      from: {connectionId: string; label: string};
    },
    actor: NoteReviewActor,
  ) {
    const {episodeId, id, from, lineId} = note,
      now = Date.now(),
      author: NoteReviewActor =
        from.connectionId === 'owner' ? {kind: 'owner'} : {kind: 'agent', id: from.connectionId, label: from.label},
      summary = `Suggestion${lineId ? ' · ' + lineRuns(note.lines) : ''} · No audio change`;
    this.production.insertSuggestion(episodeId, note, now);
    this.put(
      episodeId,
      id,
      {state: 'addressed', rev: 1, summary, reply: '', updated: now, by_kind: author.kind, by_label: from.label},
      author,
    );
    this.event(episodeId, id, 1, 'suggested', 'addressed', actor, JSON.stringify({summary, author: from.label}), now);
    this.activity(episodeId, 'review_note_suggested', id, {by: actorLabel(actor), author: from.label}, now);
  }

  /** Links takes or edits to a note without changing its state (work in progress). */
  link(raw: unknown, actor: NoteReviewActor) {
    const v = linkInput.parse(raw);
    this.production.assertEpisode(v.episodeId);
    return this.once(v.episodeId, actor, v.requestKey, v, () => {
      const notes = this.notes(v.episodeId);
      this.live(v.episodeId, notes, v.entityId);
      const now = Date.now(),
        added = this.addLinks(v.episodeId, v.entityId, v.links, actor, now);
      // A link is work in progress: it reaches the devices (reviewSeq moves) but does not change the rev a verdict
      // is checked against, so the owner's verdict on what they heard still lands. A note with no row gets one in
      // state open, so the devices see its links; an existing row keeps who last changed its state.
      if (added) {
        const prior = this.review(v.episodeId, v.entityId),
          rev = prior?.rev ?? 0,
          state = prior?.state ?? 'open';
        if (!prior)
          this.put(
            v.episodeId,
            v.entityId,
            {state, rev, summary: '', reply: '', updated: now, by_kind: actor.kind, by_label: actorLabel(actor)},
            actor,
          );
        this.event(v.episodeId, v.entityId, rev, 'linked', state, actor, JSON.stringify(v.links), now);
      }
      return {episodeId: v.episodeId, note: this.outcome(v.episodeId, v.entityId, added > 0), linksAdded: added};
    });
  }

  /**
   * Marks notes addressed (an initial suggestion must first receive Needs work), with a
   * summary and any links. All or nothing: one note that cannot be addressed refuses the whole call.
   */
  address(raw: unknown, actor: NoteReviewActor) {
    const v = addressInput.parse(raw);
    this.production.assertEpisode(v.episodeId);
    if (new Set(v.entityIds).size !== v.entityIds.length)
      throw new Invalid('Name each note once.', {code: 'duplicate_note'});
    for (const entity of Object.keys(v.expectedSeqs ?? {}))
      if (!v.entityIds.includes(entity))
        throw new Invalid('expectedSeqs names a note that entityIds does not.', {code: 'invalid_arguments'});
    return this.once(v.episodeId, actor, v.requestKey, v, () => {
      const notes = this.notes(v.episodeId),
        now = Date.now(),
        results = [];
      for (const entity of v.entityIds)
        if (this.live(v.episodeId, notes, entity).kind === 'keep')
          throw new Invalid('That note is praise (kind keep): nothing to address.', {
            code: 'praise_note',
            details: {entityId: entity},
          });
      for (const entity of v.entityIds) {
        const prior = this.review(v.episodeId, entity),
          expected = v.expectedSeqs?.[entity];
        // The seq, not the rev: it also moves with the owner's verdict, so a note sent back since it was read (with
        // a reason the agent has not seen) is refused rather than addressed blind.
        if (expected !== undefined && this.entitySeq(v.episodeId, entity) !== expected)
          throw new Conflict('This note changed since you read it. Read it again (list_review_notes).', {
            code: 'note_review_changed',
            details: {
              entityId: entity,
              rev: prior?.rev ?? 0,
              seq: this.entitySeq(v.episodeId, entity),
              state: prior?.state ?? 'open',
              ownerReply: prior?.reply ?? '',
            },
          });
        // A suggestion asks for a decision before any work. Don't overwrite that request or a no-change verdict.
        if (
          prior?.rev === 1 &&
          prior.state !== 'reopened' &&
          this.db
            .query("SELECT 1 FROM note_review_events WHERE episode=? AND entity=? AND action='suggested'")
            .get(v.episodeId, entity)
        )
          throw new Conflict('Wait for the owner to mark the suggestion Needs work before addressing it.', {
            code: 'suggestion_needs_verdict',
            details: {entityId: entity, state: prior.state},
          });
        const added = this.addLinks(v.episodeId, entity, v.links, actor, now),
          same = prior?.state === 'addressed' && prior.summary === v.summary && added === 0;
        if (same) {
          results.push(this.outcome(v.episodeId, entity, false));
          continue;
        }
        const rev = (prior?.rev ?? 0) + 1;
        this.put(
          v.episodeId,
          entity,
          {
            state: 'addressed',
            rev,
            summary: v.summary,
            reply: prior?.reply ?? '',
            updated: now,
            by_kind: actor.kind,
            by_label: actorLabel(actor),
          },
          actor,
        );
        this.event(
          v.episodeId,
          entity,
          rev,
          'addressed',
          'addressed',
          actor,
          JSON.stringify({summary: v.summary, links: v.links}),
          now,
        );
        this.activity(
          v.episodeId,
          'review_note_addressed',
          entity,
          {by: actorLabel(actor), from: prior?.state ?? 'open', summary: v.summary, links: v.links.length},
          now,
        );
        results.push(this.outcome(v.episodeId, entity, true));
      }
      return {episodeId: v.episodeId, notes: results};
    });
  }

  /**
   * The owner's verdict: `fixed` from any state, `reopened` (needs review again) from addressed or fixed, and
   * `addressed` only as Undo of a verdict (from fixed or reopened, back to the queue).
   */
  verdict(raw: unknown, actor: NoteReviewActor) {
    if (actor.kind !== 'owner') throw new Forbidden('Only the owner can mark a note fixed or reopen it.');
    const v = verdictInput.parse(raw);
    this.production.assertEpisode(v.episodeId);
    return this.once(v.episodeId, actor, v.requestKey, v, () => {
      const notes = this.notes(v.episodeId);
      this.live(v.episodeId, notes, v.entityId);
      const prior = this.review(v.episodeId, v.entityId),
        from = prior?.state ?? 'open';
      if (from === v.verdict && (v.verdict !== 'reopened' || v.comment === (prior?.reply ?? '')))
        return {episodeId: v.episodeId, note: this.outcome(v.episodeId, v.entityId, false)};
      if (v.expectedRev !== undefined && (prior?.rev ?? 0) !== v.expectedRev)
        throw new Conflict('This note changed after you listened. Listen to it again before deciding.', {
          code: 'note_review_changed',
          details: {entityId: v.entityId, rev: prior?.rev ?? 0, state: from},
        });
      if (
        (v.verdict === 'reopened' && from === 'open') ||
        (v.verdict === 'addressed' && from !== 'fixed' && from !== 'reopened')
      )
        throw new Conflict(
          v.verdict === 'reopened'
            ? 'Nothing was done for this note yet, so there is nothing to reopen.'
            : 'Only a Fixed or Needs work verdict can be undone.',
          {code: 'invalid_transition', details: {from, to: v.verdict}},
        );
      // A verdict keeps the rev: `rev` counts the agent's changes, so a second verdict on the same change (Fixed,
      // then Needs work, or the owner's other device) still lands; the later one wins.
      const now = Date.now(),
        rev = prior?.rev ?? 0;
      this.put(
        v.episodeId,
        v.entityId,
        {
          state: v.verdict,
          rev,
          summary: prior?.summary ?? '',
          reply: v.verdict === 'reopened' ? v.comment : '',
          updated: now,
          by_kind: actor.kind,
          by_label: actorLabel(actor),
        },
        actor,
      );
      this.event(
        v.episodeId,
        v.entityId,
        rev,
        v.verdict === 'addressed' ? 'undone' : v.verdict,
        v.verdict,
        actor,
        JSON.stringify({comment: v.comment, from}),
        now,
      );
      this.activity(
        v.episodeId,
        'review_note_verdict',
        v.entityId,
        {verdict: v.verdict, from, comment: v.comment},
        now,
      );
      return {episodeId: v.episodeId, note: this.outcome(v.episodeId, v.entityId, true)};
    });
  }

  private linksOf(episode: string) {
    const byEntity = new Map<string, LinkRow[]>();
    for (const l of this.db
      .query(
        'SELECT entity,kind,target,line,by_label,created FROM note_review_links WHERE episode=? ORDER BY created,rowid',
      )
      .all(episode) as LinkRow[]) {
      const list = byEntity.get(l.entity);
      if (list) list.push(l);
      else byEntity.set(l.entity, [l]);
    }
    return byEntity;
  }
  private reviewsOf(episode: string) {
    return new Map(
      (
        this.db
          .query(
            'SELECT r.entity AS entity,state,rev,summary,reply,updated,by_kind,by_label,(SELECT MAX(seq) FROM note_review_events e WHERE e.episode=r.episode AND e.entity=r.entity) AS seq FROM note_reviews r WHERE r.episode=?',
          )
          .all(episode) as (ReviewRow & {seq: number})[]
      ).map(r => [r.entity, r]),
    );
  }
  private static linkView(l: LinkRow) {
    return {
      kind: l.kind,
      ...(l.kind === 'take' ? {takeId: l.target} : {versionId: l.target}),
      line: l.line ? Number(l.line) || null : null,
      by: l.by_label,
      created: l.created,
    };
  }

  /** A device may rewrite the marker and a verdict changes by_kind. Only the source comment records authorship. */
  private authors(episode: string) {
    const rows = this.db
      .query(`SELECT id,principal,label,json_extract(payload,'$.lineId') AS lineId,
        json_extract(payload,'$.lines') AS targetLines FROM agent_review_notes
      WHERE episode=? AND (json_extract(payload,'$.requestReview')=1 OR json_extract(payload,'$.promoted')=1)`)
      .all(episode) as {
      id: string;
      principal: string | null;
      label: string;
      lineId: string;
      targetLines: string | null;
    }[];
    const sources = new Map(rows.map(r => [r.id, r]));
    return (id: string) => {
      const source = sources.get(id);
      return {
        author: source?.principal ? ('agent' as const) : ('owner' as const),
        authorLabel: source?.label ?? 'Owner',
        ...(source?.lineId ? {lineId: source.lineId} : {}),
        ...(source?.targetLines ? {targetLines: JSON.parse(source.targetLines) as number[]} : {}),
      };
    };
  }

  /** Enrich read responses only. Stored feedback and version snapshots keep their strict wire formats. */
  withStates<T extends {id: string; clientId?: string; entityId?: string}>(episode: string, feedback: T[]) {
    if (!feedback.length) return [];
    const states = new Map(
      (
        this.db.query('SELECT entity,state FROM note_reviews WHERE episode=?').all(episode) as Pick<
          ReviewRow,
          'entity' | 'state'
        >[]
      ).map(r => [r.entity, r.state]),
    );
    const authorOf = this.authors(episode);
    return feedback.map(n => {
      if (!n.entityId)
        return {
          ...n,
          ...legacyIdentity(n.clientId ?? 'legacy', n.id),
          author: 'owner',
          authorLabel: 'Owner',
          state: 'open',
        };
      return {...n, ...authorOf(n.entityId), state: states.get(n.entityId) ?? 'open'};
    });
  }

  /** What every device takes with the notes (GET /v1/episodes/{id}/notes): each reviewed note's state. */
  forDevices(episode: string) {
    const links = this.linksOf(episode),
      authorOf = this.authors(episode);
    return {
      reviewSeq: this.seq(episode),
      reviews: [...this.reviewsOf(episode).values()].map(r => ({
        entityId: r.entity,
        targetLines: authorOf(r.entity).targetLines,
        state: r.state,
        rev: r.rev,
        seq: r.seq ?? 0,
        summary: r.summary,
        reply: r.reply,
        updated: r.updated,
        by: {kind: r.by_kind, label: r.by_label},
        links: (links.get(r.entity) ?? []).map(NoteReviews.linkView),
      })),
    };
  }

  /** Notes in the owner's review that are waiting for them (addressed), per episode, for the episode list badge. */
  toCheck(episodes: string[]) {
    const counts: Record<string, number> = {};
    if (!episodes.length) return counts;
    const rows = this.db
      .query(
        `SELECT r.episode AS episode, COUNT(*) AS n FROM note_reviews r WHERE r.state='addressed' AND r.episode IN (${episodes.map(() => '?').join(',')}) AND NOT EXISTS (SELECT 1 FROM episode_feedback_v2 f WHERE f.episode=r.episode AND json_extract(f.data,'$.entityId')=r.entity AND json_extract(f.data,'$.deleted')=1) GROUP BY r.episode`,
      )
      .all(...episodes) as {episode: string; n: number}[];
    for (const r of rows) counts[r.episode] = r.n;
    return counts;
  }

  /** All shared notes in every state, including praise and withdrawals unless explicitly excluded. */
  list(
    episode: string,
    filter: {
      line?: number;
      lineId?: string;
      states?: NoteReviewState[];
      author?: 'agent' | 'owner';
      includeDeleted?: boolean;
      includePraise?: boolean;
    } = {},
  ) {
    this.production.assertEpisode(episode);
    const authorOf = this.authors(episode),
      notes = this.notes(episode, true),
      reviews = this.reviewsOf(episode),
      links = this.linksOf(episode),
      history = new Map<string, EventRow[]>();
    for (const e of this.db
      .query(
        'SELECT seq,entity,rev,action,state,by_kind,by_label,detail,created FROM note_review_events WHERE episode=? ORDER BY seq',
      )
      .all(episode) as EventRow[]) {
      const list = history.get(e.entity);
      if (list) list.push(e);
      else history.set(e.entity, [e]);
    }
    const counts: Record<NoteReviewState, number> = {open: 0, addressed: 0, fixed: 0, reopened: 0},
      items = [];
    const line = filter.line ?? (filter.lineId !== undefined ? Number(filter.lineId) : undefined),
      clusters: {id: string; at: number; end: number; comment: string; deleted: boolean; lineId: string}[] = [];
    for (const n of notes.values()) {
      const source = authorOf(n.entityId);
      if (filter.author && source.author !== filter.author) continue;
      if (n.kind === 'keep' && filter.includePraise === false) continue;
      const r = reviews.get(n.entityId),
        state = (r?.state ?? 'open') as NoteReviewState,
        lines =
          source.targetLines ?? (source.lineId && /^\d+$/.test(source.lineId) ? [Number(source.lineId)] : noteLines(n)),
        lineId = source.lineId ?? (lines.length ? String(lines[0]) : '');
      if (!n.deleted) {
        counts[state]++;
        // address_review_note rejects an entire batch if any id is praise.
        if (!n.readOnly && n.kind === 'fix' && state !== 'fixed')
          clusters.push({id: n.entityId, at: n.at, end: n.end, comment: n.comment, deleted: false, lineId});
      }
      if (n.deleted && filter.includeDeleted === false) continue;
      if (filter.states && !filter.states.includes(state)) continue;
      if (line !== undefined && !lines.includes(line)) continue;
      items.push({
        entityId: n.entityId,
        author: source.author,
        authorLabel: source.authorLabel,
        ...(n.readOnly ? {readOnly: true} : {}),
        kind: n.kind,
        comment: n.comment ?? '',
        empty: isEmptyNote(n),
        at: n.at,
        end: n.end,
        lines,
        lineLabel: label(lines),
        ...(source.targetLines ? {lineAnchored: true} : {}),
        lineId,
        ...heardFields(n.anchor),
        speaker: n.anchor?.references?.[0]?.speaker ?? '',
        deleted: !!n.deleted,
        state,
        rev: r?.rev ?? 0,
        seq: (history.get(n.entityId) ?? []).at(-1)?.seq ?? 0,
        summary: r?.summary ?? '',
        ownerReply: r?.reply ?? '',
        updated: r?.updated ?? null,
        links: (links.get(n.entityId) ?? []).map(NoteReviews.linkView),
        history: (history.get(n.entityId) ?? []).slice(-HISTORY).map(e => ({
          rev: e.rev,
          action: e.action,
          state: e.state,
          by: e.by_label,
          detail: e.detail ? JSON.parse(e.detail) : null,
          created: e.created,
        })),
      });
    }
    items.sort((a, b) => (a.lines[0] ?? Infinity) - (b.lines[0] ?? Infinity) || a.at - b.at);
    // Bare taps within 3 s on one line (not yet fixed) are one problem: address them together.
    const emptyClusters = noteSummary(clusters).emptyClusters.map(c => ({
      line: Number(c.lineId),
      at: c.at,
      end: c.end,
      count: c.count,
      entityIds: c.ids,
    }));
    return {episodeId: episode, reviewSeq: this.seq(episode), counts, emptyClusters, notes: items};
  }
}
