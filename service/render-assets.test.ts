/**
 * Round 3 item 9: render assets (stems, labels, captions, clips and video) from one fixture project of
 * ffmpeg tones. Fish is a stub that fails the test if called; artwork downloads are injected.
 */
import {test, expect, beforeAll, afterAll} from 'bun:test';
import {mkdtempSync, rmSync, readFileSync, writeFileSync, unlinkSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {runMedia} from './media';
import {assets as envAssets} from './env';
import {openDocument, type Project} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {CAPTION_RULES, captionCues, captionText, srt, vtt, wrapCaption} from './render-assets';

const RATE = 44100;
/** Asset renders encode audio and video with ffmpeg; under the full suite they need more than 5 s. */
const SLOW = 60_000;
let fishCalls = 0;
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {type: 'object', required: ['text'], properties: {text: {type: 'string'}}},
    },
  ],
  call: async () => {
    fishCalls++;
    throw new Error('Rendering must never call Fish.');
  },
  begin: async () => {
    fishCalls++;
    throw new Error('offline');
  },
  finish: async () => {
    throw new Error('offline');
  },
};
const offline = async () => {
  throw new Error('Network is disabled in this test.');
};
const dir = mkdtempSync(join(tmpdir(), 'studio-render-assets-')),
  fixtures = mkdtempSync(join(tmpdir(), 'studio-render-assets-fixtures-'));
let artworkFetches: string[] = [];
let artworkPng = new Uint8Array(new ArrayBuffer(0));
const app = createService({
  dir,
  token: 'assets-owner',
  origin: 'http://127.0.0.1:4319',
  fish: fish as never,
  providerKeys: {},
  providerTransport: offline,
  musicTransport: offline,
  musicDownload: offline,
  voiceUpload: offline,
  artworkDownload: async url => {
    artworkFetches.push(url);
    return new Response(artworkPng.slice().buffer);
  },
});
app.worker.tick = async () => {};
app.provider.worker.tick = async () => {};
type ArtifactView = {
  name: string;
  kind: string;
  mimeType: string;
  bytes: number;
  downloadUrl: string;
  fileURL: string;
  [key: string]: unknown;
};
// biome-ignore lint/suspicious/noExplicitAny: views are compared field by field with toMatchObject.
type RenderView = {renderId: string; artifacts: ArtifactView[]; [key: string]: any};
type Probe = {
  // biome-ignore lint/suspicious/noExplicitAny: ffprobe stream fields vary by codec.
  streams: {codec_type: string; [key: string]: any}[];
  format: {duration: string; tags: Record<string, string>};
  chapters: {tags: {title: string}}[];
};
const owner = {owner: true, principal: null, requestId: 'assets-test'};
type Context = {owner: boolean; principal: unknown; requestId: string};
const call = async (name: string, args: Record<string, unknown>, context: Context = owner) =>
  // biome-ignore lint/suspicious/noExplicitAny: tool results are read loosely, as in renders.test.ts.
  (await app.registry.call(name, args, context as never)) as any;
const get = (url: string, headers: Record<string, string> = {}) => app.fetch(new Request(url, {headers}));

