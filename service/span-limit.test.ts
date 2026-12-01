/**
 * R3a: Fish speaks each paired tag span in one piece and caps it at about 800 UTF-8 bytes (~95 s). An
 * over-long span in the text as sent (after the show renderWrapper and respellings) is a blocking issue at
 * prepare_episode and a refusal at request_line_retake, so it never stalls the generation queue. The
 * renderWrapper splits its own runs at sentence boundaries so it never creates one. Fish is a fixture.
 */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {FISH_TAG_SPAN_LIMIT, sentTextIssues, tagSpans, wrapForSpeech, type RenderWrapper} from '../studio/script';

const rule: RenderWrapper = {wrap: 'slow', exemptTerms: ['Gruul'], directionOutside: true};
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');
/** Sentence n: about 90 bytes, with a two-byte character so bytes and characters differ. */
const sentence = (n: number) =>
  `Sentence ${n} walks the long road past the café while Jace keeps a careful watch tonight.`;
const paragraph = (count: number) => Array.from({length: count}, (_, i) => sentence(i + 1)).join(' ');

test('tagSpans measures every paired span in UTF-8 bytes, tags included, nested ones too', () => {
  expect(tagSpans('[calm] <slow>Héllo.</slow> <soft>A <whisper>b</whisper>.</soft> <break/> </x>')).toEqual([
    {tag: 'slow', bytes: bytes('<slow>Héllo.</slow>'), text: '<slow>Héllo.</slow>'},
    {tag: 'soft', bytes: bytes('<soft>A <whisper>b</whisper>.</soft>'), text: '<soft>A <whisper>b</whisper>.</soft>'},
    {tag: 'whisper', bytes: bytes('<whisper>b</whisper>'), text: '<whisper>b</whisper>'},
  ]);
  const long = `<slow>${paragraph(10)}</slow>`;
  expect(bytes(long)).toBeGreaterThan(FISH_TAG_SPAN_LIMIT);
  const [issue] = sentTextIssues(long, 'Line 10 (Narrator)');
  expect(issue).toContain('Line 10 (Narrator)');
  expect(issue).toContain('<slow>…</slow>');
  expect(issue).toContain(`${bytes(long).toLocaleString('en-US')} UTF-8 bytes`);
  expect(issue).toContain('Split the span');
  expect(sentTextIssues(`<slow>${sentence(1)}</slow>`, 'Line 1')).toEqual([]);
  // Exactly 800 bytes is allowed; 801 is not.
  const exact = `<slow>${'a'.repeat(FISH_TAG_SPAN_LIMIT - 13)}</slow>`;
  expect(bytes(exact)).toBe(FISH_TAG_SPAN_LIMIT);
  expect(sentTextIssues(exact, 'Line 1')).toEqual([]);
  expect(sentTextIssues(exact.replace('a', 'é'), 'Line 1')).toHaveLength(1);
  // The per-call limit applies to the whole sent text, when the Fish account states one.
  expect(sentTextIssues(paragraph(3), 'Line 2', 200)[0]).toContain('allows 200 per call');
  expect(sentTextIssues(paragraph(3), 'Line 2')).toEqual([]);
});

