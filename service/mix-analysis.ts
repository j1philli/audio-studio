/** Local, pre-encode QA on the project clock. No saved render or provider call. */
import {mkdtemp, open, rm, type FileHandle} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {speechWords} from './line-compare';
import {renderSpec, type Segment} from '../studio/model';
import {SOFT_CLIP_THRESHOLD, softClip} from '../studio/mix-controls';
import {AudioAuditor, AUDIT_SETTINGS, loopSeamFindings, type AuditFinding} from './audio-audit';
import {Invalid, Conflict} from './errors';
import {applyMaster, clipWindow, EDGE, mixClip, RATE, samplePlan, type SampleClip} from './render-mix';
import {MixSignals} from './mix-signals';
import {recommendation, review} from './mix-review';
import type {NeuralStream} from './neural-audit';
import {RENDER_LIMITS, type Renders} from './renders';

export type MixSource = ReturnType<Renders['analysisSource']>;
export const checks = [
  'stereo',
  'hum',
  'pops',
  'balance',
  'ducking',
  'levels',
  'pauses',
  'pacing',
  'clipping',
  'clicks',
  'silence',
  'duplicates',
  'seams',
  'neural',
] as const;
export type Check = (typeof checks)[number];
const auditCheck: Record<AuditFinding['kind'], Check> = {
  duplicate: 'duplicates',
  click: 'clicks',
  crackle: 'clicks',
  clipping: 'clipping',
  dropout: 'silence',
  silence_gap: 'silence',
  edge_silence: 'silence',
  loop_seam_under_speech: 'seams',
};
type Issue = Omit<AuditFinding, 'kind'> & {check: Check; kind: string; clipId?: string; score?: number};
const round = (n: number) => Math.round(n * 100) / 100;
const seconds = (frames: number) => Math.round((frames / RATE) * 1e6) / 1e6;
const db = (power: number) => (power > 0 ? round(10 * Math.log10(power)) : null);
const hop = AUDIT_SETTINGS.hop; // 20 ms
const block = 50 * hop;
const padding = (AUDIT_SETTINGS.maxLag + AUDIT_SETTINGS.minDuplicate + 25) * hop;
const OPEN_FILES = 32;
const INV_32768 = 1 / 32768;
const INV_32768_SQ = INV_32768 * INV_32768;
const INT16_SOFT_CLIP = Math.floor(SOFT_CLIP_THRESHOLD * 32768);

/** Bit-exact equivalent of render-mix.ts `toPcm16` on a slice, fast-pathing samples under the soft-clip threshold. */
function convertPcm16(
  mixed: Float32Array,
  target: Int16Array,
  start: number,
  end: number,
  stats: {peak: number; clipped: number; limited: number},
) {
  let peak = stats.peak,
    clipped = stats.clipped,
    limited = stats.limited;
  for (let i = start; i < end; i++) {
    const value = mixed[i],
      magnitude = value < 0 ? -value : value;
    if (magnitude <= SOFT_CLIP_THRESHOLD) {
      if (magnitude > peak) peak = magnitude;
      target[i] = Math.round(value * 32768);
    } else {
      if (magnitude > peak) peak = magnitude;
      if (magnitude > 1) clipped++;
      const guarded = softClip(value);
      if (guarded !== value) limited++;
      target[i] = Math.max(-32768, Math.min(32767, Math.round(guarded * 32768)));
    }
  }
  stats.peak = peak;
  stats.clipped = clipped;
  stats.limited = limited;
}

export function mixRange(source: MixSource, start?: number, end?: number) {
  const duration = source.project.duration;
  if ((start === undefined) !== (end === undefined)) throw new Invalid('Supply start and end together.');
  const first = Math.round((start ?? 0) * RATE),
    last = Math.round((end ?? duration) * RATE);
  if (first < 0 || last <= first || last > Math.round(duration * RATE))
    throw new Invalid('Expected 0 ≤ start < end ≤ episode duration (' + duration + ' s).');
  return {first, last};
}
type Range = ReturnType<typeof mixRange>;

