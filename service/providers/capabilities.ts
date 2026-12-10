/** Public model controls. The execution validators remain authoritative. */
import {VOICE_RATE} from '../voice-format';
const string = (maxLength: number, minLength = 0) => ({type: 'string', minLength, maxLength});
const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const hints = {
  prompt: string(4000),
  languages: {type: 'array', maxItems: 20, items: {type: 'string', pattern: '^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$'}},
  keywords: {type: 'array', maxItems: 100, items: string(100, 1)},
};
const transcription = object({recording: {type: 'string', format: 'uuid'}, ...hints}, ['recording']);
export function capabilities(provider: 'openai' | 'xai') {
  const speech =
    provider === 'openai'
      ? object({text: string(12000, 1), voice: string(80, 1), direction: string(4000)}, ['text', 'voice'])
      : object(
          {
            text: string(60000, 1),
            voiceId: string(256, 1),
            language: {type: 'string', pattern: '^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$', default: 'en'},
            speed: {type: 'number', minimum: 0.7, maximum: 1.5, default: 1},
            replace: {
              type: 'object',
              maxProperties: 200,
              propertyNames: {type: 'string', minLength: 1, maxLength: 100, pattern: "^[\\p{L}\\p{M}\\p{N}'’ ]+$"},
              additionalProperties: string(128, 1),
            },
          },
          ['text', 'voiceId'],
        );
  const stt =
    provider === 'xai'
      ? object(
          {
            recording: {type: 'string', format: 'uuid'},
            languages: {...hints.languages, maxItems: 1},
            keywords: hints.keywords,
          },
          ['recording'],
        )
      : transcription;
  return {
    provider,
    billingUnit: 'microUSD',
    pricingBasis: 'Conservative server reservations, 2026-11-17; agent-supplied prices are never accepted.',
    operations: [
      {
        operation: 'synthesis',
        model: provider === 'openai' ? 'gpt-realtime-2.1-mini' : 'xAI TTS',
        transport: provider === 'openai' ? 'Realtime WebSocket' : 'HTTP',
        inputSchema: speech,
        output: `Validated mono ${VOICE_RATE / 1000} kHz PCM WAV; native edits mix at 44.1 kHz stereo.`,
      },
      {
        operation: 'transcription',
        model: provider === 'openai' ? 'gpt-transcribe' : 'grok-voice-transcribe-2.0',
        inputSchema: stt,
        uploadBytes: 25 * 1024 * 1024,
        source: 'A completed server recording already present in the shared episode context.',
        alignment:
          provider === 'openai' ? 'Text only; no fabricated word timing.' : 'Provider word intervals when returned.',
      },
      ...(provider === 'openai'
        ? [
            {
              operation: 'research',
              model: 'gpt-6.2-sol',
              inputSchema: object({term: string(160, 1), locale: string(50, 2), meaning: string(1000)}, [
                'term',
                'locale',
              ]),
              output:
                'At most two web-search calls; cited pronunciation alternatives with source links, never an automatic selection or a verified speaker verdict.',
            },
            {
              operation: 'assistant',
              model: 'gpt-6.2-sol',
              inputSchema: object({prompt: string(8000, 1)}, ['prompt']),
              output: 'A pending gain/timing/removal proposal or a clarifying question; never an applied state.',
            },
          ]
        : []),
    ],
    notes:
      provider === 'openai'
        ? [
            'Use a voice supported by the selected Realtime model.',
            'Personality and delivery direction use model instructions.',
          ]
        : [
            'Freeform instruction/emotion fields are not xAI TTS parameters. Use supported inline tags, language, speed and pronunciation rules.',
            'Pronunciation phrases must be unique after case/whitespace normalization.',
          ],
  };
}
