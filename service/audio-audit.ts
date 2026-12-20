/**
 * Duplicate and crackle audit of an episode's rendered mix (W12, item 11.3). Reads the 44.1 kHz
 * stereo PCM16 WAV that `render_episode_mix` produces for the same source (so the audit hears exactly
 * what a download would contain) and reports, with timestamps and severity:
 * - duplicates: the same ≥ 0.5 s of speech heard twice within 8 s (copied audio, a stutter);
 * - clicks and crackle: isolated sample discontinuities (second-difference spikes far above the
 *   surrounding signal), grouped into crackle when dense;
 * - hard clipping: runs of full-scale samples;
 * - digital silence: exact-zero dropouts inside a speech clip, long gaps and long head/tail silence.
 * Local only: no provider call and no credit.
 */
import {open} from 'node:fs/promises';
import type {Store} from './store';
import type {RenderCaller, Renders} from './renders';
import {MAX_SPLICE, type RenderPlan} from '../studio/mix-controls';
import type {Project} from '../studio/model';
import {Conflict, Invalid} from './errors';
import {log} from './log';
import {defineTool, out, sha256, uuid as uuidArg, z, type ToolDefinition} from './mcp/registry';
import type {ScopeTarget} from './resource-scope';

const RATE = 44100;
export const AUDIT_SETTINGS = {
  /** Feature hop (20 ms) and FFT window for duplicate detection. */
  hop: 882,
  window: 1024,
  bands: 16,
  /** A duplicate is at least this long (frames of `hop`), repeated within `maxLag`. */
  minDuplicate: 25,
  maxLag: 400,
  /** Shape similarity (cosine of mean-removed log band energies) and level match for a duplicate frame. */
  similarity: 0.92,
  levelDB: 3,
  /** Frames quieter than this (dBFS, band-energy mean) never count as duplicated speech. */
  floorDB: -55,
  /** Click: |second difference| above `clickAbs` and `clickRatio` × the mean around it (excluding ±2). */
  clickAbs: 3000,
  clickRatio: 12,
  clickContext: 88,
  /** Clicks this close merge into one event; this many events within a second are crackle. */
  clickMerge: 0.005,
  crackleCount: 5,
  /** Full-scale runs of at least this many frames are clipping; windows closer than `clipMerge` merge. */
  clipRun: 2,
  clipMerge: 0.05,
  /** Digital silence: |sample| ≤ 1 LSB for at least `silenceMin` s. */
  silenceMin: 0.02,
  gapMin: 3,
  edgeMin: 1.5,
  maxFindings: 200,
} as const;

export type AuditFinding = {
  kind:
    | 'duplicate'
    | 'click'
    | 'crackle'
    | 'clipping'
    | 'dropout'
    | 'silence_gap'
    | 'edge_silence'
    | 'loop_seam_under_speech';
  severity: 'low' | 'medium' | 'high';
  start: number;
  end: number;
  /** For a duplicate: where the repeated audio starts again. */
  repeatAt?: number;
  count?: number;
  label: string;
  /** loop_seam_under_speech: the ready propose_sync_edits operation that smooths it (null when none fits). */
  op?: {kind: 'crossfade'; from: string; to: string; seconds: number} | null;
};
/** Round 6: a loop seam spliced over less than this (seconds) under a line is heard as the bed restarting. */
export const SHORT_LOOP_SPLICE = 1;
/** The crossfade a loop_seam_under_speech finding suggests (Pod Bot's L72/L79 fix). */
export const LOOP_SEAM_CROSSFADE = 6;
const round2 = (n: number) => Math.round(n * 100) / 100;
/**
 * Round 6: music loop joins spliced over under 1 s while a voice clip plays across them (the bed audibly restarts
 * mid-line), from the audited source's own layout. Each carries a `crossfade` operation of 6 s for
 * propose_sync_edits (shorter when a piece is too short or its source has too little audio past the join).
 */
export function loopSeamFindings(project: Project): AuditFinding[] {
  const speech = project.segments.filter(
      s => (s.role === undefined || s.role === 'speech') && s.gain > 0 && !project.muted.includes(s.speaker),
    ),
    music = project.segments.filter(s => s.role === 'music').sort((a, b) => a.start - b.start),
    findings: AuditFinding[] = [];
  for (const a of music) {
    const out = a.mix?.splice?.out ?? 0;
    if (!(out > 0)) continue;
    // The next piece of the same bed starts inside this one's seam fade-out (an edit may restart its clock).
    const b = music.find(
      c =>
        c !== a &&
        c.assetId === a.assetId &&
        c.start > a.start &&
        c.start >= a.end - out - 1e-3 &&
        c.start <= a.end + 1e-6 &&
        (c.mix?.splice?.in ?? 0) > 0,
    );
    if (!b) continue;
    const splice = Math.max(out, b.mix!.splice!.in);
    if (splice >= SHORT_LOOP_SPLICE) continue;
    const start = b.start,
      end = Math.max(a.end, b.start + splice),
      line = speech.find(s => s.start < end && s.end > start);
    if (!line) continue;
    const asset = project.assets.find(x => x.id === a.assetId),
      room = asset ? asset.duration - a.sourceStart - (b.start - a.start) : 0,
      seconds = Math.floor(Math.min(LOOP_SEAM_CROSSFADE, MAX_SPLICE, b.end - b.start, room) * 100) / 100;
    findings.push({
      kind: 'loop_seam_under_speech',
      severity: 'medium',
      start: round2(start),
      end: round2(end),
      label: `Music loop seam under line ${line.id}: ${a.text} restarts with a ${round2(splice)} s splice (clips ${a.id} → ${b.id})`,
      op: seconds >= SHORT_LOOP_SPLICE ? {kind: 'crossfade', from: a.id, to: b.id, seconds} : null,
    });
  }
  return findings;
}
export type AuditResult = {
  duration: number;
  findings: AuditFinding[];
  counts: Record<AuditFinding['kind'], number>;
  truncated: boolean;
  measurement: string;
};

