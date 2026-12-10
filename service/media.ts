import {open, rm, rename} from 'node:fs/promises';
import {VOICE_RATE} from './voice-format';
export const limits = {
  // A generated line as fetched from the provider. DEV-48: a two-hour line as 44.1 kHz PCM16 WAV is 635 MB.
  bytes: 768 * 1024 * 1024,
  seconds: 7200,
  downloadMs: 120000,
  processMs: 300000,
  outputBytes: 1024 * 1024,
};
export async function runMedia(cmd: string[], timeoutMs = limits.processMs, maxBytes = limits.outputBytes) {
  return (await runProcess(cmd, {timeoutMs, maxBytes})).stdout;
}
/**
 * Runs one bounded media process and returns its decoded stdout and stderr. Timeouts kill the
 * process; `failure`/`timeout` replace the default provider-oriented messages.
 */
export async function runProcess(
  cmd: string[],
  options: {timeoutMs?: number; maxBytes?: number; failure?: string; timeout?: string; cwd?: string} = {},
) {
  const timeoutMs = options.timeoutMs ?? limits.processMs,
    maxBytes = options.maxBytes ?? limits.outputBytes;
  const process = Bun.spawn(cmd, {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
    ...(options.cwd ? {cwd: options.cwd} : {}),
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    process.kill('SIGKILL');
  }, timeoutMs);
  const consume = async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader(),
      chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) throw new Error('Audio process exceeded its output limit.');
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      all.set(chunk, at);
      at += chunk.length;
    }
    return new TextDecoder().decode(all);
  };
  try {
    const [exit, stdout, stderr] = await Promise.all([
      process.exited,
      consume(process.stdout),
      consume(process.stderr),
    ]);
    if (timedOut)
      throw new Error(options.timeout ?? 'Audio processing timed out. The provider result is retained for recovery.');
    if (exit !== 0)
      throw new Error(options.failure ?? 'Audio processing failed. The provider result is retained for recovery.');
    return {stdout, stderr};
  } catch (error) {
    process.kill('SIGKILL');
    await process.exited;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
export async function downloadMedia(
  response: Response,
  path: string,
  maxBytes = limits.bytes,
  timeoutMs = limits.downloadMs,
) {
  const declared = Number(response.headers.get('content-length'));
  if (declared > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Generated audio exceeds the download limit.');
  }
  if (!response.body) throw new Error('Generated audio has no download body.');
  const partial = path + '.partial-' + crypto.randomUUID(),
    file = await open(partial, 'wx', 0o600),
    reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout>,
    bytes = 0,
    closed = false;
  try {
    await Promise.race([
      (async () => {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          bytes += value.length;
          if (bytes > maxBytes) throw new Error('Generated audio exceeds the download limit.');
          await file.writeFile(value);
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Audio download timed out.')), timeoutMs);
      }),
    ]);
    if (!bytes) throw new Error('Generated audio is empty.');
    await file.close();
    closed = true;
    await rename(partial, path);
    return bytes;
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer!);
    if (!closed) await file.close();
    await rm(partial, {force: true});
  }
}
export async function processMedia(
  raw: string,
  wav: string,
  analysisScript: string,
  options: {seconds?: number; processMs?: number; stereo?: boolean; rate?: number} = {},
) {
  const maxSeconds = options.seconds ?? limits.seconds,
    timeout = options.processMs ?? limits.processMs;
  const probe = JSON.parse(
    await runMedia(
      [
        'ffprobe',
        '-v',
        'error',
        '-show_entries',
        'format=duration:stream=codec_type,channels,sample_rate,duration',
        '-of',
        'json',
        raw,
      ],
      Math.min(timeout, 20000),
    ),
  );
  const audio = probe.streams?.filter((s: any) => s.codec_type === 'audio') || [],
    duration = Number(probe.format?.duration ?? audio[0]?.duration);
  if (
    !audio.length ||
    audio.length > 16 ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    duration > maxSeconds ||
    audio.some(
      (s: any) =>
        !Number.isFinite(Number(s.channels)) ||
        Number(s.channels) < 1 ||
        Number(s.channels) > 8 ||
        Number(s.sample_rate) > 192000,
    )
  )
    throw new Error('Generated audio exceeds supported duration, channels or sample rate.');
  const partial = wav + '.partial.wav';
  try {
    await runMedia(
      [
        'ffmpeg',
        '-v',
        'error',
        '-nostdin',
        '-y',
        '-i',
        raw,
        '-t',
        String(maxSeconds + 0.05),
        '-ar',
        // Music and pronunciation imports: 44.1 kHz stereo. Generated voice: mono at `rate`, else VOICE_RATE
        // (voice-format.ts); a repaired line passes the rate it was first stored at.
        options.stereo ? '44100' : String(options.rate ?? VOICE_RATE),
        '-ac',
        options.stereo ? '2' : '1',
        '-c:a',
        'pcm_s16le',
        '-f',
        'wav',
        partial,
      ],
      timeout,
    );
    const metadata = JSON.parse(await runMedia(['python3', analysisScript, partial], Math.min(timeout, 60000)));
    if (
      !Number.isFinite(metadata.duration) ||
      metadata.duration <= 0 ||
      metadata.duration > maxSeconds ||
      !Array.isArray(metadata.peaks) ||
      metadata.peaks.length > 480 ||
      metadata.peaks.some((v: unknown) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)
    )
      throw new Error('Invalid generated audio metadata.');
    await rename(partial, wav);
    return metadata;
  } finally {
    await rm(partial, {force: true});
  }
}
