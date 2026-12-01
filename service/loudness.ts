/**
 * Loudness measurement (ffmpeg ebur128, true peak by 4× oversampling) and a small persistent cache keyed by what
 * was measured: `job:<id>` for a generated line, `blob:<sha256>` for verified sync audio, `music:<id>` for a
 * retained music item. Round 3 level matching reads it; renders use `measureLoudness` directly.
 */
import type {Database} from 'bun:sqlite';
import {runMedia, runProcess} from './media';
import {log} from './log';
import {ENVELOPE_STEP, encodeLevels, MAX_ENVELOPE_FRAMES, type TrackEnvelope} from '../studio/music-loops';

/** Integrated loudness (LUFS), true peak (dBTP) and loudness range (LU) as ffmpeg's ebur128 measures them. */
export type LoudnessMeasure = {integrated: number | null; truePeak: number | null; lra: number | null};

const dB = (value: string | undefined) => {
  const n = Number(value);
  return value === undefined || !Number.isFinite(n) ? null : Math.round(n * 100) / 100;
};
/**
 * Measures a file with ffmpeg's ebur128 (true peak via 4× oversampling): integrated, true peak, LRA. With
 * `asMixed`, a mono file is measured as the mixers play it, duplicated into both channels at unity (+3 LU over
 * the mono measurement), so a mono voice line and a stereo music track compare as they are heard.
 */
export async function measureLoudness(
  path: string,
  timeoutMs: number,
  options: {asMixed?: boolean} = {},
): Promise<LoudnessMeasure> {
  let mono = false;
  if (options.asMixed) {
    const probe = JSON.parse(
      await runMedia(
        ['ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'json', path],
        Math.min(timeoutMs, 20000),
      ),
    );
    mono = Number(probe.streams?.[0]?.channels) === 1;
  }
  const {stderr} = await runProcess(
      [
        'ffmpeg',
        '-hide_banner',
        '-nostats',
        '-nostdin',
        '-i',
        path,
        '-map',
        '0:a',
        '-af',
        (mono ? 'pan=stereo|c0=c0|c1=c0,' : '') + 'ebur128=peak=true:framelog=quiet',
        '-f',
        'null',
        '-',
      ],
      {timeoutMs, failure: 'Loudness measurement failed.', timeout: 'Rendering timed out.'},
    ),
    summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const integrated = dB(/\bI:\s*(-?[\d.]+|-inf)\s*LUFS/.exec(summary)?.[1]);
  return {
    // Gated silence reads −70 LUFS: report it as null (no loudness), not a number to match against.
    integrated: integrated !== null && integrated <= -70 ? null : integrated,
    truePeak: dB(/True peak:\s*Peak:\s*(-?[\d.]+|-inf)\s*dBFS/.exec(summary)?.[1]),
    lra: dB(/\bLRA:\s*(-?[\d.]+)\s*LU\b/.exec(summary)?.[1]),
  };
}

/**
 * At most `limit` tasks at a time, the rest wait in order (R4: background ffmpeg measurements never pile
 * up on the four CPUs a read or the line checks also need).
 */
export class Slots {
  private running = 0;
  private waiting: (() => void)[] = [];
  constructor(public limit: number) {}
  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= this.limit) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.running++;
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
  get busy() {
    return this.running + this.waiting.length;
  }
}
/**
 * How long a read (owner GET /v1/episodes/:id, get_episode) waits for missing loudness measurements before it
 * answers with what is measured; the rest finish in the background (R4, gap 11: reads hung during generation).
 */
export const READ_MEASURE_WAIT_MS = 1500;
/** Loudness measurements running at once, service-wide (lines, music and verified audio). */
export const measureSlots = new Slots(2);
/**
 * Round 4: a track's envelope for loop ends, heard loudness and the peak check (`studio/music-loops.ts`): ffmpeg
 * ebur128's verbose frame log, one line per 0.1 s with the momentary loudness (M, the 0.4 s block ending there) and
 * each channel's true peak in that frame (FTPK, the loudest channel kept). An ffmpeg without FTPK yields no peaks.
 */
