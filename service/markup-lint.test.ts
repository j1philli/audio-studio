// Round 6 #1: the pre-render markup lint (studio/markup-lint.ts). Fixtures are the r6 brief's lines: lifts out
// of <slow> (L113, the five leading Vraska<slow> lines, the L35 list), hand respellings (OO-gin, UhJahnee) and
// names with no pick. Pure: no service, no Fish.
import {test, expect} from 'bun:test';
import {blockingMarkup, lintSpeechMarkup, type MarkupLintEntry} from '../studio/markup-lint';
import {wrapForSpeech, type RenderWrapper} from '../studio/script';

let n = 0;
const entry = (term: string, renderings: string[], chosen: string | null): MarkupLintEntry => {
  const alternatives = renderings.map(rendering => ({id: `alt-${++n}`, rendering, notation: 'respelling'}));
  return {
    id: `e-${term}`,
    revision: 1,
    term,
    locale: 'en-US',
    alternatives,
    chosen: chosen === null ? null : alternatives.find(a => a.rendering === chosen)!.id,
  };
};
const entries = [
  entry('Ugin', ['OO-gin', 'OOgin'], 'OOgin'),
  entry('Beleren', ['Bell-er-in', 'Bellerin'], 'Bellerin'),
  entry('Ajani', ['UhJahnee', 'AhJahnee'], 'AhJahnee'),
  entry('Vraska', ['VRAHS-kuh'], 'VRAHS-kuh'),
  entry('Ranna', ['RAH-nuh'], 'RAH-nuh'),
  entry('Jace', ['Jayss'], 'Jayss'),
  entry('Niv-Mizzet', ['niv MIZ-it'], null),
];
const ctx = {entries};
const lint = (texts: string[], c: Parameters<typeof lintSpeechMarkup>[1] = ctx) =>
  lintSpeechMarkup(
    texts.map((text, i) => ({id: String(i + 1), text})),
    c,
  );
const rules = (r: ReturnType<typeof lint>) => r.findings.map(f => f.rule);

test('L113: a possessive lifted out of <slow>, written as a hand respelling', () => {
  const text = "<slow>We stood outside Ranna </slow>Bell-er-in's<slow> house all night.</slow>";
  const r = lint([text]);
  expect(rules(r).sort()).toEqual(['hand_respelling', 'lift_midline']);
  const lift = r.findings.find(f => f.rule === 'lift_midline')!;
  expect(lift).toMatchObject({level: 'block', term: 'Bell-er-in', aggravators: ['possessive'], source: 'authored'});
  expect(text.slice(lift.start, lift.end)).toBe("</slow>Bell-er-in's<slow>");
  const hand = r.findings.find(f => f.rule === 'hand_respelling')!;
  expect(hand).toMatchObject({text: "Bell-er-in's", term: 'Beleren', fix: "Write “Beleren's”."});
  expect(text.slice(hand.start, hand.end)).toBe("Bell-er-in's");
  expect(r.suggestions).toEqual([
    {lineId: '1', suggestedText: "<slow>We stood outside Ranna Beleren's house all night.</slow>"},
  ]);
});

test('the five leading Vraska<slow> lines: move the open tag to the start', () => {
  const lines = [
    'Vraska<slow> had already left the guild hall.</slow>',
    '[grim] Vraska<slow> said nothing for a long while.</slow>',
    'Vraska<slow> knew what the bargain would cost.</slow>',
    "Vraska's<slow> answer came slowly and carefully.</slow>",
    'Vraska<slow> turned away from the window again.</slow>',
  ];
  const r = lint(lines);
  expect(r.findings.filter(f => f.rule === 'lift_leading')).toHaveLength(5);
  expect(r.findings.every(f => f.rule === 'lift_leading' && f.level === 'block')).toBe(true);
  expect(r.findings[1]).toMatchObject({start: 7, text: 'Vraska<slow>', term: 'Vraska'});
  expect(r.findings[3].aggravators).toEqual(['possessive']);
  expect(r.summary).toMatchObject({lines: 5, tagged: 5, withLifts: 5, leading: 5, liftTokens: 0});
  expect(r.suggestions.map(s => s.suggestedText)).toEqual([
    '<slow>Vraska had already left the guild hall.</slow>',
    '[grim] <slow>Vraska said nothing for a long while.</slow>',
    '<slow>Vraska knew what the bargain would cost.</slow>',
    "<slow>Vraska's answer came slowly and carefully.</slow>",
    '<slow>Vraska turned away from the window again.</slow>',
  ]);
});

