/**
 * Service-side mix renders (W5, run-report item 8). Renders an episode's mix to WAV or MP3 from a
 * cloud version, the published head or the generated episode, with the native app's mix semantics
 * (`render-mix.ts`). Rendering uses ffmpeg and local audio only: it never calls a provider and never
 * spends credits. Files are cached by content identity (plan + audio hashes + options + tags).
 *
 * Round 3 (item 9) adds assets to the same render: stems per lane, an Audacity label track and JSON
 * markers, SRT/WebVTT captions, audio clips and MP4 videos (`render-assets.ts`, `render-video.ts`).
 * Each is an artifact of the render with its own signed link; requesting none keeps the W5 identity.
 */
import {createHash, createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {mkdir, open, rename, rm, stat, writeFile, type FileHandle} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {adPolicy, adSegments, adWarnings, type Seam} from './ad-segments';
import type {Store} from './store';
import type {Production} from './production';
import type {SyncApi} from './sync-api';
import type {AgentPrincipal} from './agent-tokens';
import {currentProject, openDocument, renderSpec, type Project} from '../studio/model';
import {dbToGain, MAX_MASTER_DB, MIN_MASTER_DB, type RenderPlan} from '../studio/mix-controls';
import {episodeProject} from '../studio/episode-project';
import {attributionText, type MusicCredit} from '../studio/creative-resources';
import {stableJSON} from '../studio/stable-json';
import {runProcess} from './media';
import {incompleteEpisode} from './credit-plan';
import {publicAudioResponse} from './public-audio';
import {
  MAX_STEM_LANES,
  audacityLabels,
  captionCues,
  markersDoc,
  shiftCues,
  srt,
  stemLanes,
  vtt,
  type CaptionCue,
  type CaptionTiming,
  type MarkersDoc,
  type ReviewLabel,
  type StemLane,
} from './render-assets';
import {cutClip, renderBackground, renderVideo, videoBytes, type VideoLook} from './render-video';
import type {HeardWord} from './line-compare';
import {measureLoudness, type LoudnessMeasure} from './loudness';
import {
  HourlyWindow,
  RENDER_QUOTAS,
  UNNAMED_AGENT,
  quotaExceeded,
  sweepStaleEntries,
  type RenderQuotas,
  type SweepResult,
} from './quotas';
import {Conflict, DomainError, Forbidden, Invalid, NotFound} from './errors';
import {log} from './log';
import {callerScope, type ResourceIndex, type ScopeTarget} from './resource-scope';
import {json, readJson} from './http/respond';
import {ID, pattern, route, type Route} from './http/routes';
import {defineTool, out, sha256, uuid as uuidArg, z as zv4, type ToolDefinition} from './mcp/registry';
import {
  KERNEL_VERSION,
  RATE,
  clipWindow,
  ffmetadata,
  mixClip,
  applyMaster,
  readMarkers,
  samplePlan,
  toPcm16,
  wavHeader,
  type AdBreak,
  type Chapter,
  type RenderTags,
  type SamplePlan,
} from './render-mix';

const GiB = 1024 * 1024 * 1024;
/** Render ceilings. A render outside them is refused before any work starts. */
export const RENDER_LIMITS = {
  /** Longest mix (the editor's own two-hour session limit). */
  seconds: 7200,
  /** Total duration of distinct audible source recordings decoded for one render. */
  sourceSeconds: 6 * 3600,
  /** Largest output file (a two-hour 48 kHz WAV is about 1.3 GiB). */
  outputBytes: 1.5 * GiB,
  /** Wall-clock budget for one render, decoding and encoding included. */
  processMs: 30 * 60 * 1000,
  /** Default and maximum lifetime of a signed download link. */
  linkSeconds: 3600,
  maxLinkSeconds: 24 * 3600,
  /** All files of one render together (mix, stems, clips and videos). */
  totalOutputBytes: 4 * GiB,
  /** Wall-clock budget for a render that includes a video. */
  videoProcessMs: 90 * 60 * 1000,
  /** Seconds of video one render may encode (the episode and clip videos together). */
  videoSeconds: 7200,
  /** Audio clips per render, the longest clip and all clips together, in seconds. */
  clips: 20,
  clipSeconds: 900,
  clipTotalSeconds: 3600,
  /** Largest video artwork (a downloaded image or a data: URL), and its largest side in pixels. */
  artworkBytes: 10 * 1024 * 1024,
  artworkPixels: 8192,
} as const;
/** Bumped when the same asset request would produce different files (part of the asset identity). */
const ASSETS_VERSION = 1;
const DEFAULT_CARD = '14161f';
/** Bumped when encoding the same master would produce different bytes (cache identity). 3: MP3 loudness compensation. */
const ENCODER_VERSION = 3;
/** An encoded MP3 more than this far from its loudness target (LU) is encoded again with a compensating pre-gain. */
export const MP3_LOUDNESS_TOLERANCE = 0.1;
/** Re-encodes allowed for MP3 compensation (each one is measured again). */
const MP3_PASSES = 3;
/** Margin kept under the true-peak ceiling when raising an MP3 (dB). */
const MP3_PEAK_MARGIN = 0.1;
const BLOCK = 16384;
const OPEN_FILES = 32;
const DECODE_CONCURRENCY = 4;
const DECODE_CACHE_MAX_BYTES = 700 * 1024 * 1024;
const DECODE_CACHE_MAX_ENTRIES = 16;
const DECODE_CACHE_TTL_MS = 10 * 60 * 1000;

type DecodedAnalysisFile = {path: string; frames: number; byteOffset?: number; release?: () => void};
type DecodeCacheEntry = {
  key: string;
  expiry?: ReturnType<typeof setTimeout>;
  duration: number;
  path: string;
  frames: number;
  bytes: number;
  lastUsed: number;
  refs: number;
  evicted: boolean;
};

type AudioHeaderInfo =
  | {kind: 'pcm16-wav'; channels: 1 | 2; dataStart: number; totalFrames: number}
  | {kind: 'channels'; channels: number};

/** Fast header read for common WAV/FLAC files to skip `ffprobe` and detect direct 44.1 kHz PCM16 WAVs. */
async function inspectAudioHeader(input: string, fileSize: number): Promise<AudioHeaderInfo | null> {
  const fh = await open(input, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(4096, fileSize));
    const {bytesRead} = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead >= 44 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') {
      let at = 12,
        audioFormat = 0,
        channels = 0,
        sampleRate = 0,
        alignment = 0,
        bitsPerSample = 0,
        dataStart = 0,
        dataSize = 0;
      while (at + 8 <= bytesRead) {
        const id = buf.toString('latin1', at, at + 4),
          size = buf.readUInt32LE(at + 4);
        if (id === 'fmt ' && size >= 16 && at + 24 <= bytesRead) {
          audioFormat = buf.readUInt16LE(at + 8);
          channels = buf.readUInt16LE(at + 10);
          sampleRate = buf.readUInt32LE(at + 12);
          alignment = buf.readUInt16LE(at + 20);
          bitsPerSample = buf.readUInt16LE(at + 22);
        } else if (id === 'data') {
          dataStart = at + 8;
          dataSize = size;
          break;
        }
        at += 8 + size + (size & 1);
      }
      if (
        audioFormat === 1 &&
        bitsPerSample === 16 &&
        sampleRate === RATE &&
        (channels === 1 || channels === 2) &&
        alignment === channels * 2 &&
        dataSize % alignment === 0 &&
        dataStart > 0 &&
        dataSize > 0 &&
        dataSize !== 0xffffffff &&
        dataStart + dataSize <= fileSize
      ) {
        return {kind: 'pcm16-wav', channels, dataStart, totalFrames: Math.floor(dataSize / (channels * 2))};
      }
      if (channels >= 1 && channels <= 8) return {kind: 'channels', channels};
      return null;
    }
    // FLAC magic + STREAMINFO block (type 0, length >= 34 bytes).
    if (bytesRead >= 42 && buf.toString('latin1', 0, 4) === 'fLaC' && (buf[4] & 0x7f) === 0) {
      const channels = ((buf[20] >> 1) & 0x07) + 1;
      if (channels >= 1 && channels <= 8) return {kind: 'channels', channels};
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/** Bit-exact equivalent of `ffmpeg -ar 44100 -af pan=stereo|c0=c0|c1=c0 -c:a pcm_s16le -f s16le` on mono 44.1 kHz PCM16 WAVs. */
async function upmixMonoWav(input: string, dataStart: number, startFrame: number, frameCount: number, outPath: string) {
  const src = await open(input, 'r');
  let dst: FileHandle | undefined;
  try {
    dst = await open(outPath, 'w');
    const chunkFrames = 65536;
    const inBuf = new ArrayBuffer(chunkFrames * 2),
      inBytes = Buffer.from(inBuf),
      inSamples = new Int16Array(inBuf);
    const outBuf = new ArrayBuffer(chunkFrames * 4),
      outBytes = Buffer.from(outBuf),
      outSamples = new Int16Array(outBuf);
    let remaining = frameCount,
      filePos = dataStart + startFrame * 2;
    while (remaining > 0) {
      const wantFrames = Math.min(remaining, chunkFrames),
        wantBytes = wantFrames * 2;
      let got = 0;
      while (got < wantBytes) {
        const {bytesRead} = await src.read(inBytes, got, wantBytes - got, filePos + got);
        if (!bytesRead) throw new Error('Incomplete mono WAV read.');
        got += bytesRead;
      }
      const framesRead = got >> 1;
      for (let i = 0, j = 0; i < framesRead; i++, j += 2) {
        const s = inSamples[i];
        outSamples[j] = s;
        outSamples[j + 1] = s;
      }
      for (let written = 0; written < framesRead * 4; ) {
        const {bytesWritten} = await dst.write(outBytes, written, framesRead * 4 - written);
        if (!bytesWritten) throw new Error('Incomplete PCM write.');
        written += bytesWritten;
      }
      filePos += framesRead * 2;
      remaining -= framesRead;
    }
  } finally {
    await Promise.allSettled([src.close(), dst?.close()]);
  }
}
/** Default podcast loudness target: −16 LUFS integrated, −1.5 dBTP true peak (LRA 11), two-pass loudnorm. */
export const LOUDNESS_DEFAULTS = {lufs: -16, truePeak: -1.5} as const;
const LRA = 11;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const BITRATES = [128, 160, 192, 256, 320] as const;
/** The MP3 bitrate (kbps) of a render that names none (DEV-48: 320; 192 before). A request may still pick any of `BITRATES`. */
export const DEFAULT_BITRATE = 320;
export const renderRequest = z
  .object({
    episodeId: z.string().uuid().optional(),
    versionId: hash.optional(),
    format: z.enum(['mp3', 'wav']),
    normalize: z
      .union([
        z.boolean(),
        z
          .object({
            lufs: z.number().min(-30).max(-10).default(LOUDNESS_DEFAULTS.lufs),
            truePeak: z.number().min(-9).max(0).default(LOUDNESS_DEFAULTS.truePeak),
          })
          .strict(),
      ])
      .default(false),
    sampleRate: z.union([z.literal(44100), z.literal(48000)]).default(44100),
    bitrate: z
      .union([z.literal(128), z.literal(160), z.literal(192), z.literal(256), z.literal(320)])
      .default(DEFAULT_BITRATE),
    /** Also list ad breaks as chapters (the old behaviour). Off: chapters come only from [CHAPTER] cues. */
    adBreakChapters: z.boolean().default(false),
    /** R4a: master gain (dB) added to the mix's own master for this render, before the guard and normalize. */
    masterGainDb: z.number().min(MIN_MASTER_DB).max(MAX_MASTER_DB).default(0),
    /** Round 3 assets. */
    stems: z.union([z.boolean(), z.object({by: z.enum(['role', 'speaker']).default('role')}).strict()]).default(false),
    labels: z.union([z.boolean(), z.object({reviewNotes: z.boolean().default(false)}).strict()]).default(false),
    captions: z.boolean().default(false),
    clips: z
      .array(
        z
          .object({
            start: z.number().min(0).max(RENDER_LIMITS.seconds),
            end: z.number().min(0).max(RENDER_LIMITS.seconds),
            title: z.string().trim().max(120).optional(),
            fadeMs: z.number().int().min(0).max(5000).default(50),
            format: z.enum(['mp3', 'wav']).optional(),
          })
          .strict(),
      )
      .max(RENDER_LIMITS.clips)
      .default([]),
    video: z
      .object({
        format: z.literal('mp4').default('mp4'),
        resolution: z.enum(['1920x1080', '1080x1920', '1080x1080']).default('1920x1080'),
        artwork: z
          .string()
          .max(Math.ceil((RENDER_LIMITS.artworkBytes * 4) / 3) + 64)
          .optional(),
        waveform: z.boolean().default(false),
        captions: z.enum(['burned', 'none']).default('none'),
        of: z.enum(['episode', 'clips', 'both']).optional(),
        background: z
          .string()
          .regex(/^#?[0-9a-fA-F]{6}$/)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type RenderRequest = z.input<typeof renderRequest>;

/**
 * `bitrate`: an MP3 clip of a WAV render, encoded at the request's bitrate (DEV-48: part of the render's identity,
 * so a changed default never serves clips cached at the old one). An MP3 render's clips use `options.bitrate`.
 */
type ClipPlan = {
  name: string;
  start: number;
  end: number;
  title: string;
  fadeMs: number;
  format: 'mp3' | 'wav';
  bitrate?: number;
};
type VideoPlan = VideoLook & {artwork: {sha256: string; ext: string} | null; of: 'episode' | 'clips' | 'both'};
/** Everything a render's assets need, frozen at request time (and hashed into its identity). */
type AssetPlan = {
  version: number;
  stems?: {by: 'role' | 'speaker'; lanes: StemLane[]};
  labels?: MarkersDoc;
  captions?: boolean;
  /** Caption cues, for caption files and burned captions. */
  cues?: CaptionCue[];
  timing?: CaptionTiming;
  clips?: ClipPlan[];
  video?: VideoPlan;
};
export type ArtifactKind = 'mix' | 'stem' | 'labels' | 'markers' | 'captions' | 'clip' | 'video' | 'clip-video';
type Artifact = {
  name: string;
  kind: ArtifactKind;
  bytes: number;
  duration?: number;
  lane?: string;
  start?: number;
  end?: number;
  title?: string;
  resolution?: string;
};
const MIME: Record<string, string> = {
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json',
  srt: 'application/x-subrip; charset=utf-8',
  vtt: 'text/vtt; charset=utf-8',
};
const mimeOf = (name: string) => MIME[name.slice(name.lastIndexOf('.') + 1)] ?? 'application/octet-stream';
const ARTIFACT = '([a-z0-9][a-z0-9._-]{0,95})';

type AudioSource = {kind: 'blob'; hash: string} | {kind: 'job'; id: string};
/** A normalization target; `true` from renders requested before W12 means the defaults. */
type LoudnessTarget = {lufs: number; truePeak: number};
const loudnessTarget = (value: boolean | LoudnessTarget | undefined): LoudnessTarget | null =>
  value === true ? {...LOUDNESS_DEFAULTS} : value ? value : null;
export {measureLoudness, type LoudnessMeasure};
type Payload = {
  plan: RenderPlan;
  sources: Record<string, AudioSource & {identity: string; duration: number}>;
  tags: RenderTags;
  chapters: Chapter[];
  /** Mid-roll seams as points (absent on renders queued before ad breaks were split from chapters). */
  adBreaks?: AdBreak[];
  /** Round 3 assets (absent when none were requested). */
  assets?: AssetPlan;
  options: {
    format: 'mp3' | 'wav';
    normalize: boolean | LoudnessTarget;
    sampleRate: 44100 | 48000;
    bitrate: number | null;
    adBreakChapters?: boolean;
  };
};
type Row = {
  id: string;
  key: string;
  episode: string;
  version: string | null;
  source: 'cloud-version' | 'published-head' | 'generated-audio';
  format: 'mp3' | 'wav';
  payload: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'expired';
  principal: string | null;
  error: string | null;
  result: string | null;
  bytes: number;
  created: number;
  updated: number;
  accessed: number;
};
export type RenderCaller = {owner: boolean; principal: AgentPrincipal | null};
type Result = {
  frames: number;
  peak: number;
  clipped: number;
  /** Samples the master soft-clip guard reshaped (above −1 dBFS before the guard). */
  limited?: number;
  loudness: {
    /** Integrated target (LUFS) and true-peak ceiling (dBTP). */
    target: number;
    truePeakTarget: number;
    /** The mix before normalization (kept as `measured`/`truePeak` for earlier clients). */
    measured: number | null;
    truePeak: number | null;
    input: LoudnessMeasure | null;
    /** The delivered file, measured after encoding (an MP3 is decoded and measured again). */
    output: LoudnessMeasure | null;
    /** True when a 4× oversampled limiter was needed to hold the true-peak ceiling. */
    limiter: boolean;
    /** dB taken off before the final MP3 encode (negative when it was raised): `-compensation.gainDb`. */
    mp3Compensation: number;
    /** MP3 only: the first encode's measurement, the pre-gain that corrected it, and the delivered result. */
    compensation?: Mp3Compensation | null;
    applied: boolean;
  } | null;
  /** Round 3 asset files beside the mix, in `files/<key>/`. */
  artifacts?: Artifact[];
  /** Lane peaks of a stems render (linear, before the soft-clip guard). */
  stems?: Record<string, number>;
};
export type Mp3Compensation = {
  /** Pre-gain applied before the final encode, dB (positive raised it). */
  gainDb: number;
  /** The first encode, measured after decoding. */
  before: LoudnessMeasure;
  /** The delivered MP3 (the same as loudness.output). */
  after: LoudnessMeasure;
  /** Extra encodes made. */
  passes: number;
  /** Set when the true-peak ceiling kept the MP3 from being raised to its loudness target. */
  limitedBy: 'truePeak' | null;
};
/**
 * The next MP3 pre-gain step (dB), or null when the encode is acceptable: lower by the excess when the true peak is
 * over the ceiling; otherwise move toward the loudness target when more than 0.1 LU off, raising no further than the
 * ceiling (less a 0.1 dB margin) allows. `limited` is set when the ceiling stops a raise short.
 */
export function mp3Step(
  measured: LoudnessMeasure,
  target: {lufs: number; truePeak: number},
): {step: number; limited: boolean} | null {
  if (measured.truePeak !== null && measured.truePeak > target.truePeak)
    return {step: -(measured.truePeak - target.truePeak + MP3_PEAK_MARGIN), limited: false};
  if (measured.integrated === null) return null;
  const error = target.lufs - measured.integrated;
  if (Math.abs(error) <= MP3_LOUDNESS_TOLERANCE) return null;
  if (error < 0) return {step: error, limited: false};
  const headroom = measured.truePeak === null ? error : target.truePeak - MP3_PEAK_MARGIN - measured.truePeak,
    step = Math.min(error, headroom);
  return step < 0.05 ? {step: 0, limited: true} : {step, limited: step < error};
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
async function fileHash(path: string) {
  const hasher = new Bun.CryptoHasher('sha256');
  const reader = Bun.file(path).stream().getReader();
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    hasher.update(value);
  }
  return hasher.digest('hex');
}
const slug = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .toLowerCase()
    .slice(0, 80) || 'episode';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Renders {
  readonly dir: string;
  readonly quotas: Readonly<RenderQuotas>;
  private readonly hourly = new Map<string, HourlyWindow>();
  private readonly progress = new Map<string, number>();
  private readonly decodeCache = new Map<string, DecodeCacheEntry>();
  private readonly decodeInFlight = new Map<string, Promise<DecodeCacheEntry>>();
  private decodeCacheBytes = 0;
  private pumping: Promise<void> | null = null;
  private stopped = false;
  constructor(
    private readonly deps: {
      store: Store;
      production: Production;
      sync: SyncApi;
      origin: string;
      now?: () => number;
      quotas?: Partial<RenderQuotas>;
      /** Fetches video artwork from a public HTTPS URL (tests inject one). */
      download?: (url: string, maxBytes: number) => Promise<Response>;
    },
  ) {
    this.dir = join(deps.store.dir, 'renders');
    this.quotas = {...RENDER_QUOTAS, ...deps.quotas};
  }
  private readonly videoHourly = new Map<string, HourlyWindow>();
  private get db() {
    return this.deps.store.db;
  }
  private now() {
    return (this.deps.now ?? Date.now)();
  }
  private row(id: string) {
    return this.db.query('SELECT * FROM renders WHERE id=?').get(id) as Row | null;
  }
  private file(row: Pick<Row, 'key' | 'format'>) {
    return join(this.dir, 'files', `${row.key}.${row.format}`);
  }
  /** The directory holding a render's asset files (stems, labels, captions, clips, videos). */
  private assetDir(row: Pick<Row, 'key'>) {
    return join(this.dir, 'files', row.key);
  }
  private artworkPath(art: {sha256: string; ext: string}) {
    return join(this.dir, 'artwork', `${art.sha256}.${art.ext}`);
  }

  // ---- Source resolution ------------------------------------------------------------------------

  /** The project to render: the given version, else the published head, else the generated audio. */
  private resolve(v: z.output<typeof renderRequest>) {
    let episode = v.episodeId,
      version = v.versionId ?? null;
    if (version) {
      let owner: string;
      try {
        owner = this.deps.sync.versions.episodeOf(version);
      } catch {
        throw new NotFound('Cloud version not found. Read list_sync_versions for this episode.');
      }
      if (episode && owner !== episode)
        throw new Invalid('This version belongs to another episode. Read list_sync_versions for this episode.', {
          code: 'wrong_episode',
        });
      episode = owner;
    }
    if (!episode) throw new Invalid('Pass episodeId or versionId.', {code: 'missing_source'});
    let ep: ReturnType<Production['episode']>;
    try {
      ep = this.deps.production.episode(episode);
    } catch {
      throw new NotFound('Episode not found. Call list_episodes to see what you can work on.');
    }
    let source: Row['source'] = 'cloud-version';
    if (!version) {
      version = this.deps.sync.versions.head(episode);
      source = version ? 'published-head' : 'generated-audio';
    }
    if (version) {
      const branch = this.deps.sync.versions.get(version),
        project = currentProject(openDocument(branch.snapshot.document)),
        media = new Map(branch.snapshot.media.map(m => [m.src, m]));
      return {
        episode,
        version,
        source,
        project,
        holders: [project, ep],
        review: branch.snapshot.review?.markers ?? [],
        audio: (src: string): AudioSource => {
          const file = media.get(src);
          if (!file || !this.deps.sync.audio.status(file.hash).ready)
            throw new Conflict(
              'A recording in this version is not available on the service yet. Upload or repair its cloud audio, then render again.',
              {code: 'recording_unavailable'},
            );
          return {kind: 'blob', hash: file.hash};
        },
      } as const;
    }
    const incomplete = incompleteEpisode(ep);
    if (incomplete) throw incomplete;
    if (ep.status !== 'ready_for_review')
      throw new Conflict(
        'This episode has no published cloud version and no completed generated audio yet. Generate it (generate_episode, then poll get_episode until ready_for_review) or wait for the owner to publish, then render again.',
        {code: 'not_ready'},
      );
    const project = episodeProject(ep);
    return {
      episode,
      version: null,
      source,
      project,
      holders: [project, ep],
      review: [],
      audio: (src: string): AudioSource => {
        // Cued music is verified sync audio retained by its import (round 3: generated renders with music).
        const music = ep.music.find(m => m.src === src);
        if (music) {
          if (!this.deps.sync.audio.status(music.audio.hash).ready)
            throw new Conflict('A cued music recording is not available on the service.', {
              code: 'recording_unavailable',
            });
          return {kind: 'blob', hash: music.audio.hash};
        }
        const match = /^app:\/data\/([a-f0-9-]{36})\.wav$/i.exec(src);
        if (!match || this.deps.store.job(match[1])?.status !== 'succeeded')
          throw new Conflict('A completed episode recording is unavailable.', {code: 'recording_unavailable'});
        return {kind: 'job', id: match[1]};
      },
    } as const;
  }
  private sourcePath(source: AudioSource) {
    return source.kind === 'blob'
      ? this.deps.sync.audio.path(source.hash)
      : join(this.deps.store.dir, source.id + '.wav');
  }
  /** Freezes everything a render needs, and its content identity, at request time. */
  private async prepare(v: z.output<typeof renderRequest>) {
    // Generated audio lays out music levels from measured loudness: measure anything still missing first.
    if (v.episodeId && !v.versionId) await this.deps.production.measureLoudness(v.episodeId).catch(() => undefined);
    const r = this.resolve(v),
      project: Project = r.project,
      plan = renderSpec(project),
      // R4a: the render's masterGainDb adds to the mix's own master gain (one plan field, cached by content).
      masterDb = (project.master?.gainDb ?? 0) + v.masterGainDb;
    if (masterDb < MIN_MASTER_DB - 1e-9 || masterDb > MAX_MASTER_DB + 1e-9)
      throw new Invalid(
        `The mix’s master gain (${project.master?.gainDb ?? 0} dB) plus masterGainDb (${v.masterGainDb} dB) must stay within ${MIN_MASTER_DB} to +${MAX_MASTER_DB} dB.`,
        {code: 'invalid_master_gain'},
      );
    if (v.masterGainDb) {
      if (Math.abs(masterDb) < 1e-9) delete plan.master;
      else plan.master = dbToGain(masterDb);
    }
    if (project.duration > RENDER_LIMITS.seconds)
      throw new DomainError('too_large', 413, 'Renders are limited to two hours of audio.');
    try {
      samplePlan(plan);
    } catch (error) {
      throw new Invalid(`This mix cannot be rendered: ${message(error)}`, {code: 'invalid_mix'});
    }
    const audible = plan.clips.filter(c => c.gain > 0),
      durations = new Map(project.assets.map(a => [a.src, a.duration])),
      sources: Payload['sources'] = {};
    let sourceSeconds = 0;
    for (const clip of audible) {
      if (sources[clip.src]) continue;
      const audio = r.audio(clip.src),
        identity = audio.kind === 'blob' ? audio.hash : await fileHash(this.sourcePath(audio)),
        duration = durations.get(clip.src) ?? 0;
      sourceSeconds += duration;
      sources[clip.src] = {...audio, identity, duration};
    }
    if (sourceSeconds > RENDER_LIMITS.sourceSeconds)
      throw new DomainError(
        'too_large',
        413,
        'This mix uses more than six hours of distinct source recordings. Trim unused recordings and render again.',
      );
    const options: Payload['options'] = {
        format: v.format,
        normalize: v.normalize === true ? {...LOUDNESS_DEFAULTS} : v.normalize,
        sampleRate: v.sampleRate,
        bitrate: v.format === 'mp3' ? v.bitrate : null,
        ...(v.adBreakChapters ? {adBreakChapters: true} : {}),
      },
      estimate =
        v.format === 'wav'
          ? Math.ceil(project.duration * v.sampleRate) * 4 + 4096
          : Math.ceil((project.duration * v.bitrate * 1000) / 8) + 65536;
    if (estimate > RENDER_LIMITS.outputBytes)
      throw new DomainError('too_large', 413, 'This render would exceed the output size limit. Choose MP3.');
    const audibleAssets = new Set(
        project.segments.filter(s => s.gain > 0 && !project.muted.includes(s.speaker)).map(s => s.assetId),
      ),
      credits = [
        ...new Map(
          project.assets
            .filter(a => audibleAssets.has(a.id) && a.credit)
            .map(a => [a.credit!.id, a.credit as MusicCredit]),
        ).values(),
      ],
      tags: RenderTags = {
        title: project.episode,
        show: project.title,
        episodeId: r.episode,
        provenance: project.provenance,
        attribution: credits.length ? attributionText(credits) : '',
      },
      {chapters, adBreaks} = readMarkers(r.holders, project.duration, {adBreakChapters: v.adBreakChapters}),
      assets = await this.planAssets(v, r, project, plan, chapters, adBreaks),
      payload: Payload = {plan, sources, tags, chapters, adBreaks, options, ...(assets ? {assets} : {})},
      identity = {
        kernel: KERNEL_VERSION,
        encoder: ENCODER_VERSION,
        plan: {...plan, clips: plan.clips.map(c => ({...c, src: sources[c.src]?.identity ?? null}))},
        tags,
        chapters,
        adBreaks,
        options,
        // Only renders with assets carry this, so plain W5 renders keep their keys (and cache).
        ...(assets ? {assets} : {}),
      };
    if (assets) {
      const total = estimate + assetBytes(assets, v.sampleRate, v.bitrate, project.duration);
      if (total > RENDER_LIMITS.totalOutputBytes)
        throw new DomainError(
          'too_large',
          413,
          'These assets together would exceed the render size limit. Request fewer stems, clips or videos per render.',
        );
    }
    return {r, payload, key: sha(stableJSON(identity)), estimate};
  }

  /** The asset plan of a request: lanes, markers, caption cues, clips and video looks (null when none). */
  private async planAssets(
    v: z.output<typeof renderRequest>,
    r: ReturnType<Renders['resolve']>,
    project: Project,
    plan: RenderPlan,
    chapters: Chapter[],
    adBreaks: AdBreak[],
  ): Promise<AssetPlan | null> {
    const wantsVideo = !!v.video,
      burned = v.video?.captions === 'burned';
    if (!v.stems && !v.labels && !v.captions && !v.clips.length && !wantsVideo) return null;
    const assets: AssetPlan = {version: ASSETS_VERSION};
    if (v.stems) {
      const by = v.stems === true ? 'role' : v.stems.by,
        lanes = stemLanes(project, plan, by);
      if (!lanes.length) throw new Invalid('This mix has no audible clips to split into stems.', {code: 'no_stems'});
      if (lanes.length > MAX_STEM_LANES)
        throw new Invalid(`Stems are limited to ${MAX_STEM_LANES} lanes. Use stems: {by: "role"}.`, {
          code: 'too_many_stems',
        });
      assets.stems = {by, lanes};
    }
    if (v.labels) {
      const withNotes = v.labels !== true && v.labels.reviewNotes;
      assets.labels = markersDoc({
        project,
        episodeId: r.episode,
        chapters,
        adBreaks,
        notes: withNotes ? this.reviewLabels(r.episode, r.version, r.review, project.duration) : null,
      });
    }
    if (v.captions || burned) {
      const {cues, timing} = captionCues(project, (_segment, src) => this.heardWords(src));
      assets.cues = cues;
      assets.timing = timing;
      if (v.captions) assets.captions = true;
    }
    if (v.clips.length) {
      let total = 0;
      assets.clips = v.clips.map((c, i) => {
        const length = c.end - c.start;
        if (length < 0.5 || c.end > project.duration + 1e-6)
          throw new Invalid(
            `Clip ${i + 1} must be at least 0.5 s long and end within the episode (${project.duration.toFixed(2)} s).`,
            {code: 'invalid_clip'},
          );
        if (length > RENDER_LIMITS.clipSeconds)
          throw new Invalid(`Clips are limited to ${RENDER_LIMITS.clipSeconds / 60} minutes each.`, {
            code: 'invalid_clip',
          });
        total += length;
        const title = c.title ?? '',
          tail = title ? `-${slug(title).slice(0, 40)}` : '';
        return {
          name: `clip-${i + 1}${tail}`,
          start: c.start,
          end: c.end,
          title,
          fadeMs: c.fadeMs,
          format: c.format ?? v.format,
          ...(v.format === 'wav' && c.format === 'mp3' ? {bitrate: v.bitrate} : {}),
        };
      });
      if (total > RENDER_LIMITS.clipTotalSeconds)
        throw new Invalid(`Clips are limited to ${RENDER_LIMITS.clipTotalSeconds / 60} minutes per render.`, {
          code: 'invalid_clip',
        });
    }
    if (v.video) {
      const of = v.video.of ?? (assets.clips?.length ? 'clips' : 'episode');
      if (of !== 'episode' && !assets.clips?.length)
        throw new Invalid('A clip video needs clips: [{start, end}].', {code: 'invalid_video'});
      const seconds =
        (of === 'clips' ? 0 : project.duration) +
        (of === 'episode' ? 0 : (assets.clips ?? []).reduce((sum, c) => sum + c.end - c.start, 0));
      if (seconds > RENDER_LIMITS.videoSeconds)
        throw new DomainError(
          'too_large',
          413,
          `Videos are limited to ${RENDER_LIMITS.videoSeconds / 3600} hours per render (episode and clip videos together).`,
        );
      assets.video = {
        resolution: v.video.resolution,
        waveform: v.video.waveform,
        captions: v.video.captions,
        background: (v.video.background ?? DEFAULT_CARD).replace('#', '').toLowerCase(),
        artwork: v.video.artwork ? await this.artwork(v.video.artwork) : null,
        of,
      };
    }
    return assets;
  }
  /** The recognizer's timed words for a generated take (`app:/data/<job>.wav`), from its latest line check. */
  private heardWords(src: string): HeardWord[] | null {
    const job = /^app:\/data\/([a-f0-9-]{36})\.wav$/i.exec(src)?.[1];
    if (!job) return null;
    const row = this.db
      .query("SELECT result FROM line_checks WHERE job=? AND status='checked' ORDER BY updated DESC LIMIT 1")
      .get(job) as {result: string | null} | null;
    if (!row?.result) return null;
    try {
      const timed = (JSON.parse(row.result) as {timed?: HeardWord[]}).timed;
      return Array.isArray(timed) && timed.length ? timed : null;
    } catch {
      return null;
    }
  }
  /** Review notes for labels: the owner's notes in the rendered version, then agent notes (not dismissed). */
  private reviewLabels(
    episode: string,
    version: string | null,
    review: readonly {entityId?: string; at: number; end: number; kind: string; comment: string; deleted?: boolean}[],
    duration: number,
  ): ReviewLabel[] {
    // Shared suggestions travel in snapshots. Read their author from the source, never add that comment twice.
    const notes: ReviewLabel[] = [],
      authors = new Map<string, string>(),
      inSnapshot = new Set(review.map(n => n.entityId));
    let shared: Map<string, (typeof review)[number]> | undefined;
    const rows = this.db
      .query('SELECT id,version,label,payload FROM agent_review_notes WHERE episode=? ORDER BY created,rowid')
      .all(episode) as {id: string; version: string | null; label: string; payload: string}[];
    for (const row of rows) {
      const p = JSON.parse(row.payload) as {
        at: number;
        end: number;
        kind: string;
        comment: string;
        dismissed?: number;
        requestReview?: boolean;
        promoted?: boolean;
      };
      if (p.requestReview || p.promoted) {
        authors.set(row.id, row.label);
        // A snapshot may predate promotion (or the render may use generated audio without a snapshot).
        // Use the current feedback until a snapshot carries the marker, including edits and withdrawals.
        if (inSnapshot.has(row.id)) continue;
        shared ??= new Map(
          (this.db.query('SELECT data FROM episode_feedback_v2 WHERE episode=?').all(episode) as {data: string}[]).map(
            r => {
              const marker = JSON.parse(r.data);
              return [marker.entityId, marker];
            },
          ),
        );
      }
      if (p.dismissed || (row.version !== null && row.version !== version)) continue;
      const marker = p.requestReview || p.promoted ? shared?.get(row.id) : undefined;
      if (marker?.deleted) continue;
      const label = marker ?? p;
      notes.push({
        at: label.at,
        end: Math.max(label.at, label.end),
        kind: label.kind,
        comment: label.comment,
        from: row.label,
      });
    }
    for (const m of review) {
      if (m.deleted || !Number.isFinite(m.at)) continue;
      notes.push({
        at: m.at,
        end: Math.max(m.at, m.end ?? m.at),
        kind: m.kind,
        comment: m.comment ?? '',
        from: authors.get(m.entityId ?? '') ?? 'Owner',
      });
    }
    return notes
      .filter(n => n.at <= duration)
      .map(n => ({...n, end: Math.min(n.end, duration)}))
      .sort((a, b) => a.at - b.at)
      .slice(0, 2000);
  }
  /**
   * Video artwork from a public HTTPS URL (fetched once through the DNS-pinned public downloader) or a
   * `data:image/png|jpeg|webp;base64,` URL, checked with ffprobe and kept by content hash.
   */
  private async artwork(value: string): Promise<{sha256: string; ext: string}> {
    let bytes: Uint8Array;
    const data = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(value);
    if (data) bytes = new Uint8Array(Buffer.from(data[2], 'base64'));
    else {
      if (!/^https:\/\//i.test(value))
        throw new Invalid('Artwork must be a public https:// image URL or a data:image/… base64 URL.', {
          code: 'invalid_artwork',
        });
      try {
        const response = await (this.deps.download ?? publicAudioResponse)(value, RENDER_LIMITS.artworkBytes);
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        throw new Invalid(`The artwork could not be downloaded: ${message(error)}`, {code: 'artwork_unavailable'});
      }
    }
    if (!bytes.length || bytes.length > RENDER_LIMITS.artworkBytes)
      throw new Invalid('Artwork must be an image of at most 10 MiB.', {code: 'invalid_artwork'});
    const digest = createHash('sha256').update(bytes).digest('hex'),
      folder = join(this.dir, 'artwork'),
      known = ['png', 'jpg', 'webp'].find(ext => existsSync(join(folder, `${digest}.${ext}`)));
    if (known) return {sha256: digest, ext: known};
    await mkdir(folder, {recursive: true});
    const partial = join(folder, `${digest}.partial-${crypto.randomUUID()}`);
    try {
      await writeFile(partial, bytes);
      let stream: {codec_name?: string; width?: number; height?: number} | undefined;
      try {
        const probe = await runProcess(
          [
            'ffprobe',
            '-v',
            'error',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=codec_name,width,height',
            '-of',
            'json',
            partial,
          ],
          {timeoutMs: 20000, failure: 'unreadable'},
        );
        stream = (JSON.parse(probe.stdout) as {streams?: (typeof stream)[]}).streams?.[0];
      } catch {}
      const ext = {png: 'png', mjpeg: 'jpg', webp: 'webp'}[stream?.codec_name ?? ''],
        max = RENDER_LIMITS.artworkPixels;
      if (!ext || !stream?.width || !stream.height || stream.width > max || stream.height > max)
        throw new Invalid(`Artwork must be a PNG, JPEG or WebP image of at most ${max}×${max} pixels.`, {
          code: 'invalid_artwork',
        });
      await rename(partial, join(folder, `${digest}.${ext}`));
      return {sha256: digest, ext};
    } finally {
      await rm(partial, {force: true});
    }
  }

  // ---- Requests ---------------------------------------------------------------------------------

  /** Starts (or joins) a render. Owner renders and cache hits are unmetered. */
  async request(input: unknown, caller: RenderCaller) {
    const v = renderRequest.parse(input),
      {r, payload, key} = await this.prepare(v),
      existing = this.db.query('SELECT * FROM renders WHERE key=?').get(key) as Row | null,
      now = this.now();
    if (existing?.status === 'succeeded' && existsSync(this.file(existing)) && this.assetsPresent(existing)) {
      this.db.query('UPDATE renders SET accessed=? WHERE id=?').run(now, existing.id);
      return this.view(this.row(existing.id)!, {cached: true});
    }
    if (existing && (existing.status === 'queued' || existing.status === 'running'))
      return this.view(existing, {cached: false});
    const principal = caller.owner ? null : (caller.principal?.id ?? UNNAMED_AGENT);
    const id = this.db
      .transaction(() => {
        if (principal !== null) this.charge(principal, !!payload.assets?.video);
        if (existing) {
          this.db
            .query(
              "UPDATE renders SET status='queued',error=NULL,result=NULL,bytes=0,principal=?,payload=?,updated=?,accessed=? WHERE id=?",
            )
            .run(principal, JSON.stringify(payload), now, now, existing.id);
          return existing.id;
        }
        const fresh = crypto.randomUUID();
        this.db
          .query('INSERT INTO renders VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(
            fresh,
            key,
            r.episode,
            r.version,
            r.source,
            v.format,
            JSON.stringify(payload),
            'queued',
            principal,
            null,
            null,
            0,
            now,
            now,
            now,
          );
        return fresh;
      })
      .immediate();
    this.kick();
    return this.view(this.row(id)!, {cached: false});
  }
  private window(principal: string) {
    let window = this.hourly.get(principal);
    if (!window) {
      window = new HourlyWindow(this.quotas.principalPerHour, () => this.now());
      this.hourly.set(principal, window);
    }
    return window;
  }
  private charge(principal: string, video = false) {
    const active = (where: string, ...args: string[]) =>
      (
        this.db
          .query(`SELECT COUNT(*) AS n FROM renders WHERE status IN ('queued','running') AND ${where}`)
          .get(...args) as {n: number}
      ).n;
    if (active('principal=?', principal) >= this.quotas.principalActive)
      throw quotaExceeded(
        'count',
        `This credential already has ${this.quotas.principalActive} renders in progress. Poll get_render until they finish, then render again.`,
        {limit: this.quotas.principalActive, scope: 'principal'},
      );
    if (active('principal IS NOT NULL') >= this.quotas.totalActive)
      throw quotaExceeded('count', 'Too many agent renders are in progress on this service. Try again shortly.', {
        limit: this.quotas.totalActive,
        scope: 'service',
      });
    if (video) {
      let window = this.videoHourly.get(principal);
      if (!window) {
        window = new HourlyWindow(this.quotas.principalVideoPerHour, () => this.now());
        this.videoHourly.set(principal, window);
      }
      this.window(principal).check('Episode renders');
      window.take('Episode videos');
    }
    this.window(principal).take('Episode renders');
  }

  /** Status, result and (when finished) a signed download link valid for `ttlSeconds`. */
  get(id: string, ttlSeconds: number = RENDER_LIMITS.linkSeconds) {
    const row = this.row(id);
    if (!row) throw new NotFound('Render not found. Start one with render_episode_mix.');
    if (row.status === 'succeeded' && (!existsSync(this.file(row)) || !this.assetsPresent(row))) {
      this.db.query("UPDATE renders SET status='expired',bytes=0 WHERE id=?").run(id);
      return this.view(this.row(id)!, {ttlSeconds});
    }
    if (row.status === 'succeeded') this.db.query('UPDATE renders SET accessed=? WHERE id=?').run(this.now(), id);
    return this.view(row, {ttlSeconds});
  }
  /** True when every asset file a finished render listed is still on disk. */
  private assetsPresent(row: Row) {
    const artifacts = row.result ? ((JSON.parse(row.result) as Result).artifacts ?? []) : [];
    return artifacts.every(a => existsSync(join(this.assetDir(row), a.name)));
  }
  /**
   * The project a render's source laid out (round 6 audit findings): the cloud version, else the generated
   * audio's layout. Null when it can no longer be read.
   */
  sourceProject(episode: string, version: string | null): Project | null {
    try {
      if (version) return currentProject(openDocument(this.deps.sync.versions.get(version).snapshot.document));
      const ep = this.deps.production.episode(episode);
      return ep.status === 'ready_for_review' ? episodeProject(ep) : null;
    } catch {
      return null;
    }
  }
  /** The finished file and frozen plan of a render (W12 audio audits), or null when unknown. */
  info(id: string) {
    const row = this.row(id);
    if (!row) return null;
    const payload = JSON.parse(row.payload) as Payload,
      path = this.file(row);
    return {
      id: row.id,
      key: row.key,
      episode: row.episode,
      version: row.version,
      status: row.status,
      format: row.format,
      path: row.status === 'succeeded' && existsSync(path) ? path : null,
      plan: payload.plan,
    };
  }
  private liveness(row: Row) {
    let liveVersion: string | null = null;
    try {
      liveVersion = this.deps.sync.versions.head(row.episode);
    } catch {
      liveVersion = null;
    }
    return {liveVersion, isLive: row.version ? row.version === liveVersion : null};
  }
  private view(row: Row, options: {cached?: boolean; ttlSeconds?: number} = {}) {
    const payload = JSON.parse(row.payload) as Payload,
      result = row.result ? (JSON.parse(row.result) as Result) : null,
      done = row.status === 'succeeded',
      ttl = options.ttlSeconds ?? RENDER_LIMITS.linkSeconds,
      link = done ? this.link(row.id, ttl) : null,
      ext = row.format,
      base = `${slug(payload.tags.show)}-${slug(payload.tags.title)}`,
      artifacts = done
        ? [
            {
              name: `mix.${ext}`,
              kind: 'mix' as ArtifactKind,
              mimeType: mimeOf(`mix.${ext}`),
              filename: `${base}.${ext}`,
              bytes: row.bytes - (result?.artifacts ?? []).reduce((sum, a) => sum + a.bytes, 0),
              duration: payload.plan.duration,
              downloadUrl: link!.url,
              expiresAt: link!.expiresAt,
              fileURL: new URL(`/v1/renders/${row.id}/file`, this.deps.origin).href,
            },
            ...(result?.artifacts ?? []).map(a => {
              const signed = this.link(row.id, ttl, a.name);
              return {
                ...a,
                mimeType: mimeOf(a.name),
                filename: `${base}-${a.name}`,
                downloadUrl: signed.url,
                expiresAt: signed.expiresAt,
                fileURL: new URL(`/v1/renders/${row.id}/artifacts/${a.name}`, this.deps.origin).href,
              };
            }),
          ]
        : [];
    return {
      renderId: row.id,
      status: row.status,
      ...(options.cached === undefined ? {} : {cached: options.cached}),
      progress: done ? 1 : row.status === 'running' ? (this.progress.get(row.id) ?? 0) : 0,
      episodeId: row.episode,
      versionId: row.version,
      source: row.source,
      // DEV-44: whether this render is of the live episode (what every device plays) as of this read. A render of
      // generated audio (no live version then) is null: it is not a version of the timeline.
      ...this.liveness(row),
      format: row.format,
      mimeType: ext === 'mp3' ? 'audio/mpeg' : 'audio/wav',
      filename: `${slug(payload.tags.show)}-${slug(payload.tags.title)}.${ext}`,
      sampleRate: payload.options.sampleRate,
      bitrate: payload.options.bitrate,
      normalize: loudnessTarget(payload.options.normalize),
      duration: payload.plan.duration,
      title: payload.tags.title,
      show: payload.tags.show,
      chapters: payload.chapters,
      adBreaks: payload.adBreaks ?? [],
      adBreakChapters: !!payload.options.adBreakChapters,
      ...this.adSpacing(row.episode, payload),
      attribution: payload.tags.attribution,
      bytes: row.bytes,
      peak: result?.peak ?? null,
      clipped: result?.clipped ?? null,
      limited: result?.limited ?? null,
      loudness: result?.loudness ?? null,
      error: row.error,
      created: row.created,
      updated: row.updated,
      downloadUrl: link?.url ?? null,
      expiresAt: link?.expiresAt ?? null,
      fileURL: done ? new URL(`/v1/renders/${row.id}/file`, this.deps.origin).href : null,
      artifacts,
      assets: payload.assets ? assetSummary(payload.assets) : null,
      next:
        row.status === 'succeeded'
          ? 'Download downloadUrl before expiresAt (no credential needed), or fileURL with your bearer credential. Call get_render again for a fresh link.'
          : row.status === 'failed' || row.status === 'expired'
            ? 'Call render_episode_mix again with the same arguments to render it again.'
            : 'Poll get_render until status is succeeded.',
    };
  }

  /**
   * Exact program segments between this render's ad breaks, with spacing warnings under the episode's
   * show adPolicy (R3). Suggestions snap to the ends of speech in the rendered mix.
   */
  private adSpacing(episode: string, payload: Payload) {
    const breaks = (payload.adBreaks ?? []).map(b => b.at),
      duration = payload.plan.duration;
    let policy;
    try {
      policy = this.deps.production.adPolicyFor(episode);
    } catch {
      policy = adPolicy();
    }
    // Speech regions when the plan ducks music, else the ends of clips that are not ducked (voice).
    const ends = payload.plan.speech?.length
        ? payload.plan.speech.map(r => r.end)
        : payload.plan.clips.filter(c => !c.mix?.duck).map(c => c.start + c.sourceEnd - c.sourceStart),
      seams: Seam[] = [...new Set(ends.map(e => Math.round(e * 1000) / 1000))]
        .sort((a, b) => a - b)
        .filter(at => at < duration - 1)
        .map(at => ({at}));
    // R4: the end of speech just before a chapter starts (within 30 s) is a natural seam for a break.
    for (const chapter of payload.chapters ?? []) {
      if (chapter.start <= 0 || chapter.kind === 'ad-break') continue;
      const seam = seams.findLast(s => s.at <= chapter.start + 0.5 && s.at >= chapter.start - 30);
      if (seam && !seam.kind) Object.assign(seam, {kind: 'chapter' as const, label: chapter.title});
    }
    return {
      adSegments: breaks.length ? adSegments(duration, breaks) : [],
      warnings: adWarnings(duration, breaks, policy, seams, false),
    };
  }

  // ---- Signed links -----------------------------------------------------------------------------

  private key() {
    let value = this.deps.store.get<string>('render.signing-key');
    if (!value) {
      value = randomBytes(32).toString('base64url');
      this.deps.store.set('render.signing-key', value);
    }
    return Buffer.from(value, 'base64url');
  }
  /** The mix's signature covers `render:<id>:<expires>`; an artifact's also names the artifact. */
  private sign(id: string, expires: number, artifact?: string) {
    return createHmac('sha256', this.key())
      .update(artifact ? `render:${id}:${artifact}:${expires}` : `render:${id}:${expires}`)
      .digest('base64url');
  }
  link(id: string, ttlSeconds: number, artifact?: string) {
    const ttl = Math.max(60, Math.min(RENDER_LIMITS.maxLinkSeconds, Math.floor(ttlSeconds))),
      expires = this.now() + ttl * 1000,
      path = artifact ? `/v1/renders/${id}/artifacts/${artifact}/download` : `/v1/renders/${id}/download`;
    return {
      url: new URL(`${path}?expires=${expires}&sig=${this.sign(id, expires, artifact)}`, this.deps.origin).href,
      expiresAt: new Date(expires).toISOString(),
    };
  }
  private verify(id: string, url: URL, artifact?: string) {
    const expires = Number(url.searchParams.get('expires')),
      given = Buffer.from(url.searchParams.get('sig') ?? ''),
      now = this.now();
    const wanted = Number.isSafeInteger(expires) ? Buffer.from(this.sign(id, expires, artifact)) : Buffer.alloc(0);
    if (!wanted.length || given.length !== wanted.length || !timingSafeEqual(given, wanted))
      throw new Forbidden('This download link is invalid. Call get_render for a fresh link.', {code: 'invalid_link'});
    if (expires <= now || expires > now + (RENDER_LIMITS.maxLinkSeconds + 60) * 1000)
      throw new Forbidden('This download link has expired. Call get_render for a fresh link.', {code: 'link_expired'});
  }
  /** The finished file, with Range support. `signed` downloads carry their own capability. */
  async download(req: Request, id: string, url?: URL) {
    if (url) this.verify(id, url);
    const row = this.row(id);
    if (!row) throw new NotFound('Render not found.');
    const path = this.file(row);
    if (row.status !== 'succeeded' || !existsSync(path))
      throw new Conflict('This render is not finished or has expired. Call get_render.', {code: 'not_ready'});
    this.db.query('UPDATE renders SET accessed=? WHERE id=?').run(this.now(), id);
    const view = this.view(row);
    return serveFile(req, path, view.mimeType, view.filename, row.key);
  }
  /** One asset file of a finished render, with Range support. `url` carries a signed capability. */
  async downloadArtifact(req: Request, id: string, name: string, url?: URL) {
    if (url) this.verify(id, url, name);
    const row = this.row(id);
    if (!row) throw new NotFound('Render not found.');
    const result = row.result ? (JSON.parse(row.result) as Result) : null,
      artifact = result?.artifacts?.find(a => a.name === name),
      path = join(this.assetDir(row), name);
    if (row.status !== 'succeeded' || !artifact || !existsSync(path))
      throw new NotFound('This render has no such file, or it has expired. Call get_render.');
    this.db.query('UPDATE renders SET accessed=? WHERE id=?').run(this.now(), id);
    const payload = JSON.parse(row.payload) as Payload;
    return serveFile(
      req,
      path,
      mimeOf(name),
      `${slug(payload.tags.show)}-${slug(payload.tags.title)}-${name}`,
      `${row.key}-${name}`,
    );
  }

  // ---- Execution --------------------------------------------------------------------------------

  /** Requeues renders interrupted by a previous process and starts the queue. */
  resume() {
    this.stopped = false;
    const stale = this.now() - Math.max(RENDER_LIMITS.processMs, RENDER_LIMITS.videoProcessMs) - 60_000;
    this.db.query("UPDATE renders SET status='queued' WHERE status='running' AND updated<?").run(stale);
    this.kick();
  }
  kick() {
    if (this.stopped || this.pumping) return;
    this.pumping = this.pump()
      .catch(err => log.warn('Render queue stopped.', {task: 'render', err}))
      .finally(() => {
        this.pumping = null;
      });
  }
  /** Resolves when no render is queued or running in this process (tests and shutdown). */
  async drain() {
    while (this.pumping) await this.pumping;
  }
  /** Stops picking up work and lets the current render stop at its next block. */
  async stop() {
    this.stopped = true;
    await this.drain();
    await this.clearDecodeCache();
  }
  private get decodeCacheDir() {
    return join(this.dir, 'decode-cache');
  }
  private releaseDecodeEntry(entry: DecodeCacheEntry) {
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.evicted && entry.refs === 0) {
      rm(entry.path, {force: true}).catch(() => {});
    }
  }
  private async discardDecode(entry: DecodeCacheEntry) {
    if (this.decodeCache.get(entry.key) !== entry) return;
    this.decodeCache.delete(entry.key);
    this.decodeCacheBytes -= entry.bytes;
    clearTimeout(entry.expiry);
    entry.evicted = true;
    if (!entry.refs) await rm(entry.path, {force: true}).catch(() => {});
  }
  private evictDecodeCache(now: number) {
    for (const entry of this.decodeCache.values()) {
      if (
        now - entry.lastUsed >= DECODE_CACHE_TTL_MS ||
        this.decodeCache.size > DECODE_CACHE_MAX_ENTRIES ||
        this.decodeCacheBytes > DECODE_CACHE_MAX_BYTES
      )
        void this.discardDecode(entry);
    }
  }
  private async clearDecodeCache() {
    // Other server instances or active readers may still be using the directory.
    await Promise.all(Array.from(this.decodeCache.values(), entry => this.discardDecode(entry)));
  }
  private async pump() {
    while (!this.stopped) {
      const next = this.db
        .query("SELECT * FROM renders WHERE status='queued' ORDER BY created,rowid LIMIT 1")
        .get() as Row | null;
      if (!next) return;
      const claimed = this.db
        .query("UPDATE renders SET status='running',updated=? WHERE id=? AND status='queued'")
        .run(this.now(), next.id).changes;
      if (claimed) await this.run(next);
    }
  }
  private async run(row: Row) {
    const work = join(this.dir, 'work', row.id),
      output = this.file(row),
      partial = output + '.partial-' + crypto.randomUUID(),
      payload = JSON.parse(row.payload) as Payload,
      deadline = Date.now() + (payload.assets?.video ? RENDER_LIMITS.videoProcessMs : RENDER_LIMITS.processMs);
    this.progress.set(row.id, 0);
    try {
      const plan = samplePlan(payload.plan),
        assets = payload.assets,
        share = assets ? 0.4 : 0.9;
      await mkdir(work, {recursive: true});
      await mkdir(join(this.dir, 'files'), {recursive: true});
      const decoded = await this.decode(payload, work, deadline);
      const master = join(work, 'master.wav'),
        lanes = (assets?.stems?.lanes ?? []).map(l => ({
          name: l.name,
          clips: new Set(l.clips),
          path: join(work, `lane-${l.name}.wav`),
        })),
        stats = await this.mix(row.id, plan, decoded, master, deadline, lanes, share);
      const delivered = await encode(master, partial, payload, work, deadline);
      let artifacts: Artifact[] | undefined;
      if (assets) {
        const out = join(work, 'out');
        await mkdir(out, {recursive: true});
        artifacts = await this.writeAssets(row.id, payload, assets, {work, out, master, delivered, lanes, deadline});
        await rm(this.assetDir(row), {recursive: true, force: true});
        await rename(out, this.assetDir(row));
      }
      await rename(partial, output);
      const bytes = (await stat(output)).size + (artifacts ?? []).reduce((sum, a) => sum + a.bytes, 0),
        result: Result = {
          frames: plan.frames,
          peak: stats.peak,
          clipped: stats.clipped,
          limited: stats.limited ?? 0,
          loudness: delivered.loudness,
          ...(artifacts ? {artifacts} : {}),
          ...(lanes.length ? {stems: Object.fromEntries(lanes.map((l, i) => [l.name, stats.lanes[i]]))} : {}),
        };
      this.db
        .query("UPDATE renders SET status='succeeded',result=?,bytes=?,updated=?,accessed=? WHERE id=?")
        .run(JSON.stringify(result), bytes, this.now(), this.now(), row.id);
      this.enforceBudget(row.id);
    } catch (error) {
      if (this.stopped) {
        this.db.query("UPDATE renders SET status='queued',updated=? WHERE id=?").run(this.now(), row.id);
      } else {
        log.warn('Render failed.', {task: 'render', render: row.id, err: error});
        this.db
          .query("UPDATE renders SET status='failed',error=?,updated=? WHERE id=?")
          .run(message(error).slice(0, 500), this.now(), row.id);
      }
    } finally {
      this.progress.delete(row.id);
      await rm(work, {recursive: true, force: true});
      await rm(partial, {force: true});
    }
  }
  private check(deadline: number) {
    if (this.stopped) throw new Error('The service is stopping; this render will resume.');
    if (Date.now() > deadline) throw new Error('Rendering timed out.');
  }
  /** Decodes each audible source once to 44.1 kHz stereo PCM16 (mono is duplicated at unity). */
  private async decode(payload: Payload, work: string, deadline: number) {
    return this.decodeInputs(
      Object.entries(payload.sources).map(([key, source]) => ({key, input: this.sourcePath(source)})),
      work,
      deadline,
    );
  }

  /** Resolve the same scoped project as an export, without scheduling an export. */
  analysisSource(input: {episodeId?: string; versionId?: string}) {
    const r = this.resolve(renderRequest.parse({...input, format: 'wav'}));
    return {
      episodeId: r.episode,
      versionId: r.version,
      project: r.project,
      assertRecordings: (sources: string[]) => {
        for (const src of new Set(sources))
          if (!existsSync(this.sourcePath(r.audio(src))))
            throw new Conflict('A recording in the selected lines is unavailable.', {code: 'recording_unavailable'});
      },
      check: (deadline: number) => this.check(deadline),
      decode: (
        windows: {key: string; src: string; start: number; duration: number}[],
        work: string,
        deadline: number,
        signal?: AbortSignal,
      ) =>
        this.decodeAnalysisInputs(
          windows.map(({src, ...w}) => ({...w, input: this.sourcePath(r.audio(src))})),
          work,
          deadline,
          signal,
        ),
    };
  }

  private async probeChannels(input: string, header: AudioHeaderInfo | null) {
    if (header) return header.channels;
    const probe = await runProcess(
      ['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', input],
      {timeoutMs: 20000, failure: 'A source recording could not be read.'},
    );
    return Number(probe.stdout.trim());
  }

  private async decodeSingleToRaw(
    input: string,
    raw: string,
    start: number | undefined,
    duration: number | undefined,
    header: AudioHeaderInfo | null,
    deadline: number,
  ) {
    if (header?.kind === 'pcm16-wav' && header.channels === 1) {
      const startFrame = start ? Math.round(start * RATE) : 0;
      const avail = Math.max(0, header.totalFrames - startFrame);
      const maxFrames = Math.ceil((duration ?? RENDER_LIMITS.seconds + 1) * RATE);
      await upmixMonoWav(input, header.dataStart, startFrame, Math.min(avail, maxFrames), raw);
      return;
    }
    // Mono is duplicated into both channels at unity, as Core Audio's converter does natively;
    // ffmpeg's default upmix would attenuate it by 3 dB.
    const channels = await this.probeChannels(input, header);
    await runProcess(
      [
        'ffmpeg',
        '-v',
        'error',
        '-nostdin',
        '-y',
        ...(start ? ['-ss', String(start)] : []),
        '-i',
        input,
        '-t',
        String(duration ?? RENDER_LIMITS.seconds + 1),
        '-ar',
        String(RATE),
        ...(channels === 1 ? ['-af', 'pan=stereo|c0=c0|c1=c0'] : ['-ac', '2']),
        '-c:a',
        'pcm_s16le',
        '-f',
        's16le',
        raw,
      ],
      {
        timeoutMs: Math.max(1000, deadline - Date.now()),
        failure: 'A source recording could not be decoded.',
        timeout: 'Rendering timed out.',
      },
    );
  }

  /** Decodes analysis source windows with direct 44.1 kHz stereo WAV reads and a bounded, stat-validated PCM cache. */
  private async decodeAnalysisInputs(
    entries: {key: string; input: string; start?: number; duration?: number}[],
    work: string,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<Map<string, DecodedAnalysisFile>> {
    const decoded = new Map<string, DecodedAnalysisFile>();
    const leased: (() => void)[] = [];
    const pin = (entry: DecodeCacheEntry): DecodedAnalysisFile => {
      entry.refs++;
      entry.lastUsed = this.now();
      if (!entry.evicted) {
        clearTimeout(entry.expiry);
        entry.expiry = setTimeout(() => void this.discardDecode(entry), DECODE_CACHE_TTL_MS);
        entry.expiry.unref();
      }
      let done = false;
      const release = () => {
        if (done) return;
        done = true;
        this.releaseDecodeEntry(entry);
      };
      leased.push(release);
      return {path: entry.path, frames: entry.frames, release};
    };
    let next = 0;
    const worker = async () => {
      while (next < entries.length && !signal?.aborted) {
        const {key: src, input, start = 0, duration} = entries[next],
          index = next++;
        this.check(deadline);
        let st;
        try {
          st = await stat(input);
        } catch {
          throw new Error('A source recording is missing on the service.');
        }
        const header = await inspectAudioHeader(input, st.size);
        // Fast path: 44.1 kHz stereo PCM16 WAV can be read directly with zero decode or disk copy.
        if (header?.kind === 'pcm16-wav' && header.channels === 2) {
          const startFrames = Math.round(start * RATE);
          const avail = Math.max(0, header.totalFrames - startFrames);
          const maxFrames = Math.ceil((duration ?? RENDER_LIMITS.seconds + 1) * RATE);
          decoded.set(src, {
            path: input,
            frames: Math.min(avail, maxFrames),
            byteOffset: header.dataStart + startFrames * 4,
          });
          continue;
        }
        const dur = duration ?? RENDER_LIMITS.seconds + 1;
        const sig = `${input}\0${st.size}\0${st.mtimeMs}\0${st.ino}`;
        const cacheKey = `${sig}\0${start}`;
        const now = this.now();
        this.evictDecodeCache(now);
        const existing = this.decodeCache.get(cacheKey);
        if (existing && !existing.evicted && existing.duration >= dur - 1e-6 && existsSync(existing.path)) {
          // Refresh LRU position.
          this.decodeCache.delete(cacheKey);
          this.decodeCache.set(cacheKey, existing);
          decoded.set(src, pin(existing));
          continue;
        }
        const inflight = this.decodeInFlight.get(cacheKey);
        if (inflight) {
          const entry = await inflight;
          if (!entry.evicted && entry.duration >= dur - 1e-6 && existsSync(entry.path)) {
            decoded.set(src, pin(entry));
            continue;
          }
        }
        // Cache miss: decode into decodeCacheDir (or `work` if service is stopping).
        const canCache = !this.stopped;
        const raw = canCache
          ? join(this.decodeCacheDir, `${crypto.randomUUID()}.s16`)
          : join(work, `source-${index}.s16`);
        if (!canCache) {
          await this.decodeSingleToRaw(input, raw, start || undefined, duration, header, deadline);
          decoded.set(src, {path: raw, frames: Math.floor((await stat(raw)).size / 4)});
          continue;
        }
        const build = (async (): Promise<DecodeCacheEntry> => {
          await mkdir(this.decodeCacheDir, {recursive: true, mode: 0o700});
          try {
            await this.decodeSingleToRaw(input, raw, start || undefined, duration, header, deadline);
            const rawStat = await stat(raw);
            const entry: DecodeCacheEntry = {
              key: cacheKey,
              duration: dur,
              path: raw,
              frames: Math.floor(rawStat.size / 4),
              bytes: rawStat.size,
              lastUsed: this.now(),
              refs: 0,
              evicted: false,
            };
            if (this.stopped || entry.bytes > DECODE_CACHE_MAX_BYTES) {
              entry.evicted = true;
              return entry;
            }
            const prev = this.decodeCache.get(cacheKey);
            if (prev) void this.discardDecode(prev);
            this.decodeCache.set(cacheKey, entry);
            this.decodeCacheBytes += entry.bytes;
            this.evictDecodeCache(entry.lastUsed);
            return entry;
          } catch (error) {
            await rm(raw, {force: true}).catch(() => {});
            throw error;
          }
        })();
        this.decodeInFlight.set(cacheKey, build);
        try {
          const entry = await build;
          decoded.set(src, pin(entry));
        } finally {
          if (this.decodeInFlight.get(cacheKey) === build) this.decodeInFlight.delete(cacheKey);
        }
      }
    };
    const workers = await Promise.allSettled(
      Array.from({length: Math.min(DECODE_CONCURRENCY, entries.length)}, worker),
    );
    const failure = workers.find(w => w.status === 'rejected');
    if (failure) {
      for (const release of leased) release();
      throw failure.reason;
    }
    return decoded;
  }

  private async decodeInputs(
    entries: {key: string; input: string; start?: number; duration?: number}[],
    work: string,
    deadline: number,
  ) {
    const decoded = new Map<string, {path: string; frames: number}>();
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const {key: src, input, start, duration} = entries[next],
          index = next++;
        this.check(deadline);
        const raw = join(work, `source-${index}.s16`);
        let st;
        try {
          st = await stat(input);
        } catch {
          throw new Error('A source recording is missing on the service.');
        }
        const header = await inspectAudioHeader(input, st.size);
        await this.decodeSingleToRaw(input, raw, start, duration, header, deadline);
        decoded.set(src, {path: raw, frames: Math.floor((await stat(raw)).size / 4)});
      }
    };
    // Wait for peers before the caller removes the scratch directory on a failed decode.
    const workers = await Promise.allSettled(
      Array.from({length: Math.min(DECODE_CONCURRENCY, entries.length)}, worker),
    );
    const failure = workers.find(w => w.status === 'rejected');
    if (failure) throw failure.reason;
    return decoded;
  }
  /** The master mix: a 44.1 kHz stereo PCM16 WAV written block by block (bounded memory). */
  private async mix(
    id: string,
    plan: SamplePlan,
    sources: Map<string, {path: string; frames: number}>,
    path: string,
    deadline: number,
    lanes: {clips: Set<string>; path: string}[] = [],
    share = 0.9,
  ) {
    const audible = plan.clips.filter(c => c.gain > 0),
      slack = Math.round(RATE / 100);
    for (const clip of audible) {
      const source = sources.get(clip.src);
      if (!source || clip.sourceStart + clip.length > source.frames + slack)
        throw new Error('A clip extends beyond its source recording.');
    }
    const target = await open(path, 'w'),
      handles = new Map<string, FileHandle>(),
      mixed = new Float32Array(BLOCK * 2),
      pcm = new Int16Array(BLOCK * 2),
      scratch = new Uint8Array(BLOCK * 4),
      stats: {peak: number; clipped: number; limited?: number} = {peak: 0, clipped: 0, limited: 0},
      // Stems: each lane is mixed into its own buffer as well as the master, so the master stays
      // bit-identical to a plain render and the lanes sum to it before the master guard.
      laneOf = new Map<string, number>(),
      laneTargets: FileHandle[] = [],
      laneMixed = lanes.map(() => new Float32Array(BLOCK * 2)),
      laneStats = lanes.map(() => ({peak: 0, clipped: 0, limited: 0}));
    lanes.forEach((lane, i) => {
      for (const clip of lane.clips) laneOf.set(clip, i);
    });
    const handle = async (file: string) => {
      const cached = handles.get(file);
      if (cached) {
        handles.delete(file);
        handles.set(file, cached);
        return cached;
      }
      if (handles.size >= OPEN_FILES) {
        const [oldest, fh] = handles.entries().next().value!;
        handles.delete(oldest);
        await fh.close();
      }
      const fh = await open(file, 'r');
      handles.set(file, fh);
      return fh;
    };
    try {
      await target.write(wavHeader(plan.frames), 0, 44, 0);
      for (const lane of lanes) {
        const fh = await open(lane.path, 'w');
        laneTargets.push(fh);
        await fh.write(wavHeader(plan.frames), 0, 44, 0);
      }
      for (let at = 0; at < plan.frames; at += BLOCK) {
        this.check(deadline);
        const count = Math.min(BLOCK, plan.frames - at),
          block = mixed.subarray(0, count * 2);
        block.fill(0);
        for (const lane of laneMixed) lane.fill(0, 0, count * 2);
        for (const clip of audible) {
          const window = clipWindow(clip, at, count);
          if (!window) continue;
          const source = sources.get(clip.src)!,
            position = clip.sourceStart + window.first - clip.start;
          let available = Math.max(0, Math.min(window.end - window.first, source.frames - position));
          if (available > 0) {
            const {bytesRead} = await (await handle(source.path)).read(scratch, 0, available * 4, position * 4);
            available = Math.floor(bytesRead / 4);
          }
          const read = new Int16Array(scratch.buffer, 0, available * 2);
          mixClip(block, at, clip, window.first, read, available, plan.speech, plan.origin);
          const lane = laneOf.get(clip.id);
          if (lane !== undefined)
            mixClip(laneMixed[lane], at, clip, window.first, read, available, plan.speech, plan.origin);
        }
        const samples = pcm.subarray(0, count * 2);
        applyMaster(block, plan.master);
        toPcm16(block, samples, stats);
        await target.write(new Uint8Array(pcm.buffer, 0, count * 4), 0, count * 4, 44 + at * 4);
        for (let i = 0; i < lanes.length; i++) {
          applyMaster(laneMixed[i].subarray(0, count * 2), plan.master);
          toPcm16(laneMixed[i].subarray(0, count * 2), samples, laneStats[i]);
          await laneTargets[i].write(new Uint8Array(pcm.buffer, 0, count * 4), 0, count * 4, 44 + at * 4);
        }
        this.progress.set(id, Math.min(share, ((at + count) / plan.frames) * share));
        if ((at / BLOCK) % 64 === 0) this.db.query('UPDATE renders SET updated=? WHERE id=?').run(this.now(), id);
      }
    } finally {
      await target.close();
      for (const fh of laneTargets) await fh.close();
      for (const fh of handles.values()) await fh.close();
    }
    return {...stats, lanes: laneStats.map(l => Math.round(l.peak * 1e6) / 1e6)};
  }

  /** Writes the requested asset files into `out` and lists them (stems, labels, captions, clips, videos). */
  private async writeAssets(
    id: string,
    payload: Payload,
    assets: AssetPlan,
    at: {
      work: string;
      out: string;
      master: string;
      delivered: Delivered;
      lanes: {name: string; path: string}[];
      deadline: number;
    },
  ): Promise<Artifact[]> {
    const {work, out, deadline} = at,
      {sampleRate, bitrate} = payload.options,
      artifacts: Artifact[] = [],
      run = (args: string[], failure: string, options: {heavy?: boolean; cwd?: string} = {}) => {
        this.check(deadline);
        return runProcess(
          [...(options.heavy ? ['nice', '-n', '10'] : []), 'ffmpeg', '-v', 'error', '-nostdin', '-y', ...args],
          {
            timeoutMs: Math.max(1000, deadline - Date.now()),
            failure,
            timeout: 'Rendering timed out.',
            cwd: options.cwd,
          },
        );
      },
      add = async (artifact: Omit<Artifact, 'bytes'>) => {
        artifacts.push({...artifact, bytes: (await stat(join(out, artifact.name))).size});
      },
      steps =
        (assets.stems?.lanes.length ?? 0) +
        (assets.clips?.length ?? 0) * (assets.video && assets.video.of !== 'episode' ? 2 : 1) +
        (assets.video && assets.video.of !== 'clips' ? 4 : 0) +
        1;
    let done = 0;
    const step = () => this.progress.set(id, Math.min(0.99, 0.4 + (0.59 * ++done) / steps));
    const lanes = new Map((assets.stems?.lanes ?? []).map(l => [l.name, l]));
    for (const lane of at.lanes) {
      const name = `stem-${lane.name}.wav`;
      if (sampleRate === RATE) await rename(lane.path, join(out, name));
      else
        await run(
          ['-i', lane.path, '-ar', String(sampleRate), '-c:a', 'pcm_s16le', join(out, name)],
          'Writing a stem failed.',
        );
      await add({name, kind: 'stem', lane: lanes.get(lane.name)?.label ?? lane.name, duration: payload.plan.duration});
      step();
    }
    if (assets.labels) {
      await writeFile(join(out, 'labels.txt'), audacityLabels(assets.labels));
      await add({name: 'labels.txt', kind: 'labels'});
      await writeFile(join(out, 'markers.json'), `${JSON.stringify(assets.labels, null, 2)}\n`);
      await add({name: 'markers.json', kind: 'markers'});
    }
    if (assets.captions && assets.cues) {
      await writeFile(join(out, 'captions.srt'), srt(assets.cues));
      await add({name: 'captions.srt', kind: 'captions'});
      await writeFile(join(out, 'captions.vtt'), vtt(assets.cues));
      await add({name: 'captions.vtt', kind: 'captions'});
    }
    const video = assets.video,
      artwork = video?.artwork ? this.artworkPath(video.artwork) : null;
    if (artwork && !existsSync(artwork))
      throw new Error('The video artwork is no longer on the service. Render again.');
    const clipAudio: {clip: ClipPlan; path: string; length: number}[] = [];
    for (const clip of assets.clips ?? []) {
      const path = join(work, `${clip.name}.wav`),
        length = await cutClip(run, {
          source: at.delivered.source,
          rate: at.delivered.rate,
          start: clip.start,
          end: clip.end,
          fadeMs: clip.fadeMs,
          sampleRate,
          output: path,
        }),
        name = `${clip.name}.${clip.format}`,
        meta = join(work, `${clip.name}-metadata.txt`);
      await writeFile(
        meta,
        ffmetadata({...payload.tags, title: clip.title || `${payload.tags.title} (clip ${clipAudio.length + 1})`}, []),
      );
      await run(
        [
          '-i',
          path,
          '-i',
          meta,
          '-map',
          '0:a',
          '-map_metadata',
          '1',
          ...(clip.format === 'mp3' && at.delivered.compensation
            ? ['-af', `volume=${(-at.delivered.compensation).toFixed(2)}dB`]
            : []),
          ...(clip.format === 'mp3'
            ? [
                '-c:a',
                'libmp3lame',
                '-b:a',
                `${clip.bitrate ?? bitrate ?? DEFAULT_BITRATE}k`,
                '-id3v2_version',
                '3',
                '-write_xing',
                '1',
                '-f',
                'mp3',
              ]
            : ['-c:a', 'pcm_s16le', '-f', 'wav']),
          join(out, name),
        ],
        'Encoding a clip failed.',
      );
      await add({name, kind: 'clip', start: clip.start, end: clip.end, title: clip.title, duration: length});
      clipAudio.push({clip, path, length});
      step();
    }
    if (video) {
      const look: VideoLook = {
          resolution: video.resolution,
          waveform: video.waveform,
          captions: video.captions,
          background: video.background,
        },
        cues = video.captions === 'burned' ? (assets.cues ?? []) : [],
        title = {show: payload.tags.show, episode: payload.tags.title};
      let shared: string | null = null;
      const background = async (name: string, subtitle?: string) => {
        if (artwork) {
          shared ??= await renderBackground(run, {work, name: 'artwork', look, artwork, title});
          return shared;
        }
        return renderBackground(run, {work, name, look, artwork: null, title: {...title, subtitle}});
      };
      if (video.of !== 'clips') {
        await renderVideo(run, {
          work,
          name: 'episode',
          look,
          background: await background('episode'),
          audio: at.delivered.source,
          duration: payload.plan.duration,
          cues,
          tags: payload.tags,
          chapters: payload.chapters,
          output: join(out, 'video.mp4'),
        });
        await add({name: 'video.mp4', kind: 'video', duration: payload.plan.duration, resolution: video.resolution});
        done += 3;
        step();
      }
      if (video.of !== 'episode')
        for (const {clip, path, length} of clipAudio) {
          const name = `${clip.name}.mp4`,
            chapters = payload.chapters
              .filter(c => c.end > clip.start && c.start < clip.end)
              .map(c => ({
                ...c,
                start: Math.max(0, c.start - clip.start),
                end: Math.min(clip.end, c.end) - clip.start,
              }));
          await renderVideo(run, {
            work,
            name: clip.name,
            look,
            background: await background(clip.name, clip.title || undefined),
            audio: path,
            duration: length,
            cues: shiftCues(cues, clip.start, clip.end),
            tags: {...payload.tags, title: clip.title || payload.tags.title},
            chapters,
            output: join(out, name),
          });
          await add({
            name,
            kind: 'clip-video',
            start: clip.start,
            end: clip.end,
            title: clip.title,
            duration: length,
            resolution: video.resolution,
          });
          step();
        }
    }
    return artifacts;
  }

  // ---- Retention --------------------------------------------------------------------------------

  /** Expires least recently used files beyond the retained-bytes budget (never `keep`). */
  private enforceBudget(keep: string) {
    const rows = this.db
      .query("SELECT id,key,format,bytes FROM renders WHERE status='succeeded' ORDER BY accessed,rowid")
      .all() as Pick<Row, 'id' | 'key' | 'format' | 'bytes'>[];
    let total = rows.reduce((sum, r) => sum + r.bytes, 0);
    for (const r of rows) {
      if (total <= this.quotas.retainedBytes) break;
      if (r.id === keep) continue;
      this.expire(r);
      total -= r.bytes;
    }
  }
  private expire(row: Pick<Row, 'id' | 'key' | 'format'>) {
    this.db.query("UPDATE renders SET status='expired',bytes=0,updated=? WHERE id=?").run(this.now(), row.id);
    void rm(this.file(row), {force: true}).catch(() => {});
    void rm(this.assetDir(row), {recursive: true, force: true}).catch(() => {});
  }
  /** Expires files unused for `staleAfterMs` and removes abandoned work directories. */
  async sweepStale(now = this.now()): Promise<SweepResult> {
    const cutoff = now - this.quotas.staleAfterMs,
      rows = this.db
        .query("SELECT id,key,format,bytes FROM renders WHERE status='succeeded' AND accessed<?")
        .all(cutoff) as Pick<Row, 'id' | 'key' | 'format' | 'bytes'>[],
      result: SweepResult = {removed: [], bytes: 0};
    for (const r of rows) {
      this.db.query("UPDATE renders SET status='expired',bytes=0,updated=? WHERE id=?").run(now, r.id);
      await rm(this.file(r), {force: true});
      await rm(this.assetDir(r), {recursive: true, force: true});
      result.removed.push(r.id);
      result.bytes += r.bytes;
    }
    const running = new Set(
      (this.db.query("SELECT id FROM renders WHERE status='running'").all() as {id: string}[]).map(r => r.id),
    );
    const work = await sweepStaleEntries(join(this.dir, 'work'), now - 24 * 3600 * 1000, name => !running.has(name));
    // Recover orphaned PCM after an unclean exit. Live entries expire on their own timer.
    this.evictDecodeCache(now);
    const live = new Set(Array.from(this.decodeCache.values(), entry => entry.path));
    const decoded = await sweepStaleEntries(
      this.decodeCacheDir,
      now - 24 * 3600 * 1000,
      name => name.endsWith('.s16') && !live.has(join(this.decodeCacheDir, name)),
    );
    // Artwork is only needed until its render finishes; a later request fetches it again.
    const pending = new Set(
        (
          this.db.query("SELECT payload FROM renders WHERE status IN ('queued','running')").all() as {payload: string}[]
        ).flatMap(r => {
          const art = (JSON.parse(r.payload) as Payload).assets?.video?.artwork;
          return art ? [`${art.sha256}.${art.ext}`] : [];
        }),
      ),
      art = existsSync(join(this.dir, 'artwork'))
        ? await sweepStaleEntries(join(this.dir, 'artwork'), now - 24 * 3600 * 1000, name => !pending.has(name))
        : {removed: [], bytes: 0};
    return {
      removed: [...result.removed, ...work.removed, ...decoded.removed, ...art.removed],
      bytes: result.bytes + work.bytes + decoded.bytes + art.bytes,
    };
  }
  /** Bytes retained by finished render files. */
  usage() {
    return (
      this.db.query("SELECT COALESCE(SUM(bytes),0) AS bytes FROM renders WHERE status='succeeded'").get() as {
        bytes: number;
      }
    ).bytes;
  }
}

const dB = (value: string | undefined) => {
  const n = Number(value);
  return value === undefined || !Number.isFinite(n) ? null : Math.round(n * 100) / 100;
};
/**
 * Encodes the master. With a loudness target: two-pass linear `loudnorm` (integrated + true peak),
 * then a 4× oversampled limiter only if the normalized audio still exceeds the true-peak ceiling,
 * then the output is measured again. An MP3 is decoded and measured after encoding, because
 * encoding moves its loudness (about 0.2 LU quiet) and raises peaks: when it is over the ceiling or more
 * than 0.1 LU off target, it is encoded again with a compensating pre-gain (`mp3Step`; up to three passes,
 * never delivered over the ceiling when an earlier pass held it).
 */
/** The encoded mix's post-loudness source (for clips and videos), its rate and the MP3 compensation (dB). */
type Delivered = {loudness: Result['loudness']; source: string; rate: number; compensation: number};
async function encode(
  master: string,
  output: string,
  payload: Payload,
  work: string,
  deadline: number,
): Promise<Delivered> {
  const {format, sampleRate, bitrate} = payload.options,
    target = loudnessTarget(payload.options.normalize),
    meta = join(work, 'metadata.txt'),
    timeoutMs = () => Math.max(1000, deadline - Date.now()),
    run = (args: string[], failure: string) =>
      runProcess(['ffmpeg', '-v', 'error', '-nostdin', '-y', ...args], {
        timeoutMs: timeoutMs(),
        failure,
        timeout: 'Rendering timed out.',
      });
  await writeFile(meta, ffmetadata(payload.tags, payload.chapters));
  let source = master,
    loudness: Result['loudness'] = null,
    compensation = 0;
  if (target) {
    const spec = `I=${target.lufs}:TP=${target.truePeak}:LRA=${LRA}`,
      {stderr} = await runProcess(
        [
          'ffmpeg',
          '-hide_banner',
          '-nostats',
          '-nostdin',
          '-i',
          master,
          '-af',
          `loudnorm=${spec}:print_format=json`,
          '-f',
          'null',
          '-',
        ],
        {timeoutMs: timeoutMs(), failure: 'Loudness measurement failed.', timeout: 'Rendering timed out.'},
      );
    const found = stderr.match(/\{[^{}]*"input_i"[^{}]*\}/g)?.at(-1),
      measured = found ? (JSON.parse(found) as Record<string, string>) : null,
      input = Number(measured?.input_i),
      base = {target: target.lufs, truePeakTarget: target.truePeak, limiter: false, mp3Compensation: 0};
    if (measured && Number.isFinite(input) && input > -70) {
      const normalized = join(work, 'normalized.wav');
      await run(
        [
          '-i',
          master,
          '-af',
          `loudnorm=${spec}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}` +
            `:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}` +
            `:offset=${measured.target_offset}:linear=true`,
          '-ar',
          String(sampleRate),
          '-c:a',
          'pcm_f32le',
          normalized,
        ],
        'Loudness normalization failed.',
      );
      source = normalized;
      let after = await measureLoudness(normalized, timeoutMs()),
        limiter = false;
      if (after.truePeak !== null && after.truePeak > target.truePeak) {
        // Oversampled 4× so the limiter sees inter-sample peaks; a 0.3 dB margin under the ceiling.
        const limited = join(work, 'limited.wav'),
          ceiling = Math.max(0.0625, 10 ** ((target.truePeak - 0.3) / 20));
        await run(
          [
            '-i',
            normalized,
            '-af',
            `aresample=${sampleRate * 4},alimiter=limit=${ceiling.toFixed(5)}:attack=1:release=50:level=false,aresample=${sampleRate}`,
            '-c:a',
            'pcm_f32le',
            limited,
          ],
          'True-peak limiting failed.',
        );
        source = limited;
        limiter = true;
        after = await measureLoudness(limited, timeoutMs());
      }
      loudness = {
        ...base,
        measured: input,
        truePeak: dB(measured.input_tp),
        input: {integrated: input, truePeak: dB(measured.input_tp), lra: dB(measured.input_lra)},
        output: after,
        limiter,
        applied: true,
      };
    } else loudness = {...base, measured: null, truePeak: null, input: null, output: null, applied: false};
  }
  const write = (gain: number) =>
    run(
      [
        '-i',
        source,
        '-i',
        meta,
        '-map',
        '0:a',
        '-map_metadata',
        '1',
        '-map_chapters',
        format === 'mp3' ? '1' : '-1',
        ...(gain ? ['-af', `volume=${gain.toFixed(2)}dB`] : []),
        '-ar',
        String(sampleRate),
        '-ac',
        '2',
        ...(format === 'mp3'
          ? ['-c:a', 'libmp3lame', '-b:a', `${bitrate}k`, '-id3v2_version', '3', '-write_xing', '1', '-f', 'mp3']
          : ['-c:a', 'pcm_s16le', '-f', 'wav']),
        output,
      ],
      'Encoding the render failed.',
    );
  await write(0);
  if (target && loudness?.applied) {
    // Decode and measure the delivered file. An MP3 more than 0.1 LU off target, or over the true-peak
    // ceiling, is encoded again with a compensating pre-gain (up or down, never past the ceiling).
    const before = await measureLoudness(output, timeoutMs()),
      within = (m: LoudnessMeasure) => m.truePeak === null || m.truePeak <= target.truePeak;
    let delivered = before,
      gain = 0,
      passes = 0,
      limitedBy: Mp3Compensation['limitedBy'] = null,
      safe = within(before) ? {gain: 0, measure: before} : null;
    while (format === 'mp3' && passes < MP3_PASSES) {
      const next = mp3Step(delivered, target);
      if (!next) break;
      limitedBy = next.limited ? 'truePeak' : null;
      const wanted = Math.round((gain + next.step) * 100) / 100;
      if (next.step === 0 || wanted === gain) break;
      gain = wanted;
      await write(gain);
      passes++;
      delivered = await measureLoudness(output, timeoutMs());
      if (within(delivered)) safe = {gain, measure: delivered};
    }
    // Never deliver an MP3 over the ceiling when an earlier encode held it.
    if (format === 'mp3' && !within(delivered) && safe && safe.gain !== gain) {
      gain = safe.gain;
      await write(gain);
      passes++;
      delivered = safe.measure;
      limitedBy = 'truePeak';
    }
    // Clips and videos reuse the delivered master: `compensation` is the dB taken off (the opposite of `gain`).
    compensation = -gain;
    loudness = {
      ...loudness,
      output: delivered,
      mp3Compensation: gain ? -gain : 0,
      ...(format === 'mp3' ? {compensation: {gainDb: gain, before, after: delivered, passes, limitedBy}} : {}),
    };
  }
  return {loudness, source, rate: source === master ? RATE : sampleRate, compensation};
}

/** Worst-case bytes of a render's assets (refused before work starts beyond `totalOutputBytes`). */
function assetBytes(assets: AssetPlan, sampleRate: number, bitrate: number, duration: number) {
  const pcm = (seconds: number) => Math.ceil(seconds * sampleRate) * 4 + 4096,
    clipSeconds = (assets.clips ?? []).reduce((sum, c) => sum + c.end - c.start, 0);
  let total = (assets.stems?.lanes.length ?? 0) * pcm(duration);
  for (const c of assets.clips ?? [])
    total += c.format === 'wav' ? pcm(c.end - c.start) : Math.ceil(((c.end - c.start) * bitrate * 1000) / 8) + 65536;
  if (assets.video) {
    if (assets.video.of !== 'clips') total += videoBytes(assets.video, duration);
    if (assets.video.of !== 'episode') total += videoBytes(assets.video, clipSeconds);
  }
  // Labels, markers and captions: about 200 bytes per line or cue.
  total += ((assets.labels?.lines.length ?? 0) + (assets.cues?.length ?? 0)) * 400 + 65536;
  return total;
}
/** What a render's assets were asked for (counts, not files). */
function assetSummary(assets: AssetPlan) {
  return {
    stems: assets.stems ? {by: assets.stems.by, lanes: assets.stems.lanes.map(l => l.name)} : null,
    labels: !!assets.labels,
    captions: !!assets.captions,
    cues: assets.cues?.length ?? 0,
    captionTiming: assets.timing ?? null,
    clips: (assets.clips ?? []).map(c => ({start: c.start, end: c.end, title: c.title, format: c.format})),
    video: assets.video
      ? {
          resolution: assets.video.resolution,
          waveform: assets.video.waveform,
          captions: assets.video.captions,
          of: assets.video.of,
          artwork: !!assets.video.artwork,
        }
      : null,
  };
}

// ---- HTTP -----------------------------------------------------------------------------------------

/** Signed downloads: the link itself is the (expiring) capability, so no credential is needed. */
export function renderPublicRoutes(renders: Renders): Route[] {
  const download = pattern(`/v1/renders/${ID}/download`),
    artifact = pattern(`/v1/renders/${ID}/artifacts/${ARTIFACT}/download`);
  return ['GET', 'HEAD'].flatMap(method => [
    route('public', method, download, ({req, url, params: [id]}) => renders.download(req, id, url)),
    route('public', method, artifact, ({req, url, params: [id, name]}) => renders.downloadArtifact(req, id, name, url)),
  ]);
}
/** Owner or agent (read scope, resource scoped) routes: start, read and download renders. */
export function renderRoutes(renders: Renders, resources: ResourceIndex): Route[] {
  const guard = (c: RenderCaller, targets: ScopeTarget[]) => {
    if (!c.owner && !c.principal?.scopes.includes('read')) throw new Forbidden('Read scope is required.');
    const scope = callerScope(c);
    if (scope) for (const target of targets) resources.assert(scope, target);
  };
  return [
    route('principal', 'POST', '/v1/renders', async ({req, owner, principal}) => {
      const body = await readJson(req),
        targets: ScopeTarget[] = [];
      if (body && typeof body === 'object') {
        if (typeof body.episodeId === 'string') targets.push({episode: body.episodeId});
        if (typeof body.versionId === 'string') targets.push({version: body.versionId});
      }
      guard({owner, principal}, targets);
      return json(await renders.request(body, {owner, principal}));
    }),
    route('principal', 'GET', pattern(`/v1/renders/${ID}`), ({url, owner, principal, params: [id]}) => {
      guard({owner, principal}, [{render: id}]);
      const ttl = url.searchParams.has('ttl') ? Number(url.searchParams.get('ttl')) : undefined;
      return json(renders.get(id, Number.isFinite(ttl) ? ttl : undefined));
    }),
    ...['GET', 'HEAD'].map(method =>
      route('principal', method, pattern(`/v1/renders/${ID}/file`), ({req, owner, principal, params: [id]}) => {
        guard({owner, principal}, [{render: id}]);
        return renders.download(req, id);
      }),
    ),
    ...['GET', 'HEAD'].map(method =>
      route(
        'principal',
        method,
        pattern(`/v1/renders/${ID}/artifacts/${ARTIFACT}`),
        ({req, owner, principal, params: [id, name]}) => {
          guard({owner, principal}, [{render: id}]);
          return renders.downloadArtifact(req, id, name);
        },
      ),
    ),
  ];
}

// ---- MCP ------------------------------------------------------------------------------------------

const renderView = out({
  renderId: zv4.string(),
  status: zv4.enum(['queued', 'running', 'succeeded', 'failed', 'expired']),
  progress: zv4.number(),
  episodeId: zv4.string(),
  versionId: zv4.string().nullable(),
  source: zv4.string(),
  format: zv4.string(),
  duration: zv4.number(),
  bytes: zv4.number(),
  error: zv4.string().nullable(),
  downloadUrl: zv4.string().nullable(),
  expiresAt: zv4.string().nullable(),
  fileURL: zv4.string().nullable(),
  loudness: zv4
    .unknown()
    .describe(
      'With normalize: {target, truePeakTarget, input, output: {integrated LUFS, truePeak dBTP, lra LU} of the delivered file (MP3 re-measured after encoding), limiter, mp3Compensation (dB taken off; negative when raised), compensation (MP3: {gainDb, before, after, passes, limitedBy}: an MP3 more than 0.1 LU off target is encoded again with a pre-gain, up or down, within the true-peak ceiling), applied}; else null.',
    ),
  chapters: zv4
    .array(out({start: zv4.number(), end: zv4.number(), title: zv4.string(), kind: zv4.string()}))
    .describe('MP3 chapters: [CHAPTER] cues only, unless adBreakChapters was requested.'),
  adBreaks: zv4
    .array(out({at: zv4.number(), label: zv4.string()}))
    .describe('Mid-roll ad-break seams as points in seconds (for example Spreaker mid-roll timestamps).'),
  artifacts: zv4
    .array(
      out({
        name: zv4.string(),
        kind: zv4.enum(['mix', 'stem', 'labels', 'markers', 'captions', 'clip', 'video', 'clip-video']),
        mimeType: zv4.string(),
        filename: zv4.string(),
        bytes: zv4.number(),
        downloadUrl: zv4.string(),
        expiresAt: zv4.string(),
        fileURL: zv4.string(),
      }),
    )
    .describe(
      'Every file of a succeeded render, the mix first: stems (stem-<lane>.wav), labels.txt (Audacity), markers.json, captions.srt/.vtt, clips (clip-<n>.mp3|wav), video.mp4 and clip videos, each with bytes, a signed downloadUrl (no credential, until expiresAt) and a bearer fileURL. Empty until succeeded.',
    ),
  adSegments: zv4
    .array(out({start: zv4.number(), end: zv4.number(), minutes: zv4.number()}))
    .describe('Program segments between the ad breaks of this mix, exact (empty without breaks).'),
  warnings: zv4
    .array(out({kind: zv4.string(), segment: zv4.number().int(), message: zv4.string(), suggestion: zv4.unknown()}))
    .describe(
      'Non-blocking ad-break spacing warnings under the show’s adPolicy (save_show), each saying where a break would balance the segments.',
    ),
});
export function renderTools(renders: Renders): ToolDefinition[] {
  return [
    defineTool({
      name: 'render_episode_mix',
      access: 'read',
      scope: v => {
        const targets: ScopeTarget[] = [];
        if (v.episodeId) targets.push({episode: v.episodeId});
        if (v.versionId) targets.push({version: v.versionId});
        if (!targets.length) throw new Invalid('Pass episodeId or versionId.', {code: 'missing_source'});
        return targets;
      },
      description:
        'Render an episode’s finished mix to a downloadable MP3 (CBR, ID3 title/show/episode tags and chapter markers from [CHAPTER] cues) or 16-bit WAV, exactly as the app mixes it: clip placement, trims, gain (up to +12 dB), mute, fades, gain automation (swells/dips) and music ducking with phrase hold, and the master gain (the mix’s master edit plus masterGainDb), through a master soft-clip guard (identity below −1 dBFS) so boosts cannot clip. Ad breaks are returned separately as adBreaks [{at, label}] (points, for mid-roll timestamps); adBreakChapters: true also writes them as chapters. Source: versionId (any version in get_episode_history, to hear the past), else the live episode (what every device plays; DEV-44), else its completed generated audio. liveVersion and isLive (false once live has moved on; null for generated audio) say whether the render is of the live episode, checked each time you read it. Rendering uses no provider and spends no credits. Returns a render task; poll get_render for status and a download link. Identical requests return the same cached render. normalize applies podcast loudness: −16 LUFS integrated with a −1.5 dBTP true-peak ceiling by default, or {lufs, truePeak}; get_render reports loudness.input and loudness.output (integrated LUFS, true peak dBTP, LRA) of the delivered file, measured after MP3 encoding and compensated to within 0.1 LU of target when the ceiling allows (off by default). Assets in the same render (each a file in get_render.artifacts with its own signed link, still free and cached by content): stems (one WAV per lane — voice, music, effects, or per speaker — aligned to 0 with the mix’s gain, automation, ducking and master gain, summing to the mix before the master guard and loudness), labels (an Audacity label track of chapters, ad breaks, gaps, line starts with speaker and first words, optional review notes, plus markers.json), captions (SRT and WebVTT from the clean line text: tags and [directions] removed, cues of at most two 42-character lines and 7 s, timed by local line-check words when checked, else proportionally), clips (audio excerpts of the delivered mix with short fades) and video (an MP4 for YouTube or Shorts: artwork or a colour title card, optional waveform and burned captions, chapter metadata; H.264 High yuv420p, AAC 192k, faststart).',
      annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
      input: zv4
        .object({
          episodeId: uuidArg().optional().describe('Episode to render (its published head, else generated audio).'),
          versionId: sha256().optional().describe('A cloud branch from list_sync_versions to render instead.'),
          format: zv4.enum(['mp3', 'wav']),
          normalize: zv4
            .union([
              zv4.boolean(),
              zv4
                .object({
                  lufs: zv4.number().min(-30).max(-10).optional().describe('Integrated target in LUFS. Default −16.'),
                  truePeak: zv4.number().min(-9).max(0).optional().describe('True-peak ceiling in dBTP. Default −1.5.'),
                })
                .strict(),
            ])
            .optional()
            .describe(
              'Loudness-normalize the master: true for −16 LUFS / −1.5 dBTP, or {lufs, truePeak}. Two-pass loudnorm, a 4× oversampled limiter only when needed, and the MP3 is re-measured after encoding: more than 0.1 LU off target (MP3 encoding lands about 0.2 LU quiet) or over the ceiling, it is encoded again with a compensating pre-gain, up or down, within the true-peak ceiling (get_render loudness.compensation reports before and after). Default false.',
            ),
          sampleRate: zv4
            .union([zv4.literal(44100), zv4.literal(48000)])
            .optional()
            .describe('Output sample rate. Default 44100 (the mix clock).'),
          bitrate: zv4
            .union([zv4.literal(128), zv4.literal(160), zv4.literal(192), zv4.literal(256), zv4.literal(320)])
            .optional()
            .describe(`MP3 constant bitrate in kbps. Default ${DEFAULT_BITRATE}.`),
          adBreakChapters: zv4
            .boolean()
            .optional()
            .describe('Also write ad breaks as MP3 chapters. Default false: chapters come from [CHAPTER] cues only.'),
          masterGainDb: zv4
            .number()
            .min(MIN_MASTER_DB)
            .max(MAX_MASTER_DB)
            .optional()
            .describe(
              'Headroom for this render: master gain in dB added to the mix’s own master gain (a master edit operation), applied to the summed mix before the soft-clip guard, stems and loudness normalization. The total must stay within −24 to +12 dB. Default 0. To keep it in the mix the app plays, propose {kind: "master", gainDb} instead.',
            ),
          stems: zv4
            .union([zv4.boolean(), zv4.object({by: zv4.enum(['role', 'speaker']).optional()}).strict()])
            .optional()
            .describe(
              'Also write one 16-bit WAV per lane at the output sample rate, aligned to 0 and as long as the mix: voice, music and effects (role), or one voice lane per speaker ({by: "speaker"}). Music stems are ducked exactly as heard. Lanes sum to the mix before the master soft-clip guard; they are not loudness-normalized. At most 16 lanes.',
            ),
          labels: zv4
            .union([zv4.boolean(), zv4.object({reviewNotes: zv4.boolean().optional()}).strict()])
            .optional()
            .describe(
              'Also write labels.txt (Audacity label track: start<TAB>end<TAB>label in seconds) with chapters, ad breaks (points), [GAP] silences, each spoken line (speaker: first words) and, with {reviewNotes: true}, review notes; plus markers.json with the same facts, full line texts and YouTube chapter timestamps.',
            ),
          captions: zv4
            .boolean()
            .optional()
            .describe(
              'Also write captions.srt and captions.vtt (speaker voice spans) from the clean script text at each line’s placed time. Cues: at most two lines of 42 characters and 7 s, broken at sentences. Words are timed by the local line check (check_episode_lines) when the line was checked, else proportionally across the line.',
            ),
          clips: zv4
            .array(
              zv4
                .object({
                  start: zv4.number().min(0).max(RENDER_LIMITS.seconds).describe('Mix seconds.'),
                  end: zv4.number().min(0).max(RENDER_LIMITS.seconds).describe('Mix seconds.'),
                  title: zv4.string().max(120).optional(),
                  fadeMs: zv4
                    .number()
                    .int()
                    .min(0)
                    .max(5000)
                    .optional()
                    .describe('Linear fade in and out. Default 50.'),
                  format: zv4.enum(['mp3', 'wav']).optional().describe('Default: the render format.'),
                })
                .strict(),
            )
            .max(RENDER_LIMITS.clips)
            .optional()
            .describe(
              'Audio clips of the delivered (normalized, if asked) mix: 0.5 s to 15 min each, 60 min in all, at most 20.',
            ),
          video: zv4
            .object({
              format: zv4.literal('mp4').optional(),
              resolution: zv4
                .enum(['1920x1080', '1080x1920', '1080x1080'])
                .optional()
                .describe('1920x1080 (YouTube, default), 1080x1920 (Shorts) or 1080x1080.'),
              artwork: zv4
                .string()
                .optional()
                .describe(
                  'A public https:// image URL or a data:image/png|jpeg|webp;base64 URL (≤ 10 MiB, ≤ 8192 px). It is fitted over a blurred fill. Without it, a colour card shows the show and episode titles.',
                ),
              waveform: zv4
                .boolean()
                .optional()
                .describe('Animated audio waveform (ffmpeg showwaves) along the bottom.'),
              captions: zv4
                .enum(['burned', 'none'])
                .optional()
                .describe('Burn the captions into the picture. Default none.'),
              of: zv4
                .enum(['episode', 'clips', 'both'])
                .optional()
                .describe('What to make videos of. Default: the clips when clips are given, else the episode.'),
              background: zv4.string().optional().describe('Title-card colour as #rrggbb. Default #14161f.'),
            })
            .strict()
            .optional()
            .describe(
              'Also write MP4 video: video.mp4 for the episode and/or clip-<n>.mp4 per clip, with chapter metadata. A still picture is 1 frame/s; burned captions 5 and a waveform 15. At most 2 hours of video per render; agents may request 4 video renders per hour.',
            ),
        })
        .strict(),
      output: renderView.extend({cached: zv4.boolean()}),
      handler: (v, c) => renders.request(v, {owner: c.owner, principal: c.principal}),
    }),
    defineTool({
      name: 'get_render',
      access: 'read',
      scope: v => ({render: v.renderId}),
      description:
        'Read a render started by render_episode_mix: status (queued, running, succeeded, failed, expired), progress, size, loudness and, once succeeded, downloadUrl (works without a credential until expiresAt) and fileURL (needs your bearer credential). artifacts lists every file of the render (the mix, stems, labels, markers, captions, clips and videos) with its size and its own signed downloadUrl. Ad-break spacing: adSegments [{start, end, minutes}] between the mix’s ad breaks and non-blocking warnings under the show’s adPolicy (save_show), each with a suggestion of where a break would balance the segments. Call again for fresh links.',
      annotations: {readOnlyHint: true},
      input: zv4
        .object({
          renderId: uuidArg(),
          ttlSeconds: zv4
            .number()
            .int()
            .min(60)
            .max(RENDER_LIMITS.maxLinkSeconds)
            .optional()
            .describe('Lifetime of downloadUrl in seconds (default 3600, at most 86400).'),
        })
        .strict(),
      output: renderView,
      handler: v => renders.get(v.renderId, v.ttlSeconds),
    }),
  ];
}

/** A file response with single-range support. */
async function serveFile(req: Request, path: string, mimeType: string, filename: string, etag: string) {
  const bytes = byteRange(req, (await stat(path)).size);
  if (bytes instanceof Response) return bytes;
  return new Response(req.method === 'HEAD' ? null : Bun.file(path).slice(bytes.start, bytes.end + 1), {
    status: bytes.status,
    headers: {
      ...bytes.headers,
      'Content-Type': mimeType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      ETag: '"' + etag + '"',
    },
  });
}

/** File downloads and on-demand WAV streams both accept one HTTP byte range. */
export function byteRange(req: Request, size: number, etag?: string) {
  const ifRange = req.headers.get('if-range'),
    range = etag && ifRange && ifRange !== etag ? null : req.headers.get('range'),
    match = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  let start = 0,
    end = size - 1;
  if (range) {
    if (!match || (!match[1] && !match[2]))
      return new Response(null, {status: 416, headers: {'Content-Range': `bytes */${size}`}});
    if (match[1]) {
      start = Number(match[1]);
      end = match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    } else start = Math.max(0, size - Number(match[2]));
    if (start > end || start >= size)
      return new Response(null, {status: 416, headers: {'Content-Range': `bytes */${size}`}});
  }
  return {
    start,
    end,
    status: range ? 206 : 200,
    headers: {
      'Content-Length': String(end - start + 1),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      ...(range ? {'Content-Range': `bytes ${start}-${end}/${size}`} : {}),
    },
  };
}
