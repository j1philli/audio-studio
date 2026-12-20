import {RATE} from './render-mix';

const hop = RATE / 50; // 882 frames (20 ms)
const step = 18;
const stepsPerHop = hop / step; // 49
const hz = RATE / step; // 2450
const hann = Float64Array.from({length: hz}, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (hz - 1)));
const tone50 = 2 * Math.cos((2 * Math.PI * 50) / hz);
const tone60 = 2 * Math.cos((2 * Math.PI * 60) / hz);
const floorTones = Float64Array.from([40, 43, 46, 54, 57, 63, 66, 69, 72], f => 2 * Math.cos((2 * Math.PI * f) / hz));
const MAINS_MIN_PEAK = ((0.005 * hz) / 4) ** 2;
const INV_32768 = 1 / 32768;
const INV_32768_SQ = INV_32768 * INV_32768;
const TWO_STEP = 2 * step;
const TWO_HOP = 2 * hop;
const STEREO_MIN_STRONG = 0.004 ** 2;
const STEREO_MAX_WEAK = 1e-8;
const POP_MIN_FLOOR = 0.095 ** 2;
const POP_MEDIAN_SCALE = 3.5 ** 2;

// Butterworth low-pass coefficients for short bass bursts, after box averaging to 2450 Hz.
function lowPassCoeffs(q: number) {
  const k = Math.tan((Math.PI * 110) / hz),
    norm = 1 / (1 + k / q + k * k);
  return {a: k * k * norm, b: 2 * (k * k - 1) * norm, c: (1 - k / q + k * k) * norm};
}
const LP1 = lowPassCoeffs(0.5411961);
const LP2 = lowPassCoeffs(1.306563);

/**
 * Hann-windowed Goertzel bins (input is already multiplied by `hann`).
 * Require a narrow 50/60 Hz line well above the median of the 9 surrounding bass bins.
 */
function mains(input: Float64Array) {
  let prev50 = 0,
    older50 = 0,
    prev60 = 0,
    older60 = 0;
  for (let i = 0; i < hz; i++) {
    const x = input[i];
    const next50 = x + tone50 * prev50 - older50;
    older50 = prev50;
    prev50 = next50;
    const next60 = x + tone60 * prev60 - older60;
    older60 = prev60;
    prev60 = next60;
  }
  const a = prev50 * prev50 + older50 * older50 - tone50 * prev50 * older50;
  const b = prev60 * prev60 + older60 * older60 - tone60 * prev60 * older60;
  const peak = a > b ? a : b;
  if (!(peak > MAINS_MIN_PEAK)) return 0;
  // Exact median test: peak > 100 * sortedFloor[4] iff at least 5 of the 9 floor bins satisfy peak > 100 * val.
  let below = 0,
    notBelow = 0;
  for (let t = 0; t < 9; t++) {
    const coeff = floorTones[t];
    let prev = 0,
      older = 0;
    for (let i = 0; i < hz; i++) {
      const next = input[i] + coeff * prev - older;
      older = prev;
      prev = next;
    }
    const val = prev * prev + older * older - coeff * prev * older;
    if (peak > 100 * val) {
      if (++below === 5) return a > b ? 50 : 60;
    } else if (++notBelow === 5) return 0;
  }
  return 0;
}

/** O(n) in-place quickselect for exact k-th smallest element of a Float64Array. */
function nthElement(arr: Float64Array, k: number) {
  let lo = 0,
    hi = arr.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    // Median-of-three pivot selection.
    if (arr[mid] < arr[lo]) {
      const t = arr[lo];
      arr[lo] = arr[mid];
      arr[mid] = t;
    }
    if (arr[hi] < arr[lo]) {
      const t = arr[lo];
      arr[lo] = arr[hi];
      arr[hi] = t;
    }
    if (arr[hi] < arr[mid]) {
      const t = arr[mid];
      arr[mid] = arr[hi];
      arr[hi] = t;
    }
    const pivot = arr[mid];
    let i = lo,
      j = hi;
    while (i <= j) {
      while (arr[i] < pivot) i++;
      while (arr[j] > pivot) j--;
      if (i <= j) {
        const t = arr[i];
        arr[i] = arr[j];
        arr[j] = t;
        i++;
        j--;
      }
    }
    if (j < k) lo = i;
    if (k < i) hi = j;
  }
  return arr[k];
}

