/**
 * Review notes written by agent connections (`add_review_note`, W11). They sit beside the owner's own
 * review notes: the app lists them in the episode's Review section, labelled with the connection
 * that wrote them. A request for review moves the note to the shared queue. Keep its source for
 * authorship and retries. Only a comment outside the queue can be dismissed.
 */
import type {Database} from 'bun:sqlite';
import {z} from 'zod';
import {Conflict, Invalid, NotFound} from './errors';
import type {NoteReviews, NoteReviewActor} from './note-reviews';
import type {Production} from './production';

export const reviewNoteInput = z
  .object({
    episodeId: z.string().uuid().optional(),
    versionId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    at: z.number().min(0).max(7200),
    end: z.number().min(0).max(7200).optional(),
    kind: z.enum(['fix', 'keep', 'note']),
    comment: z.string().trim().min(1).max(4000),
    lineId: z.string().min(1).max(40).optional(),
    requestReview: z.boolean().optional(),
    requestKey: z.string().min(1).max(160).optional(),
  })
  .strict();
export type ReviewNoteAuthor = {owner: true} | {owner: false; principal: {id: string; label: string}};
type Row = {
  id: string;
  episode: string;
  version: string | null;
  principal: string | null;
  label: string;
  request_key: string | null;
  payload: string;
  created: number;
};
type Payload = {
  at: number;
  end: number;
  kind: 'fix' | 'keep' | 'note';
  comment: string;
  lineId: string;
  dismissed?: number;
  requestReview?: true;
  promoted?: true;
};
const NOTES_PER_EPISODE = 1000;

