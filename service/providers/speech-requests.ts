/** N7 scratch prototype. Pure request construction; never sends requests or reads keys. */
import {z} from 'zod';
const language = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/);
const phrase = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{M}\p{N}'’ ]+$/u);
const replacements = z.record(phrase, z.string().min(1).max(128)).superRefine((map, ctx) => {
  const seen = new Set<string>();
  if (Object.keys(map).length > 200) ctx.addIssue({code: 'custom', message: 'At most 200 pronunciation rules.'});
  for (const key of Object.keys(map)) {
    const normalized = key.trim().toLocaleLowerCase('en-US').replace(/\s+/g, ' ');
    if (seen.has(normalized)) ctx.addIssue({code: 'custom', message: 'Pronunciation phrases must be distinct.'});
    seen.add(normalized);
  }
});
export const xaiSpeechInput = z
  .object({
    text: z
      .string()
      .min(1)
      .max(60000)
      .refine(v => !!v.trim(), 'Script cannot be blank.'),
    voiceId: z.string().trim().min(1).max(256),
    language: language.default('en'),
    speed: z.number().min(0.7).max(1.5).default(1),
    replace: replacements.optional(),
  })
  .strict();
/** Keep tags in supplied text. xAI has no arbitrary universal emotion parameter. */
export function xaiSpeechRequest(value: unknown) {
  const input = xaiSpeechInput.parse(value);
  return {
    url: 'https://api.x.ai/v1/tts',
    body: {
      text: input.text,
      voice_id: input.voiceId,
      language: input.language,
      speed: input.speed,
      output_format: {codec: 'wav', sample_rate: 48000},
      ...(input.replace ? {replace: input.replace} : {}),
    },
  };
}
const transcriptionInput = z
  .object({
    provider: z.enum(['openai', 'xai']),
    filename: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^/\\\r\n]+$/),
    prompt: z.string().max(4000).default(''),
    languages: z.array(language).max(20).default([]),
    keywords: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
  })
  .strict();
/** Conservative upload ceiling shared by the two adapters. Long inputs must be chunked. */
export const transcriptionBytes = 25 * 1024 * 1024;
export function transcriptionRequest(value: unknown, audio: Blob) {
  const input = transcriptionInput.parse(value);
  if (!audio.size || audio.size > transcriptionBytes)
    throw new Error('Transcription chunks must contain 1–25 MiB of audio.');
  const form = new FormData();
  if (input.provider === 'openai') {
    form.append('model', 'gpt-transcribe');
    if (input.prompt) form.append('prompt', input.prompt);
    for (const v of input.languages) form.append('languages[]', v);
    for (const v of input.keywords) form.append('keywords[]', v);
  } else {
    if (input.languages.length > 1) throw new Error('xAI accepts one language hint per file.');
    if (input.prompt) throw new Error('xAI file transcription uses keyterms, not an arbitrary prompt.');
    form.append('model', 'grok-voice-transcribe-2.0');
    if (input.languages[0]) form.append('language', input.languages[0]);
    for (const v of input.keywords) form.append('keyterm', v);
  }
  // xAI requires all configuration fields before the audio file.
  form.append('file', audio, input.filename);
  return {
    url: input.provider === 'openai' ? 'https://api.openai.com/v1/audio/transcriptions' : 'https://api.x.ai/v1/stt',
    body: form,
  };
}
const word = z
  .object({
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
    text: z.string(),
    speaker: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough()
  .refine(v => v.end >= v.start, 'Invalid word interval.');
export function transcriptionResult(provider: 'openai' | 'xai', value: unknown) {
  const parsed = z
    .object({
      text: z.string().max(2000000),
      duration: z.number().positive().max(7200).optional(),
      words: z.array(word).max(100000).optional(),
      languages: z.array(z.object({code: z.string()})).optional(),
    })
    .passthrough()
    .parse(value);
  // Do not fabricate words or alignments from a provider that only returns text.
  const words = provider === 'xai' ? (parsed.words ?? []) : [];
  if (parsed.duration && words.some(w => w.end > parsed.duration! + 0.1))
    throw new Error('Word timing exceeds the recording.');
  return {
    text: parsed.text,
    duration: parsed.duration ?? null,
    words,
    languages: parsed.languages ?? [],
    alignment: words.length ? 'provider-words' : 'none',
  };
}