async function tone(name: string, expr: string, seconds: number) {
  const path = join(fixtures, `${name}.wav`);
  await runMedia([
    'ffmpeg',
    '-v',
    'error',
    '-nostdin',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `aevalsrc=exprs=${expr}:c=mono:s=${RATE}:d=${seconds}`,
    '-af',
    'pan=stereo|c0=c0|c1=c0',
    '-c:a',
    'pcm_s16le',
    '-fflags',
    '+bitexact',
    path,
  ]);
  const {duration} = JSON.parse(await runMedia(['python3', envAssets.audioMetadata, path]));
  return {path, duration: duration as number};
}
function wav(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes),
    view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let at = 12,
    rate = 0,
    channels = 0,
    bits = 0;
  while (at < buffer.length) {
    const id = buffer.toString('latin1', at, at + 4),
      size = view.getUint32(at + 4, true);
    if (id === 'fmt ') {
      channels = view.getUint16(at + 10, true);
      rate = view.getUint32(at + 12, true);
      bits = view.getUint16(at + 22, true);
    }
    if (id === 'data') {
      const raw = buffer.buffer.slice(buffer.byteOffset + at + 8, buffer.byteOffset + at + 8 + size),
        samples = bits === 16 ? Float32Array.from(new Int16Array(raw), v => v / 32768) : new Float32Array(raw);
      return {rate, channels, bits, samples, frames: samples.length / channels};
    }
    at += 8 + size + (size % 2);
  }
  throw new Error('No data chunk.');
}
async function probe(path: string): Promise<Probe> {
  return JSON.parse(
    await runMedia(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', path]),
  );
}
async function finished(renderId: string): Promise<RenderView> {
  await app.renders.drain();
  const result = await call('get_render', {renderId});
  expect(result.isError).toBeUndefined();
  expect(result.structuredContent.error).toBeNull();
  expect(result.structuredContent.status).toBe('succeeded');
  return result.structuredContent;
}
async function render(args: Record<string, unknown>): Promise<RenderView> {
  const started = await call('render_episode_mix', {episodeId: f.ep.id, ...args});
  expect(started.isError).toBeUndefined();
  return finished(started.structuredContent.renderId);
}
const names = (view: RenderView) => view.artifacts.map(a => a.name);
const artifact = (view: RenderView, name: string) => {
  const found = view.artifacts.find(a => a.name === name);
  if (!found) throw new Error(`No artifact ${name} in ${names(view).join(', ')}`);
  return found;
};
async function fetchArtifact(view: RenderView, name: string) {
  const a = artifact(view, name),
    response = await get(a.downloadUrl);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe(a.mimeType);
  const bytes = new Uint8Array(await response.arrayBuffer());
  expect(bytes.length).toBe(a.bytes);
  return bytes;
}
async function save(view: RenderView, name: string) {
  const path = join(fixtures, `${view.renderId}-${name}`);
  writeFileSync(path, await fetchArtifact(view, name));
  return path;
}

const LONG =
  '<slow>Welcome to Signal and Sound.</slow> [warmly] Today we turn one long line into readable captions, with stems, labels and clips for every platform we publish on.';
const VOICE_JOB = crypto.randomUUID();
type Fixture = Awaited<ReturnType<typeof setup>>;
let f: Fixture;
async function setup() {
  const show = app.production.saveShow({
      name: 'Signal & Sound',
      cast: [
        {name: 'Maya', voiceId: 'maya', personality: ''},
        {name: 'Eli', voiceId: 'eli', personality: ''},
      ],
    }),
    other = app.production.saveShow({name: 'Other', cast: [{name: 'Maya', voiceId: 'maya', personality: ''}]});
  const ep = app.production.prepare({
    requestKey: 'assets-a',
    showId: show.id,
    title: 'Pilot',
    script: 'Maya: Hello.\nEli: Thanks.',
  });
  const voice = await tone('voice', '0.2*sin(2*PI*440*t)', 6.5),
    reply = await tone('reply', '0.2*sin(2*PI*660*t)', 2),
    bed = await tone('bed', '0.3*sin(2*PI*220*t)', 12),
    sting = await tone('sting', '0.25', 1),
    srcs = [`app:/data/${VOICE_JOB}.wav`, ...[1, 2, 3].map(() => `app:/data/${crypto.randomUUID()}.wav`)],
    sources = [voice, reply, bed, sting].map((s, i) => ({...s, src: srcs[i]}));
  const media = [];
  for (const s of sources) {
    const file = await app.sync.audio.registerFile(s.path, s.duration);
    media.push({src: s.src, hash: file.hash, bytes: file.bytes, duration: file.duration});
  }
  const project: Project = {
    showId: show.id,
    title: 'Signal & Sound',
    episode: 'Pilot',
    provenance: 'Voices by Fish Audio',
    duration: 12,
    src: `episode:${ep.id}`,
    revision: 0,
    bins: [],
    muted: [],
    assets: sources.map((s, i) => ({id: `a${i}`, src: s.src, duration: s.duration, bins: []})),
    segments: [
      {
        id: '1',
        speaker: 'Maya',
        text: LONG,
        start: 1,
        end: 7,
        gain: 1,
        assetId: 'a0',
        sourceStart: 0.5,
        sourceEnd: 6.5,
      },
      {
        id: '2',
        speaker: 'Eli',
        text: 'Thanks, Maya.',
        start: 8,
        end: 10,
        gain: 1,
        assetId: 'a1',
        sourceStart: 0,
        sourceEnd: 2,
      },
      {
        id: '3',
        speaker: 'Music',
        text: 'Bed',
        start: 0,
        end: 11.5,
        gain: 0.8,
        assetId: 'a2',
        sourceStart: 0,
        sourceEnd: 11.5,
        role: 'music',
        mix: {
          fadeIn: 0.5,
          fadeOut: 0.3,
          duck: {floor: 0.25, attack: 0.3, release: 0.5},
          automation: [{at: 10, gainDb: 3, ramp: 0.5}],
        },
      },
      {
        id: '4',
        speaker: 'Sting',
        text: 'Sting',
        start: 10.5,
        end: 11.5,
        gain: 1,
        assetId: 'a3',
        sourceStart: 0,
        sourceEnd: 1,
        role: 'sound',
        mix: {fadeIn: 0.2, fadeOut: 0},
      },
    ],
    markers: [
      {id: 'chapter-1', kind: 'chapter', at: 0, label: 'Intro'},
      {id: 'gap-2', kind: 'gap', at: 7, label: '', gap: 1},
      {id: 'ad-3', kind: 'ad_break', at: 7.5, label: 'Mid-roll'},
      {id: 'chapter-4', kind: 'chapter', at: 8, label: 'Reply'},
    ],
  };
  const review = emptyReview();
  review.markers.push({id: 'n1', entityId: crypto.randomUUID(), at: 2, end: 3, kind: 'fix', comment: 'Too fast\there'});
  const suggestion = app.reviewNotes.add(
    {episodeId: ep.id, at: 3.5, kind: 'fix', comment: 'Shorten?', requestReview: true},
    {owner: false, principal: {id: 'bot', label: 'Pod Bot'}},
  );
  review.markers.push({id: 'n2', entityId: suggestion.id, at: 3.5, end: 3.5, kind: 'fix', comment: 'Shorten?'});
  const published = app.sync.publish(
    {
      episode: ep.id,
      device: crypto.randomUUID(),
      requestKey: 'assets-fixture',
      base: null,
      snapshot: {format: 1, document: packDocument(openDocument(project)), review, media},
    },
    true,
  );
  expect(published.published).toBe(true);
  const after = app.reviewNotes.add(
    {episodeId: ep.id, at: 6, kind: 'fix', comment: 'Later note'},
    {owner: false, principal: {id: 'bot', label: 'Pod Bot'}},
  );
  app.reviewNotes.promote(
    {episodeId: ep.id, noteIds: [after.id], dryRun: false},
    {kind: 'agent', id: 'bot', label: 'Pod Bot'},
  );
  app.production.feedback(ep.id, {
    clientId: 'phone',
    revision: 0,
    notes: [{id: '8', entityId: after.id, at: 6, end: 6, kind: 'fix', comment: 'Updated note', version: 2}],
  });
  app.reviewNotes.add({episodeId: ep.id, at: 9, kind: 'note', comment: 'Nice reply'}, {owner: true});
  // The local line check's recognizer heard Maya's take (seconds into the take): one word missed,
  // one misspelled. Captions take their times from these words.
  const words = captionText(LONG)
    .toLowerCase()
    .replace(/[^a-z ]/g, '')
    .split(' ');
  const heard = words
    .map((word, i) => ({word: word === 'captions' ? 'capshuns' : word, start: 0.6 + i * 0.2, end: 0.78 + i * 0.2}))
    .filter(w => w.word !== 'long');
  const now = Date.now();
  app.store.db
    .query('INSERT INTO line_checks VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(ep.id, 'line-1', VOICE_JOB, 'checked', 'request', 'fixture', JSON.stringify({timed: heard}), null, now, now);
  const pixel = join(fixtures, 'art.png');
  await runMedia([
    'ffmpeg',
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=640x640:d=1',
    '-frames:v',
    '1',
    pixel,
  ]);
  artworkPng = new Uint8Array(new Uint8Array(readFileSync(pixel)));
  return {ep, show, other, project, heard, version: published.version};
}
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  await app.renders.stop();
  await app.closeMcp();
  app.store.db.close();
  rmSync(dir, {recursive: true, force: true});
  rmSync(fixtures, {recursive: true, force: true});
});