function runs(
  values: Uint8Array,
  length: number,
  gap: number,
  minimum: number,
  emit: (a: number, b: number, value: number) => void,
) {
  let start = -1,
    last = -1,
    count = 0,
    kind = 0;
  for (let i = 0; i <= length; i++) {
    const v = i < length ? values[i] : 0;
    if (start >= 0 && (i === length || i - last > gap + 1 || (v && v !== kind))) {
      if (count >= minimum) emit(start, last + 1, kind);
      start = -1;
      count = 0;
    }
    if (v) {
      if (start < 0) start = i;
      last = i;
      kind = v;
      count++;
    }
  }
}

function runsAbove(
  values: Float64Array,
  length: number,
  threshold: number,
  gap: number,
  minimum: number,
  emit: (a: number, b: number) => void,
) {
  let start = -1,
    last = -1,
    count = 0;
  for (let i = 0; i <= length; i++) {
    const active = i < length && values[i] > threshold;
    if (start >= 0 && (i === length || i - last > gap + 1)) {
      if (count >= minimum) emit(start, last + 1);
      start = -1;
      count = 0;
    }
    if (active) {
      if (start < 0) start = i;
      last = i;
      count++;
    }
  }
}

export type SignalCue = {
  kind: 'hum' | 'pop' | 'channel_loss' | 'inverted_channel' | 'level_dip';
  check: 'hum' | 'pops' | 'stereo' | 'levels';
  start: number;
  end: number;
  severity: 'medium' | 'high';
  label: string;
};

/** Streaming stereo master and isolated dialogue. Keep only compact 20 ms statistics. */
export class MixSignals {
  private x1 = 0;
  private y1 = 0;
  private x2 = 0;
  private y2 = 0;
  private readonly second = new Float64Array(hz);
  private humCap = 256;
  private humLen = 0;
  private hum = new Uint8Array(256);
  private hopCap = 4096;
  private hopLen = 0;
  private stereo = new Uint8Array(4096);
  private bass = new Float64Array(4096);
  private speech = new Float64Array(4096);
  private level = new Float64Array(4096);
  private frames = 0;
  private left = 0;
  private right = 0;
  private cross = 0;
  private energy = 0;
  private mono = 0;
  private low = 0;

  private growHops() {
    const next = Math.ceil(this.hopCap * 1.5);
    const stereo = new Uint8Array(next);
    stereo.set(this.stereo);
    const bass = new Float64Array(next);
    bass.set(this.bass);
    const speech = new Float64Array(next);
    speech.set(this.speech);
    const level = new Float64Array(next);
    level.set(this.level);
    this.stereo = stereo;
    this.bass = bass;
    this.speech = speech;
    this.level = level;
    this.hopCap = next;
  }

  private pushHum(value: number) {
    if (this.humLen === this.humCap) {
      const next = this.humCap << 1;
      const hum = new Uint8Array(next);
      hum.set(this.hum);
      this.hum = hum;
      this.humCap = next;
    }
    this.hum[this.humLen++] = value;
  }