/** Precomputed tables for the N-point real-input FFT (executed as an N/2-point complex FFT + unpack). */
const FFT_N = AUDIT_SETTINGS.window;
const FFT_M = FFT_N >> 1;
const FFT_HALF_M = FFT_M >> 1;
const HANN = Float64Array.from({length: FFT_N}, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_N));
// Log-spaced band edges between 150 Hz and 7 kHz, as FFT bins.
const BAND_EDGES = Int32Array.from({length: AUDIT_SETTINGS.bands + 1}, (_, i) =>
  Math.max(1, Math.round((150 * (7000 / 150) ** (i / AUDIT_SETTINGS.bands) * FFT_N) / RATE)),
);
const BAND_END = Int32Array.from({length: AUDIT_SETTINGS.bands}, (_, b) =>
  Math.max(BAND_EDGES[b] + 1, BAND_EDGES[b + 1]),
);
const BAND_INV_WIDTH = Float64Array.from(
  {length: AUDIT_SETTINGS.bands},
  (_, b) => 1 / Math.max(1, BAND_EDGES[b + 1] - BAND_EDGES[b]),
);
const MAX_BAND_BIN = Math.max(...BAND_END);
const LEVEL_INV_SCALE = 1 / (1.5 * (FFT_N / 4) ** 2);
// Exact upper bound on windowed time-domain energy below floorDB (Parseval: total <= FFT_M * energy).
const FLOOR_ENERGY_THRESH = ((10 ** (AUDIT_SETTINGS.floorDB / 10) - 1e-12) / (FFT_M * LEVEL_INV_SCALE)) * 0.999999;

// Bit-reversed indices pre-scaled by 2 for fused Hann window + size-4 radix-4 stage.
const FFT_REV2 = (() => {
  const rev = new Uint16Array(FFT_M);
  for (let i = 1, j = 0; i < FFT_M; i++) {
    let bit = FFT_M >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    rev[i] = j << 1;
  }
  return rev;
})();
// Precomputed radix-4 twiddles W_{4q}^k, W_{4q}^{2k}, W_{4q}^{3k} for q = 4, 16, 64 (sizes 16, 64, 256).
const R4_W1_RE = new Float64Array(FFT_M);
const R4_W1_IM = new Float64Array(FFT_M);
const R4_W2_RE = new Float64Array(FFT_M);
const R4_W2_IM = new Float64Array(FFT_M);
const R4_W3_RE = new Float64Array(FFT_M);
const R4_W3_IM = new Float64Array(FFT_M);
for (let q = 4; q < FFT_HALF_M; q <<= 2) {
  const step = (-2 * Math.PI) / (q << 2);
  for (let k = 0; k < q; k++) {
    R4_W1_RE[q + k] = Math.cos(step * k);
    R4_W1_IM[q + k] = Math.sin(step * k);
    R4_W2_RE[q + k] = Math.cos(step * 2 * k);
    R4_W2_IM[q + k] = Math.sin(step * 2 * k);
    R4_W3_RE[q + k] = Math.cos(step * 3 * k);
    R4_W3_IM[q + k] = Math.sin(step * 3 * k);
  }
}
// Final radix-2 stage twiddles W_{FFT_M}^k for k = 0..FFT_HALF_M-1.
const FFT_LAST_RE = Float64Array.from({length: FFT_HALF_M}, (_, k) => Math.cos((-Math.PI * k) / FFT_HALF_M));
const FFT_LAST_IM = Float64Array.from({length: FFT_HALF_M}, (_, k) => Math.sin((-Math.PI * k) / FFT_HALF_M));
// Unpack twiddles W_N^k for k = 0..MAX_BAND_BIN.
const FFT_UNPACK_RE = Float64Array.from({length: MAX_BAND_BIN + 1}, (_, k) => Math.cos((-2 * Math.PI * k) / FFT_N));
const FFT_UNPACK_IM = Float64Array.from({length: MAX_BAND_BIN + 1}, (_, k) => Math.sin((-2 * Math.PI * k) / FFT_N));

/** Radix-4 DIT stages for sizes 16, 64, 256 (after fused size-4 stage in `feature`). */
function fftRadix4Middle(re: Float64Array, im: Float64Array) {
  for (let q = 4; q < FFT_HALF_M; q <<= 2) {
    const size = q << 2,
      q2 = q << 1,
      q3 = q2 + q;
    for (let start = 0; start < FFT_M; start += size) {
      // k = 0: all twiddles are 1.
      {
        const i0 = start,
          i1 = i0 + q,
          i2 = i0 + q2,
          i3 = i0 + q3;
        const r0 = re[i0],
          m0 = im[i0],
          r1 = re[i1],
          m1 = im[i1],
          r2 = re[i2],
          m2 = im[i2],
          r3 = re[i3],
          m3 = im[i3];
        const t0r = r0 + r1,
          t0i = m0 + m1,
          t1r = r0 - r1,
          t1i = m0 - m1,
          t2r = r2 + r3,
          t2i = m2 + m3,
          t3r = r2 - r3,
          t3i = m2 - m3;
        re[i0] = t0r + t2r;
        im[i0] = t0i + t2i;
        re[i1] = t1r + t3i;
        im[i1] = t1i - t3r;
        re[i2] = t0r - t2r;
        im[i2] = t0i - t2i;
        re[i3] = t1r - t3i;
        im[i3] = t1i + t3r;
      }
      for (let k = 1; k < q; k++) {
        const i0 = start + k,
          i1 = i0 + q,
          i2 = i0 + q2,
          i3 = i0 + q3;
        const w1r = R4_W1_RE[q + k],
          w1i = R4_W1_IM[q + k],
          w2r = R4_W2_RE[q + k],
          w2i = R4_W2_IM[q + k],
          w3r = R4_W3_RE[q + k],
          w3i = R4_W3_IM[q + k];
        const a1r = re[i1],
          a1i = im[i1],
          b1r = a1r * w2r - a1i * w2i,
          b1i = a1r * w2i + a1i * w2r;
        const a2r = re[i2],
          a2i = im[i2],
          b2r = a2r * w1r - a2i * w1i,
          b2i = a2r * w1i + a2i * w1r;
        const a3r = re[i3],
          a3i = im[i3],
          b3r = a3r * w3r - a3i * w3i,
          b3i = a3r * w3i + a3i * w3r;
        const r0 = re[i0],
          m0 = im[i0];
        const t0r = r0 + b1r,
          t0i = m0 + b1i,
          t1r = r0 - b1r,
          t1i = m0 - b1i,
          t2r = b2r + b3r,
          t2i = b2i + b3i,
          t3r = b2r - b3r,
          t3i = b2i - b3i;
        re[i0] = t0r + t2r;
        im[i0] = t0i + t2i;
        re[i1] = t1r + t3i;
        im[i1] = t1i - t3r;
        re[i2] = t0r - t2r;
        im[i2] = t0i - t2i;
        re[i3] = t1r - t3i;
        im[i3] = t1i + t3r;
      }
    }
  }
}

