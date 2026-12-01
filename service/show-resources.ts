/**
 * Optimistic show memory: agents append research; the owner chooses a pronunciation, and (R3) an agent
 * connection with the generate scope may choose one too, unless the owner already chose that entry or
 * turned agent choices off for the show. Every choice records who made it (`chosenBy`) and when, and
 * (round 6) every pick change also appends a row to `show_pronunciation_choices` in the same transaction.
 */
import {Database} from 'bun:sqlite';
import {z} from 'zod';
import {
  pronunciationEntry,
  pronunciationStatus,
  pronunciationStatuses,
  type PronunciationEntry,
  type PronunciationStatus,
} from '../studio/creative-resources';
import {stableJSON} from '../studio/stable-json';
import {Conflict, Forbidden, Invalid} from './errors';
import {addPronunciationChoiceTables} from './migrations';
/** An agent connection choosing a pronunciation (select_show_pronunciation with the generate scope). */
export type AgentChooser = {connection: string; label: string};
/** Most terms one bulk save may carry. */
export const BULK_PRONUNCIATION_LIMIT = 200;
const MAX_ENTRIES = 500,
  MAX_BYTES = 1024 * 1024;
const input = z
  .object({
    show: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    requestKey: z.string().min(1).max(128),
    entry: pronunciationEntry,
  })
  .strict();
const bulkInput = z
  .object({
    show: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    requestKey: z.string().min(1).max(128),
    entries: z.array(z.unknown()).min(1).max(BULK_PRONUNCIATION_LIMIT),
  })
  .strict();
export type ShowMemory = {show: string; revision: number; pronunciations: PronunciationEntry[]};
export type BulkItemError = {index: number; id: string; term: string; message: string};
/** One recorded pick change (show_pronunciation_choices). `alternativeId` null = the owner cleared it. */
export type PronunciationChoice = {
  show: string;
  entryId: string;
  term: string;
  alternativeId: string | null;
  rendering: string | null;
  notation: string | null;
  previousAlternativeId: string | null;
  previousRendering: string | null;
  chosenBy: {kind: 'owner'} | {kind: 'agent'; connection: string; label: string} | null;
  chosenAt: number;
  memoryRevision: number;
};
/** A pick change found while applying an entry, written when the save commits. */
type ChoiceChange = {before: PronunciationEntry | undefined; after: PronunciationEntry};
/**
 * The idempotency fingerprint names the evidence, not the moment it was sent: expectedRevision,
 * the entry's own revision counter and every source's `retrieved` timestamp are left out, so a
 * replay after a lost reply (even with a newer expectedRevision) returns the original result.
 */