test('an L35-style list of lifts is aggravated (list, punctuation) and rejoined whole', () => {
  const text = '<slow>In the end it was </slow>Ugin<slow>, </slow>Jace<slow> and </slow>Ajani<slow> who stayed.</slow>';
  const r = lint([text]);
  const lifts = r.findings.filter(f => f.rule === 'lift_midline');
  expect(lifts.map(l => l.term)).toEqual(['Ugin', 'Jace', 'Ajani']);
  for (const l of lifts) expect(l.aggravators).toContain('list');
  expect(lifts[0].aggravators).toContain('punctuation');
  expect(r.summary).toMatchObject({withLifts: 1, liftTokens: 3});
  expect(r.suggestions[0].suggestedText).toBe('<slow>In the end it was Ugin, Jace and Ajani who stayed.</slow>');
});

test('hand respellings: any rendering of a show entry, chosen or not, dash-exact and case-insensitive', () => {
  const r = lint(['We met OO-gin at dawn.', 'Then OOgin left.', 'And UhJahnee followed, then oo-gin again.']);
  const hand = r.findings.filter(f => f.rule === 'hand_respelling');
  expect(hand.map(f => [f.lineId, f.text, f.term])).toEqual([
    ['1', 'OO-gin', 'Ugin'],
    ['2', 'OOgin', 'Ugin'],
    ['3', 'UhJahnee', 'Ajani'],
    ['3', 'oo-gin', 'Ugin'],
  ]);
  expect(r.findings.every(f => f.rule === 'hand_respelling')).toBe(true);
  expect(r.summary.handRespellings).toBe(4);
  expect(r.suggestions.map(s => s.suggestedText)).toEqual([
    'We met Ugin at dawn.',
    'Then Ugin left.',
    'And Ajani followed, then ugin again.',
  ]);
  // Dash-exact: "OO gin" or "O-O-gin" is not a rendering.
  expect(rules(lint(['We met O-O-gin at dawn.']))).not.toContain('hand_respelling');
});

test('slow_partial: <slow> around a name mid-line', () => {
  const r = lint(['Jace said <slow>Beleren</slow> was the family name.']);
  expect(r.findings).toEqual([
    expect.objectContaining({rule: 'slow_partial', level: 'block', term: 'Beleren', text: '<slow>Beleren</slow>'}),
  ]);
  expect(r.suggestions[0].suggestedText).toBe('Jace said Beleren was the family name.');
});

test('name_unpicked: a new name, and a show term with no chosen pick', () => {
  const r = lint(['Then we found Teferi by the river.', 'Teferi smiled.', 'The Niv-Mizzet plan failed.']);
  const unpicked = r.findings.filter(f => f.rule === 'name_unpicked');
  expect(unpicked.map(f => [f.lineId, f.text])).toEqual([
    ['1', 'Teferi'],
    // Sentence-initial, but capitalized mid-sentence elsewhere in the script.
    ['2', 'Teferi'],
    ['3', 'Niv-Mizzet'],
  ]);
  expect(unpicked[0].fix).toContain('save_pronunciation_evidence');
  expect(unpicked[0].fix).toContain('select_show_pronunciation');
  expect(unpicked[0].fix).toContain('agents may do both');
  expect(unpicked[2].fix).toContain('select_show_pronunciation');
  expect(unpicked.every(f => f.level === 'block' && !f.fixable)).toBe(true);
  expect(r.summary.unpicked).toBe(2);
  // Multi-word show terms match first, so "Jace Beleren" as one entry covers both words.
  const multi = lint(['We met Jace Beleren today.'], {entries: [entry('Jace Beleren', ['JAYSS BELL-er-in'], null)]});
  expect(multi.findings).toEqual([expect.objectContaining({rule: 'name_unpicked', text: 'Jace Beleren'})]);
});