/**
 * Streams interleaved stereo PCM16 frames and accumulates the audit's measurements. Pure (no I/O),
 * so tests can feed synthetic signals directly. Call `push` with consecutive blocks, then `finish`.
 */
export class AudioAuditor {
  private frame = 0;
  // Duplicate features.
  private readonly mono: Float64Array;
  private monoFill = 0;
  private readonly re = new Float64Array(FFT_M);
  private readonly im = new Float64Array(FFT_M);
  private readonly mag2 = new Float64Array(MAX_BAND_BIN);
  private readonly bands = new Float64Array(AUDIT_SETTINGS.bands);
  private featureCount = 0;
  private featureCap = 4096;
  private features: Float64Array;
  private levels: Float64Array;
  private readonly speechRegions: {start: number; end: number}[] | null;
  private speechCursor = 0;
  // Clicks: |second difference| history with a context window either side.
  private l1 = 0;
  private l2 = 0;
  private r1 = 0;
  private r2 = 0;
  private d2 = new Int32Array(0);
  private d2Len = 0;
  private d2Start = 0;
  private d2FirstCand = Infinity;
  private d2LastCand = -1;
  private clickPrefix = new Float64Array(0);
  private clickTimes: {at: number; size: number}[] = [];
  // Clipping and silence runs.
  private clipStart = -1;
  private clipLength = 0;
  private clipWindows: {start: number; end: number; count: number}[] = [];
  private silenceStart = -1;
  private silences: {start: number; end: number}[] = [];
  constructor(private readonly plan: Pick<RenderPlan, 'duration' | 'speech' | 'clips'> | null = null) {
    const s = AUDIT_SETTINGS;
    this.mono = new Float64Array(s.window);
    this.features = new Float64Array(this.featureCap * s.bands);
    this.levels = new Float64Array(this.featureCap);
    const regions = plan?.speech;
    if (regions?.length) {
      const sorted = regions.filter(r => r.end > r.start).sort((a, b) => a.start - b.start);
      const merged: {start: number; end: number}[] = [];
      for (const r of sorted) {
        const last = merged.at(-1);
        if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
        else merged.push({start: r.start, end: r.end});
      }
      this.speechRegions = merged;
    } else {
      this.speechRegions = null;
    }
  }
  /** With an isolated speech bus, test repetition on voices only. Other checks always hear the master. */
  push(samples: Int16Array, dialogue?: Float32Array) {
    const frames = samples.length >> 1;
    if (frames === 0) return;
    this.pass1(samples, frames);
    if (dialogue) this.pushMonoFromDialogue(dialogue, frames);
    else this.pushMonoFromPcm(samples, frames);
    this.frame += frames;
    this.scanClicks(false);
  }
  private pass1(samples: Int16Array, frames: number) {
    const s = AUDIT_SETTINGS,
      base = this.d2Len,
      needed = base + frames;
    if (this.d2.length < needed) {
      const next = new Int32Array(needed);
      if (base > 0) next.set(this.d2.subarray(0, base));
      this.d2 = next;
    }
    const d2 = this.d2,
      startFrame = this.frame;
    let l1 = this.l1,
      l2 = this.l2,
      r1 = this.r1,
      r2 = this.r2,
      clipStart = this.clipStart,
      clipLength = this.clipLength,
      silenceStart = this.silenceStart,
      firstCand = this.d2FirstCand,
      lastCand = this.d2LastCand;
    const clickAbs = s.clickAbs;
    // Pass 1: clipping, digital silence, and |second difference| over master PCM16.
    for (let i = 0, j = 0; i < frames; i++, j += 2) {
      const l = samples[j],
        r = samples[j + 1];
      // Clipping: either channel at full scale (Int16: 32767 or -32768).
      if ((l ^ (l >> 15)) === 32767 || (r ^ (r >> 15)) === 32767) {
        if (clipStart < 0) clipStart = startFrame + i;
        clipLength++;
      } else if (clipStart >= 0) {
        this.clipStart = clipStart;
        this.clipLength = clipLength;
        this.closeClip(startFrame + i);
        clipStart = -1;
        clipLength = 0;
      }
      // Digital silence: both channels within one LSB (-1..1).
      if ((l + 1) >>> 0 <= 2 && (r + 1) >>> 0 <= 2) {
        if (silenceStart < 0) silenceStart = startFrame + i;
      } else if (silenceStart >= 0) {
        this.silenceStart = silenceStart;
        this.closeSilence(startFrame + i);
        silenceStart = -1;
      }
      // Second difference, the larger of the two channels (branchless 32-bit integer arithmetic).
      const dl0 = l - (l1 << 1) + l2,
        ml = dl0 >> 31,
        dl = (dl0 ^ ml) - ml;
      const dr0 = r - (r1 << 1) + r2,
        mr = dr0 >> 31,
        dr = (dr0 ^ mr) - mr;
      l2 = l1;
      l1 = l;
      r2 = r1;
      r1 = r;
      const diff = dl - dr,
        d = dl - (diff & (diff >> 31));
      const idx = base + i;
      d2[idx] = d;
      if (d >= clickAbs) {
        if (idx < firstCand) firstCand = idx;
        lastCand = idx;
      }
    }
    if (startFrame < 2) {
      if (startFrame === 0) d2[base] = 0;
      if (startFrame + frames > 1) d2[base + 1 - startFrame] = 0;
    }
    this.l1 = l1;
    this.l2 = l2;
    this.r1 = r1;
    this.r2 = r2;
    this.clipStart = clipStart;
    this.clipLength = clipLength;
    this.silenceStart = silenceStart;
    this.d2FirstCand = firstCand;
    this.d2LastCand = lastCand;
    this.d2Len = needed;
  }
  private pushMonoFromDialogue(dialogue: Float32Array, frames: number) {
    const s = AUDIT_SETTINGS,
      mono = this.mono,
      win = s.window,
      hop = s.hop;
    let fill = this.monoFill,
      pos = 0;
    while (pos < frames) {
      const take = Math.min(frames - pos, win - fill);
      for (let k = 0, j = pos << 1; k < take; k++, j += 2) mono[fill + k] = (dialogue[j] + dialogue[j + 1]) * 0.5;
      fill += take;
      pos += take;
      if (fill === win) {
        this.feature();
        mono.copyWithin(0, hop);
        fill = win - hop;
      }
    }
    this.monoFill = fill;
  }
  private pushMonoFromPcm(samples: Int16Array, frames: number) {
    const s = AUDIT_SETTINGS,
      mono = this.mono,
      win = s.window,
      hop = s.hop,
      inv = 1 / 65536;
    let fill = this.monoFill,
      pos = 0;
    while (pos < frames) {
      const take = Math.min(frames - pos, win - fill);
      for (let k = 0, j = pos << 1; k < take; k++, j += 2) mono[fill + k] = (samples[j] + samples[j + 1]) * inv;
      fill += take;
      pos += take;
      if (fill === win) {
        this.feature();
        mono.copyWithin(0, hop);
        fill = win - hop;
      }
    }
    this.monoFill = fill;
  }
  private closeClip(at: number) {
    if (this.clipStart < 0) return;
    if (this.clipLength >= AUDIT_SETTINGS.clipRun) {
      const last = this.clipWindows.at(-1),
        start = this.clipStart / RATE,
        end = at / RATE;
      if (last && start - last.end <= AUDIT_SETTINGS.clipMerge) {
        last.end = end;
        last.count += this.clipLength;
      } else this.clipWindows.push({start, end, count: this.clipLength});
    }
    this.clipStart = -1;
    this.clipLength = 0;
  }
  private closeSilence(at: number) {
    if (this.silenceStart < 0) return;
    if (at - this.silenceStart >= AUDIT_SETTINGS.silenceMin * RATE)
      this.silences.push({start: this.silenceStart / RATE, end: at / RATE});
    this.silenceStart = -1;
  }
  private growFeatures() {
    const s = AUDIT_SETTINGS;
    const nextCap = Math.ceil(this.featureCap * 1.5);
    const nextF = new Float64Array(nextCap * s.bands);
    nextF.set(this.features);
    const nextL = new Float64Array(nextCap);
    nextL.set(this.levels);
    this.features = nextF;
    this.levels = nextL;
    this.featureCap = nextCap;
  }
  private feature() {
    const s = AUDIT_SETTINGS;
    if (this.featureCount === this.featureCap) this.growFeatures();
    if (this.speechRegions !== null) {
      const at = (this.featureCount * s.hop + (FFT_N >> 1)) / RATE;
      const regions = this.speechRegions;
      let idx = this.speechCursor;
      while (idx < regions.length && regions[idx].end <= at) idx++;
      this.speechCursor = idx;
      if (idx >= regions.length || at < regions[idx].start) {
        this.levels[this.featureCount++] = -Infinity;
        return;
      }
    }
    const mono = this.mono,
      re = this.re,
      im = this.im,
      mag2 = this.mag2,
      bands = this.bands;
    // Fused Hann window + bit-reversal + size-4 radix-4 stage + time-domain energy.
    let energy = 0;
    for (let i = 0; i < FFT_M; i += 4) {
      const j0 = FFT_REV2[i],
        j1 = FFT_REV2[i + 1],
        j2 = FFT_REV2[i + 2],
        j3 = FFT_REV2[i + 3];
      const r0 = mono[j0] * HANN[j0],
        i0 = mono[j0 + 1] * HANN[j0 + 1];
      const r1 = mono[j1] * HANN[j1],
        i1 = mono[j1 + 1] * HANN[j1 + 1];
      const r2 = mono[j2] * HANN[j2],
        i2 = mono[j2 + 1] * HANN[j2 + 1];
      const r3 = mono[j3] * HANN[j3],
        i3 = mono[j3 + 1] * HANN[j3 + 1];
      energy += r0 * r0 + i0 * i0 + r1 * r1 + i1 * i1 + r2 * r2 + i2 * i2 + r3 * r3 + i3 * i3;
      const t0r = r0 + r1,
        t0i = i0 + i1,
        t1r = r0 - r1,
        t1i = i0 - i1,
        t2r = r2 + r3,
        t2i = i2 + i3,
        t3r = r2 - r3,
        t3i = i2 - i3;
      re[i] = t0r + t2r;
      im[i] = t0i + t2i;
      re[i + 1] = t1r + t3i;
      im[i + 1] = t1i - t3r;
      re[i + 2] = t0r - t2r;
      im[i + 2] = t0i - t2i;
      re[i + 3] = t1r - t3i;
      im[i + 3] = t1i + t3r;
    }
    if (energy <= FLOOR_ENERGY_THRESH) {
      this.levels[this.featureCount++] = -120;
      return;
    }
    fftRadix4Middle(re, im);
    // Exact Parseval total for bins 1..FFT_M-1: FFT_M * sum(w^2) - |Z[0]|^2.
    const dcRe = re[0] + re[FFT_HALF_M],
      dcIm = im[0] + im[FFT_HALF_M];
    const total = FFT_M * energy - (dcRe * dcRe + dcIm * dcIm);
    const level = 10 * Math.log10((total > 0 ? total : 0) * LEVEL_INV_SCALE + 1e-12);
    if (level <= s.floorDB) {
      this.levels[this.featureCount++] = level;
      return;
    }
    // Final radix-2 stage (size FFT_M) for bins 1..FFT_M-1.
    for (let k = 1; k < FFT_HALF_M; k++) {
      const b = k + FFT_HALF_M,
        wr = FFT_LAST_RE[k],
        wi = FFT_LAST_IM[k],
        rb = re[b],
        ib = im[b],
        tr = rb * wr - ib * wi,
        ti = rb * wi + ib * wr;
      re[b] = re[k] - tr;
      im[b] = im[k] - ti;
      re[k] += tr;
      im[k] += ti;
    }
    // Unpack real-input power spectrum |X[k]|^2 only for bins < MAX_BAND_BIN.
    for (let k = 1; k < MAX_BAND_BIN; k++) {
      const kp = FFT_M - k,
        r1 = re[k],
        i1 = im[k],
        r2 = re[kp],
        i2 = im[kp];
      const er = 0.5 * (r1 + r2),
        ei = 0.5 * (i1 - i2),
        or = 0.5 * (i1 + i2),
        oi = 0.5 * (r2 - r1),
        c = FFT_UNPACK_RE[k],
        sn = FFT_UNPACK_IM[k],
        tr = c * or - sn * oi,
        ti = c * oi + sn * or,
        xr = er + tr,
        xi = ei + ti;
      mag2[k] = xr * xr + xi * xi;
    }
    let mean = 0;
    const invBands = 1 / s.bands;
    for (let b = 0; b < s.bands; b++) {
      let bandEnergy = 0;
      for (let k = BAND_EDGES[b], end = BAND_END[b]; k < end; k++) bandEnergy += mag2[k];
      const val = 10 * Math.log10(bandEnergy * BAND_INV_WIDTH[b] + 1e-12);
      bands[b] = val;
      mean += val * invBands;
    }
    let norm = 0;
    for (let b = 0; b < s.bands; b++) {
      const v = bands[b] - mean;
      bands[b] = v;
      norm += v * v;
    }
    const invNorm = norm > 0 ? 1 / Math.sqrt(norm) : 1;
    const base = this.featureCount * s.bands;
    for (let b = 0; b < s.bands; b++) this.features[base + b] = bands[b] * invNorm;
    // Frame level relative to a full-scale sine through the Hann window (approximate dBFS).
    this.levels[this.featureCount++] = level;
  }
  /** Finds isolated spikes in the second difference; keeps `clickContext` samples for the next block. */
  private scanClicks(final: boolean) {
    const s = AUDIT_SETTINGS,
      w = s.clickContext,
      d = this.d2,
      len = this.d2Len,
      limit = final ? len : len - w - 2;
    if (limit <= 0) return;
    const first = this.d2Start === 0 ? 2 : w + 2;
    if (this.d2FirstCand < limit && this.d2LastCand >= first) {
      let prefix: Float64Array | null = null;
      let directChecks = 0;
      const ensurePrefix = () => {
        if (this.clickPrefix.length < len + 1) this.clickPrefix = new Float64Array(len + 1);
        const p = this.clickPrefix;
        p[0] = 0;
        for (let j = 0; j < len; j++) p[j + 1] = p[j] + d[j];
        return p;
      };
      const mean = (from: number, to: number) => {
        if (from < 0) from = 0;
        if (to > len) to = len;
        if (to <= from) return 0;
        if (prefix) return (prefix[to] - prefix[from]) / (to - from);
        let sum = 0;
        for (let j = from; j < to; j++) sum += d[j];
        return sum / (to - from);
      };
      const scanStart = this.d2FirstCand > first ? this.d2FirstCand : first;
      const scanEnd = this.d2LastCand + 1 < limit ? this.d2LastCand + 1 : limit;
      for (let i = scanStart; i < scanEnd; i++) {
        const v = d[i];
        if (v < s.clickAbs) continue;
        if (v < d[i - 1] || (i + 1 < len && v < d[i + 1]) || v < d[i - 2] || (i + 2 < len && v < d[i + 2])) continue;
        if (!prefix && ++directChecks > 64) prefix = ensurePrefix();
        const around = Math.max(mean(i - w - 2, i - 2), mean(i + 3, i + w + 3), 30);
        if (v < s.clickRatio * around) continue;
        const at = (this.d2Start + i) / RATE,
          last = this.clickTimes.at(-1);
        if (last && at - last.at <= s.clickMerge) last.size = Math.max(last.size, v);
        else this.clickTimes.push({at, size: v});
      }
    }
    // Keep the trailing context (and the samples not yet evaluated) for the next block.
    const keep = Math.max(0, limit - w - 2);
    if (!final && keep > 0) {
      d.copyWithin(0, keep, len);
      this.d2Len = len - keep;
      this.d2Start += keep;
      if (this.d2LastCand < limit) {
        this.d2FirstCand = Infinity;
        this.d2LastCand = -1;
      } else {
        this.d2FirstCand = Math.max(limit, this.d2FirstCand) - keep;
        this.d2LastCand -= keep;
      }
    }
  }
  /** Duplicated speech: runs of ≥ minDuplicate similar frames at the same lag. */
  private duplicates() {
    const s = AUDIT_SETTINGS,
      n = this.featureCount,
      f = this.features,
      levels = this.levels,
      minDup = s.minDuplicate,
      levelDB = s.levelDB,
      similarity = s.similarity,
      halfWin = s.window / 2,
      seconds = (frame: number) => (frame * s.hop + halfWin) / RATE;
    // Candidate frames: already gated by speechRegions in `feature()`, so level > floorDB suffices.
    const speech = new Uint8Array(n);
    for (let t = 0; t < n; t++) speech[t] = levels[t] > s.floorDB ? 1 : 0;
    const found: {a: number; b: number; length: number}[] = [];
    const covered = new Uint8Array(n);
    const match = (t: number, lag: number) => {
      const t2 = t + lag;
      if (speech[t] !== 1 || speech[t2] !== 1) return false;
      const dl = levels[t] - levels[t2];
      if (dl > levelDB || dl < -levelDB) return false;
      const a = t << 4,
        b = t2 << 4;
      const dot =
        f[a] * f[b] +
        f[a + 1] * f[b + 1] +
        f[a + 2] * f[b + 2] +
        f[a + 3] * f[b + 3] +
        f[a + 4] * f[b + 4] +
        f[a + 5] * f[b + 5] +
        f[a + 6] * f[b + 6] +
        f[a + 7] * f[b + 7] +
        f[a + 8] * f[b + 8] +
        f[a + 9] * f[b + 9] +
        f[a + 10] * f[b + 10] +
        f[a + 11] * f[b + 11] +
        f[a + 12] * f[b + 12] +
        f[a + 13] * f[b + 13] +
        f[a + 14] * f[b + 14] +
        f[a + 15] * f[b + 15];
      return dot >= similarity;
    };
    // Exact strided-probe scan: any run of length >= minDup starting in [t, t + minDup - 1]
    // must contain p = t + minDup - 1; if p fails, skip directly to p + 1.
    for (let lag = minDup; lag <= s.maxLag; lag++) {
      const limit = n - lag;
      let t = 0;
      while (t + minDup <= limit) {
        const p = t + minDup - 1;
        const p2 = p + lag;
        if (speech[p] !== 1 || speech[p2] !== 1) {
          t = p + 1;
          continue;
        }
        const dl = levels[p] - levels[p2];
        if (dl > levelDB || dl < -levelDB) {
          t = p + 1;
          continue;
        }
        const a = p << 4,
          b = p2 << 4;
        if (
          f[a] * f[b] +
            f[a + 1] * f[b + 1] +
            f[a + 2] * f[b + 2] +
            f[a + 3] * f[b + 3] +
            f[a + 4] * f[b + 4] +
            f[a + 5] * f[b + 5] +
            f[a + 6] * f[b + 6] +
            f[a + 7] * f[b + 7] +
            f[a + 8] * f[b + 8] +
            f[a + 9] * f[b + 9] +
            f[a + 10] * f[b + 10] +
            f[a + 11] * f[b + 11] +
            f[a + 12] * f[b + 12] +
            f[a + 13] * f[b + 13] +
            f[a + 14] * f[b + 14] +
            f[a + 15] * f[b + 15] <
          similarity
        ) {
          t = p + 1;
          continue;
        }
        let start = p;
        while (start > t && match(start - 1, lag)) start--;
        let end = p + 1;
        while (end < limit && match(end, lag)) end++;
        const run = end - start;
        if (run >= minDup) {
          // Report each repeated stretch once, at its shortest lag.
          let overlap = 0;
          for (let x = start; x < end; x++) overlap += covered[x + lag];
          if (overlap < run / 2) {
            found.push({a: start, b: start + lag, length: run});
            for (let x = start; x < end; x++) covered[x + lag] = 1;
          }
        }
        t = end + 1;
      }
    }
    return found
      .sort((x, y) => x.a - y.a)
      .map(d => {
        const start = seconds(d.a),
          end = seconds(d.a + d.length),
          repeatAt = seconds(d.b),
          gap = Math.max(0, repeatAt - end);
        return {
          kind: 'duplicate' as const,
          severity: gap <= 1 ? ('high' as const) : ('medium' as const),
          start,
          end,
          repeatAt,
          label: `${(end - start).toFixed(1)} s of speech heard again at ${repeatAt.toFixed(1)} s${gap <= 1 ? ' (back to back)' : ''}`,
        };
      });
  }
  finish(): AuditResult {
    const s = AUDIT_SETTINGS;
    this.closeClip(this.frame);
    const tail = this.silenceStart;
    this.closeSilence(this.frame);
    this.scanClicks(true);
    const duration = this.frame / RATE,
      findings: AuditFinding[] = [];
    // Clicks and crackle (an edge of a clipped run is reported as clipping, not as a click).
    const clicks = this.clickTimes.filter(
      c => !this.clipWindows.some(w => c.at >= w.start - 0.01 && c.at <= w.end + 0.01),
    );
    for (let i = 0; i < clicks.length; ) {
      let j = i + 1;
      while (j < clicks.length && clicks[j].at - clicks[j - 1].at < 1) j++;
      const group = clicks.slice(i, j);
      if (group.length >= s.crackleCount)
        findings.push({
          kind: 'crackle',
          severity: group.length >= 3 * s.crackleCount ? 'high' : 'medium',
          start: group[0].at,
          end: group.at(-1)!.at,
          count: group.length,
          label: `Crackle · ${group.length} clicks`,
        });
      else
        for (const c of group)
          findings.push({
            kind: 'click',
            severity: c.size >= 12000 ? 'medium' : 'low',
            start: c.at,
            end: c.at,
            label: 'Click · a sudden jump in the waveform',
          });
      i = j;
    }
    for (const w of this.clipWindows)
      findings.push({
        kind: 'clipping',
        severity: w.count >= 10 ? 'high' : 'medium',
        start: w.start,
        end: w.end,
        count: w.count,
        label: `Hard clipping · ${w.count} full-scale samples`,
      });
    // Digital silence, judged against the plan's clips when known.
    const speechClips = (this.plan?.clips ?? [])
      .filter(c => c.gain > 0)
      .map(c => ({start: c.start, end: c.start + (c.sourceEnd - c.sourceStart)}));
    for (const gap of this.silences) {
      const length = gap.end - gap.start,
        inside = speechClips.some(c => gap.start >= c.start + 0.05 && gap.end <= c.end - 0.05),
        covered = speechClips.some(c => c.start < gap.end && c.end > gap.start);
      if (gap.start <= 0.001 || (tail >= 0 && gap.end >= duration - 0.001)) {
        if (length >= s.edgeMin)
          findings.push({
            kind: 'edge_silence',
            severity: 'low',
            start: gap.start,
            end: gap.end,
            label: `${gap.start <= 0.001 ? 'Leading' : 'Trailing'} digital silence · ${length.toFixed(1)} s`,
          });
      } else if (inside)
        findings.push({
          kind: 'dropout',
          severity: length >= 0.1 ? 'high' : 'medium',
          start: gap.start,
          end: gap.end,
          label: `Dropout inside a clip · ${(length * 1000).toFixed(0)} ms of digital silence`,
        });
      else if (length >= s.gapMin)
        findings.push({
          kind: 'silence_gap',
          severity: covered ? 'medium' : 'low',
          start: gap.start,
          end: gap.end,
          label: `Digital silence gap · ${length.toFixed(1)} s`,
        });
    }
    findings.push(...this.duplicates());
    const counts = {
      duplicate: 0,
      click: 0,
      crackle: 0,
      clipping: 0,
      dropout: 0,
      silence_gap: 0,
      edge_silence: 0,
      loop_seam_under_speech: 0,
    };
    for (const f of findings) counts[f.kind]++;
    const rank = {high: 0, medium: 1, low: 2};
    const kept = findings
      .sort((a, b) => rank[a.severity] - rank[b.severity] || a.start - b.start)
      .slice(0, s.maxFindings)
      .sort((a, b) => a.start - b.start)
      .map(f => ({
        ...f,
        start: round(f.start),
        end: round(f.end),
        ...(f.repeatAt === undefined ? {} : {repeatAt: round(f.repeatAt)}),
      }));
    return {
      duration: round(duration),
      findings: kept,
      counts,
      truncated: findings.length > kept.length,
      measurement:
        'Rendered mix, 44.1 kHz: duplicate speech (≥ 0.5 s, within 8 s, band-shape similarity), clicks (second-difference spikes), full-scale clipping and exact digital silence.',
    };
  }
}
const round = (v: number) => Math.round(v * 1000) / 1000;

