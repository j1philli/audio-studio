import {test, expect} from 'bun:test';
import {
  pronunciationResearchRequest,
  quotePronunciationResearch,
  pronunciationResearchResult,
  runPronunciationResearch,
} from './pronunciation-research';
const question = {term: 'Astra', locale: 'en-US', meaning: 'A show character'},
  result = (url = 'https://dictionary.example/astra') => ({
    id: 'response-1',
    status: 'completed',
    output: [
      {type: 'web_search_call', action: {sources: [{url: 'https://dictionary.example/astra'}]}},
      {
        type: 'message',
        content: [
          {
            type: 'output_text',
            text: JSON.stringify({
              summary: 'Compare the sourced variant with your intended character.',
              alternatives: [
                {
                  rendering: 'AS-truh',
                  notation: 'respelling',
                  note: 'Dictionary variant',
                  sources: [
                    {
                      url,
                      title: 'Dictionary',
                      summary: 'A retained summary, not an invented audio recording.',
                      kind: 'dictionary',
                    },
                  ],
                },
              ],
            }),
          },
        ],
      },
    ],
  });
test('research limits tools and output and accepts only actually returned source URLs', () => {
  const r = pronunciationResearchRequest(question);
  expect(r.body.max_tool_calls).toBe(2);
  expect(r.body.max_output_tokens).toBe(4096);
  expect(quotePronunciationResearch(question)).toBeGreaterThan(300000);
  expect(pronunciationResearchResult(question, result()).alternatives).toHaveLength(1);
  expect(() => pronunciationResearchResult(question, result('https://invented.example/source'))).toThrow(
    'did not return',
  );
});
test('complete but unusable research is terminal; lost responses remain uncertain without a second call', async () => {
  let requests = 0;
  const value = await runPronunciationResearch(
    question,
    'fixture-only',
    () => {},
    async () => {
      requests++;
      return Response.json(result('https://invented.example/source'));
    },
  );
  expect(value.kind).toBe('completed');
  if (value.kind === 'completed') expect(value.artifact.classification).toBe('invalid-evidence');
  const uncertain = await runPronunciationResearch(
    question,
    'fixture-only',
    () => {},
    async () => {
      requests++;
      throw new Error('Lost reply');
    },
  );
  expect(uncertain.kind).toBe('uncertain');
  expect(requests).toBe(2);
});
