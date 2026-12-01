/**
 * Compares what a recognizer heard in one generated line with the line's text (W12, item 11).
 * Pure: no clock, filesystem or process. The expected side is the clean line text (delivery tags,
 * [directions] and <tags> are not spoken, so they are removed); the sent text, when given, adds its
 * tag words to the "read aloud" vocabulary. Words are aligned by edit distance; a heard word that is
 * spelled close to the written one (a respelled or misrecognized name) counts as a near match, which
 * is listed under `names` but not counted as an error.
 */

export type HeardWord = {word: string; start: number; end: number};
export type Heard = {text: string; words?: HeardWord[]};
export type LineFindingKind =
  | 'skipped'
  | 'missing'
  | 'repeated'
  | 'leaked_tag'
  | 'extra'
  | 'substituted'
  | 'name'
  /** A show pronunciation term heard as another word even with the glossary prompt (line-checks.ts). */
  | 'name_mismatch';
export type LineFinding = {
  kind: LineFindingKind;
  severity: 'info' | 'warn' | 'fail';
  /** The expected words concerned (skipped, missing, substituted, name). */
  expected: string;
  /** The heard words concerned (repeated, leaked_tag, extra, substituted, name). */
  heard: string;
  /** Seconds into the line's audio when the recognizer reports word times, else null. */
  at: number | null;
  /** Index of the first expected word concerned (alignment position). */
  word: number;
  /**
   * R4: a repeat or skip is a decoder artifact as often as a real one. Set when a second, differently decoded
   * pass was compared: true when it heard the same thing (the finding stays a fail), false when it did not
   * (downgraded to warn: listen before retaking).
   */
  confirmed?: boolean;
};
export type LineComparison = {
  verdict: 'ok' | 'warn' | 'fail';
  /** (substitutions + deletions + insertions) / expected words; near matches count as correct. */
  wer: number;
  expectedWords: number;
  heardWords: number;
  counts: {substituted: number; deleted: number; inserted: number; near: number};
  findings: LineFinding[];
  summary: string;
};

/** Tag words a TTS model may read aloud when a tag leaks (always checked, with the sent text's own tags). */
export const TAG_WORDS = [
  'slow',
  'slowly',
  'pause',
  'long',
  'break',
  'whisper',
  'whispering',
  'soft',
  'softly',
  'emphasis',
  'laugh',
  'laughs',
  'sigh',
  'sighs',
  'breath',
  'inhale',
  'exhale',
] as const;
const MARKUP = /<\/?[a-z][\w-]*(?:\s[^<>]*)?>|\[[^\]\n]*\]/gi;

