import {z} from 'zod';
import {
  automationList,
  GAIN_LIMIT,
  MAX_GAIN,
  MAX_GAIN_DB,
  MAX_SPLICE,
  MIN_AUTOMATION_DB,
  type AutomationPoint,
} from './mix-controls';
import {LOOP_END_MODES, type LoopEndMode} from './music-loops';
import {
  MAX_RELATIVE_LU,
  MIN_RELATIVE_LU,
  musicLevelValue,
  musicUpValue,
  type MusicLevel,
  type MusicUp,
} from './music-levels';
import {
  pronunciationInstructions,
  respellForSpeech,
  textNotations,
  type PronunciationRule,
  fishPicks,
  type FishSend,
} from './pronunciation-binding';
// Pure shared production rules. No network, clock, filesystem, or provider SDK.
export type CastMember = {
  name: string;
  voiceId: string;
  personality: string;
  provider?: 'fish' | 'openai' | 'xai';
  language?: string;
  speed?: number;
  /** Fish speech model (Fish members only). Absent means the live schema's default (s2.1-pro). */
  model?: string;
  options?: Record<string, unknown>;
};
/** Fish `text_to_speech` models known when the live schema is unavailable. drama-3 is the acting model. */
export const FISH_MODELS = ['s2.1-pro', 'drama-3'] as const;
export const DEFAULT_FISH_MODEL = 's2.1-pro';
/** The model names a Fish `text_to_speech` input schema allows; the known list when it names none. */
export function fishModelChoices(schema?: Record<string, any> | null): string[] {
  const values = schema?.properties?.model?.enum;
  return Array.isArray(values) && values.length && values.every(v => typeof v === 'string') ? values : [...FISH_MODELS];
}
export function assertFishModel(model: unknown, allowed: readonly string[]): string {
  if (typeof model !== 'string' || !allowed.includes(model))
    throw new Error(
      `Unknown Fish model ${JSON.stringify(model)}. Choose one of: ${allowed.join(', ')}. drama-3 is the acting model for [free-text directions] and tags such as <whisper>…</whisper>.`,
    );
  return model;
}
/**
 * The member with the deprecated `options.model` alias moved to `model`. A conflicting pair throws.
 * Non-Fish members are returned unchanged.
 */
export function normalizeCastModel<T extends CastMember>(member: T): T {
  if ((member.provider ?? 'fish') !== 'fish' || !member.options || !Object.hasOwn(member.options, 'model'))
    return member;
  const {options: _legacy, ...rest} = member,
    {model: alias, ...options} = member.options;
  if (typeof alias !== 'string' || !alias.trim())
    throw new Error(`${member.name}: options.model must be a model name.`);
  if (member.model !== undefined && member.model !== alias)
    throw new Error(
      `${member.name}: model ${JSON.stringify(member.model)} conflicts with the deprecated options.model ${JSON.stringify(alias)}. Set only model.`,
    );
  // Same key order as an explicit {…, model, options} member, so stored casts compare stably.
  return {...rest, model: alias, options} as T;
}
export type ScriptLine = {id: string; speaker: string; text: string};
export type ScriptPlan = {
  lines: ScriptLine[];
  speakers: string[];
  issues: string[];
  reserved: number;
  /**
   * Production cues in timeline order: whole-line [AD BREAK], [CHAPTER: …], [MUSIC: … | …], [GAP n] and
   * [PAUSE n], a trailing [PAUSE n] on a spoken line, and structured cues.
   */
  cues: ScriptCue[];
};
export const MUSIC_ACTIONS = ['bed_start', 'bed_stop', 'sting', 'intro', 'outro', 'swell', 'dip'] as const;
export type MusicAction = (typeof MUSIC_ACTIONS)[number];
/** Music moves on a playing bed rather than new clips. */
export const MOVE_ACTIONS: readonly MusicAction[] = ['swell', 'dip'];
export type CueDuck = {floor: number; attack: number; release: number; hold?: number};
/** A swell or dip's hold: seconds, or until the next spoken line(s) end ("line") or the next cue ("cue"). */
export type MoveHold = number | 'line' | 'cue';
/** The most spoken lines a "hold line" swell or dip may span. */
export const MAX_HOLD_LINES = 50;
/** Default duck for a cued music bed: the app's default (`DEFAULT_DUCK`), held through pauses under 2 s. */
export const CUE_DUCK: CueDuck = {floor: 0.25, attack: 0.3, release: 1.5, hold: 2};
/** Longest [GAP] (seconds of true silence) and longest per-line pause. */
export const MAX_GAP = 600;
export const MAX_PAUSE = 30;
export type MusicCue = {
  ref: string;
  action: MusicAction;
  gain?: number;
  /** null turns ducking off; undefined takes the action's default (beds duck with the episode default, one-shots do not). */
  duck?: CueDuck | null;
  fadeIn?: number;
  fadeOut?: number;
  length?: number;
  overlap?: number;
  /** Source offset the track starts from (seconds). */
  inPoint?: number;
  /** Source offset the track ends at (seconds); a bed loops the in–out region. */
  outPoint?: number;
  /** Gain moves on the placed clip's own clock (0 = where it starts). */
  automation?: AutomationPoint[];
  /**
   * swell/dip: the bed level to reach (dB), over `ramp` seconds; after `hold`, back to 0 dB over `back`. `hold` is
   * seconds, "line" (until the next `holdLines` spoken lines, default 1, have ended) or "cue" (until the next cue
   * after a spoken line), resolved from the generated audio at layout.
   */
  gainDb?: number;
  ramp?: number;
  hold?: MoveHold;
  holdLines?: number;
  back?: number;
  /**
   * Automatic level: "auto" (the show/episode musicLevel, else 18 LU under speech) or LU relative to the speech
   * average (−18). Computed from measured loudness at layout; it replaces gain, so a cue sets one or the other.
   */
  level?: MusicLevel;
  /** bed start: an equal-power crossfade of this many seconds from a bed stopped at the same cue point. */
  crossfade?: number;
  /** bed start: the equal-power splice at each loop seam, seconds (default 0.25; 0 butts the loops). */
  loopCrossfade?: number;
  /**
   * bed start: "auto" (default) loops before a measured tail of near-silence and snaps the seam to a quiet point;
   * "file" loops exactly at the out point, else the file's end.
   */
  loopEnd?: LoopEndMode;
  /** bed start: where the bed sits in an un-ducked [GAP] (LU against the speech average), or "off". */
  musicUp?: MusicUp;
  /** The music library item the ref resolved to, when a library was supplied. */
  id?: string;
  title?: string;
};
export type ScriptCue = {
  kind: 'ad_break' | 'chapter' | 'music' | 'gap' | 'pause';
  /** Number of spoken lines before the cue: 0 is before the first line, N after the last. */
  afterLine: number;
  label: string;
  gap?: number;
  /** gap: seconds of true silence inserted here; pause: the pause at this seam instead of the episode pause. */
  seconds?: number;
  music?: MusicCue;
  /** Where the cue came from, for issues: "line 12" or "cues[3]". */
  origin: string;
};
/** One retained music item a cue may cite by id, catalog source id or title. */
export type MusicReference = {id: string; title: string; catalog?: string; source?: string; duration?: number};
const duckInput = z.union([
  z.boolean(),
  z.number().finite().min(0).max(1),
  z
    .object({
      floor: z.number().finite().min(0).max(1),
      attack: z.number().finite().min(0).max(5).optional(),
      release: z.number().finite().min(0).max(10).optional(),
      hold: z.number().finite().min(0).max(30).optional(),
    })
    .strict(),
]);
/** A show or episode default duck: any field left out takes CUE_DUCK's. */
export const duckDefaults = z
  .object({
    floor: z.number().finite().min(0).max(1).optional(),
    attack: z.number().finite().min(0).max(5).optional(),
    release: z.number().finite().min(0).max(10).optional(),
    hold: z.number().finite().min(0).max(30).optional(),
  })
  .strict();
