/**
 * Round 6 #1: the pre-render markup lint. It reads a script's lines before any credit is spent and reports
 * the markup habits that cost takes:
 * - lifts: a name pulled out of a tag span (`</slow>Vraska<slow>`, or a line opening `Vraska<slow>…`), each a
 *   span seam Fish hears as a pause;
 * - `<slow>` wrapped around a name mid-line (`slow_partial`); the show's rule is that `<slow>` wraps a whole
 *   line or section only;
 * - hand respellings (`OO-gin`, `UhJahnee`): scripts keep canonical spellings and the show's pick is applied
 *   when the line is sent (respellForSpeech);
 * - names without a chosen pick (`name_unpicked`).
 * Pure and offline. Structural rules run on the authored text and on the text as sent (the show wrapper and
 * the current picks applied), so a seam the wrapper creates is caught too. Offsets are into the authored text.
 * Each line may get a `suggestedText` that applies the mechanical fixes; it is never applied for you, and it
 * is linted again to prove it clears them and changes no spoken word except a respelling → its term.
 */
import {coveredKey, fishPicks, respellForSpeech, type PronunciationRule} from './pronunciation-binding';
import {wrapForSpeech, type RenderWrapper} from './script';

export type MarkupRule =
  | 'lift_midline'
  | 'lift_leading'
  | 'slow_partial'
  | 'hand_respelling'
  | 'name_unpicked'
  | 'dashed_unknown';
export type MarkupAggravator = 'possessive' | 'punctuation' | 'list';
export type MarkupFinding = {
  lineId: string;
  rule: MarkupRule;
  /** `block` stops generate_episode and request_line_retake (agents) until fixed or accepted; `warn` never does. */
  level: 'block' | 'warn';
  /** Character range in the authored line text. */
  start: number;
  end: number;
  /** The authored text of the range. */
  text: string;
  /** The word(s) concerned: the lifted or wrapped words, the canonical term of a respelling, or the name. */
  term: string;
  /** Lifts only: what makes the seam worse. */
  aggravators?: MarkupAggravator[];
  /** Found in the authored text, or only in the text as sent (made by the show's render wrapper). */
  source: 'authored' | 'sent';
  /** Whether `suggestedText` fixes it. */
  fixable: boolean;
  message: string;
  fix: string;
};
export type MarkupSummary = {
  /** Spoken lines linted. */
  lines: number;
  /** Lines with any <tag>. */
  tagged: number;
  /** Lines with a mid-line or leading lift. */
  withLifts: number;
  /** Mid-line lifts (`</T>X<T>`), counted one per seam pair. */
  liftTokens: number;
  /** Lines that open with a leading lift (`Name<T>…`). */
  leading: number;
  handRespellings: number;
  /** Distinct names with no chosen pick. */
  unpicked: number;
  blocking: number;
  warnings: number;
};
export type MarkupLine = {id: string; text: string; provider?: string};
export type MarkupLintEntry = {
  id?: string;
  revision?: number;
  term: string;
  locale?: string;
  alternatives: {id: string; rendering: string; notation: string}[];
  chosen: string | null;
};
export type MarkupLintContext = {
  entries: MarkupLintEntry[];
  wrapper?: RenderWrapper | null;
  /**
   * DEV-41: the keys of the show's Fish pronunciation dictionary. On a Fish line a covered name needs no pick
   * (Fish's dictionary pronounces it, and it is sent as written).
   */
  covered?: string[];
};
export type MarkupSuggestion = {lineId: string; suggestedText: string};
export type MarkupLintResult = {findings: MarkupFinding[]; summary: MarkupSummary; suggestions: MarkupSuggestion[]};

const UNPICKED_FIX =
  'add it to Audio Studio with save_pronunciation_evidence, then choose a pick with select_show_pronunciation (agents may do both)';
/**
 * Capitalized words that are not names to pick: days, months, titles and OK. Kept deliberately small; any
 * other capitalized word mid-sentence is treated as a name unless it also appears lowercase in the script.
 */