test('names: common capitalized words, I, words also written lowercase and sentence starts are not names', () => {
  const r = lint([
    'I think we met Mr Ugin on Monday, and I’m sure it was in March.',
    'Look at the Guild now. The guild was empty.',
    'Ok. Sure. Today we rest.',
  ]);
  expect(r.findings).toEqual([]);
});

test('dashed_unknown warns on an unknown respelling-like token; ordinary hyphenated words never match', () => {
  const r = lint(['It was a well-known, day-to-day thing for KAH-ree.']);
  expect(r.findings.find(f => f.rule === 'dashed_unknown')).toMatchObject({level: 'warn', text: 'KAH-ree'});
  expect(lint(['It was a well-known, day-to-day thing. A run-of-the-mill plan.']).findings).toEqual([]);
});

test('negatives: emphasis, adjacent different tags, whole-line <slow>, wrapForSpeech output', () => {
  expect(lint(['<emphasis>Now</emphasis> we go.']).findings).toEqual([]);
  expect(lint(['Right <emphasis>now</emphasis>']).findings).toEqual([]);
  expect(lint(['<slow>We waited a long time.</slow><soft>Then it was quiet.</soft>']).findings).toEqual([]);
  expect(lint(['<slow>Ugin waited by the gate for Jace.</slow>']).findings).toEqual([]);
  const wrapper: RenderWrapper = {wrap: 'slow', exemptTerms: ['Vraska'], directionOutside: true};
  const wrapped = wrapForSpeech(
    '[calm] Jace waited. Then Vraska spoke softly. He left. <soft>It was over.</soft>',
    wrapper,
  );
  expect(wrapped).toBe(
    '[calm] <slow>Jace waited.</slow> Then Vraska spoke softly. <slow>He left.</slow> <soft>It was over.</soft>',
  );
  expect(lint([wrapped], {entries, wrapper}).findings).toEqual([]);
});

test('a seam the render wrapper creates is caught in the text as sent, at authored offsets', () => {
  const wrapper: RenderWrapper = {wrap: 'slow', exemptTerms: ['Vraska'], directionOutside: true};
  const text = 'Hello there. Vraska said <slow>wait for me</slow>';
  const r = lint([text], {entries, wrapper});
  const sent = r.findings.find(f => f.source === 'sent')!;
  expect(sent).toMatchObject({rule: 'lift_midline', level: 'block', fixable: false, text: 'Vraska said'});
  expect(text.slice(sent.start, sent.end)).toBe('Vraska said');
  expect(r.findings.find(f => f.rule === 'slow_partial')).toBeDefined();
  // Removing the partial <slow> also clears the wrapper seam.
  expect(r.suggestions[0].suggestedText).toBe('Hello there. Vraska said wait for me');
  expect(lint([r.suggestions[0].suggestedText], {entries, wrapper}).findings).toEqual([]);
});

test('suggested fixes are idempotent and change no spoken word except respelling → term', () => {
  const lines = [
    "<slow>We stood outside Ranna </slow>Bell-er-in's<slow> house all night.</slow>",
    '[grim] Vraska<slow> said nothing for a long while.</slow>',
    '<slow>In the end it was </slow>Ugin<slow>, </slow>Jace<slow> and </slow>Ajani<slow> who stayed.</slow>',
    'Jace said <slow>Beleren</slow> was the family name, not OO-gin.',
  ];
  const first = lint(lines);
  expect(first.suggestions).toHaveLength(4);
  const fixed = lines.map((l, i) => first.suggestions.find(s => s.lineId === String(i + 1))?.suggestedText ?? l);
  const again = lint(fixed);
  expect(again.findings).toEqual([]);
  expect(again.suggestions).toEqual([]);
  const words = (s: string) =>
    s
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  expect(words(fixed[3])).toBe('Jace said Beleren was the family name, not Ugin.');
});