/** Spoken words of a text: markup removed, lowercase, hyphenated parts joined, apostrophes kept. */
export function speechWords(text: string): string[] {
  return (
    text
      .replace(MARKUP, ' ')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[‘’ʼ]/g, "'")
      // Respellings such as Ell-drah-zi are one spoken word; dashes between words are not.
      .replace(/(\w)-(?=\w)/g, '$1')
      .match(/[a-z0-9]+(?:'[a-z0-9]+)*/g) ?? []
  );
}
/** Words that appear inside [directions] or <tags> of the text sent to the provider. */
export function tagVocabulary(sent: string): Set<string> {
  const words = new Set<string>(TAG_WORDS);
  for (const m of sent.matchAll(MARKUP)) for (const w of speechWords(m[0].replace(/[<>[\]/]/g, ' '))) words.add(w);
  return words;
}

function editDistance(a: string, b: string) {
  if (a === b) return 0;
  let prev = Array.from({length: b.length + 1}, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}
/** Character similarity in [0, 1]; near matches are ≥ 0.6 and at least four letters long. */
export function similarity(a: string, b: string) {
  const longest = Math.max(a.length, b.length);
  return longest ? 1 - editDistance(a, b) / longest : 1;
}
const near = (a: string, b: string) => a !== b && Math.min(a.length, b.length) >= 4 && similarity(a, b) >= 0.6;
/** Letters as a recognizer may write a spelled-out sound ("L. S. Norn" for "Elesh Norn"). */
const LETTER_NAMES: Record<string, string> = {
  b: 'bee',
  c: 'see',
  d: 'dee',
  e: 'ee',
  f: 'ef',
  g: 'jee',
  h: 'aych',
  j: 'jay',
  k: 'kay',
  l: 'el',
  m: 'em',
  n: 'en',
  o: 'oh',
  p: 'pee',
  q: 'kyu',
  r: 'ar',
  s: 'es',
  t: 'tee',
  u: 'you',
  v: 'vee',
  x: 'ex',
  z: 'zee',
};
/**
 * A rough English sound key (R4): consonant skeleton after common spelling rules (soft c/g, ph, ck, sh, th,
 * a final "nd" said as "n"), vowels dropped except a leading one, doubled letters collapsed. "jace and" and
 * "jason" both give "jsn"; "elesh" and "l s" give "als". Single letters other than "a" and "i" are read as
 * their names. Only used to recognize names and merged or split words, never to excuse ordinary words.
 */
export function soundKey(words: string): string {
  const spelled = words
    .split(' ')
    .map(w => LETTER_NAMES[w] ?? w)
    .join('')
    .replace(/[^a-z]/g, '');
  const key = spelled
    .replace(/^(?:kn|gn|pn|wr)/, m => m[1])
    .replace(/ph/g, 'f')
    .replace(/[cs]ch|sh|ch/g, 's')
    .replace(/th/g, 't')
    .replace(/ck|q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/z/g, 's')
    .replace(/d?g(?=[eiy])/g, 'j')
    .replace(/nd$/, 'n')
    .replace(/(?!^)h/g, '')
    .replace(/^[aeiouy]+/, 'a')
    .replace(/(?!^)[aeiouyw]/g, '')
    .replace(/(.)\1+/g, '$1');
  return key;
}
/** Two spellings that sound alike: equal sound keys of at least two sounds. */
export function soundsAlike(a: string, b: string) {
  const x = soundKey(a),
    y = soundKey(b);
  return x.length >= 2 && x === y;
}
/**
 * One word heard for two (or two for one) that sound alike, where both of the pair's words add a sound: "jason"
 * for "jace and", "l s" for "elesh", but never "accident" for "accident they".
 */
function soundsLikePair(one: string, pair: [string, string]) {
  const key = soundKey(pair.join(' '));
  return (
    key.length >= 3 &&
    key.length > soundKey(pair[0]).length &&
    key.length > soundKey(pair[1]).length &&
    soundsAlike(one, pair.join(' '))
  );
}
const numberWords: Record<string, string> = {
  zero: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
  eleven: '11',
  twelve: '12',
};
const same = (a: string, b: string) => a === b || numberWords[a] === b || numberWords[b] === a;

export type Op = {op: 'eq' | 'near' | 'sub' | 'del' | 'ins'; e: number; h: number; eSpan?: number; hSpan?: number};
const pairCost = (a: string, b: string) => (same(a, b) ? 0 : near(a, b) ? 0.4 : 1);
/**
 * Levenshtein alignment over words; a near match costs less than a substitution. A compound split
 * or joined by the recognizer ("planes walkers" for "planeswalkers", "guildpact" for "guild pact")
 * aligns as one (near) match.
 */
export function align(expected: string[], heard: string[]): Op[] {
  const n = expected.length,
    m = heard.length,
    cost = new Float64Array((n + 1) * (m + 1)),
    at = (i: number, j: number) => i * (m + 1) + j;
  // Joins need a closer spelling than single words, so "accident they" never stands for "accident".
  // R4: a join also stands when the two sides sound alike ("jace and" → "jason", "elesh" → "l s"), with at
  // least three sounds so short words never merge by accident.
  const joinCost = (one: string, pair: [string, string]) => {
    const joined = pair[0] + pair[1];
    return same(one, joined)
      ? 0
      : similarity(one, joined) >= 0.8 || soundsLikePair(one, pair)
        ? 0.4
        : Number.POSITIVE_INFINITY;
  };
  // Candidate moves into (i, j): [previous i, previous j, cost].
  const moves = (i: number, j: number): [number, number, number][] => {
    const list: [number, number, number][] = [];
    if (i > 0 && j > 0) list.push([i - 1, j - 1, pairCost(expected[i - 1], heard[j - 1])]);
    if (i > 0 && j > 1) list.push([i - 1, j - 2, joinCost(expected[i - 1], [heard[j - 2], heard[j - 1]])]);
    if (i > 1 && j > 0) list.push([i - 2, j - 1, joinCost(heard[j - 1], [expected[i - 2], expected[i - 1]])]);
    if (i > 0) list.push([i - 1, j, 1]);
    if (j > 0) list.push([i, j - 1, 1]);
    return list;
  };
  for (let i = 0; i <= n; i++)
    for (let j = 0; j <= m; j++) {
      if (!i && !j) continue;
      let best = Number.POSITIVE_INFINITY;
      for (const [pi, pj, c] of moves(i, j)) best = Math.min(best, cost[at(pi, pj)] + c);
      cost[at(i, j)] = best;
    }
  const ops: Op[] = [];
  let i = n,
    j = m;
  while (i > 0 || j > 0) {
    // Diagonal and joined matches first, then deletions before insertions on ties, so a repeat
    // reads as an insertion after the original.
    for (const [pi, pj, c] of moves(i, j)) {
      if (cost[at(i, j)] !== cost[at(pi, pj)] + c) continue;
      const di = i - pi,
        dj = j - pj;
      if (di && dj)
        ops.push({
          op: c === 0 ? 'eq' : c < 1 ? 'near' : 'sub',
          e: pi,
          h: pj,
          ...(di > 1 ? {eSpan: di} : {}),
          ...(dj > 1 ? {hSpan: dj} : {}),
        });
      else if (di) ops.push({op: 'del', e: pi, h: j});
      else ops.push({op: 'ins', e: i, h: pj});
      i = pi;
      j = pj;
      break;
    }
  }
  return ops.reverse();
}

/**
 * Compares a heard transcript with a line. `sent` is the text the provider received (respellings
 * and tags included); its tag words join TAG_WORDS as the leaked-tag vocabulary.
 */
export function compareLine(text: string, heard: Heard, sent = text): LineComparison {
  const expected = speechWords(text),
    words = heard.words?.length ? heard.words : null,
    said = words ? words.flatMap(w => speechWords(w.word).map(word => ({word, start: w.start}))) : null,
    hyp = said ? said.map(w => w.word) : speechWords(heard.text),
    tags = tagVocabulary(sent),
    // A tag word the script itself says ("a long road") is not a leak.
    spokenTags = new Set(expected.filter(w => tags.has(w))),
    ops = align(expected, hyp),
    findings: LineFinding[] = [],
    time = (h: number) =>
      said && said[Math.min(h, said.length - 1)] ? said[Math.min(h, said.length - 1)].start : null;
  const counts = {substituted: 0, deleted: 0, inserted: 0, near: 0};
  for (let k = 0; k < ops.length; ) {
    const o = ops[k];
    if (o.op === 'eq') {
      k++;
      continue;
    }
    if (o.op === 'near') {
      counts.near++;
      findings.push({
        kind: 'name',
        severity: 'info',
        expected: expected.slice(o.e, o.e + (o.eSpan ?? 1)).join(' '),
        heard: hyp.slice(o.h, o.h + (o.hSpan ?? 1)).join(' '),
        at: time(o.h),
        word: o.e,
      });
      k++;
      continue;
    }
    // A run of one kind of edit.
    let end = k;
    while (end < ops.length && ops[end].op === o.op) end++;
    const run = ops.slice(k, end);
    if (o.op === 'del') {
      counts.deleted += run.length;
      findings.push({
        kind: run.length >= 3 ? 'skipped' : 'missing',
        severity: run.length >= 3 ? 'fail' : 'warn',
        expected: run.map(r => expected[r.e]).join(' '),
        heard: '',
        at: time(o.h),
        word: o.e,
      });
    } else if (o.op === 'sub') {
      counts.substituted += run.length;
      const leaked = run.filter(r => tags.has(hyp[r.h]) && !spokenTags.has(hyp[r.h]));
      for (const r of leaked)
        findings.push({kind: 'leaked_tag', severity: 'fail', expected: '', heard: hyp[r.h], at: time(r.h), word: r.e});
      findings.push({
        kind: 'substituted',
        severity: run.length >= 3 ? 'warn' : 'info',
        expected: run.map(r => expected[r.e]).join(' '),
        heard: run.map(r => hyp[r.h]).join(' '),
        at: time(o.h),
        word: o.e,
      });
    } else {
      counts.inserted += run.length;
      // Tag words read aloud.
      const rest: number[] = [];
      for (const r of run) {
        const word = hyp[r.h],
          // A recognizer may mishear a tag read aloud ("cause" for "pause"): flagged for a listen.
          like = tags.has(word)
            ? word
            : [...tags].find(t => t.length >= 4 && near(t, word) && similarity(t, word) >= 0.75);
        if (like && !spokenTags.has(like))
          findings.push({
            kind: 'leaked_tag',
            severity: like === word ? 'fail' : 'warn',
            expected: '',
            heard: like === word ? word : `${word} (${like}?)`,
            at: time(r.h),
            word: r.e,
          });
        else rest.push(r.h);
      }
      if (rest.length) {
        const text = rest.map(h => hyp[h]).join(' '),
          span = rest.length,
          // The inserted words repeat the words heard just before (a stutter or a doubled phrase).
          before = hyp.slice(Math.max(0, rest[0] - span), rest[0]).join(' '),
          after = hyp.slice(rest.at(-1)! + 1, rest.at(-1)! + 1 + span).join(' '),
          // The aligner may place a doubled phrase anywhere inside it ("a pact made", or "pact made" after
          // joining "made a" to "made"), so look for two equal back-to-back windows of heard words that
          // overlap the insertion and are not doubled in the script.
          lo = rest[0],
          hi = rest.at(-1)!,
          script = ` ${expected.join(' ')} `;
        let double: string | undefined;
        for (let w = 1; w <= 6 && double === undefined; w++)
          for (let s = Math.max(w, lo - w + 1); s <= hi + w && s + w <= hyp.length; s++) {
            const a = hyp.slice(s - w, s).join(' ');
            if (a === hyp.slice(s, s + w).join(' ') && !script.includes(` ${a} ${a} `)) {
              double = a;
              break;
            }
          }
        if (text === before || text === after || double !== undefined)
          findings.push({
            kind: 'repeated',
            severity: 'fail',
            expected: '',
            heard: text === before || text === after ? text : double!,
            at: time(rest[0]),
            word: o.e,
          });
        else
          findings.push({
            kind: 'extra',
            severity: span >= 3 ? 'warn' : 'info',
            expected: '',
            heard: text,
            at: time(rest[0]),
            word: o.e,
          });
      }
    }
    k = end;
  }
  const errors = counts.substituted + counts.deleted + counts.inserted,
    wer = expected.length ? errors / expected.length : hyp.length ? 1 : 0;
  return {
    ...judge(findings, wer),
    wer: Math.round(wer * 1000) / 1000,
    expectedWords: expected.length,
    heardWords: hyp.length,
    counts,
    findings,
  };
}
/** The verdict and summary of a line's findings and word error rate. */
function judge(findings: LineFinding[], wer: number): {verdict: LineComparison['verdict']; summary: string} {
  const verdict: LineComparison['verdict'] =
    findings.some(f => f.severity === 'fail') || wer > 0.25
      ? 'fail'
      : findings.some(f => f.severity === 'warn') || wer > 0.1
        ? 'warn'
        : 'ok';
  const parts: string[] = [];
  const count = (kind: LineFindingKind) => findings.filter(f => f.kind === kind).length;
  if (count('leaked_tag')) parts.push(`tag read aloud: ${findings.find(f => f.kind === 'leaked_tag')!.heard}`);
  if (count('skipped')) parts.push(`skipped “${findings.find(f => f.kind === 'skipped')!.expected}”`);
  if (count('repeated')) parts.push(`repeated “${findings.find(f => f.kind === 'repeated')!.heard}”`);
  const unconfirmed = findings.filter(f => f.confirmed === false).map(f => f.kind);
  if (unconfirmed.length) parts.push(`${[...new Set(unconfirmed)].join(' and ')} heard by one pass only (listen)`);
  if (count('missing')) parts.push(`${count('missing')} missing word${count('missing') === 1 ? '' : 's'}`);
  if (count('extra')) parts.push('extra speech');
  if (count('name')) parts.push(`${count('name')} name${count('name') === 1 ? '' : 's'} to check by ear`);
  return {
    verdict,
    summary: `${verdict === 'ok' ? 'Matches the script' : verdict === 'warn' ? 'Minor differences' : 'Needs a listen'} · WER ${(wer * 100).toFixed(0)}%${parts.length ? ' · ' + parts.join('; ') : ''}`,
  };
}
/** Findings a second pass must confirm before they fail a line (R4: decoder repeats and dropouts). */
export const CONFIRMED_KINDS: readonly LineFindingKind[] = ['repeated', 'skipped'];
/** True when the comparison has a failing finding a second pass should confirm. */
export function needsConfirmation(comparison: LineComparison) {
  return comparison.findings.some(f => f.severity === 'fail' && CONFIRMED_KINDS.includes(f.kind));
}
/**
 * R4: confirms the verdict pass's repeats and skips with a second, differently decoded pass of the same take.
 * A failing repeat or skip that the second pass also reports (same kind, within three words) stays a fail
 * (`confirmed: true`); otherwise it is downgraded to warn (`confirmed: false`): one decoder heard it, so it
 * needs a listen, not a retake. The word error rate that decides the verdict is the lower of the two passes
 * (the reported `wer` stays the verdict pass's). Pure.
 */
export function confirmFindings(primary: LineComparison, second: LineComparison): LineComparison {
  const findings = primary.findings.map(f => {
    if (f.severity !== 'fail' || !CONFIRMED_KINDS.includes(f.kind)) return f;
    const confirmed = second.findings.some(
      g => g.kind === f.kind && g.severity === 'fail' && Math.abs(g.word - f.word) <= 3,
    );
    return {...f, severity: confirmed ? f.severity : ('warn' as const), confirmed};
  });
  return {...primary, findings, ...judge(findings, Math.min(primary.wer, second.wer))};
}

/** Where one show term (a pronunciation entry) was said in a line, as the recognizer timed it. */
export type TermOccurrence = {
  /** The show term as written in pronunciation memory. */
  term: string;
  /** The line's words for it (lowercase, markup removed). */
  expected: string;
  /** What the recognizer wrote there; '' when it heard nothing. */
  heard: string;
  /**
   * exact: spelled as written; near: a close spelling (≥ 0.6 character similarity); different: another
   * word; missing: nothing aligned to it. Spelling is evidence, not proof: a name spelled right can still
   * be stressed wrong, and a respelled name is often written differently. Listen to every clip.
   */
  match: 'exact' | 'near' | 'different' | 'missing';
  /** Index of its first word among the line's spoken words. */
  word: number;
  /** Seconds into the line's recording (word timestamps); for a missing term, the silence where it belongs. */
  start: number | null;
  end: number | null;
};
const MATCH_RANK = {exact: 0, near: 1, different: 2, missing: 3} as const;
const squash = (s: string) => s.replace(/[\s']/g, '').replace(/s$/, '');
/**
 * R4: when the recognizer merged or split words (the word counts differ), a spelling that sounds like the
 * written words ("l s" for "elesh", "jason" for "jace and") is near, not different. Single words stay judged
 * by spelling, so a different name that happens to sound similar ("eugene" for "ugin") still reads different.
 */
const spelled = (want: string, heard: string, split = false): TermOccurrence['match'] =>
  squash(heard) === squash(want)
    ? 'exact'
    : similarity(squash(heard), squash(want)) >= 0.6 || (split && soundsAlike(want, heard))
      ? 'near'
      : 'different';
/**
 * How a term's heard words compare with its written words. Word by word (the worst word decides) when the
 * counts agree, so a right first name cannot hide a wrong surname; else the whole term's spelling.
 */
function termMatch(want: string, heard: string): TermOccurrence['match'] {
  const a = want.split(' '),
    b = heard.split(' ');
  if (a.length < 2 || a.length !== b.length) return spelled(want, heard, a.length !== b.length);
  return a
    .map((w, k) => spelled(w, b[k]))
    .reduce<TermOccurrence['match']>((worst, m) => (MATCH_RANK[m] > MATCH_RANK[worst] ? m : worst), 'exact');
}
/** A heard word, or a word of a possessive/plural form ("ajani's", "ajanis") of `want`. */
const termWord = (word: string, want: string) => word === want || word === want + "'s" || word === want + 's';
/**
 * Finds every whole-word occurrence of `terms` in a line's text (longest term first, no overlaps) and
 * maps it through the word alignment to what the recognizer heard and when. Pure.
 *
 * R4: `aliases` maps a term to respellings a script may carry instead of it (a pronunciation entry's
 * alternatives, "Bell-er-in" for "Beleren"); such an occurrence counts as the term, and what was heard is
 * compared with both spellings. When the recognizer merged the term with a neighbouring word into one token
 * ("elishnorn" for "Elesh Norn"), the neighbour is compared with it.
 */
export function locateTerms(
  text: string,
  heard: Heard,
  terms: readonly string[],
  aliases?: ReadonlyMap<string, readonly string[]>,
): TermOccurrence[] {
  const expected = speechWords(text),
    words = heard.words?.length ? heard.words : null,
    said = words
      ? words.flatMap(w => speechWords(w.word).map(word => ({word, start: w.start, end: w.end})))
      : speechWords(heard.text).map(word => ({word, start: null as number | null, end: null as number | null})),
    hyp = said.map(w => w.word),
    wanted = [...new Set(terms)]
      .flatMap(term => [
        {term, words: speechWords(term), written: ''},
        ...(aliases?.get(term) ?? []).map(alias => ({
          term,
          words: speechWords(alias),
          written: speechWords(term).join(' '),
        })),
      ])
      .filter(t => t.words.length && t.words.join('').length >= 3)
      .sort((a, b) => b.words.length - a.words.length || b.term.length - a.term.length);
  if (!wanted.length || !expected.length) return [];
  // Expected word → heard word range, from the alignment (deletions stay unmapped).
  const mapped: ([number, number] | null)[] = expected.map(() => null);
  for (const o of align(expected, hyp))
    if (o.op !== 'del' && o.op !== 'ins')
      for (let e = o.e; e < o.e + (o.eSpan ?? 1); e++) mapped[e] = [o.h, o.h + (o.hSpan ?? 1) - 1];
  const taken = new Set<number>(),
    found: TermOccurrence[] = [];
  for (const t of wanted)
    for (let i = 0; i + t.words.length <= expected.length; i++) {
      const span = t.words.map((_, k) => i + k);
      if (span.some(e => taken.has(e))) continue;
      if (!t.words.every((w, k) => (k === t.words.length - 1 ? termWord(expected[i + k], w) : expected[i + k] === w)))
        continue;
      for (const e of span) taken.add(e);
      const ranges = span.map(e => mapped[e]).filter((r): r is [number, number] => r !== null),
        first = ranges.length ? Math.min(...ranges.map(r => r[0])) : -1,
        last = ranges.length ? Math.max(...ranges.map(r => r[1])) : -1,
        heardText = first >= 0 ? hyp.slice(first, last + 1).join(' ') : '',
        want = expected.slice(i, i + t.words.length).join(' '),
        // A neighbour merged into the same heard token is part of what that token spells.
        overlaps = (e: number) => {
          const r = mapped[e];
          return !!r && first >= 0 && r[0] <= last && r[1] >= first;
        },
        lo = i > 0 && overlaps(i - 1) ? i - 1 : i,
        hi =
          i + t.words.length < expected.length && overlaps(i + t.words.length)
            ? i + t.words.length
            : i + t.words.length - 1,
        whole = expected.slice(lo, hi + 1).join(' '),
        written = t.written && (lo < i || hi >= i + t.words.length) ? '' : t.written,
        match =
          first < 0
            ? ('missing' as const)
            : [termMatch(whole, heardText), ...(written ? [termMatch(written, heardText)] : [])].reduce((a, b) =>
                MATCH_RANK[b] < MATCH_RANK[a] ? b : a,
              );
      let start: number | null = null,
        end: number | null = null;
      if (first >= 0) {
        start = said[first].start;
        end = said[last].end;
      } else {
        // Nothing heard: the gap between the neighbouring heard words, so the clip still plays the spot.
        const before = mapped
            .slice(0, i)
            .filter((r): r is [number, number] => r !== null)
            .at(-1),
          after = mapped.slice(i + t.words.length).find((r): r is [number, number] => r !== null);
        start = before ? said[before[1]].end : (said[0]?.start ?? null);
        end = after ? said[after[0]].start : (said.at(-1)?.end ?? null);
      }
      found.push({
        term: t.term,
        expected: want,
        heard: heardText,
        match,
        word: i,
        start,
        end: start !== null && end !== null ? Math.max(start, end) : end,
      });
    }
  return found.sort((a, b) => a.word - b.word);
}