export const COMMON_CAPITALIZED = new Set(
  [
    'monday tuesday wednesday thursday friday saturday sunday',
    'january february march april may june july august september october november december',
    'mr mrs ms mx dr st sir madam miss ok',
  ]
    .join(' ')
    .split(' '),
);
const MARKUP = /<\/?[a-z][\w-]*\b[^<>]*>|\[[^\]\n]*\]/gi;
const TAG = /<(\/?)([a-z][\w-]*)\b[^<>]*>/gi;
const SENTENCE_END = /[.!?…]/;
const PUNCT = /[,;:.!?…—–()"“”]/;
const LETTER = '[\\p{L}\\p{M}\\p{N}]';
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lower = (s: string) => s.normalize('NFC').toLocaleLowerCase();

type Tag = {name: string; close: boolean; start: number; end: number; partner: number};
type Word = {start: number; end: number; text: string};
/** Paired tags (partner = index of the matching tag, -1 when unpaired), in order. */
function tags(text: string): Tag[] {
  const list: Tag[] = [],
    open: number[] = [];
  for (const m of text.matchAll(TAG)) {
    const tag: Tag = {
      name: m[2].toLowerCase(),
      close: !!m[1],
      start: m.index!,
      end: m.index! + m[0].length,
      partner: -1,
    };
    list.push(tag);
    if (!tag.close) open.push(list.length - 1);
    else {
      const at = open.findLastIndex(i => list[i].name === tag.name);
      if (at >= 0) {
        tag.partner = open[at];
        list[open[at]].partner = list.length - 1;
        open.length = at;
      }
    }
  }
  return list;
}
/** The text with every tag and [direction] blanked to spaces, so offsets stay put. */
const spokenOf = (text: string) => text.replace(MARKUP, m => ' '.repeat(m.length));
function words(spoken: string, from = 0, to = spoken.length): Word[] {
  const out: Word[] = [];
  for (const m of spoken.slice(from, to).matchAll(/\S+/g))
    if (/[\p{L}\p{N}]/u.test(m[0])) out.push({start: from + m.index!, end: from + m.index! + m[0].length, text: m[0]});
  return out;
}
/** A word without surrounding punctuation (internal apostrophes and dashes kept). */
const core = (word: string) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
const unPossessive = (word: string) => word.replace(/['’]s$/i, '');

type Structural = {
  rule: 'lift_midline' | 'lift_leading' | 'slow_partial';
  start: number;
  end: number;
  /** Spoken-word indexes the finding concerns, for mapping sent → authored and de-duplication. */
  first: number;
  last: number;
  term: string;
  aggravators: MarkupAggravator[];
  /** Mechanical edits (delete or insert), on this text. */
  edits: {start: number; end: number; insert: string}[];
};
/** Lifts (and, on authored text, `<slow>` around a few words mid-line) in one line. */
function structural(text: string, authored: boolean): Structural[] {
  const list = tags(text),
    spoken = spokenOf(text),
    all = words(spoken),
    out: Structural[] = [];
  const indexOf = (w: Word) => all.findIndex(x => x.start === w.start);
  const seamTags = new Set<number>();
  // Mid-line lifts: </T>X<T> for the same paired tag, X 1–4 words without a sentence end.
  const lifts: (Structural & {close: Tag; open: Tag})[] = [];
  for (let i = 0; i + 1 < list.length; i++) {
    const close = list[i],
      open = list[i + 1];
    if (!close.close || open.close || close.name !== open.name || close.partner < 0 || open.partner < 0) continue;
    const between = text.slice(close.end, open.start),
      inner = words(spoken, close.end, open.start);
    if (inner.length < 1 || inner.length > 4 || SENTENCE_END.test(spokenOf(between))) continue;
    const near = text.slice(Math.max(0, close.start - 2), close.start) + text.slice(close.end, close.end + 2);
    const nearOpen = text.slice(Math.max(close.end, open.start - 2), open.start) + text.slice(open.end, open.end + 2);
    const term = inner.map(w => core(w.text)).join(' ');
    const aggravators: MarkupAggravator[] = [];
    if (/['’]s$/i.test(core(inner[inner.length - 1].text))) aggravators.push('possessive');
    if (PUNCT.test(near) || PUNCT.test(nearOpen)) aggravators.push('punctuation');
    seamTags.add(i).add(i + 1);
    lifts.push({
      rule: 'lift_midline',
      start: close.start,
      end: open.end,
      first: indexOf(inner[0]),
      last: indexOf(inner[inner.length - 1]),
      term: unPossessive(term),
      aggravators,
      edits: [
        {start: close.start, end: close.end, insert: ''},
        {start: open.start, end: open.end, insert: ''},
      ],
      close,
      open,
    });
  }
  // Lists: two or more lifts of the same tag joined only by `,`, `and` or `or`.
  for (let i = 0; i + 1 < lifts.length; i++) {
    const a = lifts[i],
      b = lifts[i + 1];
    if (a.open.name !== b.close.name) continue;
    const joint = spokenOf(text.slice(a.open.end, b.close.start)).trim();
    if (/^(?:,|and|or|,\s*and|,\s*or)$/i.test(joint))
      for (const lift of [a, b]) if (!lift.aggravators.includes('list')) lift.aggravators.push('list');
  }
  for (const {close: _c, open: _o, ...lift} of lifts) out.push(lift);
  // Leading lift: after optional [directions], 1–4 words directly followed by <T>, where T's span runs to the line's end.
  const lead = /^\s*(?:\[[^\]\n]*\]\s*)*/.exec(text)![0].length,
    firstTag = list.findIndex(t => t.start >= lead);
  if (firstTag >= 0) {
    const open = list[firstTag],
      leadWords = words(spoken, lead, open.start);
    const lastClose = list.findLastIndex(t => t.close && t.name === open.name && t.partner >= 0);
    const tail = lastClose >= 0 ? text.slice(list[lastClose].end) : '';
    if (
      !open.close &&
      open.partner >= 0 &&
      leadWords.length >= 1 &&
      leadWords.length <= 4 &&
      leadWords[leadWords.length - 1].end === open.start &&
      !SENTENCE_END.test(spokenOf(text.slice(lead, open.start))) &&
      lastClose > firstTag &&
      /^[\s\p{P}]*$/u.test(spokenOf(tail)) &&
      words(spoken, open.end, list[lastClose].start).length > leadWords.length
    ) {
      seamTags.add(firstTag);
      const term = leadWords.map(w => core(w.text)).join(' ');
      out.push({
        rule: 'lift_leading',
        start: leadWords[0].start,
        end: open.end,
        first: indexOf(leadWords[0]),
        last: indexOf(leadWords[leadWords.length - 1]),
        term: unPossessive(term),
        aggravators: [
          ...(/['’]s$/i.test(core(leadWords[leadWords.length - 1].text)) ? ['possessive' as const] : []),
          ...(PUNCT.test(text.slice(Math.max(0, open.start - 2), open.end + 2)) ? ['punctuation' as const] : []),
        ],
        edits: [
          {start: open.start, end: open.end, insert: ''},
          {start: leadWords[0].start, end: leadWords[0].start, insert: text.slice(open.start, open.end)},
        ],
      });
    }
  }
  // <slow> around 1–4 words (no sentence end) while the line speaks other words: a name wrapped mid-line.
  if (authored)
    list.forEach((open, i) => {
      if (open.close || open.name !== 'slow' || open.partner < 0 || seamTags.has(i) || seamTags.has(open.partner))
        return;
      const close = list[open.partner],
        inner = words(spoken, open.end, close.start);
      if (inner.length < 1 || inner.length > 4 || SENTENCE_END.test(spokenOf(text.slice(open.end, close.start))))
        return;
      if (all.length === inner.length) return;
      out.push({
        rule: 'slow_partial',
        start: open.start,
        end: close.end,
        first: indexOf(inner[0]),
        last: indexOf(inner[inner.length - 1]),
        term: unPossessive(inner.map(w => core(w.text)).join(' ')),
        aggravators: [],
        edits: [
          {start: open.start, end: open.end, insert: ''},
          {start: close.start, end: close.end, insert: ''},
        ],
      });
    });
  return out;
}

type Prepared = {
  entries: MarkupLintEntry[];
  rules: PronunciationRule[];
  terms: Map<string, MarkupLintEntry>;
  termPattern: RegExp | null;
  respellings: Map<string, MarkupLintEntry>;
  respellingPattern: RegExp | null;
  wrapper: RenderWrapper | null;
  covered: Set<string>;
};
function prepare(ctx: MarkupLintContext): Prepared {
  const entries = ctx.entries.filter(e => e.term.trim());
  const terms = new Map<string, MarkupLintEntry>();
  for (const e of entries) if (!terms.has(lower(e.term.trim()))) terms.set(lower(e.term.trim()), e);
  const respellings = new Map<string, MarkupLintEntry>();
  for (const e of entries)
    for (const a of e.alternatives) {
      const r = a.rendering.trim(),
        k = lower(r);
      // A rendering spelled like the term (or like another show term) is a canonical spelling, not a respelling.
      if (!r || k === lower(e.term.trim()) || terms.has(k) || respellings.has(k)) continue;
      respellings.set(k, e);
    }
  const alternation = (keys: string[]) =>
    keys
      .sort((a, b) => b.length - a.length)
      .map(escapeRe)
      .join('|');
  const rules: PronunciationRule[] = entries.flatMap(e => {
    const a = e.alternatives.find(a => a.id === e.chosen);
    return a
      ? [
          {
            id: e.id ?? e.term,
            revision: e.revision ?? 0,
            term: e.term,
            locale: e.locale ?? '',
            rendering: a.rendering,
            notation: a.notation,
          },
        ]
      : [];
  });
  const covered = ctx.covered ?? [];
  return {
    entries,
    // The picks a Fish line is sent with: covered names stay as written.
    rules: fishPicks(rules, covered.length ? {dictionary: {id: '', version: '', covered}} : null),
    covered: new Set(covered.map(coveredKey)),
    terms,
    termPattern: terms.size
      ? new RegExp(`(?<!${LETTER})(?:${alternation([...terms.keys()])})(?!${LETTER})`, 'giu')
      : null,
    respellings,
    respellingPattern: respellings.size
      ? new RegExp(
          `(?<![\\p{L}\\p{M}\\p{N}-])(${alternation([...respellings.keys()])})(['’]s)?(?![\\p{L}\\p{M}\\p{N}-])`,
          'giu',
        )
      : null,
    wrapper: ctx.wrapper ?? null,
  };
}
/** The text as sent to Fish: wrapper, then the current picks (never throws). */
function sentText(text: string, p: Prepared) {
  const wrapped = wrapForSpeech(text, p.wrapper, p.rules);
  try {
    return respellForSpeech(wrapped, p.rules).text;
  } catch {
    return wrapped;
  }
}
const overlaps = (a: {start: number; end: number}, b: {start: number; end: number}) =>
  a.start < b.end && b.start < a.end;

/** A piece of a spoken token without surrounding punctuation, with offsets into the line. */
type Piece = {start: number; end: number; core: string};
type NamePiece = Piece & {initial: boolean};
type LineScan = {
  line: MarkupLine;
  spoken: string;
  words: (Word & {
    /** Split at em and en dashes only: hyphenated respellings (`OO-gin`, `KAH-ree`) stay whole. */
    chunks: Piece[];
    /** Split at every dash (`Creeds—so`, `Rig-the`) for the name check; joined capitalized parts stay one name. */
    names: NamePiece[];
  })[];
};
/** `text` (found at `at`) cut at `separator`, each piece trimmed of surrounding punctuation; empty pieces dropped. */
function pieces(text: string, at: number, separator: RegExp): Piece[] {
  const out: Piece[] = [];
  let from = 0;
  const push = (to: number) => {
    const piece = text.slice(from, to),
      c = core(piece),
      start = at + from + /^[^\p{L}\p{N}]*/u.exec(piece)![0].length;
    if (c) out.push({start, end: start + c.length, core: c});
  };
  for (const m of text.matchAll(separator)) {
    push(m.index!);
    from = m.index! + m[0].length;
  }
  push(text.length);
  return out;
}
const EM_EN = /[—–]/g;
const capital = (p: Piece) => /^\p{Lu}/u.test(p.core);
/** Name candidates in one token: every dash splits, then hyphen-joined capitalized parts (`Jean-Luc`) rejoin. */
function nameParts(chunks: Piece[], initial: boolean, spoken: string): NamePiece[] {
  const out: NamePiece[] = [];
  for (const chunk of chunks) {
    let last: NamePiece | undefined;
    for (const part of pieces(chunk.core, chunk.start, /-/g)) {
      if (last && capital(last) && capital(part) && spoken.slice(last.end, part.start) === '-') {
        last.end = part.end;
        last.core = spoken.slice(last.start, last.end);
      } else {
        last = {...part, initial: false};
        out.push(last);
      }
    }
  }
  if (out.length) out[0].initial = initial;
  return out;
}
/** Spoken words with sentence-initial flags (line start, after . ! ? … or :, or after an opening quote). */
function scan(line: MarkupLine): LineScan {
  const spoken = spokenOf(line.text),
    list = words(spoken);
  return {
    line,
    spoken,
    words: list.map((w, i) => {
      const chunks = pieces(w.text, w.start, EM_EN),
        initial = i === 0 || /[.!?…:]["'”’)\]]*$/.test(list[i - 1].text) || /^["“'‘(]/.test(w.text);
      return {...w, chunks, names: nameParts(chunks, initial, spoken)};
    }),
  };
}

function lintLine(scanned: LineScan, p: Prepared, script: {lowerWords: Set<string>; midCaps: Set<string>}) {
  const {line, spoken} = scanned,
    fishLine = (line.provider ?? 'fish') === 'fish',
    text = line.text,
    findings: (MarkupFinding & {edits?: Structural['edits']; key: string})[] = [];
  const at = (start: number, end: number) => text.slice(start, end);
  // Structural rules, authored then as sent (wrapper-made seams map back by spoken-word index).
  const authored = structural(text, true);
  const seen = new Set(authored.map(s => `${s.rule}:${s.first}:${s.last}`));
  const describe = (s: Structural, source: 'authored' | 'sent') => {
    const worse = s.aggravators.length ? ` (${s.aggravators.join(', ')})` : '';
    if (s.rule === 'lift_midline')
      return {
        message: `“${s.term}” is lifted out of its span${worse}: each </tag>…<tag> seam is a span break Fish hears as a pause.${source === 'sent' ? ' The show’s render wrapper makes this seam.' : ''}`,
        fix:
          source === 'sent'
            ? 'Rejoin the sentence: add punctuation or rephrase so the wrapper keeps it in one span, or remove the term from renderWrapper.exemptTerms.'
            : 'Delete the inner close/open pair so the span is rejoined; the show’s pick for the name applies when the line is sent.',
      };
    if (s.rule === 'lift_leading')
      return {
        message: `The line opens with “${s.term}” outside its span${worse}: a seam right after the first words.`,
        fix:
          source === 'sent'
            ? 'Rephrase the opening so the wrapper keeps it in one span.'
            : 'Move the open tag to the start of the line.',
      };
    return {
      message: `<slow> wraps only “${s.term}” mid-line. <slow> goes around an entire line or section, never a name.`,
      fix: 'Remove the <slow> tags; the show’s pick handles the name.',
    };
  };
  for (const s of authored)
    findings.push({
      lineId: line.id,
      rule: s.rule,
      level: 'block',
      start: s.start,
      end: s.end,
      text: at(s.start, s.end),
      term: s.term,
      ...(s.rule === 'slow_partial' ? {} : {aggravators: s.aggravators}),
      source: 'authored',
      fixable: true,
      ...describe(s, 'authored'),
      edits: s.edits,
      key: `${s.rule}:${s.first}:${s.last}`,
    });
  if ((line.provider ?? 'fish') === 'fish' && p.wrapper) {
    const sent = sentText(text, p);
    if (sent !== text) {
      const all = words(spoken);
      for (const s of structural(sent, false)) {
        const key = `${s.rule}:${s.first}:${s.last}`;
        if (seen.has(key) || s.first < 0 || !all[s.first] || !all[s.last]) continue;
        seen.add(key);
        const start = all[s.first].start,
          end = all[s.last].end;
        findings.push({
          lineId: line.id,
          rule: s.rule,
          level: 'block',
          start,
          end,
          text: at(start, end),
          term: s.term,
          aggravators: s.aggravators,
          source: 'sent',
          fixable: false,
          ...describe(s, 'sent'),
          key,
        });
      }
    }
  }
  // Hand respellings: a token spelled as one of the show's renderings (case-insensitive, dash-exact, 's allowed).
  const claimed: {start: number; end: number}[] = [];
  if (p.respellingPattern)
    for (const m of spoken.matchAll(p.respellingPattern)) {
      const entry = p.respellings.get(lower(m[1]))!,
        start = m.index!,
        end = start + m[0].length,
        first = m[1].charAt(0),
        term = entry.term.trim(),
        replacement =
          (first === first.toLocaleLowerCase() && first !== first.toLocaleUpperCase()
            ? term.charAt(0).toLocaleLowerCase() + term.slice(1)
            : term) + (m[2] ?? '');
      claimed.push({start, end});
      const chosen = entry.alternatives.find(a => a.id === entry.chosen)?.rendering;
      findings.push({
        lineId: line.id,
        rule: 'hand_respelling',
        level: 'block',
        start,
        end,
        text: m[0],
        term,
        source: 'authored',
        fixable: true,
        message: `“${m[0]}” is a hand respelling of “${term}”. Scripts keep canonical spellings; ${chosen ? `the show’s pick (${chosen}) is applied when the line is sent` : 'choose a pick and it is applied when the line is sent'}.`,
        fix: `Write “${replacement}”.`,
        edits: [{start, end, insert: replacement}],
        key: `hand_respelling:${start}`,
      });
    }
  // Show terms (multi-word first) with no chosen pick.
  if (p.termPattern)
    for (const m of spoken.matchAll(p.termPattern)) {
      const start = m.index!,
        end = start + m[0].length;
      if (claimed.some(c => overlaps(c, {start, end}))) continue;
      claimed.push({start, end});
      const entry = p.terms.get(lower(m[0]))!;
      if (entry.chosen !== null || (fishLine && p.covered.has(coveredKey(entry.term)))) continue;
      findings.push({
        lineId: line.id,
        rule: 'name_unpicked',
        level: 'block',
        start,
        end,
        text: m[0],
        term: entry.term.trim(),
        source: 'authored',
        fixable: false,
        message: `“${entry.term.trim()}” is in show memory but has no chosen pick.`,
        fix: `Choose a pick for “${entry.term.trim()}” with select_show_pronunciation (agents may); add alternatives first with save_pronunciation_evidence if none fits.`,
        key: `name_unpicked:${start}`,
      });
    }
  // Unknown dashed respellings (whole hyphenated tokens; em and en dashes split them).
  const free = (piece: Piece) => !claimed.some(c => overlaps(c, piece));
  for (const chunk of scanned.words.flatMap(w => w.chunks)) {
    const name = unPossessive(chunk.core);
    if (!free(chunk) || !name.includes('-') || !/\p{Lu}{2,}/u.test(name) || p.terms.has(lower(name))) continue;
    findings.push({
      lineId: line.id,
      rule: 'dashed_unknown',
      level: 'warn',
      start: chunk.start,
      end: chunk.end,
      text: chunk.core,
      term: name,
      source: 'authored',
      fixable: false,
      message: `“${chunk.core}” looks like a hand respelling that is not one of the show’s renderings.`,
      fix: 'Write the canonical spelling and add the name to Audio Studio; audition the joined form, never guess.',
      key: `dashed_unknown:${chunk.start}`,
    });
  }
  // Name-like words with no show entry, each word of a dash-joined token (`Creeds—so`) judged on its own.
  for (const part of scanned.words.flatMap(w => w.names)) {
    const name = unPossessive(part.core);
    if (!name || !free(part)) continue;
    if (!/^\p{Lu}/u.test(name) || name.length < 2 || /\d/.test(name) || /^I['’](?:m|ll|ve|d)$/i.test(name)) continue;
    const k = lower(name);
    if (COMMON_CAPITALIZED.has(k.replace(/\.$/, '')) || script.lowerWords.has(k)) continue;
    if (fishLine && p.covered.has(coveredKey(name))) continue;
    if (part.initial && !script.midCaps.has(k)) continue;
    findings.push({
      lineId: line.id,
      rule: 'name_unpicked',
      level: 'block',
      start: part.start,
      end: part.end,
      text: part.core,
      term: name,
      source: 'authored',
      fixable: false,
      message: `“${name}” looks like a name with no pronunciation pick for this show.`,
      fix: `For “${name}”: ${UNPICKED_FIX}.`,
      key: `name_unpicked:${part.start}`,
    });
  }
  // De-duplicate (same rule over the same range).
  const unique = new Map<string, (typeof findings)[number]>();
  for (const f of findings.sort((a, b) => a.start - b.start || a.rule.localeCompare(b.rule)))
    if (!unique.has(f.key)) unique.set(f.key, f);
  return [...unique.values()];
}
/** Script-wide word facts: lowercase occurrences and capitalized mid-sentence occurrences. */
function scriptFacts(scans: LineScan[]) {
  const lowerWords = new Set<string>(),
    midCaps = new Set<string>();
  for (const s of scans)
    for (const w of s.words.flatMap(w => w.names)) {
      const name = unPossessive(w.core);
      if (!name) continue;
      if (/^\p{Ll}/u.test(name)) lowerWords.add(lower(name));
      else if (/^\p{Lu}/u.test(name) && !w.initial) midCaps.add(lower(name));
    }
  return {lowerWords, midCaps};
}
/** Applies non-overlapping edits (latest first). */
function applyEdits(text: string, edits: {start: number; end: number; insert: string}[]) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text,
    floor = Number.POSITIVE_INFINITY;
  for (const e of sorted) {
    if (e.end > floor) continue;
    out = out.slice(0, e.start) + e.insert + out.slice(e.end);
    floor = e.start;
  }
  return out;
}
/** Words and punctuation marks in order, tags as word breaks, whitespace ignored. */
const spokenWords = (text: string) =>
  (
    text
      .replace(/<\/?[a-z][\w-]*\b[^<>]*>/gi, ' ')
      .match(/[\p{L}\p{M}\p{N}]+(?:['’-][\p{L}\p{M}\p{N}]+)*|[^\s\p{L}\p{M}\p{N}]/gu) ?? []
  ).join(' ');
const FIXABLE = new Set<MarkupRule>(['lift_midline', 'lift_leading', 'slow_partial', 'hand_respelling']);

/**
 * Lints a script's spoken lines against the show's pronunciation entries (terms, alternatives, chosen pick)
 * and render wrapper. Returns every finding (offsets into the authored text), a summary, and a suggested
 * text for each line with mechanical fixes, proven by a second lint.
 */
export function lintSpeechMarkup(
  lines: MarkupLine[],
  ctx: MarkupLintContext,
): MarkupLintResult & {suggestedText: Map<string, string>} {
  const p = prepare(ctx),
    scans = lines.map(scan),
    facts = scriptFacts(scans);
  const perLine = scans.map(s => lintLine(s, p, facts));
  const suggestions: MarkupSuggestion[] = [],
    suggestedText = new Map<string, string>();
  perLine.forEach((found, i) => {
    const line = lines[i],
      fixable = found.filter(f => f.fixable && f.edits);
    if (!fixable.length) return;
    const proposed = applyEdits(
      line.text,
      fixable.flatMap(f => f.edits!),
    );
    // Prove it: no fixable finding remains, and only respellings → terms changed the spoken words.
    const relint = lintLine(scan({...line, text: proposed}), p, facts);
    const expected = spokenWords(
      applyEdits(
        line.text,
        fixable.filter(f => f.rule === 'hand_respelling').flatMap(f => f.edits!),
      ),
    );
    if (relint.some(f => f.fixable && FIXABLE.has(f.rule)) || spokenWords(proposed) !== expected) {
      for (const f of fixable) f.fixable = false;
      return;
    }
    suggestions.push({lineId: line.id, suggestedText: proposed});
    suggestedText.set(line.id, proposed);
  });
  const findings: MarkupFinding[] = perLine.flat().map(({edits: _e, key: _k, ...f}) => f);
  const by = (rule: MarkupRule) => findings.filter(f => f.rule === rule);
  const linesWith = (...rules: MarkupRule[]) =>
    new Set(findings.filter(f => rules.includes(f.rule)).map(f => f.lineId)).size;
  const summary: MarkupSummary = {
    lines: lines.length,
    tagged: lines.filter(l => /<\/?[a-z][\w-]*\b[^<>]*>/i.test(l.text)).length,
    withLifts: linesWith('lift_midline', 'lift_leading'),
    liftTokens: by('lift_midline').length,
    leading: linesWith('lift_leading'),
    handRespellings: by('hand_respelling').length,
    unpicked: new Set(by('name_unpicked').map(f => lower(f.term))).size,
    blocking: findings.filter(f => f.level === 'block').length,
    warnings: findings.filter(f => f.level === 'warn').length,
  };
  return {findings, summary, suggestions, suggestedText};
}
export type AcceptMarkup = {lines?: string[]; terms?: string[]};
/** Whether `accept` lets a blocking finding through: by line id, or by its term or text (case-insensitive). */
export function markupAccepter(accept?: AcceptMarkup | null) {
  const lines = new Set(accept?.lines ?? []),
    terms = new Set((accept?.terms ?? []).map(t => lower(t.trim())));
  return (f: MarkupFinding) =>
    f.level === 'block' && (lines.has(f.lineId) || terms.has(lower(f.term)) || terms.has(lower(f.text)));
}
/** Blocking findings on `lineIds` that `accept` does not let through (by line id, or by term or its text). */
export function blockingMarkup(findings: MarkupFinding[], lineIds: Iterable<string>, accept?: AcceptMarkup | null) {
  const ids = new Set(lineIds),
    accepts = markupAccepter(accept);
  return findings.filter(f => f.level === 'block' && ids.has(f.lineId) && !accepts(f));
}