/** Audits a 44.1 kHz stereo PCM16 WAV written by the render kernel (44-byte header) in bounded blocks. */
export async function auditWav(path: string, plan: RenderPlan | null, check: () => void = () => {}) {
  const file = await open(path, 'r');
  try {
    const header = Buffer.alloc(44);
    await file.read(header, 0, 44, 0);
    let at = 12,
      dataStart = 44,
      dataBytes = 0;
    // Find the data chunk (renders write a canonical header; tolerate others).
    const head = Buffer.alloc(4096);
    const {bytesRead} = await file.read(head, 0, 4096, 0);
    while (at + 8 <= bytesRead) {
      const id = head.toString('latin1', at, at + 4),
        size = head.readUInt32LE(at + 4);
      if (id === 'fmt ' && (head.readUInt16LE(at + 10) !== 2 || head.readUInt32LE(at + 12) !== RATE))
        throw new Error('The audit reads 44.1 kHz stereo renders only.');
      if (id === 'data') {
        dataStart = at + 8;
        dataBytes = size;
        break;
      }
      at += 8 + size + (size % 2);
    }
    if (!dataBytes) throw new Error('The rendered file has no audio data.');
    const auditor = new AudioAuditor(plan),
      buf = new ArrayBuffer(65536 * 4),
      block = Buffer.from(buf),
      pcm = new Int16Array(buf);
    for (let offset = 0; offset < dataBytes; ) {
      check();
      const want = Math.min(block.length, dataBytes - offset),
        {bytesRead: got} = await file.read(block, 0, want, dataStart + offset);
      if (!got) break;
      const usable = got - (got % 4);
      auditor.push(pcm.subarray(0, usable >> 1));
      offset += usable;
      // Yield to the event loop between blocks.
      await new Promise(resolve => setImmediate(resolve));
    }
    return auditor.finish();
  } finally {
    await file.close();
  }
}