test('blockingMarkup: accepted lines and terms pass; warnings never block', () => {
  const r = lint(['We met Teferi.', 'Vraska<slow> left the hall in silence.</slow>', 'It was KAH-ree.']);
  expect(blockingMarkup(r.findings, ['1', '2', '3']).map(f => [f.lineId, f.rule])).toEqual([
    ['1', 'name_unpicked'],
    ['2', 'lift_leading'],
    // An unknown dashed token's capitalized word is also a name without a pick; the dashed_unknown warning
    // itself never blocks.
    ['3', 'name_unpicked'],
  ]);
  expect(r.findings.filter(f => f.rule === 'dashed_unknown')).toHaveLength(1);
  expect(blockingMarkup(r.findings, ['1', '2', '3'], {lines: ['2'], terms: ['teferi', 'KAH']})).toEqual([]);
  expect(blockingMarkup(r.findings, ['2'], {terms: ['Vraska']})).toEqual([]);
  expect(blockingMarkup(r.findings, ['1'], {lines: ['2']})).toHaveLength(1);
});

test('dash-joined words are split before the name check: each word is judged on its own', () => {
  const names = (texts: string[], c: Parameters<typeof lintSpeechMarkup>[1] = ctx) =>
    lint(texts, c)
      .findings.filter(f => f.rule === 'name_unpicked')
      .map(f => [f.lineId, f.text, f.term]);
  const text = 'We kept the Creeds—so the night went on.';
  const r = lint([text, 'We saw the Rig—the old one.', 'A word–word join.', 'We saw the Rig - the old one.']);
  expect(r.findings.map(f => [f.lineId, f.rule, f.text, f.term])).toEqual([
    ['1', 'name_unpicked', 'Creeds', 'Creeds'],
    ['2', 'name_unpicked', 'Rig', 'Rig'],
    ['4', 'name_unpicked', 'Rig', 'Rig'],
  ]);
  const creeds = r.findings[0];
  expect(text.slice(creeds.start, creeds.end)).toBe('Creeds');
  expect(r.summary.unpicked).toBe(2);
  // The word after the dash is not a sentence start; a lowercase occurrence elsewhere still exempts a word.
  expect(names(['It rained—Rig waited.', 'The rig was old.'])).toEqual([]);
  expect(names(['They argued—so Creeds left.'])).toEqual([['1', 'Creeds', 'Creeds']]);
  // A hyphen joins words too; a hyphenated name stays one name.
  expect(names(['We kept the Creeds-so the night went on.'])).toEqual([['1', 'Creeds', 'Creeds']]);
  expect(names(['Then Jean-Luc came.'])).toEqual([['1', 'Jean-Luc', 'Jean-Luc']]);
  // A show term next to a dash is matched by itself: picked, so nothing; no pick, so flagged.
  expect(names(['We waited for her—Vraska never came.'])).toEqual([]);
  expect(names(['The plan—Niv-Mizzet again.'])).toEqual([['1', 'Niv-Mizzet', 'Niv-Mizzet']]);
});

test('a real name next to an em dash is still flagged without a pick', () => {
  const r = lint(['We waited for her —Vraska never came.', 'We waited for her—Vraska never came.'], {entries: []});
  expect(r.findings.map(f => [f.lineId, f.rule, f.text])).toEqual([
    ['1', 'name_unpicked', 'Vraska'],
    ['2', 'name_unpicked', 'Vraska'],
  ]);
  expect(r.findings[1].start).toBe('We waited for her—'.length);
});

test('hand respellings and dashed_unknown keep whole hyphenated tokens; em/en dashes split them', () => {
  const r = lint(['We met OO-gin at dawn.', 'Then—OO-gin left.', "Outside Bell-er-in's house.", 'It was–KAH-ree.']);
  expect(r.findings.map(f => [f.lineId, f.rule, f.text])).toEqual([
    ['1', 'hand_respelling', 'OO-gin'],
    ['2', 'hand_respelling', 'OO-gin'],
    ['3', 'hand_respelling', "Bell-er-in's"],
    ['4', 'dashed_unknown', 'KAH-ree'],
    ['4', 'name_unpicked', 'KAH'],
  ]);
  expect(r.suggestions.map(s => s.suggestedText)).toEqual([
    'We met Ugin at dawn.',
    'Then—Ugin left.',
    "Outside Beleren's house.",
  ]);
  expect(lint(['It was a well-known thing—a day-to-day one–really.']).findings).toEqual([]);
});
