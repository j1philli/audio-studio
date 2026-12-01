import {test, expect} from 'bun:test';
import {xaiSpeechRequest, transcriptionRequest, transcriptionResult, transcriptionBytes} from './speech-requests';
test('xAI speech sends documented controls and an editable container format', () => {
  const req = xaiSpeechRequest({text: 'Hello [pause] Maya.', voiceId: 'eve', speed: 0.8, replace: {Maya: '/ˈmaɪə/'}});
  expect(req.url).toBe('https://api.x.ai/v1/tts');
  expect(req.body).toEqual({
    text: 'Hello [pause] Maya.',
    voice_id: 'eve',
    language: 'en',
    speed: 0.8,
    output_format: {codec: 'wav', sample_rate: 48000},
    replace: {Maya: '/ˈmaɪə/'},
  });
  expect(() => xaiSpeechRequest({text: 'Hi', voiceId: 'eve', emotion: 'happy'})).toThrow();
  expect(() => xaiSpeechRequest({text: 'Hi', voiceId: 'eve', speed: 2})).toThrow();
});
test('pronunciation maps reject ambiguous provider phrases and symbols', () => {
  for (const replace of [
    {ACME: 'one', Acme: 'two'},
    {'a  b': 'one', 'a b': 'two'},
    {'C++': 'sea plus plus'},
    {'': 'empty'},
  ])
    expect(() => xaiSpeechRequest({text: 'Hi', voiceId: 'eve', replace})).toThrow();
});
test('transcription fields precede file and use provider-specific model and hints', () => {
  const audio = new Blob(['sample'], {type: 'audio/wav'});
  const a = transcriptionRequest(
    {
      provider: 'openai',
      filename: 'clip.wav',
      languages: ['en', 'fr'],
      keywords: ['Acme'],
      prompt: 'Interview about Acme',
    },
    audio,
  );
  expect([...a.body.keys()]).toEqual(['model', 'prompt', 'languages[]', 'languages[]', 'keywords[]', 'file']);
  expect(a.body.get('model')).toBe('gpt-transcribe');
  const x = transcriptionRequest({provider: 'xai', filename: 'clip.wav', languages: ['en'], keywords: ['Acme']}, audio);
  expect([...x.body.keys()]).toEqual(['model', 'language', 'keyterm', 'file']);
  expect(x.body.get('model')).toBe('grok-voice-transcribe-2.0');
  expect(() => transcriptionRequest({provider: 'xai', filename: 'clip.wav', languages: ['en', 'fr']}, audio)).toThrow();
  expect(() => transcriptionRequest({provider: 'xai', filename: 'clip.wav', prompt: 'unsupported'}, audio)).toThrow();
});
test('uploads reject invalid filenames and oversize or empty chunks before a request', () => {
  for (const audio of [new Blob(), new Blob([new Uint8Array(transcriptionBytes + 1)])])
    expect(() => transcriptionRequest({provider: 'openai', filename: 'clip.wav'}, audio)).toThrow();
  expect(() => transcriptionRequest({provider: 'openai', filename: '../clip.wav'}, new Blob(['x']))).toThrow();
});
test('transcripts never invent alignment and reject impossible provider intervals', () => {
  expect(transcriptionResult('openai', {text: 'Hello', languages: [{code: 'en'}]}).alignment).toBe('none');
  expect(
    transcriptionResult('xai', {text: 'Hello', duration: 1, words: [{text: 'Hello', start: 0, end: 0.8}]}).alignment,
  ).toBe('provider-words');
  expect(() =>
    transcriptionResult('xai', {text: 'Hello', duration: 1, words: [{text: 'Hello', start: 0, end: 2}]}),
  ).toThrow();
  expect(() => transcriptionResult('xai', {text: 'Hello', words: [{text: 'Hello', start: 1, end: 0}]})).toThrow();
});
