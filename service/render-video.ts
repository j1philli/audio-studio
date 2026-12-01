/**
 * ffmpeg steps for render assets (round 3, item 9): audio clips with short fades, and YouTube-ready MP4
 * videos (a still artwork or a colour card with the title, an optional waveform, optional burned
 * captions and chapter metadata). Encoding: H.264 High, yuv420p, AAC 192 kb/s at 48 kHz, +faststart.
 * A still video runs at 1 frame/s with `-tune stillimage`; burned captions need 5 frames/s and a
 * waveform 15. Every heavy step runs under `nice` so the API stays responsive on a small server.
 */
import {writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {assDocument, type CaptionCue} from './render-assets';
import {ffmetadata, type Chapter, type RenderTags} from './render-mix';

export const VIDEO_RESOLUTIONS = {
  '1920x1080': [1920, 1080],
  '1080x1920': [1080, 1920],
  '1080x1080': [1080, 1080],
} as const;
export type VideoResolution = keyof typeof VIDEO_RESOLUTIONS;
/** Frame rates, rate caps and audio settings. Rate caps bound file size (see `videoBytes`). */
export const VIDEO_ENCODING = {
  fps: {still: 1, captions: 5, waveform: 15},
  /** Keyframe spacing in seconds. */
  keyframeSeconds: {still: 30, captions: 10, waveform: 2},
  crf: 24,
  maxrateKbps: {still: 600, animated: 1200},
  audioKbps: 192,
  audioRate: 48000,
  preset: 'veryfast',
} as const;
export type VideoLook = {
  resolution: VideoResolution;
  waveform: boolean;
  captions: 'burned' | 'none';
  /** Card colour as `rrggbb`. */
  background: string;
};
type Run = (args: string[], failure: string, options?: {heavy?: boolean; cwd?: string}) => Promise<unknown>;

const animated = (look: VideoLook) => look.waveform || look.captions === 'burned';
/** Worst-case bytes of one video (the rate cap plus audio and container overhead). */
export function videoBytes(look: VideoLook, seconds: number) {
  const kbps = (animated(look) ? VIDEO_ENCODING.maxrateKbps.animated : VIDEO_ENCODING.maxrateKbps.still) + 200;
  return Math.ceil((seconds * kbps * 1000) / 8) + 1024 * 1024;
}

/**
 * One still frame at the video size: the artwork fitted over a blurred, darkened fill of itself, or a
 * colour card with the show, episode and optional subtitle (clip title) set in the caption font.
 */
export async function renderBackground(
  run: Run,
  options: {
    work: string;
    name: string;
    look: VideoLook;
    artwork: string | null;
    title: {show: string; episode: string; subtitle?: string};
  },
) {
  const [width, height] = VIDEO_RESOLUTIONS[options.look.resolution],
    output = join(options.work, `${options.name}-bg.png`);
  if (options.artwork) {
    await run(
      [
        '-i',
        options.artwork,
        '-filter_complex',
        `[0:v]split[a][b];[a]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=30:2,eq=brightness=-0.18[fill];` +
          `[b]scale=${width}:${height}:force_original_aspect_ratio=decrease[fit];[fill][fit]overlay=(W-w)/2:(H-h)/2,format=rgb24`,
        '-frames:v',
        '1',
        output,
      ],
      'The video artwork could not be prepared.',
    );
    return output;
  }
  const ass = `${options.name}-title.ass`;
  await writeFile(join(options.work, ass), assDocument({width, height, title: options.title}));
  await run(
    [
      '-f',
      'lavfi',
      '-i',
      `color=c=0x${options.look.background}:s=${width}x${height}:d=1`,
      '-vf',
      `ass=${ass},format=rgb24`,
      '-frames:v',
      '1',
      output,
    ],
    'The video title card could not be drawn.',
    {cwd: options.work},
  );
  return output;
}

/**
 * Encodes one MP4 from a still background and an audio file: video and AAC are encoded in parallel,
 * then muxed with chapters and tags (`-movflags +faststart`). `cues` are burned in when the look asks.
 */
export async function renderVideo(
  run: Run,
  options: {
    work: string;
    name: string;
    look: VideoLook;
    background: string;
    audio: string;
    duration: number;
    cues: CaptionCue[];
    tags: RenderTags;
    chapters: Chapter[];
    output: string;
  },
) {
  const {work, name, look, duration} = options,
    [width, height] = VIDEO_RESOLUTIONS[look.resolution],
    kind = look.waveform ? 'waveform' : look.captions === 'burned' ? 'captions' : 'still',
    fps = VIDEO_ENCODING.fps[kind],
    seconds = duration.toFixed(3),
    waveHeight = Math.round(height * 0.16),
    waveMargin = Math.round(height * 0.05),
    graph = [
      `[0:v]format=yuv420p,loop=loop=-1:size=1:start=0,fps=${fps},trim=duration=${seconds},setpts=PTS-STARTPTS[bg]`,
    ];
  let last = 'bg';
  if (look.waveform) {
    graph.push(
      `[1:a]aformat=channel_layouts=mono,showwaves=s=${width}x${waveHeight}:mode=cline:rate=${fps}:scale=sqrt:colors=white@0.85,format=yuva420p[wave]`,
      `[bg][wave]overlay=0:H-h-${waveMargin}:format=yuv420:shortest=0[waved]`,
    );
    last = 'waved';
  }
  if (look.captions === 'burned') {
    const ass = `${name}-captions.ass`;
    await writeFile(
      join(work, ass),
      assDocument({
        width,
        height,
        cues: options.cues,
        bottom: look.waveform ? waveHeight + waveMargin + Math.round(height * 0.03) : undefined,
      }),
    );
    graph.push(`[${last}]ass=${ass}[captioned]`);
    last = 'captioned';
  }
  const video = join(work, `${name}-video.mp4`),
    audio = join(work, `${name}-audio.m4a`),
    meta = join(work, `${name}-metadata.txt`),
    maxrate = animated(look) ? VIDEO_ENCODING.maxrateKbps.animated : VIDEO_ENCODING.maxrateKbps.still;
  await writeFile(meta, ffmetadata(options.tags, options.chapters));
  await Promise.all([
    run(
      [
        '-i',
        options.background,
        ...(look.waveform ? ['-i', options.audio] : []),
        '-filter_complex',
        graph.join(';'),
        '-map',
        `[${last}]`,
        '-an',
        '-c:v',
        'libx264',
        '-profile:v',
        'high',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        VIDEO_ENCODING.preset,
        ...(look.waveform ? [] : ['-tune', 'stillimage']),
        '-crf',
        String(VIDEO_ENCODING.crf),
        '-maxrate',
        `${maxrate}k`,
        '-bufsize',
        `${maxrate * 2}k`,
        '-g',
        String(fps * VIDEO_ENCODING.keyframeSeconds[kind]),
        '-r',
        String(fps),
        '-t',
        seconds,
        video,
      ],
      'Encoding the video failed.',
      {heavy: true, cwd: work},
    ),
    run(
      [
        '-i',
        options.audio,
        '-map',
        '0:a',
        '-c:a',
        'aac',
        '-b:a',
        `${VIDEO_ENCODING.audioKbps}k`,
        '-ar',
        String(VIDEO_ENCODING.audioRate),
        '-ac',
        '2',
        '-t',
        seconds,
        audio,
      ],
      'Encoding the video soundtrack failed.',
      {heavy: true},
    ),
  ]);
  await run(
    [
      '-i',
      video,
      '-i',
      audio,
      '-i',
      meta,
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map_metadata',
      '2',
      '-map_chapters',
      options.chapters.length ? '2' : '-1',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
      '-f',
      'mp4',
      options.output,
    ],
    'Writing the video failed.',
  );
}

/**
 * One audio clip of the delivered mix: `[start, end)` cut sample-exactly from `source` (at `rate`), with
 * linear fades in and out, written as float WAV at the output rate (the source of the clip's MP3/WAV
 * and its video).
 */
export async function cutClip(
  run: Run,
  options: {
    source: string;
    rate: number;
    start: number;
    end: number;
    fadeMs: number;
    sampleRate: number;
    output: string;
  },
) {
  const first = Math.round(options.start * options.rate),
    last = Math.round(options.end * options.rate),
    length = (last - first) / options.rate,
    fade = Math.min(options.fadeMs / 1000, length / 2),
    filters = [`atrim=start_sample=${first}:end_sample=${last}`, 'asetpts=PTS-STARTPTS'];
  if (fade > 0)
    filters.push(
      `afade=t=in:st=0:d=${fade.toFixed(4)}`,
      `afade=t=out:st=${(length - fade).toFixed(6)}:d=${fade.toFixed(4)}`,
    );
  await run(
    [
      '-i',
      options.source,
      '-af',
      filters.join(','),
      '-ar',
      String(options.sampleRate),
      '-ac',
      '2',
      '-c:a',
      'pcm_f32le',
      options.output,
    ],
    'Cutting a clip failed.',
  );
  return length;
}