/** The full default duck from a show/episode default (CUE_DUCK fills the rest). */
export function defaultDuck(value?: z.input<typeof duckDefaults> | null): CueDuck {
  return value ? {...CUE_DUCK, ...duckDefaults.parse(value)} : CUE_DUCK;
}
const time = z.number().finite().min(0).max(7200);
export const musicCueInput = z
  .object({
    ref: z.string().trim().min(1).max(300),
    action: z.preprocess(v => (typeof v === 'string' ? normalizeAction(v) : v), z.enum(MUSIC_ACTIONS)),
    gain: z.number().finite().min(0).max(GAIN_LIMIT).optional(),
    duck: duckInput.optional(),
    fadeIn: z.number().finite().min(0).max(30).optional(),
    fadeOut: z.number().finite().min(0).max(30).optional(),
    length: z.number().finite().positive().max(7200).optional(),
    overlap: z.number().finite().min(0).max(60).optional(),
    inPoint: time.optional(),
    outPoint: time.optional(),
    automation: automationList.optional(),
    gainDb: z.number().finite().min(MIN_AUTOMATION_DB).max(MAX_GAIN_DB).optional(),
    ramp: z.number().finite().min(0).max(60).optional(),
    hold: z.union([z.number().finite().min(0).max(MAX_GAP), z.literal('line'), z.literal('cue')]).optional(),
    holdLines: z.number().int().min(1).max(MAX_HOLD_LINES).optional(),
    back: z.number().finite().min(0).max(60).optional(),
    level: musicLevelValue.optional(),
    crossfade: z.number().finite().positive().max(MAX_SPLICE).optional(),
    loopCrossfade: z.number().finite().min(0).max(MAX_SPLICE).optional(),
    loopEnd: z.enum(LOOP_END_MODES).optional(),
    musicUp: musicUpValue.optional(),
  })
  .strict();
export const cueInput = z
  .object({
    afterLine: z.number().int().min(0).max(2000),
    kind: z.enum(['ad_break', 'chapter', 'music', 'gap', 'pause']),
    label: z.string().trim().max(160).optional(),
    gap: z.number().finite().min(0).max(30).optional(),
    seconds: z.number().finite().min(0).max(MAX_GAP).optional(),
    music: musicCueInput.optional(),
  })
  .strict();
export type CueInput = z.input<typeof cueInput>;
function normalizeAction(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '_');
}
function toDuck(value: z.infer<typeof duckInput> | undefined, base: CueDuck): CueDuck | null | undefined {
  if (value === undefined) return undefined;
  if (value === false) return null;
  if (value === true) return {...base};
  if (typeof value === 'number') return {...base, floor: value};
  return {...base, ...value};
}
/** Seconds written as 12, 12.5, 12s, 0:13, 1:02.5 or 1:02:03. NaN when it is none of those. */
export function parseSeconds(value: string): number {
  const text = value
    .trim()
    .toLowerCase()
    .replace(/\s*(?:s|sec|secs|seconds?)$/, '');
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
  const parts = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(text);
  if (!parts || Number(parts[3]) >= 60 || (parts[1] !== undefined && Number(parts[2]) >= 60)) return NaN;
  return Number(parts[1] ?? 0) * 3600 + Number(parts[2]) * 60 + Number(parts[3]);
}
/** Checks a music cue's field combinations (shared by inline and structured cues). Returns a problem or ''. */
function musicProblem(m: MusicCue): string {
  const move = MOVE_ACTIONS.includes(m.action);
  if (move) {
    if (m.gainDb === undefined)
      return `a ${m.action} needs a level, for example "${m.action} ${m.action === 'dip' ? '-6' : '+6'}dB over 2".`;
    const extra = (
      [
        'gain',
        'level',
        'duck',
        'fadeIn',
        'fadeOut',
        'length',
        'overlap',
        'inPoint',
        'outPoint',
        'automation',
        'crossfade',
        'loopCrossfade',
        'loopEnd',
        'musicUp',
      ] as const
    ).find(k => m[k] !== undefined);
    if (extra) return `a ${m.action} changes a playing bed's level; set ${extra} on the bed start instead.`;
    if (m.hold !== undefined && m.back === undefined)
      return `a ${m.action} hold needs "back over <seconds>" to return.`;
    if (m.holdLines !== undefined && m.hold !== 'line')
      return `holdLines goes with hold "line" (for example "hold 2 lines").`;
    return '';
  }
  const moveField = (['gainDb', 'ramp', 'hold', 'holdLines', 'back'] as const).find(k => m[k] !== undefined);
  if (moveField) return `${moveField} belongs to a swell or dip cue.`;
  if (m.gain !== undefined && m.level !== undefined && m.level !== 'off')
    return 'set gain or level, not both: level computes the gain from measured loudness.';
  if (m.action !== 'bed_start' && m.loopEnd !== undefined) return 'loop end belongs to a bed start.';
  if (m.action !== 'bed_start' && m.musicUp !== undefined)
    return 'music up belongs to a bed start (it sets the bed in un-ducked gaps).';
  if (m.action !== 'bed_start' && m.crossfade !== undefined)
    return 'crossfade belongs to a bed start (it fades from a bed stopped at the same point).';
  if (m.action !== 'bed_start' && m.loopCrossfade !== undefined) return 'loop xfade belongs to a bed start.';
  if (m.inPoint !== undefined && m.outPoint !== undefined && m.outPoint - m.inPoint < 0.05)
    return 'the out point must be at least 0.05 seconds after the in point.';
  return '';
}
const CUE_HELP =
  'Use [AD BREAK], [AD BREAK: label], [CHAPTER: title], [MUSIC: track | action], [GAP seconds] or [PAUSE seconds].';