test('the renderWrapper wraps a paragraph over the limit in sentence pieces, each within it', () => {
  // Short runs are wrapped exactly as before (sent text and its estimate unchanged).
  expect(wrapForSpeech('[calm] One. Two.', rule)).toBe('[calm] <slow>One. Two.</slow>');
  const text = `[calm] ${paragraph(20)} The Gruul broke the gate. ${paragraph(4)}`,
    sent = wrapForSpeech(text, rule),
    spans = tagSpans(sent);
  expect(spans.length).toBeGreaterThan(2);
  for (const span of spans) expect(span.bytes).toBeLessThanOrEqual(FISH_TAG_SPAN_LIMIT);
  // Nothing is lost or reordered: removing the tags gives the original text back.
  expect(sent.replace(/<\/?slow>/g, '')).toBe(text);
  // Pieces break only at sentence ends, the exempt sentence stays outside, the direction stays first.
  expect(sent.startsWith('[calm] <slow>Sentence 1 ')).toBe(true);
  expect(sent).toContain('</slow> The Gruul broke the gate. <slow>');
  for (const span of spans) expect(span.text).toMatch(/^<slow>Sentence \d+ [\s\S]*tonight\.<\/slow>$/);
  // Respellings count: the limit applies to the text as sent.
  const respelled = wrapForSpeech(paragraph(8), rule, [
    {id: 'j', revision: 1, term: 'Jace', locale: 'en', rendering: 'Jay-ss-ss-ss-ss-ss-ss', notation: 'respelling'},
  ] as any);
  expect(tagSpans(respelled).length).toBeGreaterThan(1);
  // One sentence alone over the limit cannot be split by sentence: prepare reports it.
  const huge = `${'word '.repeat(200)}end.`;
  expect(tagSpans(wrapForSpeech(huge, rule))[0].bytes).toBeGreaterThan(FISH_TAG_SPAN_LIMIT);
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-span-limit-')),
    calls: Record<string, any>[] = [];
  const fish = {
    tools: async () => [
      {
        name: 'text_to_speech',
        inputSchema: {
          type: 'object',
          required: ['text', 'voice_id'],
          properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
          additionalProperties: false,
        },
      },
    ],
    call: async (_name: string, args: Record<string, any>) => {
      calls.push(args);
      return {content: [], structuredContent: {audio_url: 'https://audio.test/take.wav'}};
    },
  };
  const app = createService({dir, token: 'span-owner', fish: fish as any, providerKeys: {}, recognizer: null});
  app.worker.processAudio = async (raw, staged) => {
    await Bun.write(staged, Bun.file(raw));
    return {duration: 1, peaks: [0, 1]} as any;
  };
  app.worker.download = async () => new Response('fixture audio');
  const call = async (name: string, args: Record<string, unknown>) =>
    (await app.registry.call(name, args, {owner: true, principal: null, requestId: 'span'})) as any;
  return {app, calls, call, close: () => (app.store.db.close(), rmSync(dir, {recursive: true, force: true}))};
}

test('prepare_episode blocks an over-long tag span in the sent text; the wrapper’s own runs never block', async () => {
  const t = setup();
  try {
    const showId = (
      await t.call('save_show', {
        name: 'MTG Lore',
        cast: [{name: 'Narrator', voiceId: 'v', personality: ''}],
        renderWrapper: {wrap: 'slow', exemptTerms: []},
      })
    ).structuredContent.id;
    // Line 2 has an explicit <whisper> pair over the limit; line 1 is a long paragraph the wrapper splits.
    const script = `Narrator: ${paragraph(20)}\nNarrator: [quiet] <whisper>${paragraph(10)}</whisper>`;
    const prepared = (await t.call('prepare_episode', {requestKey: 'p', showId, title: 'Jace 2', script}))
      .structuredContent;
    const spans = tagSpans(prepared.lines[0].sentText);
    expect(spans.length).toBeGreaterThan(2);
    expect(spans.every(s => s.bytes <= FISH_TAG_SPAN_LIMIT)).toBe(true);
    const whisper = tagSpans(prepared.lines[1].sentText).find(s => s.tag === 'whisper')!;
    expect(prepared.issues).toHaveLength(1);
    expect(prepared.issues[0]).toContain('Line 2 (Narrator)');
    expect(prepared.issues[0]).toContain('<whisper>…</whisper>');
    expect(prepared.issues[0]).toContain(`is ${whisper.bytes.toLocaleString('en-US')} UTF-8 bytes`);
    // Generation refuses before reserving or calling Fish: the queue never stalls on it.
    const refused = await t.call('generate_episode', {episodeId: prepared.id, revision: 1});
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.error).toContain('<whisper>…</whisper>');
    expect(t.app.production.episode(prepared.id).status).toBe('draft');
    expect(t.calls).toHaveLength(0);

    // The account's per-call text limit, when Fish states one, is checked too.
    t.app.production.perCallTextLimit = () => 1000;
    const plan = (
      await t.call('prepare_episode', {requestKey: 'q', showId, title: 'Limit', script: `Narrator: ${paragraph(20)}`})
    ).structuredContent;
    expect(plan.issues).toEqual([expect.stringContaining('your Fish plan allows 1,000 per call')]);
    t.app.production.perCallTextLimit = () => undefined;

    // request_line_retake checks the retake's sent text the same way, before queueing anything.
    const ok = (
      await t.call('prepare_episode', {requestKey: 'r', showId, title: 'Ok', script: 'Narrator: Keep watch.'})
    ).structuredContent;
    expect(ok.issues).toEqual([]);
    await t.call('generate_episode', {episodeId: ok.id, revision: 1});
    for (let i = 0; i < 5; i++) await t.app.worker.tick();
    expect(t.app.production.episode(ok.id).lines[0].status).toBe('succeeded');
    const before = t.calls.length;
    const retake = await t.call('request_line_retake', {
      episodeId: ok.id,
      lineId: '1',
      requestKey: 'long',
      text: `<whisper>${paragraph(10)}</whisper>`,
    });
    expect(retake.isError).toBe(true);
    expect(retake.structuredContent.code).toBe('text_too_long');
    expect(retake.structuredContent.error).toContain('Line 1 (Narrator)');
    expect(retake.structuredContent.error).toContain('No generation was queued');
    expect(t.calls.length).toBe(before);
    // The wrapper splits a long retake paragraph instead of refusing it.
    const split = await t.call('request_line_retake', {
      episodeId: ok.id,
      lineId: '1',
      requestKey: 'wrapped',
      text: paragraph(20),
    });
    expect(split.isError).toBeUndefined();
  } finally {
    t.close();
  }
}, 30000);
