/**
 * Round 6 #2: finds renderings that outlived a pronunciation pick change. Scripts keep canonical
 * spellings (the render-time swap is the only respelling layer), so:
 * - text sent to a provider is stale when it holds a rendering that is not the current pick (a
 *   non-chosen alternative, or one chosen earlier);
 * - script text is stale when it holds any rendering at all, the current pick included: a written-in
 *   `OOgin` should be `Ugin`, so the next pick change carries itself.
 * Matching is exact on whole words: the dash is part of the form (`OO-gin` ≠ `OOgin`), case is
 * ignored, a dashed compound is one word, and a possessive `'s` / `’s` still matches.
 */
export type AuditEntry = {
  id: string;
  /** The canonical spelling scripts carry. */
  term: string;
  /** The current pick's rendering, or null when nothing is chosen. */
  chosen: string | null;
  /** Every retained alternative's rendering. */
  alternatives: string[];
  /** Renderings chosen before the current pick (choice history), possibly no longer retained. */
  earlier: string[];
  /**
   * DEV-41: the show's Fish pronunciation dictionary covers the term, so Fish lines send it as written and
   * every rendering in sent text is stale, the current pick included.
   */
  covered?: boolean;
};
/** `dictionary` (DEV-41): a Fish take that says a covered name was sent with another dictionary version, or none. */
export type AuditWhere = 'line-text' | 'sent-text' | 'episode-snapshot' | 'dictionary';
export type StaleHit = {
  entryId: string;
  term: string;
  chosen: string | null;
  /** The form as written in the text (first occurrence). */
  found: string;
  occurrences: number;
};

const key = (s: string) => s.normalize('NFC').trim().toLocaleLowerCase();
const WORD = '[\\p{L}\\p{M}\\p{N}]';
const escapeForm = (s: string) => s.normalize('NFC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole-word, case-insensitive pattern for one or more exact forms (longest first). */
function pattern(forms: string[]) {
  const sorted = [...forms].sort((a, b) => b.length - a.length).map(escapeForm);
  return new RegExp(`(?<!${WORD}|${WORD}-)(?:${sorted.join('|')})(?!${WORD}|-${WORD})`, 'giu');
}

/** The forms that are stale in `where` for this entry, in first-seen order, distinct, never the term. */
export function staleForms(entry: AuditEntry, where: 'line-text' | 'sent-text'): string[] {
  const term = key(entry.term),
    chosen = entry.chosen === null ? null : key(entry.chosen),
    seen = new Set<string>(),
    out: string[] = [];
  for (const form of [...entry.alternatives, ...entry.earlier]) {
    const k = key(form);
    if (!k || k === term || seen.has(k)) continue;
    if (where === 'sent-text' && k === chosen && !entry.covered) continue;
    seen.add(k);
    out.push(form.normalize('NFC').trim());
  }
  return out;
}

/** Every stale form of `entries` found in `text`, one hit per entry and form. */
export function findStaleForms(text: string, entries: AuditEntry[], where: 'line-text' | 'sent-text'): StaleHit[] {
  const source = text.normalize('NFC'),
    hits: StaleHit[] = [];
  for (const entry of entries) {
    const forms = staleForms(entry, where);
    if (!forms.length) continue;
    const byForm = new Map<string, StaleHit>();
    for (const m of source.matchAll(pattern(forms))) {
      const k = key(m[0]),
        prior = byForm.get(k);
      if (prior) prior.occurrences++;
      else byForm.set(k, {entryId: entry.id, term: entry.term, chosen: entry.chosen, found: m[0], occurrences: 1});
    }
    hits.push(...byForm.values());
  }
  return hits;
}

/** `text` with every found form written back as its canonical term (the suggested script fix). */
export function canonicalText(text: string, hits: StaleHit[]): string {
  if (!hits.length) return text;
  const terms = new Map(hits.map(h => [key(h.found), h.term]));
  return text.normalize('NFC').replace(pattern([...new Set(hits.map(h => h.found))]), m => terms.get(key(m)) ?? m);
}

/** An episode's captured rule for this entry is stale when it is not the current pick. */
export function staleSnapshot(rule: {id: string; rendering: string}, entry: AuditEntry): boolean {
  return entry.chosen === null || rule.rendering.normalize('NFC') !== entry.chosen.normalize('NFC');
}