export class ReviewNotes {
  constructor(
    private readonly db: Database,
    private readonly production: Production,
    private readonly queue: NoteReviews,
  ) {}
  private view(row: Row) {
    const p = JSON.parse(row.payload) as Payload;
    return {
      id: row.id,
      ...(p.requestReview || p.promoted ? {entityId: row.id} : {}),
      episodeId: row.episode,
      versionId: row.version,
      at: p.at,
      end: p.end,
      kind: p.kind,
      comment: p.comment,
      lineId: p.lineId,
      from: {connectionId: row.principal ?? 'owner', label: row.label},
      dismissed: !!p.dismissed,
      created: row.created,
    };
  }
  /** Adds a note to an episode, or to the episode of a cloud version. A repeated requestKey replays. */
  add(raw: unknown, author: ReviewNoteAuthor) {
    const v = reviewNoteInput.parse(raw);
    if ((v.episodeId === undefined) === (v.versionId === undefined))
      throw new Invalid('Name exactly one of episodeId or versionId.', {code: 'invalid_target'});
    if (v.requestReview && v.kind !== 'fix')
      throw new Invalid('Only a fix can request review.', {code: 'invalid_kind'});
    const end = v.end ?? v.at;
    if (end < v.at) throw new Invalid('A note range must end at or after it starts.', {code: 'invalid_range'});
    let episode = v.episodeId;
    if (v.versionId !== undefined) {
      const row = this.db.query('SELECT episode FROM cloud_versions WHERE id=?').get(v.versionId) as {
        episode: string;
      } | null;
      if (!row) throw new NotFound('Cloud version not found.');
      episode = row.episode;
    }
    const ep = this.production.episode(episode!);
    if (v.lineId !== undefined && !ep.lines.some(l => l.id === v.lineId))
      throw new Invalid('This episode has no such line.', {code: 'unknown_line'});
    const principal = author.owner ? null : author.principal.id,
      label = author.owner ? 'Owner' : author.principal.label,
      payload = JSON.stringify({
        at: v.at,
        end,
        kind: v.kind,
        comment: v.comment,
        lineId: v.lineId ?? '',
        ...(v.requestReview ? {requestReview: true} : {}),
      }),
      target = v.versionId ?? null;
    return this.db
      .transaction(() => {
        if (v.requestKey !== undefined) {
          const prior = this.db
            .query('SELECT * FROM agent_review_notes WHERE episode=? AND principal IS ? AND request_key=?')
            .get(ep.id, principal, v.requestKey) as Row | null;
          if (prior) {
            const {dismissed: _, promoted: _promoted, ...stored} = JSON.parse(prior.payload) as Payload;
            if (JSON.stringify(stored) !== payload || prior.version !== target)
              throw new Conflict('This requestKey already names a different note. Use a new requestKey.', {
                code: 'request_key_reused',
              });
            return {...this.view(prior), replayed: true};
          }
        }
        const count = (
          this.db.query('SELECT COUNT(*) AS n FROM agent_review_notes WHERE episode=?').get(ep.id) as {n: number}
        ).n;
        if (count >= NOTES_PER_EPISODE)
          throw new Conflict(`This episode already has ${NOTES_PER_EPISODE} agent notes. Existing notes are kept.`, {
            code: 'too_many_notes',
          });
        const id = crypto.randomUUID(),
          created = Date.now();
        this.db
          .query('INSERT INTO agent_review_notes VALUES (?,?,?,?,?,?,?,?)')
          .run(id, ep.id, target, principal, label, v.requestKey ?? null, payload, created);
        this.db
          .query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)')
          .run(ep.id, 'review_note_added', id, JSON.stringify({by: label, kind: v.kind, at: v.at}), created);
        const note = this.view(this.db.query('SELECT * FROM agent_review_notes WHERE id=?').get(id) as Row);
        if (v.requestReview)
          this.queue.suggest(note, author.owner ? {kind: 'owner'} : {kind: 'agent', ...author.principal});
        return {...note, replayed: false};
      })
      .immediate();
  }
  /** Resolve the entire selection within this episode. The original row remains the attribution and retry record. */
  promote(
    {episodeId, noteIds, dryRun}: {episodeId: string; noteIds: string[]; dryRun: boolean},
    actor: NoteReviewActor,
  ) {
    this.production.assertEpisode(episodeId);
    const run = this.db.transaction(() => {
      const rows = this.db.query('SELECT * FROM agent_review_notes WHERE episode=?').all(episodeId) as Row[];
      const seen = new Set<string>();
      const notes = noteIds.map(input => {
        const matches = rows.filter(r => r.id.startsWith(input.toLowerCase()));
        if (!matches.length)
          throw new NotFound('Agent comment not found.', {code: 'note_not_found', details: {id: input}});
        if (matches.length !== 1)
          throw new Invalid('Ambiguous note prefix. Supply the full ID.', {
            code: 'ambiguous_note',
            details: {id: input},
          });
        const row = matches[0],
          n = this.view(row);
        if (seen.has(row.id)) throw new Invalid('Name each note once.', {code: 'duplicate_note'});
        seen.add(row.id);
        if (!row.principal || n.dismissed || n.kind === 'keep')
          throw new Invalid('Only undismissed agent fix or note comments can be promoted.', {
            code: 'ineligible_note',
            details: {id: input},
          });
        if (!dryRun && !n.entityId) {
          this.queue.suggest(n, actor);
          this.db
            .query('UPDATE agent_review_notes SET payload=? WHERE id=?')
            .run(JSON.stringify({...JSON.parse(row.payload), promoted: true}), row.id);
        }
        return {
          entityId: n.id,
          authorLabel: row.label,
          at: n.at,
          comment: n.comment,
          status: n.entityId ? 'alreadyQueued' : dryRun ? 'wouldPromote' : 'promoted',
        };
      });
      return {episodeId, dryRun, notes};
    });
    return dryRun ? run.deferred() : run.immediate();
  }
  /** An episode's agent notes, oldest first. Dismissed notes are included only when asked for. */
  list(episode: string, includeDismissed = false) {
    this.production.assertEpisode(episode);
    return (
      this.db.query('SELECT * FROM agent_review_notes WHERE episode=? ORDER BY created,rowid').all(episode) as Row[]
    )
      .map(r => this.view(r))
      .filter(n => !n.entityId && (includeDismissed || !n.dismissed));
  }
  /** Owner only: hides a note from the Review section. The note itself is retained. */
  dismiss(episode: string, id: string) {
    const row = this.db
      .query('SELECT * FROM agent_review_notes WHERE id=? AND episode=?')
      .get(id, episode) as Row | null;
    if (!row) throw new NotFound('Review note not found.');
    const payload = JSON.parse(row.payload) as Payload;
    if (payload.requestReview || payload.promoted)
      throw new Conflict('Use Fixed or Needs work in the review queue.', {code: 'note_in_queue'});
    if (!payload.dismissed)
      this.db
        .query('UPDATE agent_review_notes SET payload=? WHERE id=?')
        .run(JSON.stringify({...payload, dismissed: Date.now()}), id);
    return this.view(this.db.query('SELECT * FROM agent_review_notes WHERE id=?').get(id) as Row);
  }
}