export async function measureEnvelope(path: string, timeoutMs: number): Promise<TrackEnvelope> {
  const {stderr} = await runProcess(
      [
        'ffmpeg',
        '-hide_banner',
        '-nostats',
        '-nostdin',
        '-v',
        'verbose',
        '-i',
        path,
        '-map',
        '0:a',
        '-af',
        'ebur128=peak=true:framelog=verbose',
        '-f',
        'null',
        '-',
      ],
      {
        timeoutMs,
        maxBytes: 64 * 1024 * 1024,
        failure: 'Loudness measurement failed.',
        timeout: 'Rendering timed out.',
      },
    ),
    level = (value: string) => (value === '-inf' || value === 'nan' ? -Infinity : Number(value)),
    loudness: number[] = [],
    peaks: number[] = [];
  let peaked = true;
  for (const line of stderr.split('\n')) {
    if (loudness.length >= MAX_ENVELOPE_FRAMES) break;
    const frame = /\bt:\s*[\d.]+\s.*?\bM:\s*(-?[\d.]+|-inf|nan)\b/.exec(line);
    if (!frame) continue;
    loudness.push(level(frame[1]));
    const tpk = /\bFTPK:((?:\s+(?:-?[\d.]+|-inf|nan))+)\s*dBFS/.exec(line);
    if (!tpk) peaked = false;
    else peaks.push(Math.max(...tpk[1].trim().split(/\s+/).map(level)));
  }
  return {
    step: ENVELOPE_STEP,
    loudness: encodeLevels(loudness),
    ...(peaked && peaks.length === loudness.length ? {peak: encodeLevels(peaks)} : {}),
  };
}

/**
 * One measurement per key, as mixed (mono duplicated), kept in `audio_loudness` (migration v8). Failed
 * measurements are retried after a minute. Measurements share `measureSlots`.
 */
export class LoudnessCache {
  private flights = new Map<string, Promise<LoudnessMeasure | null>>();
  private failed = new Map<string, number>();
  constructor(
    private readonly db: Database,
    /** Swappable for tests. */
    public measure: (path: string, timeoutMs: number) => Promise<LoudnessMeasure> = (path, timeoutMs) =>
      measureLoudness(path, timeoutMs, {asMixed: true}),
  ) {}
  /** The stored measurement, or null when the key was never measured. */
  get(key: string): LoudnessMeasure | null {
    const row = this.db.query('SELECT integrated,true_peak,lra FROM audio_loudness WHERE key=?').get(key) as {
      integrated: number | null;
      true_peak: number | null;
      lra: number | null;
    } | null;
    return row ? {integrated: row.integrated, truePeak: row.true_peak, lra: row.lra} : null;
  }
  set(key: string, value: LoudnessMeasure) {
    this.db
      .query('INSERT OR REPLACE INTO audio_loudness VALUES (?,?,?,?,?)')
      .run(key, value.integrated, value.truePeak, value.lra, Date.now());
  }
  /** The stored measurement, else measures `path` once (concurrent callers share it). Null on failure. */
  ensure(key: string, path: string, timeoutMs = 120_000): Promise<LoudnessMeasure | null> {
    const known = this.get(key);
    if (known) return Promise.resolve(known);
    if ((this.failed.get(key) ?? 0) > Date.now() - 60_000) return Promise.resolve(null);
    const running = this.flights.get(key);
    if (running) return running;
    const task = measureSlots
      .run(() => this.measure(path, timeoutMs))
      .then(value => {
        this.set(key, value);
        this.failed.delete(key);
        return value;
      })
      .catch(err => {
        this.failed.set(key, Date.now());
        log.warn('Loudness measurement failed.', {task: 'loudness', key, err});
        return null;
      })
      .finally(() => this.flights.delete(key));
    this.flights.set(key, task);
    return task;
  }
  /** True while `key` is being measured (or waits for a slot). */
  measuring(key: string) {
    return this.flights.has(key);
  }
}