// Merge overlapping source spans, e.g. split dialogue or a looped bed. Seek from a whole
// second with converter preroll so range boundaries never become new clip or fade edges.
export function decodePlan(clips: SampleClip[], from: number, to: number) {
  const spans = clips
    .flatMap(clip => {
      const w = clipWindow(clip, from, to - from);
      if (!w) return [];
      const offset = clip.sourceStart - clip.start;
      return [
        {clip, start: Math.max(0, Math.floor((w.first + offset) / RATE) - 1), end: (w.end + offset) / RATE + 0.05},
      ];
    })
    .sort((a, b) => a.clip.src.localeCompare(b.clip.src) || a.start - b.start);
  const windows: {key: string; src: string; start: number; duration: number}[] = [];
  const byId = new Map<string, (typeof windows)[number]>();
  for (const {clip, start, end} of spans) {
    let span = windows.at(-1);
    if (!span || span.src !== clip.src || span.start + span.duration < start) {
      span = {key: String(windows.length), src: clip.src, start, duration: end - start};
      windows.push(span);
    } else span.duration = Math.max(span.duration, end - span.start);
    byId.set(clip.id, span);
  }
  if (windows.reduce((sum, w) => sum + w.duration, 0) > RENDER_LIMITS.sourceSeconds)
    throw new Invalid('Too much audio for a single analysis. Request a shorter range.');
  return {windows, byId};
}

class Energy {
  sum = 0;
  count = 0;
  add(sum: number, count: number) {
    this.sum += sum;
    this.count += count;
  }
  get rms() {
    return this.count ? db(this.sum / this.count) : null;
  }
}
function power(data: Float32Array, first: number, last: number) {
  let total = 0;
  for (let i = first; i < last; i++) total += data[i] * data[i];
  return total;
}
class Line extends Energy {
  quiet: number | null = null;
  heard = false;
  firstPower = 0;
  lastPower = 0;
  constructor(readonly segment: Segment) {
    super();
  }
  measureHop(t: number, end: number, sum: number, range: Range, add: (issue: Issue) => void) {
    const samples = (end - t) * 2;
    if (t >= range.first && end <= range.last) this.add(sum, samples);
    if (this.segment.role === 'music') {
      if (t === Math.round(this.segment.start * RATE)) this.firstPower = sum / samples;
      if (Math.abs(end - this.segment.end * RATE) <= 1) this.lastPower = sum / samples;
    }
    if ((this.segment.role ?? 'speech') === 'speech') {
      if (sum / samples < 1e-5) {
        if (this.heard) this.quiet ??= t;
      } else {
        // Long interview recordings contain conversational pauses between turns.
        const minimum = this.segment.end - this.segment.start > 30 ? 1.5 : 0.7;
        if (this.quiet !== null && t - this.quiet >= minimum * RATE)
          add({
            kind: 'internal_pause',
            check: 'pauses',
            severity: 'medium',
            start: seconds(this.quiet),
            end: seconds(t),
            clipId: this.segment.id,
            label:
              'Within-line pause below −50 dBFS for ' +
              round((t - this.quiet) / RATE) +
              ' s. Check phrasing or slow markup.',
          });
        this.heard = true;
        this.quiet = null;
      }
    }
  }
  measure(data: Float32Array, at: number, first: number, last: number, range: Range, add: (issue: Issue) => void) {
    for (let t = first; t < last; ) {
      const end = Math.min(last, t + hop - (t % hop));
      const sum = power(data, (t - at) * 2, (end - at) * 2);
      this.measureHop(t, end, sum, range, add);
      t = end;
    }
  }
}
function summarizeLines(meters: Line[], range: Range, add: (issue: Issue) => void) {
  const speakers = new Map<string, Energy>();
  const lines = meters
    .filter(m => m.count > 0)
    .map(m => {
      const s = m.segment,
        role = s.role ?? 'speech';
      if (role === 'speech') {
        const meter = speakers.get(s.speaker) ?? new Energy();
        meter.add(m.sum, m.count);
        speakers.set(s.speaker, meter);
      }
      const start = Math.max(seconds(range.first), s.start),
        end = Math.min(seconds(range.last), s.end);
      const words = speechWords(s.text).length;
      const estimatedWpm =
        role === 'speech' && words >= 5 && start === s.start && end === s.end
          ? Math.round((60 * words) / (end - start))
          : null;
      if (estimatedWpm !== null && (estimatedWpm < 90 || estimatedWpm > 230))
        add({
          kind: estimatedWpm < 90 ? 'slow_line' : 'fast_line',
          check: 'pacing',
          severity: 'low',
          start,
          end,
          clipId: s.id,
          label: 'Script and clip duration suggest ' + estimatedWpm + ' words/min. Verify the take.',
        });
      return {clipId: s.id, speaker: s.speaker, role, start, end, rmsDbfs: m.rms, estimatedWpm};
    });
  const levels = lines
    .flatMap(l => (l.role === 'speech' && l.rmsDbfs !== null ? [l.rmsDbfs] : []))
    .sort((a, b) => a - b);
  const mid = Math.floor(levels.length / 2);
  const median = levels.length ? round((levels[mid] + levels[Math.floor((levels.length - 1) / 2)]) / 2) : null;
  for (const l of lines) {
    if (l.role !== 'speech' || l.end - l.start < 0.5) continue;
    const delta = median === null || l.rmsDbfs === null ? null : round(l.rmsDbfs - median);
    if (l.rmsDbfs === null || (delta !== null && Math.abs(delta) >= 4))
      add({
        kind: delta === null ? 'silent_line' : delta > 0 ? 'loud_line' : 'quiet_line',
        check: 'levels',
        severity: 'medium',
        start: l.start,
        end: l.end,
        clipId: l.clipId,
        label:
          delta === null
            ? 'No signal in this speech clip.'
            : 'Speech clip is ' + delta + ' dB relative to median dialogue.',
      });
  }
  return {
    lines,
    medianSpeechDbfs: median,
    speakers: Array.from(speakers, ([speaker, m]) => ({speaker, rmsDbfs: m.rms, seconds: seconds(m.count / 2)})),
  };
}