  /** Monomorphic fast path when dialogue is either identical to unclipped `pcm / 32768` or silent. */
  pushPcm(pcm: Int16Array, voiceFromPcm: boolean) {
    const totalFrames = pcm.length >> 1;
    if (totalFrames === 0) return;
    const second = this.second;
    const a1 = LP1.a,
      b1 = LP1.b,
      c1 = LP1.c,
      a2 = LP2.a,
      b2 = LP2.b,
      c2 = LP2.c;
    let x1 = this.x1,
      y1 = this.y1,
      x2 = this.x2,
      y2 = this.y2;
    let frames = this.frames,
      left = this.left,
      right = this.right,
      cross = this.cross,
      energy = this.energy,
      mono = this.mono,
      low = this.low;
    let startLeft = voiceFromPcm && frames % hop !== 0 ? left : 0;
    let startRight = voiceFromPcm && frames % hop !== 0 ? right : 0;
    let hopHasPriorEnergy = frames % hop !== 0;
    let pos = 0;

    while (pos < totalFrames) {
      const remStep = step - (frames % step);
      const take = totalFrames - pos < remStep ? totalFrames - pos : remStep;
      const endJ = (pos + take) << 1;
      for (let j = pos << 1; j < endJ; j += 2) {
        const l = pcm[j],
          r = pcm[j + 1];
        left += l * l;
        right += r * r;
        cross += l * r;
        mono += l + r;
      }
      pos += take;
      frames += take;
      if (take < remStep) break;

      const stepIdx = frames / step - 1;
      const sample = (mono * INV_32768) / TWO_STEP;
      mono = 0;
      second[stepIdx] = sample * hann[stepIdx];
      const out1 = a1 * sample + x1;
      x1 = 2 * a1 * sample - b1 * out1 + y1;
      y1 = a1 * sample - c1 * out1;
      const out2 = a2 * out1 + x2;
      x2 = 2 * a2 * out1 - b2 * out2 + y2;
      y2 = a2 * out1 - c2 * out2;
      low += out2 * out2;

      if ((stepIdx + 1) % stepsPerHop !== 0) continue;

      if (this.hopLen === this.hopCap) this.growHops();
      const idx = this.hopLen++;
      const a = (left * INV_32768_SQ) / hop,
        b = (right * INV_32768_SQ) / hop;
      const weak = a < b ? a : b,
        strong = a > b ? a : b;
      this.stereo[idx] =
        weak < STEREO_MAX_WEAK && strong > STEREO_MIN_STRONG
          ? a < b
            ? 1
            : 2
          : weak > STEREO_MIN_STRONG && cross < -0.9 * Math.sqrt(left * right)
            ? 3
            : 0;
      const hopEnergy = voiceFromPcm
        ? hopHasPriorEnergy
          ? energy + (left - startLeft + right - startRight) * INV_32768_SQ
          : (left + right) * INV_32768_SQ
        : energy;
      this.speech[idx] = hopEnergy / TWO_HOP;
      this.bass[idx] = (low * step) / hop;
      this.level[idx] = strong;
      left = right = energy = cross = low = 0;
      startLeft = startRight = 0;
      hopHasPriorEnergy = false;

      if (frames === RATE) {
        this.pushHum(mains(second));
        frames = 0;
      }
    }

    if (voiceFromPcm && frames % hop !== 0) {
      energy += (left - startLeft + right - startRight) * INV_32768_SQ;
    }

    this.x1 = x1;
    this.y1 = y1;
    this.x2 = x2;
    this.y2 = y2;
    this.frames = frames;
    this.left = left;
    this.right = right;
    this.cross = cross;
    this.energy = energy;
    this.mono = mono;
    this.low = low;
  }

  /** Push interleaved stereo PCM16 and isolated dialogue Float32Array. */
  push(pcm: Int16Array, voice: Float32Array) {
    const totalFrames = pcm.length >> 1;
    if (totalFrames === 0) return;
    const second = this.second;
    const a1 = LP1.a,
      b1 = LP1.b,
      c1 = LP1.c,
      a2 = LP2.a,
      b2 = LP2.b,
      c2 = LP2.c;
    let x1 = this.x1,
      y1 = this.y1,
      x2 = this.x2,
      y2 = this.y2;
    let frames = this.frames,
      left = this.left,
      right = this.right,
      cross = this.cross,
      energy = this.energy,
      mono = this.mono,
      low = this.low;
    let pos = 0;

    while (pos < totalFrames) {
      const remStep = step - (frames % step);
      const take = totalFrames - pos < remStep ? totalFrames - pos : remStep;
      const endJ = (pos + take) << 1;
      for (let j = pos << 1; j < endJ; j += 2) {
        const l = pcm[j],
          r = pcm[j + 1];
        left += l * l;
        right += r * r;
        cross += l * r;
        mono += l + r;
        const vl = voice[j],
          vr = voice[j + 1];
        energy += vl * vl + vr * vr;
      }
      pos += take;
      frames += take;
      if (take < remStep) break;

      const stepIdx = frames / step - 1;
      const sample = (mono * INV_32768) / TWO_STEP;
      mono = 0;
      second[stepIdx] = sample * hann[stepIdx];
      const out1 = a1 * sample + x1;
      x1 = 2 * a1 * sample - b1 * out1 + y1;
      y1 = a1 * sample - c1 * out1;
      const out2 = a2 * out1 + x2;
      x2 = 2 * a2 * out1 - b2 * out2 + y2;
      y2 = a2 * out1 - c2 * out2;
      low += out2 * out2;

      if ((stepIdx + 1) % stepsPerHop !== 0) continue;

      if (this.hopLen === this.hopCap) this.growHops();
      const idx = this.hopLen++;
      const a = (left * INV_32768_SQ) / hop,
        b = (right * INV_32768_SQ) / hop;
      const weak = a < b ? a : b,
        strong = a > b ? a : b;
      this.stereo[idx] =
        weak < STEREO_MAX_WEAK && strong > STEREO_MIN_STRONG
          ? a < b
            ? 1
            : 2
          : weak > STEREO_MIN_STRONG && cross < -0.9 * Math.sqrt(left * right)
            ? 3
            : 0;
      this.speech[idx] = energy / TWO_HOP;
      this.bass[idx] = (low * step) / hop;
      this.level[idx] = strong;
      left = right = energy = cross = low = 0;

      if (frames === RATE) {
        this.pushHum(mains(second));
        frames = 0;
      }
    }

    this.x1 = x1;
    this.y1 = y1;
    this.x2 = x2;
    this.y2 = y2;
    this.frames = frames;
    this.left = left;
    this.right = right;
    this.cross = cross;
    this.energy = energy;
    this.mono = mono;
    this.low = low;
  }

