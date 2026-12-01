import {directionIssue, directionSupport, INLINE_DIRECTION, type DirectionMode} from './model-capabilities';

/**
 * Offline conservative display estimates. The service independently validates and reserves its trusted quote.
 * `fishMode` (round 6) is how the line's Fish model takes a direction, from the service's take list: inline
 * refuses a freeform direction, as the retake gate does. Absent (an older reply), Fish directions are not checked.
 */
export function speechEstimate(
  text: string,
  direction: string,
  personality: string,
  provider: string,
  fishMode: DirectionMode | '' = '',
) {
  const script = text.trim(),
    delivery = direction.trim(),
    bytes = (s: string) => new TextEncoder().encode(s).length;
  let error = '',
    micros = 0;
  if (!script) error = 'Add the words for this performance.';
  if (provider === 'fish' && fishMode) {
    const issue = directionIssue(delivery, {...directionSupport('fish', undefined, null), mode: fishMode});
    if (issue) error = issue;
  }
  if (provider === 'xai') {
    if (delivery && !INLINE_DIRECTION.test(delivery))
      error = 'Grok uses inline delivery tags here. Keep freeform notes in the personality reference.';
    const spoken = delivery ? delivery + '\n' + script : script;
    if (spoken.length > 60000) error = 'Use at most 60,000 characters for one Grok performance.';
    micros = Math.max(1, bytes(spoken) * 15);
  } else if (provider === 'openai') {
    if (script.length > 12000 || [personality, delivery].filter(Boolean).join('\n').length > 4000)
      error = 'Use at most 12,000 spoken characters and 4,000 delivery characters for this OpenAI performance.';
    // 5,000 extra bytes cover fixed request structure, bounded voice ID and response metadata.
    micros = (bytes(JSON.stringify([personality, delivery, script])) + 5000) * 2 + 4096 * 30;
  }
  return {valid: !error, error, micros};
}