test(
  'stems are the lanes of the mix: aligned, ducked as heard, and summing to the mix',
  async () => {
    const used = app.store.used(),
      plain = await render({format: 'wav'}),
      view = await render({format: 'wav', stems: true});
    expect(view.renderId).not.toBe(plain.renderId);
    expect(view.assets.stems).toEqual({by: 'role', lanes: ['voice', 'music', 'effects']});
    expect(view.artifacts.map(a => [a.name, a.kind])).toEqual([
      ['mix.wav', 'mix'],
      ['stem-voice.wav', 'stem'],
      ['stem-music.wav', 'stem'],
      ['stem-effects.wav', 'stem'],
    ]);
    expect(view.bytes).toBe(view.artifacts.reduce((sum, a) => sum + a.bytes, 0));
    const mix = wav(await fetchArtifact(view, 'mix.wav')),
      stems = await Promise.all(
        ['voice', 'music', 'effects'].map(async l => wav(await fetchArtifact(view, `stem-${l}.wav`))),
      );
    // The mix of a stems render is bit-identical to the plain render.
    expect(wav(await fetchArtifact(plain, 'mix.wav')).samples).toEqual(mix.samples);
    for (const s of stems) {
      expect(s.rate).toBe(RATE);
      expect(s.channels).toBe(2);
      expect(s.frames).toBe(12 * RATE);
    }
    let worst = 0;
    for (let i = 0; i < mix.samples.length; i++)
      worst = Math.max(
        worst,
        Math.abs(stems[0].samples[i] + stems[1].samples[i] + stems[2].samples[i] - mix.samples[i]),
      );
    expect(worst * 32768).toBeLessThanOrEqual(2);
    const peak = (s: {samples: Float32Array}, from: number, to: number) => {
      let p = 0;
      for (let i = Math.round(from * RATE) * 2; i < Math.round(to * RATE) * 2; i++)
        p = Math.max(p, Math.abs(s.samples[i]));
      return p;
    };
    const [voiceStem, music, effects] = stems;
    // Aligned to 0: the voice lane is silent before 1 s and carries only Maya and Eli.
    expect(peak(voiceStem, 0, 0.99)).toBe(0);
    expect(peak(voiceStem, 2, 3)).toBeCloseTo(0.2, 2);
    expect(peak(voiceStem, 8.2, 9.8)).toBeCloseTo(0.2, 2);
    // The music lane is the bed as heard: full before speech, ducked to the floor under it, +3 dB late.
    expect(peak(music, 0.55, 0.65)).toBeCloseTo(0.24, 2);
    expect(peak(music, 3, 4)).toBeCloseTo(0.06, 2);
    expect(peak(music, 10.6, 11.1)).toBeCloseTo(0.24 * 10 ** (3 / 20), 2);
    expect(peak(effects, 0, 10.49)).toBe(0);
    expect(peak(effects, 11.2, 11.4)).toBeCloseTo(0.25, 3);
    expect(view.loudness).toBeNull();
    // One voice lane per speaker on request.
    const bySpeaker = await render({format: 'wav', stems: {by: 'speaker'}});
    expect(bySpeaker.assets.stems.lanes).toEqual(['voice-eli', 'voice-maya', 'music', 'effects']);
    const maya = wav(await fetchArtifact(bySpeaker, 'stem-voice-maya.wav'));
    expect(peak(maya, 8.2, 9.8)).toBe(0);
    // At 48 kHz the lanes are resampled like the mix.
    const hd = await render({format: 'wav', sampleRate: 48000, stems: true}),
      hdMusic = wav(await fetchArtifact(hd, 'stem-music.wav'));
    expect([hdMusic.rate, hdMusic.frames]).toEqual([48000, 12 * 48000]);
    expect(fishCalls).toBe(0);
    expect(app.store.used()).toBe(used);
  },
  SLOW,
);

