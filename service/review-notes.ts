/**
 * Review notes written by agent connections (`add_review_note`, W11). They sit beside the owner's own
 * review notes: the app lists them in the episode's Review section, labelled with the connection
 * that wrote them. Notes are retained; the owner may dismiss one, which only hides it.
 */
import type {Database} from 'bun:sqlite';
import {z} from 'zod';
import {Conflict, Invalid, NotFound} from './errors';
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
};
const NOTES_PER_EPISODE = 1000;

export class ReviewNotes {
  constructor(
    private readonly db: Database,
    private readonly production: Production,
  ) {}
  private view(row: Row) {
    const p = JSON.parse(row.payload) as Payload;
    return {
      id: row.id,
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
      payload = JSON.stringify({at: v.at, end, kind: v.kind, comment: v.comment, lineId: v.lineId ?? ''}),
      target = v.versionId ?? null;
    return this.db
      .transaction(() => {
        if (v.requestKey !== undefined) {
          const prior = this.db
            .query('SELECT * FROM agent_review_notes WHERE episode=? AND principal IS ? AND request_key=?')
            .get(ep.id, principal, v.requestKey) as Row | null;
          if (prior) {
            const {dismissed: _, ...stored} = JSON.parse(prior.payload) as Payload;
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
        return {
          ...this.view(this.db.query('SELECT * FROM agent_review_notes WHERE id=?').get(id) as Row),
          replayed: false,
        };
      })
      .immediate();
  }
  /** An episode's agent notes, oldest first. Dismissed notes are included only when asked for. */
  list(episode: string, includeDismissed = false) {
    this.production.episode(episode);
    return (
      this.db.query('SELECT * FROM agent_review_notes WHERE episode=? ORDER BY created,rowid').all(episode) as Row[]
    )
      .map(r => this.view(r))
      .filter(n => includeDismissed || !n.dismissed);
  }
  /** Owner only: hides a note from the Review section. The note itself is retained. */
  dismiss(episode: string, id: string) {
    const row = this.db
      .query('SELECT * FROM agent_review_notes WHERE id=? AND episode=?')
      .get(id, episode) as Row | null;
    if (!row) throw new NotFound('Review note not found.');
    const payload = JSON.parse(row.payload) as Payload;
    if (!payload.dismissed)
      this.db
        .query('UPDATE agent_review_notes SET payload=? WHERE id=?')
        .run(JSON.stringify({...payload, dismissed: Date.now()}), id);
    return this.view(this.db.query('SELECT * FROM agent_review_notes WHERE id=?').get(id) as Row);
  }
}
