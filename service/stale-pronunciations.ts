/**
 * Round 6 #2: `list_stale_pronunciations`, a free SQL and string scan (no audio, no provider call, no
 * credits) for renderings that outlived a pick change, across every live episode of a show:
 * - `line-text`: the adopted take's text, else the draft/script line, holding any rendering at all
 *   (scripts keep canonical spellings; `suggestedText` writes the term back);
 * - `sent-text`: the adopted take's stored sent text (`jobs.args.text`) holding a rendering that is not
 *   the current pick (a non-chosen alternative, or one chosen earlier per show_pronunciation_choices);
 * - `episode-snapshot`: the episode's stored copy of the picks naming a rendering that is not current.
 * Lines with audio and a line-text or sent-text item form the `retakeSet`; unadopted alternate takes are
 * listed apart (`unusedTakes`) and never add retakes. Nothing is ever queued.
 */
import {
  canonicalText,
  findStaleForms,
  staleSnapshot,
  type AuditEntry,
  type AuditWhere,
  type StaleHit,
} from '../studio/pronunciation-audit';
import {coveredKey, type FishDictionary, type PronunciationRule} from '../studio/pronunciation-binding';
import {planScript} from '../studio/script';
import {Invalid, NotFound} from './errors';
import {
  cursorArg,
  decodeCursor,
  defineTool,
  encodeCursor,
  nextCursor,
  out,
  uuid,
  z,
  type ToolDefinition,
} from './mcp/registry';
import type {Episode, Production} from './production';
import type {ShowResources} from './show-resources';

/** Items per page of `list_stale_pronunciations`. */
export const STALE_PAGE_SIZE = 200;
const MAX_UNUSED_TAKES = 500;

export type StaleItem = {
  episodeId: string;
  episodeTitle: string;
  lineId: string | null;
  speaker: string | null;
  jobId: string | null;
  term: string;
  entryId: string;
  chosen: string | null;
  found: string;
  where: AuditWhere;
  suggestedText: string | null;
};
export type LineSet = {episodeId: string; lineIds: string[]};
export type StaleScan = {items: StaleItem[]; unusedTakes: StaleItem[]; retakeSet: LineSet[]};

const sentText = (args: string | null) => {
  try {
    const text = args ? JSON.parse(args).text : undefined;
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
};
const refLabel = (ref: {id: string; version: string} | null | undefined) => (ref ? `${ref.id}@${ref.version}` : 'none');
/**
 * DEV-41: the first covered key a Fish take's sent text says (whole word, case-insensitive) when the take was
 * sent with another dictionary version or none; `found` is the ref it was sent with, `chosen` the show's now.
 */
function dictionaryHit(
  sent: string,
  args: string | null,
  dictionary: FishDictionary,
  entries: AuditEntry[],
): StaleHit | null {
  let ref: {id: string; version: string} | undefined;
  try {
    ref = (JSON.parse(args ?? '{}').pronunciation_dictionary ?? [])[0];
  } catch {}
  if (ref?.id === dictionary.id && ref?.version === dictionary.version) return null;
  const source = coveredKey(sent);
  const key = dictionary.covered.find(k => {
    const escaped = coveredKey(k).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, 'u').test(source);
  });
  if (!key) return null;
  const entry = entries.find(e => coveredKey(e.term) === coveredKey(key));
  return {entryId: entry?.id ?? '', term: key, chosen: refLabel(dictionary), found: refLabel(ref), occurrences: 1};
}
/**
 * The scan limited to some kinds of item (`where`): items and unusedTakes of those kinds, and a retakeSet of
 * the lines with audio that still have one. Null keeps everything.
 */
const WHERE_CODE: Record<AuditWhere, string> = {
  'line-text': 'l',
  'sent-text': 's',
  'episode-snapshot': 'e',
  dictionary: 'd',
};
function onlyWhere(scan: StaleScan, where: AuditWhere[] | null): StaleScan {
  if (!where) return scan;
  const kinds = new Set(where),
    items = scan.items.filter(i => kinds.has(i.where)),
    keep = new Set(items.filter(i => i.lineId && i.jobId).map(i => `${i.episodeId}\u0000${i.lineId}`));
  return {
    items,
    unusedTakes: scan.unusedTakes.filter(i => kinds.has(i.where)),
    retakeSet: scan.retakeSet
      .map(s => ({episodeId: s.episodeId, lineIds: s.lineIds.filter(l => keep.has(`${s.episodeId}\u0000${l}`))}))
      .filter(s => s.lineIds.length),
  };
}
const byLineNumber = (a: string, b: string) => Number(a) - Number(b) || a.localeCompare(b);