  finish(offset: number, add: (cue: SignalCue) => void) {
    const time = (i: number) => Math.round((offset + i / 50) * 1000) / 1000;
    const nHops = this.hopLen;
    runs(this.stereo, nHops, 25, 18, (a, b, side) =>
      add({
        kind: side === 3 ? 'inverted_channel' : 'channel_loss',
        check: 'stereo',
        severity: 'high',
        start: time(a),
        end: time(b),
        label:
          side === 3
            ? 'Opposite channel polarity. Speech may cancel in mono.'
            : (side === 1 ? 'Left' : 'Right') + ' channel is silent while the other is active.',
      }),
    );
    runs(this.hum, this.humLen, 1, 3, (a, b, freq) =>
      add({
        kind: 'hum',
        check: 'hum',
        severity: 'medium',
        start: time(a * 50),
        end: time(b * 50),
        label: 'Persistent ' + freq + ' Hz tone above surrounding bass.',
      }),
    );
    const medianLevel = nHops > 0 ? nthElement(this.level.slice(0, nHops), Math.floor(nHops / 2)) : 0;
    const threshold = Math.max(POP_MIN_FLOOR, medianLevel * POP_MEDIAN_SCALE);
    runsAbove(this.bass, nHops, threshold, 1, 2, (a, b) => {
      if (b - a <= 17)
        add({
          kind: 'pop',
          check: 'pops',
          severity: 'medium',
          start: time(a),
          end: time(b),
          label: 'Brief burst of bass below 110 Hz.',
        });
    });
    // Compare a sustained run of quiet but active speech with nearby dialogue.
    // Use both stereo channels so a phase error cannot look like low speech.
    const pLen = Math.floor(nHops / 10);
    if (pLen <= 20) return;
    const powers = new Float64Array(pLen);
    const speech = this.speech;
    for (let k = 0, i = 0; k < pLen; k++, i += 10) {
      powers[k] =
        (speech[i] +
          speech[i + 1] +
          speech[i + 2] +
          speech[i + 3] +
          speech[i + 4] +
          speech[i + 5] +
          speech[i + 6] +
          speech[i + 7] +
          speech[i + 8] +
          speech[i + 9]) /
        10;
    }
    const soft = new Uint8Array(pLen);
    // Sliding count of active windows (> 1e-6) in [max(0, i-150), min(pLen, i+151)).
    let active = 0;
    const initEnd = Math.min(pLen, 161);
    for (let j = 0; j < initEnd; j++) if (powers[j] > 1e-6) active++;
    for (let i = 10; i + 10 < pLen; i++) {
      if (i > 10) {
        const leave = i - 151;
        if (leave >= 0 && powers[leave] > 1e-6) active--;
        const enter = i + 150;
        if (enter < pLen && powers[enter] > 1e-6) active++;
      }
      if (active < 50 || powers[i] < 1e-7) continue;
      let peak = 0;
      for (let j = i - 10; j <= i + 10; j++) {
        const v = powers[j];
        if (v > peak) peak = v;
      }
      if (peak === 0) continue;
      // At least 20% of the active neighborhood must be 6 dB above this 4 s peak.
      const limit4 = 4 * peak;
      const need = 0.2 * active;
      let louder = 0,
        seenActive = 0;
      const lo = i > 150 ? i - 150 : 0;
      const hi = i + 151 < pLen ? i + 151 : pLen;
      for (let j = lo; j < hi; j++) {
        const pj = powers[j];
        if (pj <= 1e-6) continue;
        seenActive++;
        if (pj > limit4) {
          louder++;
          if (louder >= need) {
            soft[i] = 1;
            break;
          }
        } else if (louder + (active - seenActive) < need) {
          break;
        }
      }
    }
    runs(soft, pLen, 5, 12, (a, b) =>
      add({
        kind: 'level_dip',
        check: 'levels',
        severity: 'medium',
        start: time(a * 10),
        end: time(b * 10),
        label: 'Sustained low dialogue level compared with nearby active speech.',
      }),
    );
  }
}