const SETTING_HELP =
  'Use gain, level, duck, no duck, attack, release, hold, fade, fade in, fade out, length, overlap, in, out, crossfade, loop xfade, loop end or music up.';
const MOVE_HELP = 'Use hold (seconds, line, N lines or cue) or back over.';
/** A trailing [PAUSE n] on a spoken line (capitals, so the delivery tag [pause] stays text). */
const TRAILING_PAUSE = /\s*\[\s*PAUSE\s*:?\s*([^\]]*?)\s*\]\s*$/;
function pauseSeconds(raw: string, at: string): {seconds?: number; issue?: string} {
  const seconds = parseSeconds(raw);
  return seconds >= 0 && seconds <= MAX_PAUSE
    ? {seconds}
    : {issue: `${at}: [PAUSE] needs seconds between 0 and ${MAX_PAUSE}, for example [PAUSE 0.8].`};
}
/** Parses a whole script line as a cue. Returns undefined for ordinary text (including lowercase delivery tags). */
function cueLine(
  value: string,
  afterLine: number,
  origin: string,
  duckBase: CueDuck,
): {cue?: ScriptCue; issue?: string} | undefined {
  const match = /^\[\s*([^\]:|]+?)\s*(?::\s*([^\]]*?))?\s*\]$/.exec(value);
  if (!match) return undefined;
  const head = match[1].toUpperCase().replace(/[\s_-]+/g, ' '),
    body = (match[2] ?? '').trim(),
    at = origin[0].toUpperCase() + origin.slice(1);
  if (head === 'AD BREAK' || head === 'ADBREAK' || head === 'MIDROLL' || head === 'MID ROLL')
    return {cue: {kind: 'ad_break', afterLine, label: body.slice(0, 160), origin}};
  if (head === 'CHAPTER') {
    if (!body) return {issue: `${at}: [CHAPTER] needs a title, for example [CHAPTER: The interview].`};
    return {cue: {kind: 'chapter', afterLine, label: body.slice(0, 160), origin}};
  }
  // [GAP 12] (any case) and [PAUSE 0.8] (capitals only: [pause] is a delivery tag).
  const inner = value.slice(1, -1).trim(),
    timed = /^(gap|PAUSE)\b\s*:?\s*(.*)$/i.exec(inner);
  if (timed && (timed[1].toLowerCase() === 'gap' || timed[1] === 'PAUSE')) {
    const raw = timed[2].trim();
    if (timed[1] === 'PAUSE') {
      const pause = pauseSeconds(raw, at);
      return pause.issue
        ? {issue: pause.issue}
        : {cue: {kind: 'pause', afterLine, label: '', seconds: pause.seconds, origin}};
    }
    const seconds = parseSeconds(raw);
    if (!(seconds > 0 && seconds <= MAX_GAP))
      return {
        issue: `${at}: [GAP] needs seconds of silence above 0 and at most ${MAX_GAP}, for example [GAP 12] or [GAP 0:12].`,
      };
    return {cue: {kind: 'gap', afterLine, label: '', seconds, origin}};
  }
  if (head === 'MUSIC') {
    const parts = body.split('|').map(p => p.trim()),
      ref = parts[0] ?? '',
      [action = '', ...inline] = (parts[1] ?? '').split(',').map(p => p.trim()),
      settings = [...inline, ...parts.slice(2).flatMap(p => p.split(',').map(s => s.trim()))].filter(Boolean);
    if (!ref || !action)
      return {
        issue: `${at}: [MUSIC: …] needs a track and an action, for example [MUSIC: Theme | bed start] or [MUSIC: Theme | sting].`,
      };
    // swell/dip carry their level and ramp: "swell +6dB over 2", "dip -8dB over 1.5".
    const moveMatch = /^(swell|dip)\b\s*(?:to\s+)?(?:([+-]?\d+(?:\.\d+)?)\s*db)?\s*(?:over\s+(\S+))?$/i.exec(action),
      normalized = moveMatch ? moveMatch[1].toLowerCase() : normalizeAction(action);
    if (
      !(MUSIC_ACTIONS as readonly string[]).includes(normalized) ||
      (MOVE_ACTIONS.includes(normalized as MusicAction) && !moveMatch)
    )
      return {
        issue: `${at}: unknown music action "${action}". Use bed start, bed stop, sting, intro, outro, swell or dip (for example "swell +6dB over 2").`,
      };
    const music: MusicCue = {ref: ref.slice(0, 300), action: normalized as MusicAction},
      move = MOVE_ACTIONS.includes(music.action);
    if (moveMatch) {
      if (moveMatch[2] !== undefined) {
        const level = Number(moveMatch[2]),
          gainDb = music.action === 'dip' ? -Math.abs(level) : level;
        if (!(gainDb >= MIN_AUTOMATION_DB && gainDb <= MAX_GAIN_DB))
          return {
            issue: `${at}: a ${music.action} level must be between ${MIN_AUTOMATION_DB}dB and +${MAX_GAIN_DB}dB.`,
          };
        music.gainDb = gainDb;
      }
      const ramp = moveMatch[3] === undefined ? 1 : parseSeconds(moveMatch[3]);
      if (!(ramp >= 0 && ramp <= 60)) return {issue: `${at}: a ${music.action} ramp needs seconds between 0 and 60.`};
      music.ramp = ramp;
    }
    let duckState: 'on' | 'off' | undefined, duckFloor: number | undefined;
    const timing: Partial<CueDuck> = {};
    for (const setting of settings) {
      const m =
        /^([a-z][a-z _-]*?)\s*(?:[=:]\s*|\s+)?([+-]?[\d.:]+\s*(?:db|lu|s|secs?|seconds?)?|on|off|yes|no|true|false|auto)?$/i.exec(
          setting,
        );
      const key = m?.[1].toLowerCase().replace(/[\s_-]+/g, '') ?? '',
        raw = m?.[2]?.trim().toLowerCase();
      const number = raw === undefined ? NaN : Number(raw.replace(/db$/, '').trim()),
        seconds = raw === undefined ? NaN : parseSeconds(raw);
      const bad = (why: string) => ({issue: `${at}: music setting "${setting}" ${why}`});
      // Round 4: "hold line", "hold 2 lines", "hold until next line", "hold cue" (resolved at layout).
      const holdUntil = move
        ? /^hold\s+(?:until\s+)?(?:(?:the\s+)?next\s+)?(?:(\d+)\s+)?(lines?|cue)(?:\s+(\d+))?$/i.exec(setting)
        : null;
      if (holdUntil) {
        const kind = holdUntil[2].toLowerCase(),
          count = Number(holdUntil[1] ?? holdUntil[3] ?? 1);
        if (kind === 'cue' && (holdUntil[1] ?? holdUntil[3]) !== undefined) return bad('takes no count: use hold cue.');
        if (!(Number.isInteger(count) && count >= 1 && count <= MAX_HOLD_LINES))
          return bad(`needs between 1 and ${MAX_HOLD_LINES} lines.`);
        music.hold = kind === 'cue' ? 'cue' : 'line';
        if (kind !== 'cue' && count !== 1) music.holdLines = count;
        continue;
      }
      if (!m) return bad(`is not supported. ${move ? MOVE_HELP : SETTING_HELP}`);
      if (move) {
        if (key === 'hold') {
          if (!(seconds >= 0 && seconds <= MAX_GAP)) return bad(`needs seconds between 0 and ${MAX_GAP}.`);
          music.hold = seconds;
        } else if (key === 'back' || key === 'backover') {
          const back = raw === undefined ? (music.ramp ?? 1) : seconds;
          if (!(back >= 0 && back <= 60)) return bad('needs seconds between 0 and 60.');
          music.back = back;
        } else return bad(`is not supported on a ${music.action}. ${MOVE_HELP}`);
        continue;
      }
      if (key === 'noduck' && raw === undefined) duckState = 'off';
      else if (key === 'duck') {
        if (raw === undefined || ['on', 'yes', 'true'].includes(raw)) duckState = 'on';
        else if (['off', 'no', 'false'].includes(raw)) duckState = 'off';
        else if (number >= 0 && number <= 1) {
          duckState = 'on';
          duckFloor = number;
        } else return bad('needs a floor between 0 and 1, or off.');
      } else if (['attack', 'release', 'hold', 'duckattack', 'duckrelease', 'duckhold'].includes(key)) {
        const field = key.replace(/^duck/, '') as 'attack' | 'release' | 'hold',
          limit = field === 'attack' ? 5 : field === 'release' ? 10 : 30;
        if (!(seconds >= 0 && seconds <= limit)) return bad(`needs seconds between 0 and ${limit}.`);
        timing[field] = seconds;
      } else if (key === 'gain') {
        const gain = raw?.endsWith('db') ? 10 ** (number / 20) : number;
        if (!(gain >= 0 && gain <= GAIN_LIMIT))
          return bad(`needs a level between 0 and ${MAX_GAIN.toFixed(2)}, or decibels up to +${MAX_GAIN_DB}dB.`);
        // Rounded, but never past the +12 dB ceiling ("gain +12dB" rounds up to 3.9811 otherwise).
        music.gain = Math.min(MAX_GAIN, Math.round(gain * 10000) / 10000);
      } else if (['fade', 'fadein', 'fadeout'].includes(key)) {
        if (!(number >= 0 && number <= 30)) return bad('needs seconds between 0 and 30.');
        if (key !== 'fadeout') music.fadeIn = number;
        if (key !== 'fadein') music.fadeOut = number;
      } else if (key === 'length') {
        if (!(seconds > 0 && seconds <= 7200)) return bad('needs seconds above 0.');
        music.length = seconds;
      } else if (key === 'overlap') {
        if (!(number >= 0 && number <= 60)) return bad('needs seconds between 0 and 60.');
        music.overlap = number;
      } else if (key === 'level' || key === 'levelauto' || key === 'leveloff') {
        if (key === 'levelauto' || raw === 'auto') music.level = 'auto';
        else if (key === 'leveloff' || raw === 'off' || raw === 'no' || raw === 'false') music.level = 'off';
        else {
          const lu = raw === undefined ? NaN : Number(raw.replace(/(?:lu|db)$/, '').trim());
          if (!(lu >= MIN_RELATIVE_LU && lu <= MAX_RELATIVE_LU))
            return bad(
              `needs auto or LU relative to the speech average between ${MIN_RELATIVE_LU} and +${MAX_RELATIVE_LU}, for example level -18LU.`,
            );
          music.level = lu;
        }
      } else if (key === 'crossfade' || key === 'xfade') {
        if (!(seconds > 0 && seconds <= MAX_SPLICE)) return bad(`needs seconds above 0 and at most ${MAX_SPLICE}.`);
        music.crossfade = seconds;
      } else if (['loopendfile', 'loopendexact', 'looptailkeep', 'loopendauto', 'looptailtrim'].includes(key)) {
        if (raw !== undefined) return bad('takes no value: use loop end auto, loop end file or loop tail keep.');
        music.loopEnd = key === 'loopendauto' || key === 'looptailtrim' ? 'auto' : 'file';
      } else if (key === 'loopend') {
        if (raw !== 'auto') return bad('needs auto or file, for example loop end file.');
        music.loopEnd = 'auto';
      } else if (key === 'musicup' || key === 'musicupoff') {
        if (key === 'musicupoff' || raw === 'off') music.musicUp = 'off';
        else {
          const lu = raw === undefined ? NaN : Number(raw.replace(/(?:lu|db)$/, '').trim());
          if (!(lu >= MIN_RELATIVE_LU && lu <= MAX_RELATIVE_LU))
            return bad(
              `needs off or LU relative to the speech average between ${MIN_RELATIVE_LU} and +${MAX_RELATIVE_LU}, for example music up -2LU.`,
            );
          music.musicUp = lu;
        }
      } else if (['loopxfade', 'loopcrossfade', 'loopfade'].includes(key)) {
        if (!(seconds >= 0 && seconds <= MAX_SPLICE)) return bad(`needs seconds between 0 and ${MAX_SPLICE}.`);
        music.loopCrossfade = seconds;
      } else if (key === 'in' || key === 'out') {
        if (!(seconds >= 0 && seconds <= 7200)) return bad('needs a source time such as 13.2 or 0:13.');
        if (key === 'in') music.inPoint = seconds;
        else music.outPoint = seconds;
      } else return bad(`is not supported. ${SETTING_HELP}`);
    }
    const timed = Object.keys(timing).length > 0;
    if (duckState === 'off' && timed)
      return {issue: `${at}: duck attack, release or hold needs ducking on; remove "no duck".`};
    if (duckState === 'off') music.duck = null;
    else if (duckState === 'on' || timed)
      music.duck = {...duckBase, ...(duckFloor === undefined ? {} : {floor: duckFloor}), ...timing};
    const problem = musicProblem(music);
    if (problem) return {issue: `${at}: ${problem}`};
    return {cue: {kind: 'music', afterLine, label: '', music, origin}};
  }
  // Only all-caps whole-line tags are cue attempts; [laughs] or [pause] on their own line stay delivery text.
  if (/^[A-Z][A-Z0-9 ]+$/.test(head) && /[A-Z].*[A-Z]/.test(head) && match[1] === match[1].toUpperCase())
    return {issue: `${at}: unknown cue ${value}. ${CUE_HELP}`};
  return undefined;
}
/**
 * Fish Audio bills 1 package credit per UTF-8 byte of the `text` it receives (inline audio and
 * speaker tags included); a professional voice clone (PVC) owned by another account bills double.
 * An estimate made without Fish's free dry-run quote adds this fixed per-call safety margin, which
 * covers small normalizations Fish may apply to the text (line endings, a trailing newline).
 * Reconciliation releases it once the real charge is known.
 */