test(
  'labels are a valid Audacity track and markers.json carries every timeline fact',
  async () => {
    const view = await render({format: 'mp3', labels: {reviewNotes: true}}),
      text = new TextDecoder().decode(await fetchArtifact(view, 'labels.txt')),
      rows = text.trimEnd().split('\n');
    for (const row of rows) {
      expect(row).toMatch(/^\d+\.\d{6}\t\d+\.\d{6}\t[^\t\n]+$/);
      const [start, end] = row.split('\t').map(Number);
      expect(end).toBeGreaterThanOrEqual(start);
    }
    const starts = rows.map(r => Number(r.split('\t')[0]));
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(rows).toEqual([
      '0.000000\t8.000000\tChapter: Intro',
      '1.000000\t7.000000\tMaya: Welcome to Signal and Sound. Today…',
      '2.000000\t3.000000\tNote (fix): Too fast here',
      '3.500000\t3.500000\tNote (fix): Shorten?',
      '6.000000\t6.000000\tNote (fix): Updated note',
      '7.000000\t8.000000\tGap 1 s',
      '7.500000\t7.500000\tAd break: Mid-roll',
      '8.000000\t10.000000\tEli: Thanks, Maya.',
      '8.000000\t12.000000\tChapter: Reply',
      '9.000000\t9.000000\tNote (note): Nice reply',
    ]);
    const markers = JSON.parse(new TextDecoder().decode(await fetchArtifact(view, 'markers.json')));
    expect(markers).toMatchObject({
      version: 1,
      episodeId: f.ep.id,
      duration: 12,
      adBreaks: [{at: 7.5, label: 'Mid-roll'}],
      gaps: [{at: 7, end: 8, seconds: 1, label: ''}],
      youtubeChapters: '0:00 Intro\n0:08 Reply',
    });
    expect(markers.lines[0].text).toBe(captionText(LONG));
    expect(markers.notes.map((n: {from: string}) => n.from)).toEqual(['Owner', 'Pod Bot', 'Pod Bot', 'Owner']);
    // Without reviewNotes, notes stay out (and the request is a separate render).
    const plain = await render({format: 'mp3', labels: true});
    expect(plain.renderId).not.toBe(view.renderId);
    expect(new TextDecoder().decode(await fetchArtifact(plain, 'labels.txt'))).not.toContain('Note');
  },
  SLOW,
);