export class StaleAudit {
  pageSize = STALE_PAGE_SIZE;
  constructor(
    private readonly production: Production,
    private readonly resources: ShowResources,
  ) {}
  /** The show's entries with their current pick and every rendering chosen before it. */
  entries(show: string, terms?: string[]): AuditEntry[] {
    const wanted = terms?.map(t => t.normalize('NFC').trim().toLocaleLowerCase()),
      history = this.resources.choices(show),
      covered = new Set((this.production.fishSendSnapshot(show).dictionary?.covered ?? []).map(coveredKey));
    return this.resources
      .read(show)
      .pronunciations.filter(
        e =>
          !wanted ||
          wanted.includes(e.id.toLocaleLowerCase()) ||
          wanted.includes(e.term.normalize('NFC').trim().toLocaleLowerCase()),
      )
      .map(e => {
        const chosen = e.alternatives.find(a => a.id === e.chosen)?.rendering ?? null;
        return {
          id: e.id,
          term: e.term,
          chosen,
          alternatives: e.alternatives.map(a => a.rendering),
          earlier: history
            .filter(h => h.entryId === e.id)
            .flatMap(h => [h.previousRendering, h.rendering])
            .filter((r): r is string => !!r && r !== chosen),
          ...(covered.has(coveredKey(e.term)) ? {covered: true} : {}),
        };
      });
  }
  /** Scans the show's live episodes (or one) for the given entries. */
  scan(show: string, entries: AuditEntry[], episodeId?: string, kinds?: ReadonlySet<AuditWhere>): StaleScan {
    const db = this.production.store.db,
      items: StaleItem[] = [],
      unusedTakes: StaleItem[] = [],
      retakeSet: LineSet[] = [];
    const dictionary = this.production.fishSendSnapshot(show).dictionary;
    if (!entries.length && !dictionary?.covered.length) return {items, unusedTakes, retakeSet};
    const byId = new Map(entries.map(e => [e.id, e]));
    const episodes = db
      .query(
        // DEV-43: a show-wide scan leaves archived episodes out (retakes on them are refused); one named by id is scanned.
        `SELECT e.id,e.data FROM episodes e WHERE json_extract(e.data,'$.show.id')=?${episodeId ? ' AND e.id=?' : ' AND NOT EXISTS (SELECT 1 FROM episode_archives a WHERE a.episode=e.id)'} AND NOT EXISTS (SELECT 1 FROM episode_tombstones t WHERE t.episode=e.id) ORDER BY e.rowid`,
      )
      .all(...(episodeId ? [show, episodeId] : [show])) as {id: string; data: string}[];
    const adoptedQuery = db.query(
        'SELECT l.line,l.job,j.args,t.text FROM episode_lines l JOIN jobs j ON j.id=l.job LEFT JOIN episode_takes t ON t.job=l.job WHERE l.episode=?',
      ),
      alternateQuery = db.query(
        "SELECT t.line,t.job,t.text,j.args FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=? AND j.status='succeeded' AND NOT EXISTS (SELECT 1 FROM episode_lines l WHERE l.episode=t.episode AND l.job=t.job) ORDER BY t.created,t.rowid",
      );
    for (const row of episodes) {
      const episode = JSON.parse(row.data) as Episode,
        base = {episodeId: row.id, episodeTitle: episode.title},
        item = (
          hit: StaleHit,
          where: AuditWhere,
          line: {id: string; speaker: string} | null,
          jobId: string | null,
          suggestedText: string | null,
        ): StaleItem => ({
          ...base,
          lineId: line?.id ?? null,
          speaker: line?.speaker ?? null,
          jobId,
          term: hit.term,
          entryId: hit.entryId,
          chosen: hit.chosen,
          found: hit.found,
          where,
          suggestedText,
        });
      let lines: {id: string; speaker: string; text: string}[] = [];
      try {
        lines = planScript(episode.script, episode.show.cast, {
          pronunciations: episode.pronunciations || [],
          wrapper: episode.show.renderWrapper ?? null,
        }).lines;
      } catch {}
      const adopted = new Map(
          (adoptedQuery.all(row.id) as {line: string; job: string; args: string | null; text: string | null}[]).map(
            r => [r.line, r],
          ),
        ),
        retake = new Set<string>(),
        speakerOf = new Map(lines.map(l => [l.id, l.speaker]));
      for (const line of lines) {
        const take = adopted.get(line.id),
          text = take?.text || line.text,
          jobId = take?.job ?? null,
          written = findStaleForms(text, entries, 'line-text');
        if (written.length) {
          const suggested = canonicalText(text, written);
          for (const hit of written) items.push(item(hit, 'line-text', line, jobId, suggested));
          if (jobId) retake.add(line.id);
        }
        const sent = take ? sentText(take.args) : null;
        if (sent !== null) {
          const spoken = findStaleForms(sent, entries, 'sent-text');
          for (const hit of spoken) items.push(item(hit, 'sent-text', line, jobId, null));
          if (spoken.length) retake.add(line.id);
          const hit = dictionary ? dictionaryHit(sent, take!.args, dictionary, entries) : null;
          if (hit) {
            items.push(item(hit, 'dictionary', line, jobId, null));
            retake.add(line.id);
          }
        }
      }
      for (const rule of (episode.pronunciations || []) as PronunciationRule[]) {
        const entry = byId.get(rule.id);
        if (entry && staleSnapshot(rule, entry))
          items.push(
            item(
              {entryId: entry.id, term: entry.term, chosen: entry.chosen, found: rule.rendering, occurrences: 1},
              'episode-snapshot',
              null,
              null,
              null,
            ),
          );
      }
      if (retake.size) retakeSet.push({episodeId: row.id, lineIds: [...retake].sort(byLineNumber)});
      for (const take of alternateQuery.all(row.id) as {line: string; job: string; text: string; args: string}[]) {
        if (unusedTakes.length >= MAX_UNUSED_TAKES) break;
        const line = {id: take.line, speaker: speakerOf.get(take.line) ?? ''},
          sent = sentText(take.args);
        // `kinds` (list's where) applies before the cap, so other kinds of hit never use it up.
        if (!kinds || kinds.has('sent-text'))
          for (const hit of sent === null ? [] : findStaleForms(sent, entries, 'sent-text'))
            unusedTakes.push(item(hit, 'sent-text', line, take.job, null));
        const written = !kinds || kinds.has('line-text') ? findStaleForms(take.text, entries, 'line-text') : [];
        for (const hit of written)
          unusedTakes.push(item(hit, 'line-text', line, take.job, canonicalText(take.text, written)));
      }
    }
    return {items, unusedTakes, retakeSet};
  }
  /** `affected` for a pick change: the lines with audio that still carry another form of these entries. */
  affected(show: string, entryIds: string[]) {
    const {retakeSet} = this.scan(show, this.entries(show, entryIds));
    return {
      episodes: retakeSet.length,
      lines: retakeSet.reduce((n, s) => n + s.lineIds.length, 0),
      byEpisode: retakeSet,
    };
  }
  list(v: {showId: string; episodeId?: string; terms?: string[]; where?: AuditWhere[]; cursor?: string}) {
    const where = v.where?.length ? [...new Set(v.where)].sort() : null,
      // One letter per kind keeps a filtered cursor within cursorArg's length.
      query = {
        show: v.showId,
        episode: v.episodeId ?? null,
        terms: v.terms ?? null,
        ...(where ? {where: where.map(w => WHERE_CODE[w]).join('')} : {}),
      },
      offset = v.cursor
        ? decodeCursor(
            'list_stale_pronunciations',
            v.cursor,
            z
              .object({
                query: z.literal(JSON.stringify(query)),
                offset: z.number().int().min(0),
              })
              .strict(),
          ).offset
        : 0;
    this.production.show(v.showId);
    if (v.episodeId) {
      const row = this.production.store.db
        .query("SELECT json_extract(data,'$.show.id') AS show FROM episodes WHERE id=?")
        .get(v.episodeId) as {show: string} | null;
      if (!row) throw new NotFound('Episode not found.');
      if (row.show !== v.showId)
        throw new Invalid('This episode belongs to another show.', {code: 'episode_show_mismatch'});
      this.production.assertEpisode(v.episodeId);
    }
    const scan = onlyWhere(
        this.scan(v.showId, this.entries(v.showId, v.terms), v.episodeId, where ? new Set(where) : undefined),
        where,
      ),
      page = scan.items.slice(offset, offset + this.pageSize),
      more = offset + page.length < scan.items.length,
      byWhere = {'line-text': 0, 'sent-text': 0, 'episode-snapshot': 0, dictionary: 0} as Record<AuditWhere, number>,
      byTerm = new Map<string, {entryId: string; term: string; items: number}>();
    for (const i of scan.items) {
      byWhere[i.where]++;
      const t = byTerm.get(i.entryId) ?? {entryId: i.entryId, term: i.term, items: 0};
      t.items++;
      byTerm.set(i.entryId, t);
    }
    return {
      showId: v.showId,
      items: page,
      retakeSet: scan.retakeSet,
      unusedTakes: scan.unusedTakes,
      summary: {
        items: scan.items.length,
        episodes: scan.retakeSet.length,
        lines: scan.retakeSet.reduce((n, s) => n + s.lineIds.length, 0),
        unusedTakes: scan.unusedTakes.length,
        byWhere,
        byTerm: [...byTerm.values()],
      },
      total: scan.items.length,
      hasMore: more,
      nextCursor: more
        ? encodeCursor('list_stale_pronunciations', {query: JSON.stringify(query), offset: offset + page.length})
        : null,
    };
  }
}

