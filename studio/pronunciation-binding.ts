/** Only explicit owner choices for terms actually present become generation instructions. */
export type PronunciationRule = {
  id: string;
  revision: number;
  term: string;
  locale: string;
  rendering: string;
  notation: string;
};
/**
 * DEV-41: a show's Fish pronunciation dictionary, pinned to one published version, with the keys it covers.
 * Fish resolves the rules itself; the service never reads them (Fish's dictionary API is REST-only, and the
 * service reaches Fish through its MCP server).
 */
export type FishDictionary = {id: string; version: string; covered: string[]; label?: string};
/** Fish `latency` values (the TTS endpoint's enum). */
export const FISH_LATENCIES = ['low', 'normal', 'balanced'] as const;
export type FishLatency = (typeof FISH_LATENCIES)[number];
/** What a show adds to every Fish request: its dictionary reference and its latency (each only when set). */
export type FishSend = {dictionary?: FishDictionary; latency?: FishLatency};
/** How a pick's term and a covered key are compared: NFC, trimmed, single spaces, case-folded. */
export const coveredKey = (s: string) => s.normalize('NFC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
/**
 * The picks a Fish line still gets locally: every pick whose term is not a key the show's dictionary covers.
 * A covered name is sent as written, so the dictionary's key matches; this also drops a covered IPA or
 * provider-notation pick from the instructions. Only an exact term match counts: a pick for "Teferi Akosa"
 * stays when only "Teferi" is covered, so the longer name keeps its respelling.
 */
export function fishPicks(rules: PronunciationRule[], fish?: FishSend | null): PronunciationRule[] {
  const covered = fish?.dictionary?.covered;
  if (!covered?.length) return rules;
  const keys = new Set(covered.map(coveredKey));
  return rules.filter(r => !keys.has(coveredKey(r.term)));
}
export function relevantPronunciations(text: string, rules: PronunciationRule[]) {
  const script = text.normalize('NFKC').toLocaleLowerCase();
  return rules.filter(r => {
    const term = r.term.normalize('NFKC').toLocaleLowerCase(),
      escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(^|[^\\p{L}\\p{M}\\p{N}])' + escaped + '(?=$|[^\\p{L}\\p{M}\\p{N}])', 'u').test(script);
  });
}
export function pronunciationInstructions(text: string, rules: PronunciationRule[]) {
  const relevant = relevantPronunciations(text, rules);
  return relevant.length
    ? 'Pronunciation references for matching words in the supplied script only. These are delivery notes, not additional spoken words: ' +
        JSON.stringify(relevant.map(({term, locale, rendering, notation}) => ({term, locale, rendering, notation})))
    : '';
}
export function pronunciationReplacements(text: string, rules: PronunciationRule[], existing: unknown) {
  const base = existing === undefined ? {} : existing;
  if (!base || typeof base !== 'object' || Array.isArray(base)) throw new Error('Use a pronunciation phrase map.');
  const result: Record<string, string> = {...(base as Record<string, string>)};
  for (const r of relevantPronunciations(text, rules)) {
    if (!/^[\p{L}\p{M}\p{N}'’ ]+$/u.test(r.term) || r.term.length > 100 || r.rendering.length > 128)
      throw new Error(
        'This selected pronunciation exceeds the xAI phrase-map capability. Choose a supported phrase or direction.',
      );
    if (
      Object.keys(result).some(
        key =>
          key.normalize('NFKC').trim().toLocaleLowerCase() === r.term.normalize('NFKC').trim().toLocaleLowerCase() &&
          result[key] !== r.rendering,
      )
    )
      throw new Error(
        'The show pronunciation conflicts with an existing xAI phrase override. Reconcile it before generation.',
      );
    result[r.term] = r.rendering;
  }
  return result;
}
const WORD = '[\\p{L}\\p{M}\\p{N}]';
const escapeTerm = (term: string) => term.normalize('NFC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Notations that can be spoken by substituting the rendering into the sent text. */
export const textNotations = new Set(['respelling']);
/**
 * Substitutes the chosen respellings into the text actually sent to a text-only provider (Fish).
 * Whole words only (letters, marks and digits on either side block a match), case-insensitive,
 * longest term first, one pass so a rendering is never rewritten again, and never inside
 * `[delivery directions]` or `<tags>`. A rendering that starts lowercase is capitalized where the
 * script's word was capitalized. The script itself is untouched; only the returned text changes.
 */
export function respellForSpeech(text: string, rules: PronunciationRule[]) {
  const usable = [...new Map(rules.filter(r => textNotations.has(r.notation) && r.term.trim()).map(r => [r.id, r]))]
    .map(([, r]) => r)
    .sort((a, b) => b.term.length - a.term.length);
  if (!usable.length) return {text, applied: [] as PronunciationRule[]};
  const key = (s: string) => s.normalize('NFC').toLocaleLowerCase();
  const byTerm = new Map<string, PronunciationRule>();
  for (const r of usable) {
    const k = key(r.term),
      prior = byTerm.get(k);
    if (prior && prior.rendering !== r.rendering)
      throw new Error(
        `Two chosen pronunciations name “${r.term}” differently (${prior.rendering} / ${r.rendering}). Keep one choice for the show before generation.`,
      );
    if (!prior) byTerm.set(k, r);
  }
  const pattern = new RegExp(
      `(?<!${WORD})(?:${[...byTerm.values()].map(r => escapeTerm(r.term)).join('|')})(?!${WORD})`,
      'giu',
    ),
    applied = new Set<PronunciationRule>(),
    source = text.normalize('NFC');
  const out = source
    .split(/(\[[^\]\n]*\]|<[^>\n]*>)/)
    .map((segment, i) =>
      i % 2
        ? segment
        : segment.replace(pattern, match => {
            const rule = byTerm.get(key(match));
            if (!rule) return match;
            applied.add(rule);
            const first = match.charAt(0),
              r = rule.rendering;
            return first !== first.toLocaleLowerCase() && r.charAt(0) === r.charAt(0).toLocaleLowerCase()
              ? r.charAt(0).toLocaleUpperCase() + r.slice(1)
              : r;
          }),
    )
    .join('');
  return applied.size ? {text: out, applied: usable.filter(r => applied.has(r))} : {text, applied: []};
}
export type PronunciationApplication = {
  id: string;
  term: string;
  rendering: string;
  notation: string;
  provider: 'fish' | 'openai' | 'xai';
  /**
   * text = respelled in the text sent to Fish; instructions = Fish/OpenAI instruction field; replace = xAI phrase
   * map; dictionary = sent to Fish as written, for the show's pronunciation dictionary to resolve.
   */
  method: 'text' | 'instructions' | 'replace' | 'dictionary';
  lines: string[];
};
/** Which captured choices apply to which lines, and how each provider receives them. */
export function pronunciationPlan(
  lines: {id: string; text: string; provider: 'fish' | 'openai' | 'xai'}[],
  rules: PronunciationRule[],
  fish?: FishSend | null,
): PronunciationApplication[] {
  const plan = new Map<string, PronunciationApplication>(),
    local = fishPicks(rules, fish),
    covered = rules.filter(r => !local.includes(r));
  const add = (
    r: PronunciationRule,
    provider: PronunciationApplication['provider'],
    method: PronunciationApplication['method'],
    line: string,
  ) => {
    const k = r.id + ':' + provider + ':' + method,
      item = plan.get(k) ?? {
        id: r.id,
        term: r.term,
        rendering: r.rendering,
        notation: r.notation,
        provider,
        method,
        lines: [],
      };
    if (!item.lines.includes(line)) item.lines.push(line);
    plan.set(k, item);
  };
  for (const line of lines) {
    if (line.provider === 'fish') {
      for (const r of relevantPronunciations(line.text, covered)) add(r, 'fish', 'dictionary', line.id);
      let spoken: PronunciationRule[] = [];
      try {
        spoken = respellForSpeech(line.text, local).applied;
      } catch {
        spoken = [];
      }
      for (const r of spoken) add(r, 'fish', 'text', line.id);
      for (const r of relevantPronunciations(
        line.text,
        local.filter(r => !textNotations.has(r.notation)),
      ))
        add(r, 'fish', 'instructions', line.id);
    } else
      for (const r of relevantPronunciations(line.text, rules))
        add(r, line.provider, line.provider === 'openai' ? 'instructions' : 'replace', line.id);
  }
  return [...plan.values()];
}
