import {test, expect} from 'bun:test';
import {
  pronunciationInstructions,
  pronunciationPlan,
  pronunciationReplacements,
  respellForSpeech,
} from '../studio/pronunciation-binding';
import {speechArguments} from '../studio/script';
import {memberSpeechInput} from './providers/jobs';
const rules = [
  {id: crypto.randomUUID(), revision: 1, term: 'Maya', locale: 'en-US', rendering: 'MY-ah', notation: 'respelling'},
];
test('pronunciation choices bind actual terms through supported provider controls without changing spoken script', () => {
  expect(pronunciationInstructions('The Mayan announced it.', rules)).toBe('');
  expect(pronunciationInstructions('Welcome, Maya.', rules)).toContain('MY-ah');
  const member = {name: 'Maya', voiceId: 'voice', personality: 'Warm', provider: 'openai' as const},
    openai = memberSpeechInput('Welcome, Maya.', member, 'Calm', rules);
  expect(openai.text).toBe('Welcome, Maya.');
  expect(openai.direction).toContain('MY-ah');
  expect(pronunciationReplacements('Welcome, Maya.', rules, {})).toEqual({Maya: 'MY-ah'});
  // Fish has no instructions field: the chosen respelling is spoken by substituting it into the sent text.
  expect(
    speechArguments(
      'Maya speaks.',
      {...member, provider: 'fish'},
      {properties: {text: {type: 'string'}, voice_id: {type: 'string'}}},
      rules,
    ),
  ).toEqual({text: 'MY-ah speaks.', voice_id: 'voice'});
  const fishWithInstructions = speechArguments(
    'Maya speaks.',
    {...member, provider: 'fish'},
    {properties: {text: {type: 'string'}, voice_id: {type: 'string'}, instructions: {type: 'string'}}},
    rules,
  );
  expect(fishWithInstructions.text).toBe('MY-ah speaks.');
  expect(fishWithInstructions.instructions).toBe('Warm');
  // IPA cannot be spoken as text; it still needs an instructions field.
  const ipa = [{...rules[0], notation: 'ipa', rendering: 'ˈmaɪ.ə'}];
  expect(() =>
    speechArguments(
      'Maya speaks.',
      {...member, provider: 'fish'},
      {properties: {text: {type: 'string'}, voice_id: {type: 'string'}}},
      ipa,
    ),
  ).toThrow('no instructions');
  expect(
    speechArguments(
      'Maya speaks.',
      {...member, provider: 'fish'},
      {properties: {text: {type: 'string'}, voice_id: {type: 'string'}, instructions: {type: 'string'}}},
      ipa,
    ).instructions,
  ).toContain('ˈmaɪ.ə');
  expect(() => pronunciationReplacements('Maya speaks.', rules, {Maya: 'other'})).toThrow('conflicts');
});

test('Fish respelling is whole-word, case-aware, longest-first and leaves directions and tags alone', () => {
  const rule = (term: string, rendering: string, notation = 'respelling') => ({
    id: crypto.randomUUID(),
    revision: 1,
    term,
    locale: 'en-US',
    rendering,
    notation,
  });
  const ajani = rule('Ajani', 'uh-JAH-nee'),
    jace = rule('Jace', 'jayss'),
    beleren = rule('Jace Beleren', 'jayss BELL-er-en'),
    lower = rule('Jolrael', 'jole-rail');
  const apply = (text: string, rules: ReturnType<typeof rule>[]) => respellForSpeech(text, rules).text;
  expect(apply('Ajani’s pride. AJANI! ajani.', [ajani])).toBe('Uh-JAH-nee’s pride. Uh-JAH-nee! uh-JAH-nee.');
  expect(apply('Ajanis and Ajani2 and Ajani-kin.', [ajani])).toBe('Ajanis and Ajani2 and Uh-JAH-nee-kin.');
  expect(apply('Jace Beleren met Jace.', [jace, beleren])).toBe('Jayss BELL-er-en met Jayss.');
  expect(apply('Jolrael waits; jolrael sleeps.', [lower])).toBe('Jole-rail waits; jole-rail sleeps.');
  expect(apply('[say Ajani softly] Ajani <emphasis>Ajani</emphasis>', [ajani])).toBe(
    '[say Ajani softly] Uh-JAH-nee <emphasis>Uh-JAH-nee</emphasis>',
  );
  expect(respellForSpeech('Nobody here.', [ajani])).toEqual({text: 'Nobody here.', applied: []});
  expect(respellForSpeech('Ajani.', [rule('Ajani', 'ɐˈdʒɑːni', 'ipa')]).text).toBe('Ajani.');
  expect(() => apply('Ajani.', [ajani, rule('ajani', 'AH-jah-nee')])).toThrow('Two chosen pronunciations');
  expect(
    pronunciationPlan(
      [
        {id: '1', text: 'Ajani roars.', provider: 'fish'},
        {id: '2', text: 'Jace and Ajani.', provider: 'fish'},
        {id: '3', text: 'Ajani again.', provider: 'openai'},
      ],
      [ajani, jace],
    ).map(p => [p.term, p.provider, p.method, p.lines]),
  ).toEqual([
    ['Ajani', 'fish', 'text', ['1', '2']],
    ['Jace', 'fish', 'text', ['2']],
    ['Ajani', 'openai', 'instructions', ['3']],
  ]);
});