/** Compare simultaneous speech and music over 100 ms windows, including any ducking. */
class Balance {
  voice = 0;
  bed = 0;
  overlap = 0;
  private hot: number | null = null;
  private lastVoice = 0;
  private lastBed = 0;
  private rise = 0;
  constructor(private add: (issue: Issue) => void) {}
  close(at: number) {
    if (this.hot !== null && at - this.hot >= 0.3 * RATE)
      this.add({
        kind: 'music_hot',
        check: 'balance',
        severity: 'medium',
        start: seconds(this.hot),
        end: seconds(at),
        label: 'Music is less than 8 dB below active dialogue. Check intelligibility.',
      });
    this.hot = null;
  }
  push(at: number, end: number, speech: number, music: number, inside: boolean) {
    const active = speech > 1e-4;
    if (active && music > 1e-6 && inside) {
      this.voice += speech * (end - at);
      this.bed += music * (end - at);
      this.overlap += end - at;
    }
    if (active && music > 0 && speech / music < 10 ** 0.8) this.hot ??= at;
    else this.close(at);
    if (active) {
      const baseline = Math.max(music, this.lastBed);
      if (
        this.lastVoice &&
        at > this.lastVoice &&
        at - this.lastVoice <= 1.2 * RATE &&
        baseline > 1e-6 &&
        this.rise > baseline * 4
      )
        this.add({
          kind: 'bed_swell',
          check: 'ducking',
          severity: 'medium',
          start: seconds(this.lastVoice),
          end: seconds(at),
          label: 'Music rose ' + db(this.rise / baseline) + ' dB in a short dialogue gap. Check duck hold and release.',
        });
      this.lastVoice = end;
      this.lastBed = music;
      this.rise = 0;
    } else this.rise = Math.max(this.rise, music);
  }
}

/**
 * Monomorphic synchronous inner loop for a single unity-gain interior clip block.
 * Kept out of the async `analyze` generator so JSC compiles the sample loop at FTL tier.
 */