export const FISH_CREDIT_MARGIN = 16;
const utf8 = (text: string) => new TextEncoder().encode(text).length;
/** Offline Fish credit estimate for one call: billed bytes × (2 for a foreign PVC, else 1) + margin. */
export function fishCreditEstimate(billedBytes: number, pvc = false): number {
  return billedBytes * (pvc ? 2 : 1) + FISH_CREDIT_MARGIN;
}
/**
 * A per-show render-time wrapper (run-report "Script → TTS markup"): the stored script stays clean,
 * and the text sent to Fish is wrapped at generation, for example every sentence in <slow>…</slow>.
 * `exemptTerms` keeps sentences that name a term (as written or as respelled) unwrapped;
 * `directionOutside` keeps a leading [direction] outside the wrapper. Explicit tags are respected.
 */
export type RenderWrapper = {wrap: 'slow'; exemptTerms: string[]; directionOutside: boolean};
export const renderWrapperInput = z
  .object({
    wrap: z.enum(['slow']),
    exemptTerms: z.array(z.string().trim().min(1).max(120)).max(500).default([]),
    directionOutside: z.boolean().default(true),
  })
  .strict();
const DIRECTIONS = /^((?:\s*\[[^\]\n]*\])*\s*)([\s\S]*?)(\s*(?:\[[^\]\n]*\]\s*)*)$/;
/** Sentences of a run of plain text, each with its trailing whitespace. */
function sentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  const boundary = /[.!?…]+["'”’)]*(\s+|$)/g;
  for (const m of text.matchAll(boundary)) {
    const end = m.index! + m[0].length;
    if (end > start) out.push(text.slice(start, end));
    start = end;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * The line text with the show's wrapper applied, as Fish receives it before pronunciation respelling.
 * - A leading [direction] (one or more) stays outside when `directionOutside`.
 * - Explicit tag spans (<slow>…</slow>, <soft>…</soft>, …) are kept as written and never nested
 *   inside the wrapper; the wrapper closes before them and reopens after.
 * - A sentence naming an exempt term (written form, or its respelling under `pronunciations`) stays
 *   unwrapped; consecutive other sentences share one wrapper.
 * - [directions] at the edge of a wrapped run move outside it. Text without words is not wrapped.
 */
export function wrapForSpeech(
  text: string,
  rule: RenderWrapper | null | undefined,
  pronunciations: PronunciationRule[] = [],
): string {
  if (!rule) return text;
  const tag = rule.wrap,
    terms = rule.exemptTerms.filter(t => t.trim()),
    exempt = terms.length
      ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${terms.map(t => escapeRegExp(t.trim())).join('|')})(?![\\p{L}\\p{N}])`, 'iu')
      : null;
  const named = (sentence: string) =>
    !!exempt && (exempt.test(sentence) || exempt.test(safeRespell(sentence, pronunciations)));
  let head = '',
    body = text;
  if (rule.directionOutside) {
    const lead = /^\s*(?:\[[^\]\n]*\]\s*)+/.exec(text);
    if (lead) {
      head = lead[0];
      body = text.slice(head.length);
    }
  }
  const wrapRun = (run: string) => {
    const [, before, core, after] = DIRECTIONS.exec(run)!;
    return /[\p{L}\p{N}]/u.test(core) ? `${before}<${tag}>${core}</${tag}>${after}` : run;
  };
  // Bytes of a wrapped run as Fish receives it (after respelling).
  const sentBytes = (run: string) => utf8(safeRespell(wrapRun(run), pronunciations));
  /**
   * Consecutive sentences share one wrapper while it stays within FISH_TAG_SPAN_LIMIT; a longer run is
   * wrapped in sentence-boundary pieces, each as long as fits (one sentence alone may still exceed it,
   * which prepare reports as an issue).
   */
  const wrapSentences = (list: string[]) => {
    const whole = list.join('');
    if (list.length < 2 || sentBytes(whole) <= FISH_TAG_SPAN_LIMIT) return wrapRun(whole);
    let out = '',
      group = '';
    for (const sentence of list) {
      if (group && sentBytes(group + sentence) > FISH_TAG_SPAN_LIMIT) {
        out += wrapRun(group);
        group = '';
      }
      group += sentence;
    }
    return out + (group ? wrapRun(group) : '');
  };
  const plain = (segment: string) => {
    let out = '',
      pending: string[] = [];
    for (const sentence of sentences(segment)) {
      if (named(sentence)) {
        out += (pending.length ? wrapSentences(pending) : '') + sentence;
        pending = [];
      } else pending.push(sentence);
    }
    return out + (pending.length ? wrapSentences(pending) : '');
  };
  // Explicit paired tags (any name) and stray single tags are kept verbatim.
  const parts = body.split(/(<([a-z][\w-]*)\b[^<>]*>[\s\S]*?<\/\2>|<\/?[a-z][\w-]*\b[^<>]*>)/i);
  let out = '';
  for (let i = 0; i < parts.length; i += 3) {
    out += plain(parts[i]);
    if (parts[i + 1] !== undefined) out += parts[i + 1];
  }
  return head + out;
}
/**
 * Fish speaks each paired tag span (`<slow>…</slow>`, `<whisper>…</whisper>`, …) in one piece, which stops
 * after about 95 seconds: its `text_to_speech` schema says to keep each pair under 800 UTF-8 bytes. The span
 * counts from its opening tag through its closing tag.
 */
export const FISH_TAG_SPAN_LIMIT = 800;
/** Every paired tag span in `text` (nested spans included), with its UTF-8 size. Unpaired tags are ignored. */
export function tagSpans(text: string): {tag: string; bytes: number; text: string}[] {
  const open: {tag: string; at: number}[] = [],
    spans: {tag: string; bytes: number; text: string; at: number}[] = [];
  for (const m of text.matchAll(/<(\/?)([a-z][\w-]*)\b[^<>]*>/gi)) {
    const name = m[2].toLowerCase();
    if (!m[1]) {
      open.push({tag: name, at: m.index!});
      continue;
    }
    const index = open.findLastIndex(o => o.tag === name);
    if (index < 0) continue;
    const start = open[index].at,
      span = text.slice(start, m.index! + m[0].length);
    open.length = index;
    spans.push({tag: name, bytes: utf8(span), text: span, at: start});
  }
  return spans.sort((a, b) => a.at - b.at).map(({at: _, ...span}) => span);
}
/**
 * Blocking issues for one line's sent text: each paired tag span over FISH_TAG_SPAN_LIMIT bytes, and the
 * whole text over the Fish account's per-call limit when it is known.
 */
export function sentTextIssues(sent: string, label: string, perCallLimit?: number): string[] {
  const issues = tagSpans(sent)
    .filter(span => span.bytes > FISH_TAG_SPAN_LIMIT)
    .map(span => {
      const words = span.text
        .replace(/<[^<>]*>/g, '')
        .trim()
        .split(/\s+/)
        .slice(0, 6)
        .join(' ');
      return `${label}: its <${span.tag}>…</${span.tag}> span ("${words}…") is ${span.bytes.toLocaleString('en-US')} UTF-8 bytes as sent; Fish speaks each paired tag in one piece and allows at most ${FISH_TAG_SPAN_LIMIT} (about 95 s). Split the span: close </${span.tag}> and reopen <${span.tag}> at a sentence boundary, or split the line. If the show renderWrapper made it, split the sentence or exempt part of it (renderWrapper.exemptTerms).`;
    });
  const bytes = utf8(sent);
  if (perCallLimit !== undefined && perCallLimit > 0 && bytes > perCallLimit)
    issues.push(
      `${label} is ${bytes.toLocaleString('en-US')} UTF-8 bytes as sent; your Fish plan allows ${perCallLimit.toLocaleString('en-US')} per call. Split the line.`,
    );
  return issues;
}
/** The text one Fish line is sent: the show wrapper, then the captured respellings. */
export function speechText(
  text: string,
  rule: RenderWrapper | null | undefined,
  pronunciations: PronunciationRule[] = [],
) {
  return respellForSpeech(wrapForSpeech(text, rule, pronunciations), pronunciations).text;
}
/** `planScript` options: cues and music library, voices known (from Fish quotes) to be a foreign PVC, captured pronunciations. */
export type PlanOptions = CuePlanOptions & {
  pvcVoices?: ReadonlySet<string>;
  pronunciations?: PronunciationRule[];
  /** The show's render wrapper: Fish lines are sized by the wrapped text they are sent. */
  wrapper?: RenderWrapper | null;
};
export const SAMPLE_SCRIPT =
  'Maya: Welcome to Signal and Sound. Today we are shaping a story together.\nEli: An agent prepares the draft. Then we listen, leave notes, and choose the performances we love.';
/**
 * Splits a script into spoken lines and cues. `duck` is the show or episode default duck that a cue's own
 * duck settings start from (CUE_DUCK when absent).
 */
export function parseScript(script: string, options: {duck?: CueDuck} = {}): ScriptPlan {
  const lines: ScriptLine[] = [],
    issues: string[] = [],
    cues: ScriptCue[] = [],
    duckBase = options.duck ?? CUE_DUCK;
  let current: {speaker: string; text: string; line: number} | undefined;
  const flush = () => {
    if (current) {
      let text = current.text.trim();
      const at = `Line ${current.line}`,
        trailing = TRAILING_PAUSE.exec(text);
      let pause: number | undefined;
      // A trailing [PAUSE n] sets the pause after this line; it is never spoken or charged.
      if (trailing) {
        const parsed = pauseSeconds(trailing[1], at);
        if (parsed.issue) issues.push(parsed.issue);
        else pause = parsed.seconds;
        text = text.slice(0, trailing.index).trim();
      }
      if (/\[\s*PAUSE\b[^\]]*\]/.test(text))
        issues.push(`${at}: [PAUSE n] goes at the end of a line (or on its own line), not inside it.`);
      if (text) {
        lines.push({id: String(lines.length + 1), speaker: current.speaker, text});
        if (pause !== undefined)
          cues.push({
            kind: 'pause',
            afterLine: lines.length,
            label: '',
            seconds: pause,
            origin: `line ${current.line}`,
          });
      } else issues.push(`${current.speaker} has an empty turn.`);
      current = undefined;
    }
  };
  for (const [index, raw] of script.replace(/\r\n?/g, '\n').split('\n').entries()) {
    const value = raw.trim();
    if (!value) continue;
    const cue = cueLine(value, 0, `line ${index + 1}`, duckBase);
    if (cue) {
      flush();
      if (cue.cue) cues.push({...cue.cue, afterLine: lines.length});
      if (cue.issue) issues.push(cue.issue);
      continue;
    }
    const match = /^([^:\n]{1,80}):\s*(.*)$/.exec(value);
    if (match) {
      flush();
      current = {speaker: match[1].trim(), text: match[2], line: index + 1};
    } else if (current) current.text += '\n' + value;
    else issues.push(`Line ${index + 1} needs a speaker name followed by a colon.`);
  }
  flush();
  if (!lines.length) issues.push('Add a script using Speaker: dialogue on each turn.');
  if (lines.length > 2000) issues.push('An episode can have at most 2,000 turns.');
  return {
    lines,
    speakers: [...new Set(lines.map(l => l.speaker))],
    issues,
    reserved: lines.reduce((sum, l) => sum + fishCreditEstimate(utf8(l.text)), 0),
    cues,
  };
}
/** Respelled text as Fish will receive it, so the estimate prices what is sent (falls back to the line). */
function safeRespell(text: string, rules: PronunciationRule[]) {
  if (!rules.length) return text;
  try {
    return respellForSpeech(text, rules).text;
  } catch {
    return text;
  }
}
/** The wrapped and respelled text a Fish line is sent, for estimates (never throws). */
export function sentFishText(text: string, wrapper: RenderWrapper | null | undefined, rules: PronunciationRule[]) {
  return safeRespell(wrapForSpeech(text, wrapper, rules), rules);
}
export type CuePlanOptions = {
  /** Structured cues, equivalent to inline cue lines; they follow inline cues at the same afterLine. */
  cues?: unknown[];
  /** Retained music a [MUSIC: …] cue may cite. Omit to skip reference resolution. */
  library?: MusicReference[];
  /** The show or episode default duck that cue duck settings start from (CUE_DUCK when absent). */
  duck?: CueDuck;
};
/** Adds structured cues, resolves music references and checks bed balance. Pure. */
export function planCues(plan: ScriptPlan, options: CuePlanOptions = {}): ScriptPlan {
  const issues = [...plan.issues],
    cues = [...plan.cues];
  for (const [index, raw] of (options.cues ?? []).entries()) {
    const origin = `cues[${index}]`,
      parsed = cueInput.safeParse(raw);
    if (!parsed.success) {
      issues.push(
        `${origin}: ${parsed.error.issues.map(i => (i.path.length ? i.path.join('.') + ' ' : '') + i.message.toLowerCase()).join('; ')}.`,
      );
      continue;
    }
    const v = parsed.data,
      problem =
        v.afterLine > plan.lines.length
          ? `afterLine ${v.afterLine} is past the last of ${plan.lines.length} spoken lines.`
          : v.kind === 'music' && !v.music
            ? 'a music cue needs music {ref, action}, for example {ref: "Theme", action: "sting"}.'
            : v.kind !== 'music' && v.music
              ? 'only a music cue carries music.'
              : v.kind === 'chapter' && !v.label
                ? 'a chapter needs a label (its title).'
                : (v.kind === 'gap' || v.kind === 'pause') && v.seconds === undefined
                  ? `a ${v.kind} needs seconds, for example {afterLine: 3, kind: "${v.kind}", seconds: ${v.kind === 'gap' ? 12 : 0.8}}.`
                  : v.kind === 'gap' && !(v.seconds! > 0)
                    ? 'a gap needs seconds above 0.'
                    : v.kind === 'pause' && v.seconds! > MAX_PAUSE
                      ? `a pause is at most ${MAX_PAUSE} seconds; use a gap for longer silence.`
                      : v.kind !== 'gap' && v.kind !== 'pause' && v.seconds !== undefined
                        ? 'only a gap or pause cue carries seconds.'
                        : '';
    if (problem) {
      issues.push(`${origin}: ${problem}`);
      continue;
    }
    const {duck, ...fields} = v.music ?? ({} as Partial<z.infer<typeof musicCueInput>>),
      music = v.music
        ? {
            ...(fields as MusicCue),
            ...(MOVE_ACTIONS.includes(fields.action as MusicAction) && fields.ramp === undefined ? {ramp: 1} : {}),
            ...(duck === undefined ? {} : {duck: toDuck(duck, options.duck ?? CUE_DUCK)}),
          }
        : undefined,
      musicIssue = music ? musicProblem(music) : '';
    if (musicIssue) {
      issues.push(`${origin}: ${musicIssue}`);
      continue;
    }
    cues.push({
      kind: v.kind,
      afterLine: v.afterLine,
      label: v.label ?? '',
      ...(v.gap === undefined ? {} : {gap: v.gap}),
      ...(v.seconds === undefined ? {} : {seconds: v.seconds}),
      ...(music ? {music} : {}),
      origin,
    });
  }
  // Stable: inline cues keep script order, structured cues follow them at the same seam.
  const ordered = cues.map((c, i) => [c, i] as const).sort((a, b) => a[0].afterLine - b[0].afterLine || a[1] - b[1]);
  const resolved: ScriptCue[] = [],
    open = new Map<string, string>();
  for (const [cue] of ordered) {
    if (!cue.music) {
      resolved.push(cue);
      continue;
    }
    let music = cue.music;
    if (options.library) {
      const found = resolveMusicReference(music.ref, options.library);
      if (typeof found === 'string') {
        issues.push(`${cue.origin[0].toUpperCase() + cue.origin.slice(1)}: ${found}`);
        continue;
      }
      music = {...music, id: found.id, title: found.title};
      const length = found.duration,
        where = cue.origin[0].toUpperCase() + cue.origin.slice(1);
      if (length !== undefined && (music.inPoint ?? 0) > length - 0.05) {
        issues.push(
          `${where}: the in point ${music.inPoint}s is past the end of "${found.title}" (${length.toFixed(2)}s).`,
        );
        continue;
      }
      if (length !== undefined && music.outPoint !== undefined && music.outPoint > length + 0.01) {
        issues.push(
          `${where}: the out point ${music.outPoint}s is past the end of "${found.title}" (${length.toFixed(2)}s).`,
        );
        continue;
      }
    }
    const key = music.id ?? music.ref.trim().toLocaleLowerCase(),
      at = cue.origin[0].toUpperCase() + cue.origin.slice(1);
    if (music.action === 'bed_start') {
      if (open.has(key)) {
        issues.push(`${at}: the "${music.ref}" bed is already playing; stop it before starting it again.`);
        continue;
      }
      open.set(key, cue.origin);
    } else if (music.action === 'bed_stop' && !open.delete(key)) {
      issues.push(`${at}: there is no "${music.ref}" bed playing to stop.`);
      continue;
    } else if (MOVE_ACTIONS.includes(music.action) && !open.has(key)) {
      issues.push(`${at}: a ${music.action} changes a playing bed; there is no "${music.ref}" bed playing.`);
      continue;
    }
    resolved.push({...cue, music});
  }
  // A crossfade fades from a bed stopped at the same cue point (one stopped bed per crossfading start).
  const stops = new Map<number, number>();
  for (const c of resolved)
    if (c.music?.action === 'bed_stop') stops.set(c.afterLine, (stops.get(c.afterLine) ?? 0) + 1);
  for (const c of resolved)
    if (c.music?.crossfade !== undefined) {
      const left = stops.get(c.afterLine) ?? 0;
      if (left > 0) stops.set(c.afterLine, left - 1);
      else
        issues.push(
          `${c.origin[0].toUpperCase() + c.origin.slice(1)}: crossfade ${c.music.crossfade} needs a bed stopped at the same point, for example [MUSIC: Old | bed stop] then [MUSIC: New | bed start | crossfade ${c.music.crossfade}].`,
        );
    }
  return {...plan, issues, cues: resolved};
}
/** Resolves a cue's music reference by library id, catalog source id, then case-insensitive title. */
export function resolveMusicReference(ref: string, library: MusicReference[]): MusicReference | string {
  const wanted = ref.trim(),
    lower = wanted.toLocaleLowerCase();
  const byId = library.find(m => m.id === wanted) ?? library.find(m => m.catalog && m.catalog === wanted);
  if (byId) return byId;
  const named = [
    ...new Map(library.filter(m => m.title.trim().toLocaleLowerCase() === lower).map(m => [m.id, m])).values(),
  ];
  if (named.length === 1) return named[0];
  if (named.length > 1)
    return `music cue names "${wanted}", which matches ${named.length} music library items. Cite one by id: ${named.map(m => m.id).join(', ')}.`;
  return `music cue names "${wanted}", which is not in the music library. Import it first (import_owner_music for your own licensed track, or find_music_sources then import_music_source), then cite its id or title (list_music_library).`;
}
/**
 * Plans a script against a cast. `reserved` estimates every Fish line offline: only the line text is
 * billed (personality, directions and pronunciations travel in `instructions`, which Fish does not
 * bill), so a line costs its UTF-8 bytes, doubled for a known foreign PVC voice, plus
 * `FISH_CREDIT_MARGIN`. Generation replaces each line's estimate with Fish's free dry-run quote.
 * `pronunciations` (an episode's captured choices) sizes Fish lines by the respelled text sent.
 * Cue options add structured cues and resolve [MUSIC: …] references (see planCues).
 */
export function planScript(script: string, cast: CastMember[], options: PlanOptions = {}): ScriptPlan {
  const parsed = parseScript(script, {duck: options.duck}),
    plan = options.cues !== undefined || options.library !== undefined ? planCues(parsed, options) : parsed,
    issues = [...plan.issues];
  const names = new Set<string>();
  for (const member of cast) {
    const normalized = member.name.trim().toLocaleLowerCase();
    if (!normalized || names.has(normalized)) issues.push('Cast names must be nonempty and unique.');
    names.add(normalized);
  }
  for (const speaker of plan.speakers) {
    const member = cast.find(c => c.name === speaker);
    if (!member) issues.push(`Assign ${speaker} to the show cast.`);
    else if (!member.voiceId.trim())
      issues.push(
        `Choose a ${member.provider === 'openai' ? 'OpenAI' : member.provider === 'xai' ? 'xAI' : 'Fish'} voice ID for ${speaker}.`,
      );
  }
  return {
    ...plan,
    issues,
    reserved: plan.lines.reduce((sum, line) => {
      const member = cast.find(c => c.name === line.speaker);
      return (
        sum +
        ((member?.provider ?? 'fish') === 'fish'
          ? fishCreditEstimate(
              utf8(sentFishText(line.text, options.wrapper, options.pronunciations ?? [])),
              !!member && !!options.pvcVoices?.has(member.voiceId),
            )
          : 0)
      );
    }, 0),
  };
}
export const FISH_DICTIONARY_UNSUPPORTED =
  "Fish's live text_to_speech schema has no pronunciation_dictionary field, so the show's dictionary can't be sent. Clear it with save_show {fishDictionary: null} to generate with the show's respellings. get_provider_capabilities (provider fish) shows the live schema. Nothing was queued.";
export const FISH_LATENCY_UNSUPPORTED =
  "Fish's live text_to_speech schema has no latency field, so the show's fishLatency can't be sent. Clear it with save_show {fishLatency: null}. get_provider_capabilities (provider fish) shows the live schema. Nothing was queued.";
/**
 * DEV-41: what refuses a quote, generation or retake before anything is reserved: the show sends a dictionary
 * or latency that Fish's live schema doesn't take. Null when the request can go.
 */
export function fishSendIssue(
  schema: Record<string, any> | null | undefined,
  fish: FishSend | null | undefined,
): {code: 'fish_dictionary_unsupported' | 'fish_latency_unsupported'; message: string} | null {
  const properties = schema?.properties || {};
  if (fish?.dictionary && !properties.pronunciation_dictionary)
    return {code: 'fish_dictionary_unsupported', message: FISH_DICTIONARY_UNSUPPORTED};
  if (fish?.latency && !properties.latency)
    return {code: 'fish_latency_unsupported', message: FISH_LATENCY_UNSUPPORTED};
  return null;
}
export function speechArguments(
  text: string,
  member: CastMember,
  schema: Record<string, any>,
  pronunciations: PronunciationRule[] = [],
  wrapper: RenderWrapper | null = null,
  fish: FishSend | null = null,
): Record<string, unknown> {
  const properties = schema.properties || {};
  // DEV-41: a name the show's dictionary covers is sent as written, so Fish's dictionary key matches it.
  pronunciations = fishPicks(pronunciations, fish);
  const voiceKey = ['voice_id', 'reference_id', 'voice'].find(
    key => properties[key]?.type === 'string' || properties[key]?.anyOf?.some((p: any) => p.type === 'string'),
  );
  if (!properties.text || !voiceKey)
    throw new Error(
      'The live Fish schema needs a supported single-voice text field. Inspect fish_generation_schema before generation.',
    );
  const args: Record<string, unknown> = {};
  for (const [key, property] of Object.entries(properties))
    if ((property as any).default !== undefined) args[key] = (property as any).default;
  const {model, options} = normalizeCastModel({...member, provider: 'fish'});
  for (const [key, value] of Object.entries(options || {})) {
    if (key === 'text' || key === voiceKey)
      throw new Error('Script and voice are owned by the cast fields, not custom controls.');
    if (key === 'pronunciation_dictionary')
      throw new Error(
        "Pronunciation dictionaries are the show's setting (save_show fishDictionary), not a voice or take control.",
      );
    if (key === 'fish_path')
      throw new Error("The Fish path is the show's setting (save_show fishProvider), not a voice or take control.");
    if (['__proto__', 'constructor', 'prototype'].includes(key) || !Object.hasOwn(properties, key))
      throw new Error('This Fish model does not expose control ' + key + '. Refresh its live schema.');
    args[key] = value;
  }
  if (model !== undefined) {
    if (!properties.model)
      throw new Error(
        'The live Fish schema exposes no model selector, so model ' +
          model +
          ' cannot be sent. Refresh its live schema.',
      );
    args.model = assertFishModel(model, fishModelChoices(schema));
  }
  // The show's wrapper and chosen respellings change the sent text only; the script and take text stay as written.
  args.text = speechText(text, wrapper, pronunciations);
  if (fish?.dictionary) {
    if (!properties.pronunciation_dictionary) throw new Error(FISH_DICTIONARY_UNSUPPORTED);
    // Fish matches dictionary keys as literal text, so the text goes in one normalization form.
    args.text = (args.text as string).normalize('NFC');
    args.pronunciation_dictionary = [{id: fish.dictionary.id, version: fish.dictionary.version}];
  }
  // A voice's own latency control wins over the show's.
  if (fish?.latency && !Object.hasOwn(options || {}, 'latency')) {
    if (!properties.latency) throw new Error(FISH_LATENCY_UNSUPPORTED);
    args.latency = fish.latency;
  }
  args[voiceKey] = member.voiceId;
  // Personality remains an agent-facing reference unless the tool explicitly supports instructions.
  if (member.personality && properties.instructions?.type === 'string')
    args.instructions = [member.personality, typeof args.instructions === 'string' ? args.instructions : '']
      .filter(Boolean)
      .join('\n');
  // IPA and provider notations cannot be spoken as text; they need the model's instructions field.
  const references = pronunciationInstructions(
    text,
    pronunciations.filter(r => !textNotations.has(r.notation)),
  );
  if (references) {
    if (properties.instructions?.type !== 'string')
      throw new Error(
        'This Fish model exposes no instructions field for the selected IPA or provider-notation show pronunciation. Choose a respelling alternative (applied to the sent text) or a model with supported instructions. No generation was queued.',
      );
    args.instructions = [args.instructions, references].filter(Boolean).join('\n');
  }
  return args;
}
