/** Exact decimal dollars, avoiding floating-point budget rounding. */
export function providerBudget(text: string) {
  const match = /^(0|[1-9]\d{0,3})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!match) throw new Error('Enter a dollar limit with up to six decimal places.');
  const value = Number(match[1]) * 1000000 + Number((match[2] || '').padEnd(6, '0'));
  if (!Number.isSafeInteger(value) || value > 1000000000) throw new Error('The limit must be between $0 and $1,000.');
  return value;
}