function scanUnityBlock(
  samples: Int16Array,
  pcm: Int16Array,
  at: number,
  stop: number,
  inside: boolean,
  hasVoice: boolean,
  hasMusic: boolean,
  meter: Line,
  balance: Balance,
  range: Range,
  stats: {peak: number; clipped: number; limited: number},
  limiting: number | null,
  add: (issue: Issue) => void,
) {
  let pcmModified = false,
    blockLimited = false;
  for (let t100 = at; t100 < stop; ) {
    const end100 = Math.min(stop, t100 + hop * 5 - (t100 % (hop * 5)));
    let chunkSum = 0,
      peakInt = 0,
      chunkPeak = 0,
      chunkClipped = 0,
      chunkLimited = 0;
    for (let t = t100; t < end100; ) {
      const end = Math.min(end100, t + hop - (t % hop));
      const i0 = (t - at) * 2,
        i1 = (end - at) * 2;
      let hopSumInt = 0,
        minS = 0,
        maxS = 0;
      for (let i = i0; i < i1; i++) {
        const s = samples[i];
        hopSumInt += s * s;
        if (s < minS) minS = s;
        if (s > maxS) maxS = s;
      }
      const hopPeakInt = -minS > maxS ? -minS : maxS;
      if (hopPeakInt <= INT16_SOFT_CLIP) {
        if (hopPeakInt > peakInt) peakInt = hopPeakInt;
        if (pcmModified) pcm.set(samples.subarray(i0, i1), i0);
      } else {
        for (let i = i0; i < i1; i++) {
          const s = samples[i],
            absS = s < 0 ? -s : s;
          if (absS <= INT16_SOFT_CLIP) {
            if (absS > peakInt) peakInt = absS;
            if (pcmModified) pcm[i] = s;
          } else {
            const mag = absS * INV_32768;
            if (mag > chunkPeak) chunkPeak = mag;
            if (mag > 1) chunkClipped++;
            const v = s * INV_32768,
              guarded = softClip(v);
            if (guarded !== v) {
              chunkLimited++;
              blockLimited = true;
            }
            const q = Math.max(-32768, Math.min(32767, Math.round(guarded * 32768)));
            if (q !== s && !pcmModified) {
              pcm.set(samples.subarray(0, i));
              pcmModified = true;
            }
            if (pcmModified) pcm[i] = q;
          }
        }
      }
      const hopSum = hopSumInt * INV_32768_SQ;
      meter.measureHop(t, end, hopSum, range, add);
      chunkSum += hopSum;
      t = end;
    }
    const chunkSamples = (end100 - t100) * 2;
    balance.push(t100, end100, hasVoice ? chunkSum / chunkSamples : 0, hasMusic ? chunkSum / chunkSamples : 0, inside);
    const pInt = peakInt * INV_32768;
    if (pInt > chunkPeak) chunkPeak = pInt;
    if (inside) {
      if (chunkPeak > stats.peak) stats.peak = chunkPeak;
      stats.clipped += chunkClipped;
      stats.limited += chunkLimited;
    }
    if (inside && chunkLimited > 0) limiting ??= t100;
    else if (limiting !== null) {
      add({
        kind: 'guard_active',
        check: 'clipping',
        severity: 'medium',
        start: seconds(limiting),
        end: seconds(t100),
        label: 'Master soft-clip guard engaged. Check gain before export.',
      });
      limiting = null;
    }
    t100 = end100;
  }
  return {pcmModified, blockLimited, limiting};
}