test(
  'captions are valid SRT and WebVTT: clean text, readable cues, recognizer word timing',
  async () => {
    const view = await render({format: 'mp3', captions: true});
    expect(view.assets.captionTiming).toEqual({whisper: 1, proportional: 1});
    const srtText = new TextDecoder().decode(await fetchArtifact(view, 'captions.srt')),
      vttText = new TextDecoder().decode(await fetchArtifact(view, 'captions.vtt'));
    const time = (t: string) => {
      const [h, m, s] = t.replace(',', '.').split(':');
      return Number(h) * 3600 + Number(m) * 60 + Number(s);
    };
    const blocks = srtText.trim().split(/\n\n/);
    const cues = blocks.map((block, i) => {
      const [index, timing, ...lines] = block.split('\n');
      expect(index).toBe(String(i + 1));
      expect(timing).toMatch(/^\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}$/);
      const [start, end] = timing.split(' --> ').map(time);
      return {start, end, lines};
    });
    expect(cues.length).toBeGreaterThanOrEqual(4);
    let previous = 0;
    for (const cue of cues) {
      expect(cue.start).toBeGreaterThanOrEqual(previous);
      expect(cue.end).toBeGreaterThan(cue.start);
      expect(cue.end - cue.start).toBeLessThanOrEqual(CAPTION_RULES.seconds);
      expect(cue.lines.length).toBeGreaterThanOrEqual(1);
      expect(cue.lines.length).toBeLessThanOrEqual(2);
      for (const line of cue.lines) {
        expect(line.length).toBeLessThanOrEqual(42);
        expect(line).not.toMatch(/[<>[\]]|slow|warmly/);
      }
      previous = cue.end;
    }
    // The text reads back as the clean script, in order.
    expect(cues.map(c => c.lines.join(' ')).join(' ')).toBe(`${captionText(LONG)} Thanks, Maya.`);
    // Recognizer timing: the take's first word at 0.6 s, played from 0.5 s at 1.0 s, starts at 1.1 s.
    expect(cues[0]).toMatchObject({start: 1.1, lines: ['Welcome to Signal and Sound.']});
    expect(cues[1].start).toBeCloseTo(2.1, 3);
    expect(cues[0].end).toBeCloseTo(2.1, 3);
    // The proportional line fills its clip.
    expect(cues.at(-1)).toMatchObject({start: 8, end: 10, lines: ['Thanks, Maya.']});
    expect(vttText.startsWith('WEBVTT\n\n')).toBe(true);
    expect(vttText).toContain('00:00:01.100 --> 00:00:02.100\n<v Maya>Welcome to Signal and Sound.');
    expect(vttText).toContain('<v Eli>Thanks, Maya.');
    expect(vttText.split('\n\n').length - 1).toBe(cues.length);
  },
  SLOW,
);

