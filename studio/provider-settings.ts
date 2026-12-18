// Settings › Providers & limits: the service's provider list as the view's ProviderStatus rows,
// and the Fish credit limit as typed (docs/providers/FISH-SETTINGS.md).
// Part of the data module composed in app.ts.

/** "<verb> 2 minutes ago" (or yesterday, or a date) on the service's clock; empty without a time. */
function since(verb: string, at: number, now: number) {
  if (!Number.isFinite(at) || at <= 0) return '';
  if (!Number.isFinite(now)) now = at;
  const minutes = Math.floor(Math.max(0, now - at) / 60000);
  if (minutes < 1) return `${verb} just now`;
  if (minutes < 60) return `${verb} ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${verb} ${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return `${verb} yesterday`;
  return `${verb} ${new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric', year: 'numeric'}).format(new Date(at))}`;
}

/** "Updated 2 minutes ago", from when the service last read the Fish account, on the service's clock. */
export function accountUpdated(at: number, now: number) {
  return since('Updated', at, now);
}

/**
 * "Changed 5 minutes ago on Josh’s Mac": when the Fish credit limit last changed value and on which
 * paired device ("Owner", the master token, adds nothing). Empty when the limit was never changed.
 */
export function limitChanged(at: unknown, by: unknown, now: number) {
  const when = since('Changed', typeof at === 'number' ? at : 0, now);
  if (!when) return '';
  return typeof by === 'string' && by.trim() && by !== 'Owner' ? `${when} on ${by.trim()}` : when;
}

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** One provider as the view reads it: exactly ProviderStatus's fields, whatever else the service adds. */
export function providerRow(p: any, now: number) {
  const account = p.account && typeof p.account === 'object' ? p.account : null;
  return {
    provider: String(p.provider || ''),
    configured: p.configured === true,
    error: typeof p.error === 'string' ? p.error : '',
    managedKey: p.managedKey === true,
    unit: typeof p.unit === 'string' ? p.unit : '',
    cap: count(p.cap),
    used: count(p.used),
    reserved: count(p.reserved),
    charged: count(p.charged),
    available: count(p.available),
    // No Fish limit: the service reads back a null cap (and available). Only Fish has it.
    unlimited: p.provider === 'fish' && p.cap === null,
    hasAccount: account !== null,
    plan: account && typeof account.plan === 'string' ? account.plan : '',
    remaining: account ? count(account.remaining) : 0,
    updated: account ? accountUpdated(count(account.checkedAt), now) : '',
    accountError: typeof p.accountError === 'string' ? p.accountError : '',
    limitChanged: limitChanged(p.limitChangedAt, p.limitChangedBy, now),
    // DEV-42: Fish's HTTP API path. A service without it sends none of these, which hides the API card.
    fishProvider: p.provider === 'fish' && (p.fishProvider === 'mcp' || p.fishProvider === 'api') ? p.fishProvider : '',
    apiKeyConfigured: p.provider === 'fish' && p.apiKeyConfigured === true,
    apiKeySource: p.provider === 'fish' && (p.apiKeySource === 'ui' || p.apiKeySource === 'env') ? p.apiKeySource : '',
    apiKeyError: p.provider === 'fish' && typeof p.apiKeyError === 'string' ? p.apiKeyError : '',
  };
}

/** The provider list as the view reads it. */
export function providerRows(status: any, now: number) {
  return (Array.isArray(status.providers) ? status.providers : []).map((p: any) => providerRow(p, now));
}

/**
 * A whole number of Fish credits, 0 to 1,000,000,000 (thousands separators are allowed), or `"unlimited"`:
 * the No limit choice, which the service takes as the cap itself.
 */
export function fishCredits(text: string): number | 'unlimited' {
  if (text.trim().toLowerCase() === 'unlimited') return 'unlimited';
  const plain = text.trim().replace(/[,\s']/g, '');
  if (!/^(0|[1-9]\d{0,9})$/.test(plain)) throw new Error('Enter the limit as a whole number of credits.');
  const value = Number(plain);
  if (value > 1000000000) throw new Error('The limit must be between 0 and 1,000,000,000 credits.');
  return value;
}