export async function analyze(source: MixSource, range: Range, neural?: NeuralStream) {
  const {project, episodeId, versionId} = source;
  const spec = renderSpec(project),
    plan = samplePlan(spec);
  const {first, last} = range;
  // Keep AADD's 7-second inference stride anchored to episode zero on range scans.
  const contextStart = Math.max(0, Math.floor(first / hop) * hop - padding);
  const from = neural ? Math.floor(contextStart / (7 * RATE)) * 7 * RATE : contextStart,
    to = Math.min(plan.frames, last + padding);
  const offset = from / RATE;
  const {windows, byId} = decodePlan(plan.clips, from, to);
  const clips = plan.clips.filter(c => byId.has(c.id));
  const meters = new Map(project.segments.map(s => [s.id, new Line(s)]));
  const speech = clips.filter(c => (meters.get(c.id)!.segment.role ?? 'speech') === 'speech');
  const auditor = new AudioAuditor({
    duration: (to - from) / RATE,
    clips: spec.clips.map(c => ({...c, start: c.start - offset})),
    speech: speech.map(c => ({start: (c.start - from) / RATE, end: (c.start + c.length - from) / RATE})),
  });
  const findings: Issue[] = [];
  let truncated = false;
  const overlaps = (start: number, end: number) => start < last / RATE && (end > first / RATE || start >= first / RATE);
  function add(f: Issue) {
    if (!overlaps(f.start, f.end) && !(f.repeatAt !== undefined && overlaps(f.repeatAt, f.repeatAt + f.end - f.start)))
      return;
    if (findings.length >= 1000) {
      truncated = true;
      return;
    }
    findings.push(f);
  }
  const signals = new MixSignals();
  const balance = new Balance(add);
  const hash = new Bun.CryptoHasher('sha256'),
    stats = {peak: 0, clipped: 0, limited: 0},
    scratchStats = {peak: 0, clipped: 0, limited: 0};
  const deadline = Date.now() + RENDER_LIMITS.processMs;
  const work = await mkdtemp(join(tmpdir(), 'studio-qc-'));
  const handles = new Map<string, FileHandle>();
  let files: Map<string, {path: string; frames: number; byteOffset?: number; release?: () => void}> | undefined;
  try {
    if (neural) await neural.start(to - from);
    files = await source.decode(windows, work, deadline);
    const clipEntries = clips.map(clip => {
      const span = byId.get(clip.id)!,
        file = files!.get(span.key)!,
        meter = meters.get(clip.id)!,
        role = meter.segment.role ?? 'speech';
      return {clip, span, file, meter, role};
    });
    const readBuf = new ArrayBuffer(block * 4),
      readBytes = Buffer.from(readBuf),
      readSamples = new Int16Array(readBuf);
    const readFrames = async (path: string, byteOffset: number, pos: number, available: number) => {
      if (available === 0) return readSamples.subarray(0, 0);
      let fh = handles.get(path);
      if (fh) {
        handles.delete(path);
        handles.set(path, fh);
      } else {
        if (handles.size >= OPEN_FILES) {
          const [oldestPath, oldestHandle] = handles.entries().next().value!;
          handles.delete(oldestPath);
          await oldestHandle.close();
        }
        fh = await open(path, 'r');
        handles.set(path, fh);
      }
      const want = available * 4;
      let got = 0;
      const offset = byteOffset + pos * 4;
      while (got < want) {
        const {bytesRead} = await fh.read(readBytes, got, want - got, offset + got);
        if (!bytesRead) throw new Conflict('Incomplete source read. Retry the analysis.');
        got += bytesRead;
      }
      return readSamples.subarray(0, available * 2);
    };
    const master = new Float32Array(block * 2),
      voice = new Float32Array(block * 2),
      music = new Float32Array(block * 2),
      solo = new Float32Array(block * 2),
      zeroBuf = new Float32Array(block * 2),
      zeroPcm = new Int16Array(block * 2),
      pcm = new Int16Array(block * 2);
    const active: {entry: (typeof clipEntries)[number]; w: {first: number; end: number}}[] = [];
    let limiting: number | null = null;
    // Split at requested boundaries so padding never contributes to meters or the PCM fingerprint.
    for (let at = from; at < to; ) {
      source.check(deadline);
      const inside = at >= first && at < last;
      const stop = Math.min(at + block, at < first ? first : inside ? last : to);
      const count = stop - at;
      const samples2 = count * 2;
      active.length = 0;
      for (let c = 0; c < clipEntries.length; c++) {
        const entry = clipEntries[c],
          w = clipWindow(entry.clip, at, count);
        if (w) active.push({entry, w});
      }
      let hasVoice = false,
        hasMusic = false,
        fused = false,
        voiceSameAsPcm = false,
        pcmOut: Int16Array = pcm,
        voiceBus: Float32Array = zeroBuf,
        musicBus: Float32Array = zeroBuf;
      if (active.length === 0) {
        pcmOut = zeroPcm;
      } else if (active.length === 1) {
        const {entry, w} = active[0];
        const {clip, span, file, meter, role} = entry;
        const pos = clip.sourceStart + w.first - clip.start - span.start * RATE;
        const available = Math.max(0, Math.min(w.end - w.first, file.frames - pos));
        const samples = await readFrames(file.path, file.byteOffset ?? 0, pos, available);
        if (
          plan.master === 1 &&
          !clip.controls &&
          clip.gain === 1 &&
          w.first === at &&
          w.end === stop &&
          available === count &&
          at - clip.start >= EDGE &&
          stop - clip.start <= clip.length - EDGE
        ) {
          // Single unity-gain interior clip: fuse hop energy, balance, and PCM16 guard check in one pass.
          // When no sample triggers the soft-clip guard, avoid materializing `master` or copying to `pcm`.
          fused = true;
          if (role === 'music') {
            hasMusic = true;
            musicBus = master;
          } else if (role !== 'sound') {
            hasVoice = true;
            voiceBus = master;
          }
          const scanned = scanUnityBlock(
            samples,
            pcm,
            at,
            stop,
            inside,
            hasVoice,
            hasMusic,
            meter,
            balance,
            range,
            stats,
            limiting,
            add,
          );
          limiting = scanned.limiting;
          if (!scanned.pcmModified) pcmOut = samples;
          if (hasVoice) {
            if (scanned.blockLimited) {
              for (let i = 0; i < samples2; i++) master[i] = samples[i] * INV_32768;
            } else {
              voiceSameAsPcm = true;
            }
          }
        } else {
          master.fill(0, 0, samples2);
          // Single clip in block: master starts at 0, so master IS solo with bit-exact float rounding.
          mixClip(master, at, clip, w.first, samples, available, plan.speech, plan.origin);
          meter.measure(master, at, w.first, w.end, range, add);
          if (role === 'music') {
            hasMusic = true;
            if (plan.master === 1) musicBus = master;
            else {
              music.set(master.subarray(0, samples2));
              musicBus = music;
            }
          } else if (role !== 'sound') {
            hasVoice = true;
            if (plan.master === 1) voiceBus = master;
            else {
              voice.set(master.subarray(0, samples2));
              voiceBus = voice;
            }
          }
        }
      } else {
        master.fill(0, 0, samples2);
        let voiceZeroed = false,
          musicZeroed = false;
        for (let idx = 0; idx < active.length; idx++) {
          const {entry, w} = active[idx];
          const {clip, span, file, meter, role} = entry;
          const pos = clip.sourceStart + w.first - clip.start - span.start * RATE;
          const available = Math.max(0, Math.min(w.end - w.first, file.frames - pos));
          const samples = await readFrames(file.path, file.byteOffset ?? 0, pos, available);
          const s0 = (w.first - at) * 2,
            s1 = (w.end - at) * 2;
          let clipBuf: Float32Array;
          if (idx === 0) {
            // First clip in block: master starts at 0, so one mixClip gives bit-exact solo in master.
            mixClip(master, at, clip, w.first, samples, available, plan.speech, plan.origin);
            clipBuf = master;
          } else {
            // Mix directly into master and write isolated clip into solo in one pass (exact float32 rounding).
            mixClip(master, at, clip, w.first, samples, available, plan.speech, plan.origin, solo);
            const writtenEnd = s0 + available * 2;
            if (writtenEnd < s1) solo.fill(0, writtenEnd, s1);
            clipBuf = solo;
          }
          meter.measure(clipBuf, at, w.first, w.end, range, add);
          if (role === 'music') {
            if (!musicZeroed) {
              music.fill(0, 0, samples2);
              musicZeroed = true;
            }
            hasMusic = true;
            musicBus = music;
            for (let i = s0; i < s1; i++) music[i] += clipBuf[i];
          } else if (role !== 'sound') {
            if (!voiceZeroed) {
              voice.fill(0, 0, samples2);
              voiceZeroed = true;
            }
            hasVoice = true;
            voiceBus = voice;
            for (let i = s0; i < s1; i++) voice[i] += clipBuf[i];
          }
        }
      }
      if (!fused) {
        if (active.length > 0 && plan.master !== 1) applyMaster(master.subarray(0, samples2), plan.master);
        for (let t = at; t < stop; ) {
          const end = Math.min(stop, t + hop * 5 - (t % (hop * 5))),
            i = (t - at) * 2,
            j = (end - at) * 2;
          balance.push(
            t,
            end,
            hasVoice ? power(voiceBus, i, j) / (j - i) : 0,
            hasMusic ? power(musicBus, i, j) / (j - i) : 0,
            inside,
          );
          const before = stats.limited;
          if (active.length === 0) {
            // pcmOut already points to zeroPcm.
          } else if (inside) {
            convertPcm16(master, pcm, i, j, stats);
          } else {
            scratchStats.peak = 0;
            scratchStats.clipped = 0;
            scratchStats.limited = 0;
            convertPcm16(master, pcm, i, j, scratchStats);
          }
          if (stats.limited > before) limiting ??= t;
          else if (limiting !== null) {
            add({
              kind: 'guard_active',
              check: 'clipping',
              severity: 'medium',
              start: seconds(limiting),
              end: seconds(t),
              label: 'Master soft-clip guard engaged. Check gain before export.',
            });
            limiting = null;
          }
          t = end;
        }
      }
      const bytes = new Uint8Array(pcmOut.buffer, pcmOut.byteOffset, count * 4);
      if (inside) hash.update(bytes);
      if (neural) await neural.push(bytes);
      const stereo = pcmOut.subarray(0, samples2);
      if (voiceSameAsPcm) {
        signals.pushPcm(stereo, true);
        auditor.push(stereo);
      } else if (!hasVoice) {
        signals.pushPcm(stereo, false);
        auditor.push(stereo, zeroBuf.subarray(0, samples2));
      } else {
        const dialogue = voiceBus.subarray(0, samples2);
        signals.push(stereo, dialogue);
        auditor.push(stereo, dialogue);
      }
      at = stop;
      if (at % (block * 10) < block) await Bun.sleep(0);
    }
    if (limiting !== null)
      add({
        kind: 'guard_active',
        check: 'clipping',
        severity: 'medium',
        start: seconds(limiting),
        end: seconds(last),
        label: 'Master soft-clip guard engaged. Check gain before export.',
      });
    balance.close(to);
  } finally {
    await Promise.allSettled([...handles.values()].map(h => h.close()));
    handles.clear();
    if (files) for (const file of files.values()) file.release?.();
    await rm(work, {recursive: true, force: true});
  }
  signals.finish(offset, add);
  const audit = auditor.finish();
  truncated ||= audit.truncated;
  const timeline = (time: number) => Math.round((time + offset) * 1000) / 1000;
  for (const f of audit.findings) {
    const start = timeline(f.start),
      end = timeline(f.end);
    if (
      f.kind === 'edge_silence' &&
      ((f.start === 0 && from > 0) || (f.end >= (to - from) / RATE - 0.001 && to < plan.frames))
    )
      continue;
    // Offset the repeated occurrence as well as the original. The auditor's label uses its local clock.
    const repeatAt = f.repeatAt === undefined ? undefined : timeline(f.repeatAt);
    add({
      ...f,
      check: auditCheck[f.kind],
      start,
      end,
      ...(repeatAt === undefined ? {} : {repeatAt, label: 'Speech repeated at ' + repeatAt + ' s.'}),
    });
  }
  const detection = await neural?.finish();
  if (detection) {
    const labels = {
      noise: 'Possible background noise',
      reverb: 'Possible reverberation',
      bandwidth: 'Possible loss of high frequencies',
      possible_clipping: 'Possible clipping distortion',
    };
    for (const event of detection.events) {
      const start = timeline(event.start),
        end = timeline(event.end);
      if (
        event.kind === 'possible_clipping' &&
        findings.some(f => f.kind === 'clipping' && f.start < end && f.end > start)
      )
        continue;
      add({
        ...event,
        start,
        end,
        check: 'neural',
        severity: 'medium',
        label: labels[event.kind] + '. Audition this passage.',
      });
    }
  }
  const audible = project.segments.filter(s => byId.has(s.id));
  for (const f of loopSeamFindings({...project, segments: audible})) add({...f, check: 'seams'});
  // Look for an exposed music cut under a line. Only flag boundaries with real signal,
  // no neighboring bed, and no programmed fade or loop splice on that edge.
  for (const m of meters.values()) {
    const s = m.segment;
    if (s.role !== 'music' || !m.count) continue;
    for (const edge of ['start', 'end'] as const) {
      const at = s[edge],
        enter = edge === 'start';
      const fade = enter ? s.mix?.fadeIn : s.mix?.fadeOut;
      const level = enter ? m.firstPower : m.lastPower;
      if (
        fade ||
        s.mix?.splice ||
        level < 0.001 ||
        !speech.some(c => c.start / RATE < at && (c.start + c.length) / RATE > at)
      )
        continue;
      if (audible.some(b => b !== s && b.role === 'music' && b.start <= at + 0.005 && b.end >= at - 0.005)) continue;
      add({
        kind: enter ? 'abrupt_music_start' : 'abrupt_music_end',
        check: 'seams',
        start: Math.max(0, at - (enter ? 0 : 0.02)),
        end: Math.min(project.duration, at + (enter ? 0.02 : 0)),
        clipId: s.id,
        severity: 'low',
        label: 'Exposed music cut under speech. Check the ' + (enter ? 'fade-in.' : 'fade-out.'),
      });
    }
  }
  const levels = summarizeLines([...meters.values()], range, add);
  const peakDbfs = db(stats.peak ** 2);
  const metrics = {
    peakDbfs,
    headroomDb: peakDbfs === null ? null : -peakDbfs,
    overSamples: stats.clipped,
    limitedSamples: stats.limited,
    speechOverMusicDb: balance.bed ? db(balance.voice / balance.bed) : null,
    overlapSeconds: seconds(balance.overlap),
    medianSpeechDbfs: levels.medianSpeechDbfs,
  };
  const beds = audible.filter(s => s.role === 'music' && s.start < seconds(last) && s.end > seconds(first));
  const bed =
    beds.length === 1 && beds[0].start >= seconds(first) && beds[0].end <= seconds(last) ? beds[0] : undefined;
  function locate(start: number, end: number, id?: string, dialogueOnly = false) {
    return clips
      .filter(
        c =>
          (!id || id === c.id) &&
          (!dialogueOnly || (meters.get(c.id)!.segment.role ?? 'speech') === 'speech') &&
          (start === end ? c.start / RATE <= start : c.start / RATE < end) &&
          (c.start + c.length) / RATE > start,
      )
      .slice(0, 12)
      .map(c => {
        const s = meters.get(c.id)!.segment;
        return {
          clipId: c.id,
          role: s.role ?? 'speech',
          speaker: s.speaker,
          sourceSeconds: seconds(c.sourceStart + Math.max(0, Math.round(start * RATE) - c.start)),
        };
      });
  }
  return {
    episodeId,
    versionId,
    start: seconds(first),
    end: seconds(last),
    duration: project.duration,
    pcmSha256: hash.digest('hex'),
    ...(detection
      ? {
          neural: {
            model: 'AADD 3.1',
            device: 'cpu',
            reusedBatches: detection.hits,
            computedBatches: detection.misses,
            scoresSha256: detection.scoresSha256,
            contextStart: seconds(from),
            contextEnd: seconds(to),
          },
        }
      : {}),
    metrics,
    speakers: levels.speakers,
    lines: levels.lines,
    truncated,
    findings: findings
      .sort((a, b) => a.start - b.start)
      .map(f => ({
        ...f,
        recommendation: recommendation(f.kind, bed, metrics.speechOverMusicDb),
        clips: locate(f.start, f.end, f.clipId, f.kind === 'duplicate'),
        ...(f.repeatAt === undefined
          ? {}
          : {repeatClips: locate(f.repeatAt, f.repeatAt + f.end - f.start, undefined, true)}),
      })),
  };
}