test('caption cues follow split clips, mute, and fall back to proportional timing', () => {
  const project: Project = {
    ...f.project,
    muted: ['Eli'],
    segments: [
      {...f.project.segments[0], id: 'x', end: 4, sourceEnd: 3.5},
      {
        ...f.project.segments[0],
        id: 'y',
        text: `${LONG} (split continuation)`,
        start: 5,
        end: 8,
        sourceStart: 3.5,
        sourceEnd: 6.5,
      },
      f.project.segments[1],
    ],
  };
  const {cues, timing} = captionCues(project, () => null);
  expect(timing).toEqual({whisper: 0, proportional: 1});
  // Muted Eli has no captions; every word appears once across both pieces.
  expect(cues.every(c => c.speaker === 'Maya')).toBe(true);
  expect(cues.map(c => c.lines.join(' ')).join(' ')).toBe(captionText(LONG));
  const second = cues.findIndex(c => c.start >= 5);
  expect(second).toBeGreaterThan(0);
  expect(cues[second - 1].end).toBeLessThanOrEqual(5);
  expect(cues.at(-1)!.end).toBeLessThanOrEqual(8);
  expect(wrapCaption('a'.repeat(30) + ' ' + 'b'.repeat(30))).toEqual(['a'.repeat(30), 'b'.repeat(30)]);
  expect(srt([{start: 3661.5, end: 3662, speaker: 'M', lines: ['Hi']}])).toBe('1\n01:01:01,500 --> 01:01:02,000\nHi\n');
  expect(vtt([{start: 0, end: 1, speaker: 'A<b>', lines: ['x < y & z']}])).toBe(
    'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\n<v A b>x &lt; y &amp; z\n',
  );
});

test(
  'clips are exact excerpts of the delivered mix with linear fades',
  async () => {
    const view = await render({
      format: 'wav',
      clips: [
        {start: 2, end: 4, title: 'Teaser', fadeMs: 100, format: 'wav'},
        {start: 0.5, end: 3, format: 'mp3'},
      ],
    });
    expect(names(view)).toEqual(['mix.wav', 'clip-1-teaser.wav', 'clip-2.mp3']);
    expect(artifact(view, 'clip-1-teaser.wav')).toMatchObject({
      kind: 'clip',
      start: 2,
      end: 4,
      title: 'Teaser',
      duration: 2,
    });
    const mix = wav(await fetchArtifact(view, 'mix.wav')),
      clip = wav(await fetchArtifact(view, 'clip-1-teaser.wav'));
    expect(clip.frames).toBe(2 * RATE);
    const fade = 0.1 * RATE,
      gain = (i: number) => Math.min(1, i / fade, (clip.frames - i) / fade);
    let worst = 0;
    for (let i = 0; i < clip.frames; i += 7) {
      const expected = mix.samples[(2 * RATE + i) * 2] * gain(i);
      worst = Math.max(worst, Math.abs(clip.samples[i * 2] - expected));
    }
    expect(worst).toBeLessThan(3 / 32768 + 0.002);
    expect(Math.abs(clip.samples[0])).toBeLessThan(1e-3);
    expect(Math.abs(clip.samples[(clip.frames - 1) * 2])).toBeLessThan(2e-3);
    const mp3 = await probe(await save(view, 'clip-2.mp3'));
    expect(mp3.streams[0].codec_name).toBe('mp3');
    expect(Math.abs(Number(mp3.format.duration) - 2.5)).toBeLessThan(0.06);
    expect(mp3.format.tags).toMatchObject({title: 'Pilot (clip 2)', album: 'Signal & Sound'});
    // DEV-48: a WAV render's MP3 clip is encoded at the request's bitrate (default 320), which keys the render.
    expect(Number(mp3.streams[0].bit_rate)).toBe(320000);
    const lower = await render({format: 'wav', bitrate: 192, clips: [{start: 0.5, end: 3, format: 'mp3'}]});
    expect(lower.renderId).not.toBe(view.renderId);
    expect(Number((await probe(await save(lower, 'clip-1.mp3'))).streams[0].bit_rate)).toBe(192000);
    // Clips must lie inside the episode.
    const bad = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav', clips: [{start: 11, end: 13}]});
    expect(bad.structuredContent.code).toBe('invalid_clip');
  },
  SLOW,
);