const lineSet = out({episodeId: z.string(), lineIds: z.array(z.string())});
const staleItem = out({
  episodeId: z.string(),
  episodeTitle: z.string(),
  lineId: z.string().nullable(),
  speaker: z.string().nullable(),
  jobId: z.string().nullable(),
  term: z.string(),
  entryId: z.string(),
  chosen: z.string().nullable(),
  found: z.string(),
  where: z.enum(['line-text', 'sent-text', 'episode-snapshot', 'dictionary']),
  suggestedText: z.string().nullable(),
});
export const affectedOutput = out({
  episodes: z.number().int(),
  lines: z.number().int(),
  byEpisode: z.array(lineSet),
}).describe(
  'Lines with audio, across the show’s episodes, that still carry another rendering of this entry (see list_stale_pronunciations retakeSet). Nothing is queued.',
);

export function staleTools(audit: StaleAudit): ToolDefinition[] {
  return [
    defineTool({
      name: 'list_stale_pronunciations',
      access: 'read',
      scope: v => (v.episodeId ? [{show: v.showId}, {episode: v.episodeId}] : {show: v.showId}),
      description:
        'Find renderings that outlived a pronunciation pick, in every live episode of a show (or one episodeId), so they can be fixed and retaken. A free SQL and text scan: no audio, provider call or credits, and nothing is queued. Generation, quotes and retakes always send the show’s current picks; this finds what was written or sent before a pick changed. Matching is exact on whole words: the dash counts (OO-gin ≠ OOgin), case is ignored and a possessive ’s still matches. where: "line-text" = the adopted take’s text (or the draft line) holds any rendering, even the current pick (scripts keep canonical spellings; suggestedText is the line with the term written back, e.g. OO-gin → Ugin); "sent-text" = the text the adopted take sent (jobs.args.text) holds a non-chosen alternative or a rendering chosen earlier (choice history, even if its alternative was since removed); "episode-snapshot" = the episode’s stored copy of the picks is not current (lineId null; it refreshes on the next quote, generation or retake); "dictionary" = the adopted Fish take says a name the show’s pronunciation dictionary covers (save_show fishDictionary) but was sent with another dictionary version or none (found: the ref it was sent with, as id@version or "none"; chosen: the show’s now; term: the covered key). Once a dictionary covers a name, every rendering of it in sent text is stale, the current pick included: Fish lines send the name as written. retakeSet lists, per episode, the lines with audio that have a line-text, sent-text or dictionary item: fix the text first where suggestedText is given, then request_line_retake each (this tool never queues one). unusedTakes lists unadopted alternate takes with stale forms separately; they add no retakes. summary counts items by where and term. terms limits the scan to some entries (term or entry id, case-insensitive); where limits items, retakeSet and unusedTakes to some kinds (for example ["dictionary"]). Items page by cursor; retakeSet, unusedTakes and summary are totals on every page.',
      annotations: {readOnlyHint: true},
      input: z
        .object({
          showId: uuid(),
          episodeId: uuid().optional().describe('Scan only this episode of the show.'),
          terms: z
            .array(z.string().min(1).max(160))
            .min(1)
            .max(200)
            .optional()
            .describe('Entry terms or ids (case-insensitive). Default: every entry.'),
          where: z
            .array(z.enum(['line-text', 'sent-text', 'episode-snapshot', 'dictionary']))
            .min(1)
            .max(4)
            .optional()
            .describe(
              'Only these kinds of item (for example ["dictionary"]); retakeSet and unusedTakes are limited to them too. Default: every kind.',
            ),
          cursor: cursorArg().optional(),
        })
        .strict(),
      output: out({
        showId: z.string(),
        items: z.array(staleItem),
        retakeSet: z.array(lineSet),
        unusedTakes: z.array(staleItem),
        summary: out({
          items: z.number().int(),
          episodes: z.number().int(),
          lines: z.number().int(),
          unusedTakes: z.number().int(),
        }),
        total: z.number().int(),
        hasMore: z.boolean(),
        nextCursor: nextCursor(),
      }),
      handler: v => audit.list(v),
    }),
  ];
}