export type Analysis = Awaited<ReturnType<typeof analyze>>;
export function compare(before: Analysis, after: Analysis) {
  const unmatched = review(before.findings);
  const introduced = review(after.findings).filter(f => {
    const index = unmatched.findIndex(
      b =>
        b.kind === f.kind &&
        Math.abs(b.start - f.start) <= 0.15 &&
        Math.abs(b.end - f.end) <= 0.15 &&
        Math.abs((b.repeatAt ?? 0) - (f.repeatAt ?? 0)) <= 0.15 &&
        b.clips
          .map(c => c.clipId)
          .sort()
          .join('\0') ===
          f.clips
            .map(c => c.clipId)
            .sort()
            .join('\0'),
    );
    if (index < 0) return true;
    unmatched.splice(index, 1);
    return false;
  });
  const delta = (a: number | null, b: number | null) => (a === null || b === null ? null : round(b - a));
  return {
    episodeId: after.episodeId,
    beforeVersionId: before.versionId,
    afterVersionId: after.versionId,
    start: after.start,
    beforeEnd: before.end,
    afterEnd: after.end,
    identicalPcm: before.pcmSha256 === after.pcmSha256,
    ...(before.neural && after.neural ? {neural: {before: before.neural, after: after.neural}} : {}),
    before: before.metrics,
    after: after.metrics,
    delta: {
      peakDb: delta(before.metrics.peakDbfs, after.metrics.peakDbfs),
      speechOverMusicDb: delta(before.metrics.speechOverMusicDb, after.metrics.speechOverMusicDb),
    },
    introduced: introduced.slice(0, 100),
    resolved: unmatched.slice(0, 100),
    truncated: before.truncated || after.truncated || introduced.length > 100 || unmatched.length > 100,
  };
}
