import {test, expect} from 'bun:test';
import {speechEstimate} from '../studio/provider-estimate';
import {quoteOpenAISpeech} from './providers/openai-speech';
import {quoteXaiSpeech} from './providers/xai-speech';
import {taskIntent} from './providers/journal';
import {memberSpeechInput} from './providers/jobs';
const source = {episode: '11111111-1111-4111-8111-111111111111', revision: 0, clips: ['1']};
test('offline speech estimates bound trusted service quotes and reject unsupported delivery before submission', () => {
  for (const text of ['A short line.', 'Quotes " and \\ escapes.', '漢'.repeat(1000), 'word\n'.repeat(1000)]) {
    const member = {name: 'Maya', voiceId: 'v'.repeat(80), personality: 'A warm host.', provider: 'openai' as const},
      direction = 'Thoughtful and calm.';
    const input = memberSpeechInput(text, member, direction);
    expect(speechEstimate(text, direction, member.personality, 'openai').micros).toBeGreaterThanOrEqual(
      quoteOpenAISpeech(
        taskIntent.parse({provider: 'openai', operation: 'synthesis', source, requestKey: 'estimate', input}),
      ),
    );
  }
  const text = 'A short line.',
    direction = '[whispering]',
    member = {name: 'Eli', voiceId: 'eve', personality: 'Curious', provider: 'xai' as const};
  expect(speechEstimate(text, direction, member.personality, 'xai').micros).toBe(
    quoteXaiSpeech(
      taskIntent.parse({
        provider: 'xai',
        operation: 'synthesis',
        source,
        requestKey: 'estimate',
        input: memberSpeechInput(text, member, direction),
      }),
    ),
  );
  expect(speechEstimate(text, 'Use a warmer voice.', '', 'xai').valid).toBe(false);
  expect(speechEstimate('x'.repeat(12001), '', '', 'openai').valid).toBe(false);
});