test(
  'videos are YouTube-ready MP4s with the right streams, size, duration and chapters',
  async () => {
    const still = await render({format: 'mp3', video: {format: 'mp4'}});
    expect(names(still)).toEqual(['mix.mp3', 'video.mp4']);
    const a = await probe(await save(still, 'video.mp4')),
      video = a.streams.find(s => s.codec_type === 'video')!,
      audio = a.streams.find(s => s.codec_type === 'audio')!;
    expect(video).toMatchObject({codec_name: 'h264', profile: 'High', pix_fmt: 'yuv420p', width: 1920, height: 1080});
    expect(video.r_frame_rate).toBe('1/1');
    expect(audio).toMatchObject({codec_name: 'aac', sample_rate: '48000', channels: 2});
    expect(Math.abs(Number(audio.bit_rate) - 192000)).toBeLessThan(20000);
    expect(Math.abs(Number(a.format.duration) - 12)).toBeLessThan(0.1);
    // DEV-48: an MP3 render that names no bitrate is 320 kbps CBR.
    const mix = (await probe(await save(still, 'mix.mp3'))).streams.find(s => s.codec_type === 'audio')!;
    expect([mix.codec_name, Number(mix.bit_rate)]).toEqual(['mp3', 320000]);
    expect(a.chapters.map(c => c.tags.title)).toEqual(['Intro', 'Reply']);
    expect(a.format.tags).toMatchObject({title: 'Pilot', album: 'Signal & Sound'});
    // faststart: the moov atom precedes mdat.
    const bytes = readFileSync(await save(still, 'video.mp4')).toString('latin1');
    expect(bytes.indexOf('moov')).toBeLessThan(bytes.indexOf('mdat'));

    // A Shorts clip video: artwork from a URL, waveform and burned captions.
    artworkFetches = [];
    const shorts = await render({
      format: 'mp3',
      clips: [{start: 1, end: 4, title: 'Hook'}],
      video: {resolution: '1080x1920', artwork: 'https://art.example/cover.png', waveform: true, captions: 'burned'},
    });
    expect(artworkFetches).toEqual(['https://art.example/cover.png']);
    expect(shorts.assets.video).toMatchObject({of: 'clips', waveform: true, captions: 'burned', artwork: true});
    expect(names(shorts)).toEqual(['mix.mp3', 'clip-1-hook.mp3', 'clip-1-hook.mp4']);
    const b = await probe(await save(shorts, 'clip-1-hook.mp4')),
      v = b.streams.find(s => s.codec_type === 'video')!;
    expect(v).toMatchObject({codec_name: 'h264', profile: 'High', width: 1080, height: 1920, pix_fmt: 'yuv420p'});
    expect(v.r_frame_rate).toBe('15/1');
    expect(Math.abs(Number(b.format.duration) - 3)).toBeLessThan(0.1);
    expect(b.chapters.map(c => c.tags.title)).toEqual(['Intro']);
    // Square, from a data: URL, for the episode and the clip.
    const square = await render({
      format: 'mp3',
      clips: [{start: 8, end: 10}],
      video: {
        resolution: '1080x1080',
        artwork: `data:image/png;base64,${Buffer.from(artworkPng).toString('base64')}`,
        of: 'both',
        captions: 'burned',
      },
    });
    expect(names(square)).toEqual(['mix.mp3', 'clip-1.mp3', 'video.mp4', 'clip-1.mp4']);
    for (const name of ['video.mp4', 'clip-1.mp4']) {
      const p = await probe(await save(square, name)),
        s = p.streams.find(x => x.codec_type === 'video')!;
      expect([s.width, s.height, s.r_frame_rate]).toEqual([1080, 1080, '5/1']);
    }
    // Artwork that is not an image is refused before any work starts.
    const bad = await call('render_episode_mix', {
      episodeId: f.ep.id,
      format: 'mp3',
      video: {artwork: `data:image/png;base64,${Buffer.from('not an image').toString('base64')}`},
    });
    expect(bad.structuredContent.code).toBe('invalid_artwork');
    const none = await call('render_episode_mix', {episodeId: f.ep.id, format: 'mp3', video: {of: 'clips'}});
    expect(none.structuredContent.code).toBe('invalid_video');
    expect(fishCalls).toBe(0);
  },
  SLOW,
);

