/** Offline conservative display estimates. The service independently validates and reserves its trusted quote. */
export function speechEstimate(text: string, direction: string, personality: string, provider: string) {
  const script = text.trim(),
    delivery = direction.trim(),
    bytes = (s: string) => new TextEncoder().encode(s).length;
  let error = '',
    micros = 0;
  if (!script) error = 'Add the words for this performance.';
  if (provider === 'xai') {
    if (delivery && !/^(?:\[[^\]\r\n]{1,120}\]\s*)+$/.test(delivery))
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
