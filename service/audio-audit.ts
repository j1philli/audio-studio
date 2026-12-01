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

/** In-place radix-2 FFT (re, im of length n, a power of two). */
function fft(re: Float64Array, im: Float64Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const step = (-2 * Math.PI) / size;
    for (let start = 0; start < n; start += size)
      for (let k = 0; k < size / 2; k++) {
        const a = start + k,
          b = a + size / 2,
          wr = Math.cos(step * k),
          wi = Math.sin(step * k),
          tr = re[b] * wr - im[b] * wi,
          ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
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
  private readonly features: number[] = [];
  private readonly levels: number[] = [];
  private readonly hann: Float64Array;
  private readonly edges: number[];
  // Clicks: |second difference| history with a context window either side.
  private l1 = 0;
  private l2 = 0;
  private r1 = 0;
  private r2 = 0;
  private d2 = new Float64Array(0);
  private d2Start = 0;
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
    this.hann = Float64Array.from({length: s.window}, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / s.window));
    // Log-spaced band edges between 150 Hz and 7 kHz, as FFT bins.
    this.edges = Array.from({length: s.bands + 1}, (_, i) =>
      Math.max(1, Math.round((150 * (7000 / 150) ** (i / s.bands) * s.window) / RATE)),
    );
  }
  push(samples: Int16Array) {
    const s = AUDIT_SETTINGS,
      frames = samples.length >> 1,
      base = this.d2.length,
      d2 = new Float64Array(base + frames);
    d2.set(this.d2);
    this.d2 = d2;
    for (let i = 0; i < frames; i++) {
      const l = samples[2 * i],
        r = samples[2 * i + 1],
        at = this.frame + i;
      // Clipping: either channel at full scale.
      if (l >= 32767 || l <= -32768 || r >= 32767 || r <= -32768) {
        if (this.clipStart < 0) this.clipStart = at;
        this.clipLength++;
      } else this.closeClip(at);
      // Digital silence: both channels within one LSB.
      if (l >= -1 && l <= 1 && r >= -1 && r <= 1) {
        if (this.silenceStart < 0) this.silenceStart = at;
      } else this.closeSilence(at);
      // Second difference, the larger of the two channels.
      const dl = Math.abs(l - 2 * this.l1 + this.l2),
        dr = Math.abs(r - 2 * this.r1 + this.r2);
      this.l2 = this.l1;
      this.l1 = l;
      this.r2 = this.r1;
      this.r1 = r;
      d2[base + i] = at < 2 ? 0 : dl > dr ? dl : dr;
      // Mono for features.
      this.mono[this.monoFill++] = (l + r) / 65536;
      if (this.monoFill === s.window) {
        this.feature();
        this.mono.copyWithin(0, s.hop);
        this.monoFill = s.window - s.hop;
      }
    }
    this.frame += frames;
    this.scanClicks(false);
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
  private feature() {
    const s = AUDIT_SETTINGS,
      re = new Float64Array(s.window),
      im = new Float64Array(s.window);
    for (let i = 0; i < s.window; i++) re[i] = this.mono[i] * this.hann[i];
    fft(re, im);
    const bands = new Float64Array(s.bands);
    let mean = 0,
      total = 0;
    for (let k = 1; k < s.window / 2; k++) total += re[k] * re[k] + im[k] * im[k];
    for (let b = 0; b < s.bands; b++) {
      let energy = 0;
      for (let k = this.edges[b]; k < Math.max(this.edges[b] + 1, this.edges[b + 1]); k++)
        energy += re[k] * re[k] + im[k] * im[k];
      bands[b] = 10 * Math.log10(energy / Math.max(1, this.edges[b + 1] - this.edges[b]) + 1e-12);
      mean += bands[b] / s.bands;
    }
    let norm = 0;
    for (let b = 0; b < s.bands; b++) {
      bands[b] -= mean;
      norm += bands[b] * bands[b];
    }
    norm = Math.sqrt(norm) || 1;
    for (let b = 0; b < s.bands; b++) this.features.push(bands[b] / norm);
    // Frame level relative to a full-scale sine through the Hann window (approximate dBFS).
    this.levels.push(10 * Math.log10(total / (1.5 * (s.window / 4) ** 2) + 1e-12));
  }
  /** Finds isolated spikes in the second difference; keeps `clickContext` samples for the next block. */
  private scanClicks(final: boolean) {
    const s = AUDIT_SETTINGS,
      w = s.clickContext,
      d = this.d2,
      limit = final ? d.length : d.length - w - 2;
    if (limit <= 0) return;
    const prefix = new Float64Array(d.length + 1);
    for (let i = 0; i < d.length; i++) prefix[i + 1] = prefix[i] + d[i];
    const mean = (from: number, to: number) => {
      from = Math.max(0, from);
      to = Math.min(d.length, to);
      return to > from ? (prefix[to] - prefix[from]) / (to - from) : 0;
    };
    const first = this.d2Start === 0 ? 2 : w + 2;
    for (let i = first; i < limit; i++) {
      const v = d[i];
      if (v < s.clickAbs) continue;
      if (v < d[i - 1] || v < d[i + 1] || v < (d[i - 2] ?? 0) || v < (d[i + 2] ?? 0)) continue;
      const around = Math.max(mean(i - w - 2, i - 2), mean(i + 3, i + w + 3), 30);
      if (v < s.clickRatio * around) continue;
      const at = (this.d2Start + i) / RATE,
        last = this.clickTimes.at(-1);
      if (last && at - last.at <= s.clickMerge) last.size = Math.max(last.size, v);
      else this.clickTimes.push({at, size: v});
    }
    // Keep the trailing context (and the samples not yet evaluated) for the next block.
    const keep = Math.max(0, limit - w - 2);
    if (!final) {
      this.d2 = d.slice(keep);
      this.d2Start += keep;
    }
  }
  /** Duplicated speech: runs of ≥ minDuplicate similar frames at the same lag. */
  private duplicates() {
    const s = AUDIT_SETTINGS,
      n = this.levels.length,
      f = this.features,
      seconds = (frame: number) => (frame * s.hop + s.window / 2) / RATE;
    // Candidate frames: inside a scheduled speech region (when known) and above the floor.
    const regions = this.plan?.speech;
    const speech = new Uint8Array(n);
    for (let t = 0; t < n; t++) {
      const at = seconds(t);
      speech[t] =
        this.levels[t] > s.floorDB && (!regions?.length || regions.some(r => at >= r.start && at < r.end)) ? 1 : 0;
    }
    const found: {a: number; b: number; length: number}[] = [];
    const covered = new Uint8Array(n);
    for (let lag = s.minDuplicate; lag <= s.maxLag; lag++) {
      let run = 0;
      for (let t = 0; t + lag < n; t++) {
        let ok =
          speech[t] === 1 && speech[t + lag] === 1 && Math.abs(this.levels[t] - this.levels[t + lag]) <= s.levelDB;
        if (ok) {
          let dot = 0;
          const a = t * s.bands,
            b = (t + lag) * s.bands;
          for (let k = 0; k < s.bands; k++) dot += f[a + k] * f[b + k];
          ok = dot >= s.similarity;
        }
        if (ok) run++;
        if (!ok || t + lag === n - 1) {
          const end = ok ? t + 1 : t;
          if (run >= s.minDuplicate) {
            const start = end - run;
            // Report each repeated stretch once, at its shortest lag.
            let overlap = 0;
            for (let x = start; x < end; x++) overlap += covered[x + lag];
            if (overlap < run / 2) {
              found.push({a: start, b: start + lag, length: run});
              for (let x = start; x < end; x++) covered[x + lag] = 1;
            }
          }
          run = 0;
        }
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
      block = Buffer.alloc(65536 * 4);
    for (let offset = 0; offset < dataBytes; ) {
      check();
      const want = Math.min(block.length, dataBytes - offset),
        {bytesRead: got} = await file.read(block, 0, want, dataStart + offset);
      if (!got) break;
      const usable = got - (got % 4);
      auditor.push(new Int16Array(block.buffer.slice(block.byteOffset, block.byteOffset + usable)));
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