test(
  'asset renders are cached by content, scoped, signed per artifact and quota-bound',
  async () => {
    const request = {format: 'mp3', labels: true, captions: true};
    const first = await render(request),
      again = await call('render_episode_mix', {episodeId: f.ep.id, ...request});
    expect(again.structuredContent).toMatchObject({renderId: first.renderId, cached: true});
    // Requesting no assets keeps the plain render's identity (W5 cache keys are unchanged).
    const plain = await render({format: 'mp3'}),
      noAssets = await call('render_episode_mix', {episodeId: f.ep.id, format: 'mp3', stems: false, clips: []});
    expect(noAssets.structuredContent).toMatchObject({renderId: plain.renderId, cached: true});
    // A new line check changes the caption timing, so the identity (and the render) changes.
    app.store.db
      .query('UPDATE line_checks SET result=? WHERE job=?')
      .run(JSON.stringify({timed: f.heard.map(w => ({...w, start: w.start + 0.1, end: w.end + 0.1}))}), VOICE_JOB);
    const retimed = await call('render_episode_mix', {episodeId: f.ep.id, ...request});
    expect(retimed.structuredContent.renderId).not.toBe(first.renderId);
    await app.renders.drain();

    // Signed links name their artifact: a link for one file does not open another.
    const labels = artifact(first, 'labels.txt'),
      swapped = labels.downloadUrl.replace('/labels.txt/', '/captions.srt/');
    expect((await get(swapped)).status).toBe(403);
    const tampered = new URL(labels.downloadUrl);
    tampered.searchParams.set('expires', String(Date.now() + 120_000));
    expect((await get(tampered.href)).status).toBe(403);
    const ranged = await get(labels.downloadUrl, {Range: 'bytes=0-7'});
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe('0.000000');
    expect((await get(labels.fileURL)).status).toBe(401);
    expect((await get(labels.fileURL, {Authorization: 'Bearer assets-owner'})).status).toBe(200);
    expect(
      (
        await get(`http://127.0.0.1:4319/v1/renders/${first.renderId}/artifacts/nope.txt`, {
          Authorization: 'Bearer assets-owner',
        })
      ).status,
    ).toBe(404);

    // Scope: a credential for another show cannot render assets, read the render or fetch its files.
    const scoped = app.agentTokens.issue({label: 'Other', scopes: ['read'], days: 1, resources: {shows: [f.other.id]}}),
      outsider = {owner: false, principal: app.agentTokens.verify(scoped.token)!, requestId: 'outsider'};
    expect((await call('render_episode_mix', {episodeId: f.ep.id, ...request}, outsider)).structuredContent.code).toBe(
      'out_of_scope',
    );
    expect((await call('get_render', {renderId: first.renderId}, outsider)).structuredContent.code).toBe(
      'out_of_scope',
    );
    expect((await get(labels.fileURL, {Authorization: `Bearer ${scoped.token}`})).status).toBe(403);

    // Quotas: video renders have their own hourly budget on top of the render limits.
    const token = app.agentTokens.issue({label: 'Video agent', scopes: ['read'], days: 1}),
      agent = {owner: false, principal: app.agentTokens.verify(token.token)!, requestId: 'video-agent'};
    const quotas = app.renders.quotas as {principalVideoPerHour: number};
    const before = quotas.principalVideoPerHour;
    quotas.principalVideoPerHour = 1;
    await app.renders.stop();
    try {
      const one = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav', video: {waveform: true}}, agent);
      expect(one.isError).toBeUndefined();
      const two = await call(
        'render_episode_mix',
        {episodeId: f.ep.id, format: 'wav', video: {resolution: '1080x1080'}},
        agent,
      );
      expect(two.structuredContent.code).toBe('quota_exceeded');
      expect(JSON.stringify(two.structuredContent)).toContain('Episode videos');
      // Joining the queued render is free; other asset renders still count against the render limits.
      const join = await call(
        'render_episode_mix',
        {episodeId: f.ep.id, format: 'wav', video: {waveform: true}},
        agent,
      );
      expect(join.structuredContent.renderId).toBe(one.structuredContent.renderId);
      const labelsOnly = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav', labels: true}, agent);
      expect(labelsOnly.isError).toBeUndefined();
      const third = await call('render_episode_mix', {episodeId: f.ep.id, format: 'wav', captions: true}, agent);
      expect(third.structuredContent.code).toBe('quota_exceeded');
    } finally {
      quotas.principalVideoPerHour = before;
      app.renders.resume();
      await app.renders.drain();
    }

    // A missing asset file expires the render; asking again renders it again.
    const labelsRender = await render({format: 'mp3', labels: true}),
      key = app.renders.info(labelsRender.renderId)!.key;
    expect(readdirSync(join(dir, 'renders', 'files', key)).sort()).toEqual(['labels.txt', 'markers.json']);
    unlinkSync(join(dir, 'renders', 'files', key, 'labels.txt'));
    const stale = await call('render_episode_mix', {episodeId: f.ep.id, format: 'mp3', labels: true});
    expect(stale.structuredContent).toMatchObject({renderId: labelsRender.renderId, cached: false});
    await finished(labelsRender.renderId);
    unlinkSync(join(dir, 'renders', 'files', key, 'markers.json'));
    expect((await call('get_render', {renderId: labelsRender.renderId})).structuredContent.status).toBe('expired');
    const rerender = await call('render_episode_mix', {episodeId: f.ep.id, format: 'mp3', labels: true});
    expect(rerender.structuredContent).toMatchObject({renderId: labelsRender.renderId, cached: false});
    expect((await finished(labelsRender.renderId)).artifacts.length).toBe(3);
    expect(fishCalls).toBe(0);
  },
  SLOW,
);
