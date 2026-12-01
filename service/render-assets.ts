/**
 * Render assets (round 3, item 9): stem lanes, an Audacity label track and a JSON markers export,
 * SRT/WebVTT captions, and the ASS documents that burn captions and title cards into videos. These are
 * pure functions over the frozen project. `renders.ts` computes them when a render is requested, so the
 * lanes, labels and caption cues are part of the render's content identity.
 */
import type {Project, Segment} from '../studio/model';
import type {RenderPlan} from '../studio/mix-controls';
import {align, speechWords, type HeardWord} from './line-compare';
import type {AdBreak, Chapter} from './render-mix';

/** Readable caption cues: at most two lines of 42 characters, shown for at most 7 s. */
export const CAPTION_RULES = {lineChars: 42, lines: 2, seconds: 7, minSeconds: 1, clauseChars: 30, sentenceChars: 12};

export type CaptionCue = {start: number; end: number; speaker: string; lines: string[]};
export type CaptionTiming = {whisper: number; proportional: number};
type Token = {text: string; start: number; end: number};

const round = (n: number) => Math.round(n * 1000) / 1000;
const MARKUP = /<\/?[a-z][\w-]*(?:\s[^<>]*)?>|\[[^\]\n]*\]/gi;
const SPLIT = /(?: \(split continuation\))+$/;
/** The clean script text a caption shows: `<tags>`, `[directions]` and split suffixes removed. */
export function captionText(text: string) {
  return text
    .replace(SPLIT, '')
    .replace(MARKUP, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/-->/g, '→')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?…])/g, '$1')
    .trim();
}
const isSpeech = (s: Segment) => s.role !== 'music' && s.role !== 'sound';
const audible = (project: Project, s: Segment) => s.gain > 0 && !project.muted.includes(s.speaker);

/** Splits caption text into at most two balanced lines of `max` characters (a longer word stands alone). */
export function wrapCaption(text: string, max: number = CAPTION_RULES.lineChars): string[] {
  if (text.length <= max) return [text];
  const words = text.split(' ');
  let best: string[] | null = null,
    score = Number.POSITIVE_INFINITY;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(' '),
      b = words.slice(i).join(' ');
    if (a.length > max || b.length > max) continue;
    const s = Math.max(a.length, b.length);
    if (s < score) {
      score = s;
      best = [a, b];
    }
  }
  if (best) return best;
  // Greedy fallback for text that cannot fit two lines (a single very long word).
  const lines: string[] = [];
  for (const word of words) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= max) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}
const fits = (text: string) => wrapCaption(text).length <= CAPTION_RULES.lines;

/** Times each display word of `text` within [from, to] from the recognizer's words, else proportionally. */
function timeTokens(
  text: string,
  from: number,
  to: number,
  heard: HeardWord[] | null,
): {tokens: Token[]; whisper: boolean} {
  const words = text.split(' ').filter(Boolean),
    weights = words.map(w => w.length + 1),
    total = weights.reduce((a, b) => a + b, 0) || 1,
    times: ({start: number; end: number} | null)[] = words.map(() => null);
  let whisper = false;
  if (heard?.length) {
    const expected: {key: string; token: number}[] = [];
    words.forEach((w, token) => {
      for (const key of speechWords(w)) expected.push({key, token});
    });
    const said: {key: string; start: number; end: number}[] = [];
    for (const w of heard)
      for (const key of speechWords(w.word))
        if (Number.isFinite(w.start) && Number.isFinite(w.end)) said.push({key, start: w.start, end: w.end});
    if (expected.length && said.length) {
      for (const op of align(
        expected.map(e => e.key),
        said.map(s => s.key),
      )) {
        if (op.op === 'del' || op.op === 'ins') continue;
        const heardFrom = said[op.h],
          heardTo = said[op.h + (op.hSpan ?? 1) - 1];
        if (!heardFrom || !heardTo) continue;
        for (let e = op.e; e < op.e + (op.eSpan ?? 1); e++) {
          const token = expected[e].token,
            current = times[token];
          times[token] = current
            ? {start: Math.min(current.start, heardFrom.start), end: Math.max(current.end, heardTo.end)}
            : {start: heardFrom.start, end: Math.max(heardFrom.start, heardTo.end)};
        }
      }
      whisper = times.some(Boolean);
    }
  }
  if (!whisper) {
    let at = from;
    return {
      tokens: words.map((text, i) => {
        const start = at;
        at += ((to - from) * weights[i]) / total;
        return {text, start, end: at};
      }),
      whisper: false,
    };
  }
  // Words the recognizer missed are spread between their timed neighbours by length.
  const tokens: Token[] = [];
  for (let i = 0; i < words.length; ) {
    const known = times[i];
    if (known) {
      tokens.push({text: words[i], start: known.start, end: Math.max(known.start, known.end)});
      i++;
      continue;
    }
    let j = i;
    while (j < words.length && !times[j]) j++;
    const left = tokens.at(-1)?.end ?? from,
      right = j < words.length ? times[j]!.start : to,
      span = Math.max(0, right - left),
      weight = weights.slice(i, j).reduce((a, b) => a + b, 0) || 1;
    let at = left;
    for (let k = i; k < j; k++) {
      const start = at;
      at += (span * weights[k]) / weight;
      tokens.push({text: words[k], start, end: at});
    }
    i = j;
  }
  return {tokens, whisper: true};
}