function evidenceFingerprint(entry: unknown) {
  const e = entry as Record<string, unknown>;
  if (!e || typeof e !== 'object') return entry;
  const {revision: _revision, chosenBy: _by, chosenAt: _at, ...rest} = e;
  return {
    ...rest,
    alternatives: Array.isArray(rest.alternatives)
      ? rest.alternatives.map((a: any) =>
          a && typeof a === 'object' && Array.isArray(a.sources)
            ? {...a, sources: a.sources.map((s: any) => (s && typeof s === 'object' ? {...s, retrieved: 0} : s))}
            : a,
        )
      : rest.alternatives,
  };
}
export class ShowResources {
  constructor(
    readonly db: Database,
    private readonly assertShow: (show: string) => void,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS show_resources(show TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL);CREATE TABLE IF NOT EXISTS show_resource_requests(show TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(show,key));',
    );
    addPronunciationChoiceTables(db);
  }
  /** The show's recorded pick changes, oldest first (optionally one entry's). */
  choices(show: string, entry?: string): PronunciationChoice[] {
    const rows = this.db
      .query(
        `SELECT * FROM show_pronunciation_choices WHERE show=?${entry === undefined ? '' : ' AND entry=?'} ORDER BY sequence`,
      )
      .all(...(entry === undefined ? [show] : [show, entry])) as Record<string, any>[];
    return rows.map(r => ({
      show: r.show,
      entryId: r.entry,
      term: r.term,
      alternativeId: r.alternative,
      rendering: r.rendering,
      notation: r.notation,
      previousAlternativeId: r.previous_alternative,
      previousRendering: r.previous_rendering,
      chosenBy:
        r.chosen_by_kind === 'agent'
          ? {kind: 'agent', connection: r.chosen_by_connection, label: r.chosen_by_label}
          : r.chosen_by_kind === 'owner'
            ? {kind: 'owner'}
            : null,
      chosenAt: r.created,
      memoryRevision: r.memory_revision,
    }));
  }
  /** Show memory; every entry carries its status. `status` filters entries; revision stays the whole memory's. */
  read(show: string, filter?: {status?: PronunciationStatus}): ShowMemory {
    this.assertShow(z.string().uuid().parse(show));
    const status = filter?.status === undefined ? undefined : z.enum(pronunciationStatuses).parse(filter.status);
    const row = this.db.query('SELECT revision,data FROM show_resources WHERE show=?').get(show) as {
      revision: number;
      data: string;
    } | null;
    const entries = row ? (JSON.parse(row.data) as PronunciationEntry[]) : [];
    return {
      show,
      revision: row?.revision ?? 0,
      pronunciations: entries
        .map(e => ({...e, status: pronunciationStatus(e)}))
        .filter(e => status === undefined || e.status === status),
    };
  }
  /**
   * One entry: the original single-term save. `chooser` (agents only) also allows choosing a retained
   * alternative (select_show_pronunciation), never replacing the owner's choice.
   */
  remember(value: unknown, owner: boolean, chooser?: AgentChooser): ShowMemory {
    const v = input.parse(value),
      payload = stableJSON([
        owner,
        chooser ? 'select' : 'entry',
        v.show,
        evidenceFingerprint(v.entry),
        ...(chooser ? [chooser.connection] : []),
      ]),
      legacy = stableJSON([owner, v]);
    return this.db
      .transaction(() => {
        this.assertShow(v.show);
        const replay = this.replay(v.show, v.requestKey, payload, legacy);
        if (replay) return replay as ShowMemory;
        const current = this.read(v.show);
        this.checkRevision(current.revision, v.expectedRevision);
        const next = this.apply(current.pronunciations, v.entry, owner, chooser);
        const result = {show: v.show, revision: current.revision + 1, pronunciations: next.entries};
        this.limit(next.entries);
        this.commit(v.show, v.requestKey, payload, result.revision, next.entries, result, [next.change]);
        return result;
      })
      .immediate();
  }
  /**
   * Up to 200 entries under one expectedRevision and one requestKey, applied all-or-nothing with a
   * single revision bump. If any item is invalid or not allowed, nothing is written and the error
   * lists every failing item (index, id, term, message).
   */
  rememberMany(value: unknown, owner: boolean) {
    const v = bulkInput.parse(value),
      payload = stableJSON([owner, 'bulk', v.show, v.entries.map(evidenceFingerprint)]);
    return this.db
      .transaction(() => {
        this.assertShow(v.show);
        const replay = this.replay(v.show, v.requestKey, payload);
        if (replay) return replay as ReturnType<ShowResources['bulkResult']>;
        const current = this.read(v.show);
        this.checkRevision(current.revision, v.expectedRevision);
        const errors: BulkItemError[] = [],
          seen = new Set<string>(),
          saved: PronunciationEntry[] = [],
          changes: (ChoiceChange | null)[] = [];
        let entries = current.pronunciations;
        v.entries.forEach((raw, index) => {
          const r = raw as {id?: unknown; term?: unknown},
            id = typeof r?.id === 'string' ? r.id : '',
            term = typeof r?.term === 'string' ? r.term : '';
          const parsed = pronunciationEntry.safeParse(raw);
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            errors.push({
              index,
              id,
              term,
              message: (issue.path.length ? issue.path.join('.') + ': ' : '') + issue.message,
            });
            return;
          }
          if (seen.has(parsed.data.id)) {
            errors.push({index, id, term, message: 'This entry id appears more than once in the batch.'});
            return;
          }
          seen.add(parsed.data.id);
          try {
            const next = this.apply(entries, parsed.data, owner);
            entries = next.entries;
            saved.push(next.entry);
            changes.push(next.change);
          } catch (e) {
            errors.push({index, id, term, message: (e as Error).message});
          }
        });
        if (errors.length)
          throw new Invalid(
            `${errors.length} of ${v.entries.length} pronunciation entries were refused; nothing was saved. ` +
              errors
                .slice(0, 5)
                .map(e => `#${e.index} ${e.term || e.id || '(unnamed)'}: ${e.message}`)
                .join(' | '),
            {code: 'bulk_refused', status: 422, details: {itemErrors: errors.slice(0, BULK_PRONUNCIATION_LIMIT)}},
          );
        this.limit(entries);
        const result = this.bulkResult(v.show, current.revision + 1, saved);
        this.commit(v.show, v.requestKey, payload, result.revision, entries, result, changes);
        return result;
      })
      .immediate();
  }
  private bulkResult(show: string, revision: number, saved: PronunciationEntry[]) {
    return {
      show,
      revision,
      saved: saved.length,
      entries: saved.map(e => ({id: e.id, term: e.term, status: pronunciationStatus(e), revision: e.revision})),
    };
  }
  private replay(show: string, key: string, payload: string, legacy?: string) {
    const prior = this.db
      .query('SELECT payload,result FROM show_resource_requests WHERE show=? AND key=?')
      .get(show, key) as {payload: string; result: string} | null;
    if (!prior) return null;
    if (prior.payload !== payload && prior.payload !== legacy)
      throw new Conflict(
        'This requestKey already saved different evidence. Use a new requestKey for new research; a replay of the same evidence returns the original result.',
        {code: 'request_key_reused'},
      );
    return JSON.parse(prior.result) as unknown;
  }
  private checkRevision(current: number, expected: number) {
    if (current !== expected)
      throw new Conflict(
        `The show pronunciation memory changed (now revision ${current}). Refresh and compare your research before saving.`,
        {details: {revision: current}},
      );
  }
  private limit(entries: PronunciationEntry[]) {
    if (entries.length > MAX_ENTRIES || Buffer.byteLength(JSON.stringify(entries)) > MAX_BYTES)
      throw new Error('This show memory reached its research limit. Existing evidence and choices are preserved.');
  }
  private commit(
    show: string,
    key: string,
    payload: string,
    revision: number,
    entries: PronunciationEntry[],
    result: unknown,
    changes: (ChoiceChange | null)[],
  ) {
    this.db.query('INSERT OR REPLACE INTO show_resources VALUES(?,?,?)').run(show, revision, JSON.stringify(entries));
    this.db.query('INSERT INTO show_resource_requests VALUES(?,?,?,?)').run(show, key, payload, JSON.stringify(result));
    const insert = this.db.query(
      'INSERT INTO show_pronunciation_choices(show,entry,term,alternative,rendering,notation,previous_alternative,previous_rendering,chosen_by_kind,chosen_by_connection,chosen_by_label,created,memory_revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    for (const change of changes) {
      if (!change) continue;
      const {before, after} = change,
        chosen = after.alternatives.find(a => a.id === after.chosen),
        previous = before?.alternatives.find(a => a.id === before.chosen),
        by = after.chosenBy ?? (after.chosen === null ? undefined : {kind: 'owner' as const});
      insert.run(
        show,
        after.id,
        after.term,
        chosen?.id ?? null,
        chosen?.rendering ?? null,
        chosen?.notation ?? null,
        before?.chosen ?? null,
        previous?.rendering ?? null,
        after.chosen === null ? 'owner' : (by?.kind ?? null),
        by?.kind === 'agent' ? by.connection : null,
        by?.kind === 'agent' ? by.label : null,
        after.chosenAt ?? this.now(),
        revision,
      );
    }
  }
  /**
   * Applies one entry's change under the agent/owner rules; returns the new list and the stored entry.
   * `chosenBy`/`chosenAt` are the service's: kept while the choice stands, set when it changes.
   */
  private apply(current: PronunciationEntry[], entry: PronunciationEntry, owner: boolean, chooser?: AgentChooser) {
    const before = current.find(p => p.id === entry.id);
    if (!owner && chooser) {
      if (before) {
        if (
          entry.term !== before.term ||
          entry.locale !== before.locale ||
          entry.meaning !== before.meaning ||
          before.alternatives.some(old => !entry.alternatives.some(next => stableJSON(next) === stableJSON(old)))
        )
          throw new Forbidden(
            'Agents may choose a retained alternative and append sourced ones; the owner edits the term, meaning and existing evidence.',
          );
        if (entry.chosen !== before.chosen) {
          if (before.chosen !== null && before.chosenBy?.kind !== 'agent')
            throw new Conflict(
              'The owner chose this pronunciation. Only the owner can change it; add evidence with save_pronunciation_evidence instead.',
              {code: 'owner_choice'},
            );
          if (entry.chosen === null)
            throw new Forbidden('Agents choose a rendering; only the owner clears a choice.', {code: 'forbidden'});
        }
      } else if (entry.chosen === null)
        throw new Invalid(
          'Choose one of the entry’s alternatives (chosen), or save new evidence with save_pronunciation_evidence.',
        );
    } else if (!owner) {
      if (before) {
        if (
          entry.chosen !== before.chosen ||
          entry.term !== before.term ||
          entry.locale !== before.locale ||
          entry.meaning !== before.meaning ||
          before.alternatives.some(old => !entry.alternatives.some(next => stableJSON(next) === stableJSON(old)))
        )
          throw new Error(
            entry.chosen !== before.chosen
              ? 'Evidence saves never change the choice; only the owner clears one. To choose an alternative, call select_show_pronunciation (generate scope) with this entry and chosen set.'
              : 'Agents may append sourced alternatives; the owner edits the term, meaning and existing evidence.',
          );
      } else if (entry.chosen !== null)
        throw new Error(
          'Save new entries with chosen null, then call select_show_pronunciation (generate scope) to choose one of their alternatives.',
        );
    }
    const {chosenBy: _by, chosenAt: _at, ...given} = entry,
      kept = before && before.chosen === entry.chosen && entry.chosen !== null,
      chosenBy = kept
        ? before.chosenBy
        : entry.chosen === null
          ? undefined
          : owner
            ? ({kind: 'owner'} as const)
            : {kind: 'agent' as const, connection: chooser!.connection, label: chooser!.label.slice(0, 160)},
      chosenAt = kept ? before.chosenAt : entry.chosen === null ? undefined : this.now();
    const stored: PronunciationEntry = {
      ...given,
      status: pronunciationStatus(entry),
      ...(chosenBy ? {chosenBy} : {}),
      ...(chosenAt !== undefined ? {chosenAt} : {}),
      revision: (before?.revision ?? 0) + 1,
    };
    const change: ChoiceChange | null = (before?.chosen ?? null) !== stored.chosen ? {before, after: stored} : null;
    return {entries: [...current.filter(p => p.id !== entry.id), stored], entry: stored, change};
  }
}
