/**
 * Round 6 #3: how a speech model takes delivery direction, from the live tool schema. Pure, shared by the
 * service (capabilities, take lists, the retake gate) and the app's offline retake estimate.
 */
import {FISH_MODELS} from './script';

/** `instructions`: a freeform direction goes to the model's instructions; `inline`: only `[tag]` directions. */
export type DirectionMode = 'instructions' | 'inline';
export type DirectionSupport = {
  mode: DirectionMode;
  /** Inline `[tag]` examples the text (and an inline direction) may carry. Free text inside the brackets works. */
  inlineTags: string[];
  /** Paired tags (`<soft>…</soft>`) the model speaks, by name. */
  pairedTags: string[];
  /** A direction this model accepts as sent. */
  example: string;
};

/** A direction made only of one or more `[tag]`s: prefixed to the text when the model has no instructions. */
export const INLINE_DIRECTION = /^(?:\[[^\]\r\n]{1,120}\]\s*)+$/;
/** Fish's acting model: free-text `[directions]` plus paired tags. */
const FISH_ACTING = 'drama-3';
const INLINE_EXAMPLES = ['[conversational]', '[measured]', '[tender]', '[whispering]', '[laughing]'];
const FISH_PAIRED = ['emphasis', 'slow', 'soft', 'whisper'];

/** The Fish model a call sends: the explicit one, else the live schema's default, else the standard model. */
export function effectiveFishModel(model: string | undefined, liveSchema?: Record<string, any> | null): string {
  if (model) return model;
  const fallback = liveSchema?.properties?.model?.default;
  return typeof fallback === 'string' && fallback ? fallback : FISH_MODELS[0];
}

/**
 * How `provider`/`model` takes a direction. Fish is read from its live `text_to_speech` schema: a string
 * `instructions` property means freeform directions work, so a model that gains one upgrades by itself; no
 * schema yet (or none) is treated as inline. OpenAI always takes instructions; xAI only inline tags.
 */
export function directionSupport(
  provider: string | undefined,
  model: string | undefined,
  liveSchema?: Record<string, any> | null,
): DirectionSupport {
  if (provider === 'openai')
    return {
      mode: 'instructions',
      inlineTags: [],
      pairedTags: [],
      example: 'Warm and unhurried; smile on the last sentence.',
    };
  if (provider === 'xai')
    return {mode: 'inline', inlineTags: ['[whispering]', '[laughing]'], pairedTags: [], example: '[whispering]'};
  const acting = model === FISH_ACTING,
    instructions = liveSchema?.properties?.instructions?.type === 'string';
  return {
    mode: instructions ? 'instructions' : 'inline',
    inlineTags: INLINE_EXAMPLES,
    pairedTags: acting ? FISH_PAIRED : [],
    example: instructions
      ? 'Warm and unhurried; smile on the last sentence.'
      : acting
        ? '[tender] (with <soft>Thank you, Captain.</soft> in the text)'
        : '[conversational]',
  };
}

/** Why a direction is refused for `support`, or '' when it is accepted as sent. */
export function directionIssue(direction: string, support: DirectionSupport): string {
  const cue = direction.trim();
  if (!cue || support.mode === 'instructions' || INLINE_DIRECTION.test(cue)) return '';
  return 'This model takes inline delivery tags such as [tender] here, not a freeform direction.';
}

/**
 * The inline form of a short freeform cue, for a refusal: 1–3 words without sentence punctuation, each
 * comma-separated part one tag (`conversational` → `[conversational]`, `tender, quiet` → `[tender] [quiet]`).
 * Anything longer (or with quotes, brackets or sentence punctuation) is null: write the tags and any paired
 * `<soft>…</soft>` span by hand.
 */
export function suggestInlineDirection(direction: string): string | null {
  const cue = direction.trim();
  if (!cue || /[.!?…;:"“”()[\]{}<>\r\n]/.test(cue)) return null;
  const parts = cue.split(',').map(p => p.trim());
  if (parts.some(p => !p)) return null;
  const words = parts.flatMap(p => p.split(/\s+/));
  if (words.length > 3 || !words.every(w => /^\p{L}(?:[\p{L}\p{M}\p{N}'’-]*[\p{L}\p{M}\p{N}])?$/u.test(w))) return null;
  return parts.map(p => `[${p.replace(/\s+/g, ' ').toLocaleLowerCase()}]`).join(' ');
}