type Row = {
  key: string;
  render: string;
  episode: string;
  version: string | null;
  status: 'queued' | 'running' | 'checked' | 'failed';
  result: string | null;
  error: string | null;
  created: number;
  updated: number;
};
export const auditRequest = z
  .object({
    episodeId: z.string().uuid().optional(),
    versionId: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

export class AudioAudits {
  private pumping: Promise<void> | null = null;
  private stopped = false;
  constructor(private readonly deps: {store: Store; renders: Renders; now?: () => number}) {}
  private get db() {
    return this.deps.store.db;
  }
  private now() {
    return (this.deps.now ?? Date.now)();
  }
  /**
   * Starts (or reads) the audit of a source's mix: the plain WAV render is requested through
   * `render_episode_mix` (cached, and metered like any render), then audited once per render key.
   */
  async request(input: unknown, caller: RenderCaller) {
    const v = auditRequest.parse(input);
    if (!v.episodeId && !v.versionId) throw new Invalid('Pass episodeId or versionId.', {code: 'missing_source'});
    const render = await this.deps.renders.request({...v, format: 'wav'}, caller),
      info = this.deps.renders.info(render.renderId)!;
    if (info.status === 'failed' || info.status === 'expired')
      throw new Conflict(`The mix render ${info.status}: ${render.error ?? 'render it again'}.`, {
        code: 'render_failed',
      });
    if (info.path) {
      const row = this.row(info.key);
      if (!row || row.status === 'failed') {
        const now = this.now();
        this.db
          .query('INSERT OR REPLACE INTO audio_audits VALUES (?,?,?,?,?,?,?,?,?)')
          .run(info.key, info.id, info.episode, info.version, 'queued', null, null, row?.created ?? now, now);
      }
      this.kick();
    }
    return this.view(info.key, render.renderId);
  }
  private row(key: string) {
    return this.db.query('SELECT * FROM audio_audits WHERE key=?').get(key) as Row | null;
  }
  /** The latest finished audit of an episode, for Review. */
  latest(episode: string) {
    const row = this.db
      .query("SELECT * FROM audio_audits WHERE episode=? AND status='checked' ORDER BY updated DESC,rowid DESC LIMIT 1")
      .get(episode) as Row | null;
    return row ? this.view(row.key, row.render) : null;
  }
  private view(key: string, renderId: string) {
    const row = this.row(key),
      info = this.deps.renders.info(renderId),
      stored = row?.result ? (JSON.parse(row.result) as AuditResult) : null;
    const status = row ? row.status : info?.path ? 'queued' : 'rendering';
    // Round 6: loop seams under speech come from the audited source's layout, so audits checked before
    // round 6 report them too.
    const source =
        status === 'checked' && stored && row
          ? this.deps.renders.sourceProject?.(row.episode, row.version ?? null)
          : null,
      seams = source ? loopSeamFindings(source) : [],
      result = stored
        ? {
            ...stored,
            findings: [...stored.findings, ...seams],
            counts: {...stored.counts, loop_seam_under_speech: seams.length},
          }
        : null;
    return {
      status,
      renderId,
      episodeId: info?.episode ?? row?.episode ?? '',
      versionId: info?.version ?? row?.version ?? null,
      checkedAt: row?.status === 'checked' ? row.updated : null,
      duration: result?.duration ?? info?.plan.duration ?? 0,
      counts: result?.counts ?? null,
      findings: result?.findings ?? [],
      truncated: result?.truncated ?? false,
      error: row?.error ?? '',
      next:
        status === 'checked'
          ? (result?.findings.length ?? 0)
            ? `Listen at each finding’s start time (mix seconds). Duplicates and dropouts are usually edits to fix; clicks may be in the source recording.${seams.some(f => f.op) ? ' A loop_seam_under_speech finding carries op, a ready crossfade to send with propose_sync_edits.' : ''}`
            : 'No duplicates, clicks, clipping or digital-silence problems were found. Still listen through.'
          : status === 'failed'
            ? 'Call audit_episode_audio again to retry.'
            : 'The audit is running. Call audit_episode_audio again with the same arguments to read it.',
    };
  }

  resume() {
    this.stopped = false;
    this.db.query("UPDATE audio_audits SET status='queued' WHERE status='running'").run();
    this.kick();
  }
  kick() {
    if (this.stopped || this.pumping) return;
    this.pumping = this.pump()
      .catch(err => log.warn('Audio audit queue stopped.', {task: 'audit', err}))
      .finally(() => {
        this.pumping = null;
      });
  }
  async drain() {
    while (this.pumping) await this.pumping;
  }
  async stop() {
    this.stopped = true;
    await this.drain();
  }
  private async pump() {
    while (!this.stopped) {
      const next = this.db
        .query("SELECT * FROM audio_audits WHERE status='queued' ORDER BY created,rowid LIMIT 1")
        .get() as Row | null;
      if (!next) return;
      const claimed = this.db
        .query("UPDATE audio_audits SET status='running',updated=? WHERE key=? AND status='queued'")
        .run(this.now(), next.key).changes;
      if (!claimed) continue;
      try {
        const info = this.deps.renders.info(next.render);
        if (!info?.path) throw new Error('The rendered mix expired before it was audited. Audit again.');
        const result = await auditWav(info.path, info.plan, () => {
          if (this.stopped) throw new Error('stopping');
        });
        this.db
          .query("UPDATE audio_audits SET status='checked',result=?,error=NULL,updated=? WHERE key=?")
          .run(JSON.stringify(result), this.now(), next.key);
      } catch (error) {
        if (this.stopped) this.db.query("UPDATE audio_audits SET status='queued' WHERE key=?").run(next.key);
        else {
          log.warn('Audio audit failed.', {task: 'audit', err: error});
          this.db
            .query("UPDATE audio_audits SET status='failed',error=?,updated=? WHERE key=?")
            .run((error instanceof Error ? error.message : String(error)).slice(0, 500), this.now(), next.key);
        }
      }
    }
  }
}

const auditFinding = out({
  kind: z
    .string()
    .describe(
      'duplicate, click, crackle, clipping, dropout, silence_gap, edge_silence or loop_seam_under_speech (a music loop join spliced over under 1 s while a line plays: the bed restarts mid-line).',
    ),
  severity: z.string().describe('low, medium or high.'),
  start: z.number().describe('Seconds into the mix.'),
  end: z.number(),
  label: z.string(),
  op: out({kind: z.literal('crossfade'), from: z.string(), to: z.string(), seconds: z.number()})
    .nullable()
    .optional()
    .describe(
      'loop_seam_under_speech: a ready propose_sync_edits operation (a 6 s equal-power crossfade of the two loop pieces); null when the pieces are too short for one.',
    ),
});
export function auditTools(audits: AudioAudits): ToolDefinition[] {
  return [
    defineTool({
      name: 'audit_episode_audio',
      access: 'read',
      scope: v => {
        const targets: ScopeTarget[] = [];
        if (v.episodeId) targets.push({episode: v.episodeId});
        if (v.versionId) targets.push({version: v.versionId});
        if (!targets.length) throw new Invalid('Pass episodeId or versionId.', {code: 'missing_source'});
        return targets;
      },
      description:
        'Audit an episode’s mix for audio defects, with timestamps (mix seconds) and severity: duplicated speech (the same ≥ 0.5 s heard twice within 8 s, e.g. a copied clip or stutter), clicks and crackle (sudden sample jumps), hard clipping, digital-silence dropouts or long gaps, and loop_seam_under_speech (a music bed’s loop join spliced over under 1 s while a line plays, with op: a ready {kind: "crossfade", from, to, seconds: 6} for propose_sync_edits). Source as in render_episode_mix: versionId, else the published head, else the generated audio. Runs locally on the rendered WAV (it starts or reuses that render; no provider, no credits). Call again with the same arguments until status is checked. Results are shown to the owner in Review.',
      annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
      input: z
        .object({
          episodeId: uuidArg().optional().describe('Episode to audit (its published head, else generated audio).'),
          versionId: sha256().optional().describe('A cloud branch from list_sync_versions to audit instead.'),
        })
        .strict(),
      output: out({
        status: z.string().describe('rendering, queued, running, checked or failed.'),
        renderId: z.string(),
        episodeId: z.string(),
        versionId: z.string().nullable(),
        duration: z.number(),
        counts: z.record(z.string(), z.number()).nullable(),
        findings: z.array(auditFinding),
        truncated: z.boolean(),
        error: z.string(),
        next: z.string(),
      }),
      handler: (v, c) => audits.request(v, {owner: c.owner, principal: c.principal}),
    }),
  ];
}
