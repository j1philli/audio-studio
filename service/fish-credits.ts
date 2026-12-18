/**
 * Fish credit accounting (docs/podbot-feedback-2026-11-19/run-report.md item 1).
 *
 * Fish's `text_to_speech` bills 1 package credit per UTF-8 byte of the `text` sent (audio and
 * speaker tags included); another account's professional voice clone (PVC) bills double. A call with
 * `dry_run=true` returns a free, exact quote that includes PVC surcharges. Failed calls are refunded.
 *
 * Reservation rule, per call:
 *  1. With a dry-run quote (taken by the worker just before submitting): exactly the quote.
 *  2. Without one: billed bytes × (2 when the voice is a known foreign PVC, else 1)
 *     + `FISH_CREDIT_MARGIN` (16 credits). Billed bytes are the UTF-8 bytes of `text`, plus any other
 *     string field the live schema itself describes as billed (none today).
 * Reconciliation: success → Fish's reported charge, else the quote, else the reservation;
 * a failure Fish reports → 0 (refund); an uncertain submission keeps its whole reservation.
 */
import {FISH_CREDIT_MARGIN, fishCreditEstimate} from '../studio/script';
import type {FishAccountSnapshot} from './fish-account';
import type {Store} from './store';

export {FISH_CREDIT_MARGIN, fishCreditEstimate};