/** Groups mix-timed tokens into cues of at most two 42-character lines and 7 s, breaking at sentences. */
function cuesFrom(tokens: Token[], speaker: string): CaptionCue[] {
  const cues: CaptionCue[] = [];
  let current: Token[] = [];
  const text = (list: Token[]) => list.map(t => t.text).join(' ');
  const flush = () => {
    if (!current.length) return;
    cues.push({
      start: current[0].start,
      end: Math.max(current[0].start, current.at(-1)!.end),
      speaker,
      lines: wrapCaption(text(current)),
    });
    current = [];
  };
  for (const token of tokens) {
    if (current.length && (!fits(text([...current, token])) || token.end - current[0].start > CAPTION_RULES.seconds))
      flush();
    current.push(token);
    const length = text(current).length;
    if (/[.!?…]["'”’)\]]*$/.test(token.text) && length >= CAPTION_RULES.sentenceChars) flush();
    else if (/[,;:—–]["'”’)\]]*$/.test(token.text) && length >= CAPTION_RULES.clauseChars) flush();
  }
  flush();
  return cues;
}

/**
 * Caption cues for every audible spoken clip, from its clean script text and its placed time. Words are
 * timed by the line check's recognizer words (`heard`, seconds into the take) when available, else
 * proportionally to their length across the take's used source range. Clips split from one take share
 * that take's words; a word lands in the piece that plays it. Cues never overlap and stay inside the mix.
 */
export function captionCues(
  project: Project,
  heard: (segment: Segment, src: string) => HeardWord[] | null,
): {cues: CaptionCue[]; timing: CaptionTiming} {
  const sources = new Map(project.assets.map(a => [a.id, a.src])),
    groups = new Map<string, Segment[]>(),
    timing: CaptionTiming = {whisper: 0, proportional: 0};
  for (const s of project.segments) {
    if (!isSpeech(s) || !audible(project, s) || !captionText(s.text)) continue;
    const key = `${s.assetId}\n${s.text.replace(SPLIT, '')}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  const all: CaptionCue[] = [];
  for (const pieces of groups.values()) {
    const first = pieces[0],
      text = captionText(first.text),
      from = Math.min(...pieces.map(p => p.sourceStart)),
      to = Math.max(...pieces.map(p => p.sourceEnd)),
      words = heard(first, sources.get(first.assetId) ?? ''),
      timed = timeTokens(text, from, to, words);
    timing[timed.whisper ? 'whisper' : 'proportional']++;
    for (const piece of pieces) {
      const inside = timed.tokens
        .filter(t => {
          const middle = (t.start + t.end) / 2;
          return middle >= piece.sourceStart && middle < piece.sourceEnd;
        })
        .map(t => {
          const place = (x: number) =>
            Math.min(piece.end, Math.max(piece.start, piece.start + (x - piece.sourceStart)));
          return {text: t.text, start: place(t.start), end: place(t.end)};
        });
      all.push(...cuesFrom(inside, piece.speaker));
    }
  }
  all.sort((a, b) => a.start - b.start || a.end - b.end);
  const cues: CaptionCue[] = [];
  for (let i = 0; i < all.length; i++) {
    const cue = all[i],
      next = all[i + 1],
      start = round(Math.max(cue.start, cues.at(-1)?.end ?? 0)),
      // Short cues linger up to 1 s for reading, never into the next cue or past the mix.
      linger = Math.min(Math.max(cue.end, start + CAPTION_RULES.minSeconds), start + CAPTION_RULES.seconds),
      end = round(Math.min(linger, next ? Math.max(next.start, cue.end) : linger, project.duration));
    if (end - start < 0.04) {
      // A cue squeezed out by its neighbour joins the previous one when it still fits.
      const last = cues.at(-1);
      if (last && fits([...last.lines, ...cue.lines].join(' ')) && last.speaker === cue.speaker) {
        last.lines = wrapCaption([...last.lines, ...cue.lines].join(' '));
        last.end = round(Math.max(last.end, Math.min(cue.end, project.duration)));
      }
      continue;
    }
    cues.push({start, end, speaker: cue.speaker, lines: cue.lines});
  }
  return {cues, timing};
}

const clock = (seconds: number, separator: ',' | '.') => {
  const ms = Math.max(0, Math.round(seconds * 1000)),
    h = Math.floor(ms / 3600000),
    m = Math.floor((ms % 3600000) / 60000),
    s = Math.floor((ms % 60000) / 1000),
    pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}${separator}${pad(ms % 1000, 3)}`;
};
/** SubRip captions (`HH:MM:SS,mmm`). */
export function srt(cues: CaptionCue[]) {
  return cues
    .map((c, i) => `${i + 1}\n${clock(c.start, ',')} --> ${clock(c.end, ',')}\n${c.lines.join('\n')}\n`)
    .join('\n');
}
const vttEscape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** WebVTT captions with the speaker as a voice span (`<v Maya>`). */
export function vtt(cues: CaptionCue[]) {
  const body = cues.map(c => {
    const voice = c.speaker.replace(/[<>&\n\r]/g, ' ').trim();
    return `${clock(c.start, '.')} --> ${clock(c.end, '.')}\n${c.lines
      .map((line, i) => (i === 0 && voice ? `<v ${voice}>` : '') + vttEscape(line))
      .join('\n')}\n`;
  });
  return `WEBVTT\n\n${body.join('\n')}`;
}
/** Cues inside [start, end), shifted to start at zero (clip captions). */
export function shiftCues(cues: CaptionCue[], start: number, end: number): CaptionCue[] {
  return cues
    .filter(c => c.end > start && c.start < end)
    .map(c => ({...c, start: round(Math.max(0, c.start - start)), end: round(Math.min(end, c.end) - start)}))
    .filter(c => c.end - c.start >= 0.04);
}

// ---- Burned captions and title cards (ASS for libass) ---------------------------------------------

const assTime = (seconds: number) => {
  const cs = Math.max(0, Math.round(seconds * 100)),
    h = Math.floor(cs / 360000),
    m = Math.floor((cs % 360000) / 6000),
    s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
};
const assText = (text: string) =>
  text
    .replace(/[{}]/g, m => (m === '{' ? '(' : ')'))
    .replace(/\\/g, '/')
    .replace(/\s+/g, ' ');
/** The font every burned caption and title uses (DejaVu Sans in the image: `fonts-dejavu-core`). */
export const CAPTION_FONT = 'DejaVu Sans';
/**
 * An ASS subtitle document at the video's pixel size: bottom-centred captions (white, black outline,
 * sized so 42 characters fit the frame width), raised above a waveform when there is one, and an
 * optional centred title card for videos without artwork.
 */
export function assDocument(options: {
  width: number;
  height: number;
  cues?: CaptionCue[];
  bottom?: number;
  title?: {show: string; episode: string; subtitle?: string};
}) {
  const {width, height} = options,
    size = Math.round(Math.min(height * 0.045, (width * 0.9) / (CAPTION_RULES.lineChars * 0.56))),
    titleSize = Math.round(Math.min(height * 0.08, (width * 0.85) / 22)),
    margin = Math.round(options.bottom ?? height * 0.07);
  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Caption,${CAPTION_FONT},${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,0,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(size / 14))},0,2,${Math.round(width * 0.05)},${Math.round(width * 0.05)},${margin},1`,
    `Style: Title,${CAPTION_FONT},${titleSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,0,0,5,${Math.round(width * 0.08)},${Math.round(width * 0.08)},0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  if (options.title) {
    const t = options.title,
      small = Math.round(titleSize * 0.5);
    lines.push(
      `Dialogue: 0,${assTime(0)},${assTime(36000)},Title,,0,0,0,,{\\fs${small}\\b0\\c&HC8C8C8&}${assText(t.show)}\\N{\\fs${titleSize}\\b1\\c&HFFFFFF&}${assText(t.episode)}${
        t.subtitle ? `\\N{\\fs${small}\\b0\\c&HC8C8C8&}${assText(t.subtitle)}` : ''
      }`,
    );
  }
  for (const c of options.cues ?? [])
    lines.push(`Dialogue: 1,${assTime(c.start)},${assTime(c.end)},Caption,,0,0,0,,${c.lines.map(assText).join('\\N')}`);
  return `${lines.join('\n')}\n`;
}

// ---- Labels and markers ---------------------------------------------------------------------------

export type ReviewLabel = {at: number; end: number; kind: string; comment: string; from: string};
export type MarkersDoc = {
  version: 1;
  episodeId: string;
  title: string;
  show: string;
  duration: number;
  chapters: Chapter[];
  adBreaks: AdBreak[];
  gaps: {at: number; end: number; seconds: number; label: string}[];
  notes: ReviewLabel[] | null;
  lines: {id: string; speaker: string; start: number; end: number; text: string}[];
  /** Chapter timestamps for a YouTube description (YouTube needs ≥ 3 chapters of ≥ 10 s, the first at 0:00). */
  youtubeChapters: string;
};
const youtubeStamp = (seconds: number) => {
  const s = Math.floor(seconds),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60),
    rest = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
};
/** Every timeline fact of a render: chapters, ad breaks, gaps, optional review notes and spoken lines. */
export function markersDoc(input: {
  project: Project;
  episodeId: string;
  chapters: Chapter[];
  adBreaks: AdBreak[];
  notes: ReviewLabel[] | null;
}): MarkersDoc {
  const {project} = input,
    duration = project.duration;
  return {
    version: 1,
    episodeId: input.episodeId,
    title: project.episode,
    show: project.title,
    duration,
    chapters: input.chapters,
    adBreaks: input.adBreaks,
    gaps: (project.markers ?? [])
      .filter(m => m.kind === 'gap' && (m.gap ?? 0) > 0 && m.at < duration)
      .map(m => ({at: m.at, end: round(Math.min(duration, m.at + (m.gap ?? 0))), seconds: m.gap ?? 0, label: m.label})),
    notes: input.notes,
    lines: project.segments
      .filter(s => isSpeech(s) && audible(project, s))
      .map(s => ({id: s.id, speaker: s.speaker, start: s.start, end: s.end, text: captionText(s.text)}))
      .sort((a, b) => a.start - b.start),
    youtubeChapters: input.chapters.map(c => `${youtubeStamp(c.start)} ${c.title}`).join('\n'),
  };
}
const labelText = (text: string) => text.replace(/[\t\r\n]+/g, ' ').trim();
const firstWords = (text: string, count = 6) => {
  const words = text.split(' ');
  return words.length > count ? `${words.slice(0, count).join(' ')}…` : text;
};
/** An Audacity label track: `start\tend\tlabel` per line, in seconds (points have start = end). */
export function audacityLabels(doc: MarkersDoc) {
  const rows: [number, number, string][] = [
    ...doc.chapters.map(c => [c.start, c.end, `Chapter: ${c.title}`] as [number, number, string]),
    ...doc.adBreaks.map(b => [b.at, b.at, b.label ? `Ad break: ${b.label}` : 'Ad break'] as [number, number, string]),
    ...doc.gaps.map(
      g => [g.at, g.end, `Gap ${g.seconds} s${g.label ? `: ${g.label}` : ''}`] as [number, number, string],
    ),
    ...(doc.notes ?? []).map(
      n => [n.at, n.end, `Note (${n.kind}): ${n.comment.slice(0, 200)}`] as [number, number, string],
    ),
    ...doc.lines.map(l => [l.start, l.end, `${l.speaker}: ${firstWords(l.text)}`] as [number, number, string]),
  ];
  rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return (
    rows.map(([start, end, label]) => `${start.toFixed(6)}\t${end.toFixed(6)}\t${labelText(label)}`).join('\n') + '\n'
  );
}

// ---- Stems ----------------------------------------------------------------------------------------

export type StemLane = {name: string; label: string; role: 'voice' | 'music' | 'effects'; clips: string[]};
export const MAX_STEM_LANES = 16;
const slugify = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .toLowerCase()
    .slice(0, 40) || 'lane';
/**
 * The lanes a stems render writes: voice (or one lane per speaker with `by: 'speaker'`), music and
 * effects (`role: 'sound'`). Only audible clips count; a lane with nothing audible is left out.
 */
export function stemLanes(project: Project, plan: RenderPlan, by: 'role' | 'speaker'): StemLane[] {
  const roles = new Map(project.segments.map(s => [s.id, s])),
    lanes = new Map<string, StemLane>(),
    used = new Set<string>();
  const laneFor = (role: StemLane['role'], label: string) => {
    const key = `${role}\n${label}`;
    let lane = lanes.get(key);
    if (!lane) {
      let name = role === 'voice' && by === 'speaker' ? `voice-${slugify(label)}` : role,
        n = 2;
      while (used.has(name)) name = `${role === 'voice' && by === 'speaker' ? `voice-${slugify(label)}` : role}-${n++}`;
      used.add(name);
      lane = {name, label: role === 'voice' && by === 'speaker' ? label : role, role, clips: []};
      lanes.set(key, lane);
    }
    return lane;
  };
  for (const clip of plan.clips) {
    if (!(clip.gain > 0)) continue;
    const segment = roles.get(clip.id),
      role: StemLane['role'] = segment?.role === 'music' ? 'music' : segment?.role === 'sound' ? 'effects' : 'voice';
    laneFor(role, role === 'voice' && by === 'speaker' ? (segment?.speaker ?? 'Voice') : role).clips.push(clip.id);
  }
  const order = {voice: 0, music: 1, effects: 2};
  return [...lanes.values()].sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name));
}