const bytes = (value: unknown) => (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0);
const BILLED = /\b(billed|charged|costs?|counts? (?:toward|against))\b|\bcredits? per\b/i;
const NOT_BILLED = /\b(not|never|isn['’]t|free|no)\b[^.]{0,40}\b(billed|charged|counted|cost)\b|\bfree of charge\b/i;

/**
 * The argument fields Fish bills on: always `text`, plus any other string property whose own live
 * description says it is billed. When the schema says nothing, only `text` is billed.
 */
export function fishBilledFields(schema?: unknown): string[] {
  const properties = ((schema as {properties?: Record<string, any>} | undefined)?.properties ?? {}) as Record<
    string,
    any
  >;
  const fields = ['text'];
  for (const [key, property] of Object.entries(properties)) {
    if (key === 'text' || !property || typeof property.description !== 'string') continue;
    const typed = property.type === 'string' || property.anyOf?.some((p: any) => p?.type === 'string');
    if (typed && BILLED.test(property.description) && !NOT_BILLED.test(property.description)) fields.push(key);
  }
  return fields;
}

/** The voice a `text_to_speech` call uses, under whichever key the live schema names it. */
export function fishVoiceOf(args: Record<string, unknown>): string {
  for (const key of ['voice_id', 'reference_id', 'voice']) if (typeof args[key] === 'string') return args[key];
  return '';
}

/** UTF-8 bytes Fish bills for these exact arguments. */
export function fishBilledBytes(args: Record<string, unknown>, billedFields: readonly string[] = ['text']): number {
  return [...new Set(['text', ...billedFields])].reduce((sum, key) => sum + bytes(args[key]), 0);
}

/** The offline reservation for one call (no dry run): see the module comment. */
export function fishCallEstimate(
  args: Record<string, unknown>,
  options: {billedFields?: readonly string[]; pvc?: boolean} = {},
): number {
  return fishCreditEstimate(fishBilledBytes(args, options.billedFields), options.pvc);
}

/** True when the live `text_to_speech` schema accepts `dry_run`. */
export function supportsDryRun(schema?: unknown): boolean {
  return !!(schema as {properties?: Record<string, unknown>} | undefined)?.properties?.dry_run;
}

const normalize = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');
function payloadOf(result: unknown): Record<string, unknown> | null {
  const value = result as any;
  if (!value || typeof value !== 'object') return null;
  if (value.structuredContent && typeof value.structuredContent === 'object') return value.structuredContent;
  for (const item of value.content || [])
    if (item?.type === 'text')
      try {
        const parsed = JSON.parse(item.text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch {}
  return Array.isArray(value.content) ? null : value;
}
function find(value: Record<string, unknown>, names: readonly string[], depth = 0): number | undefined {
  const entries = Object.entries(value);
  for (const name of names)
    for (const [key, child] of entries) {
      const n = typeof child === 'string' && child.trim() !== '' ? Number(child) : child;
      if (normalize(key) === name && typeof n === 'number' && Number.isFinite(n) && n >= 0) return Math.ceil(n);
    }
  if (depth < 2)
    for (const [, child] of entries)
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        const found = find(child as Record<string, unknown>, names, depth + 1);
        if (found !== undefined) return found;
      }
}
/** Field names (normalized: lowercase, no separators) a dry-run quote may use, in priority order. */
const QUOTE_FIELDS = [
  'credits',
  'estimatedcredits',
  'quotedcredits',
  'requiredcredits',
  'totalcredits',
  'creditcost',
  'creditscost',
  'costcredits',
  'quote',
  'estimatedcost',
  'totalcost',
  'cost',
  'price',
  'charge',
] as const;
/** Field names a completed call's reported charge may use. Never a bare `credits` (could be a balance). */
const CHARGE_FIELDS = [
  'creditscharged',
  'chargedcredits',
  'creditsused',
  'usedcredits',
  'creditsconsumed',
  'consumedcredits',
  'billedcredits',
  'creditsbilled',
  'creditcost',
  'charged',
  'charge',
  'cost',
] as const;

/** The credit quote in a `dry_run=true` response, or undefined when it is an error or unrecognized. */
export function parseFishQuote(result: unknown): number | undefined {
  if ((result as any)?.isError) return undefined;
  const payload = payloadOf(result);
  return payload ? find(payload, QUOTE_FIELDS) : undefined;
}

/** The charge Fish reports on a real response, when it carries one. */
export function reportedFishCharge(result: unknown): number | undefined {
  if ((result as any)?.isError) return undefined;
  const payload = payloadOf(result);
  return payload ? find(payload, CHARGE_FIELDS) : undefined;
}

/** A quote at least 1.5× the billed bytes means a PVC surcharge applied to this voice. */
export const quoteShowsPvc = (quote: number, billedBytes: number) => billedBytes > 0 && quote >= billedBytes * 1.5;

/** Plain-words summary of the reservation rule, returned to agents with the credit view. */
export const FISH_RESERVATION_RULE = `Each Fish line reserves Fish's free dry-run quote, taken just before it is submitted. Without a quote it reserves the UTF-8 bytes of its text (tags included; instructions are not billed) ×1, ×2 for a voice known to be another account's professional clone, plus ${FISH_CREDIT_MARGIN} credits. When a line finishes, its reservation is replaced by the actual charge (Fish's reported charge, else the quote); a failed call is refunded; an uncertain submission stays fully reserved until reviewed.`;

type CreditStore = Pick<
  Store,
  'fishLimit' | 'fishUsage' | 'showFishLimit' | 'showFishUsage' | 'fishRemaining' | 'fishLimitChange'
>;
/** The owner's Fish limit and usage, a show's own limit when `show` is given, and the Fish account. */
export function fishCreditView(store: CreditStore, account: FishAccountSnapshot, show?: string) {
  const limit = store.fishLimit(),
    usage = store.fishUsage();
  const showView = show
    ? (() => {
        const cap = store.showFishLimit(show),
          u = store.showFishUsage(show),
          changed = store.fishLimitChange(show);
        return {
          showId: show,
          limit: cap,
          ...u,
          available: cap === null ? null : Math.max(0, cap - u.used - u.reserved),
          remaining: store.fishRemaining(show),
          limitChangedAt: changed?.at ?? null,
          limitChangedBy: changed?.by ?? null,
        };
      })()
    : null;
  const changed = store.fishLimitChange();
  return {
    limit,
    ...usage,
    available: limit === null ? null : Math.max(0, limit - usage.used - usage.reserved),
    limitChangedAt: changed?.at ?? null,
    limitChangedBy: changed?.by ?? null,
    show: showView,
    account: account.account,
    accountError: account.accountError,
    reservationRule: FISH_RESERVATION_RULE,
  };
}
