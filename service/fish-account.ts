/**
 * The owner's Fish Audio account (plan and remaining package credits) from the read-only Fish MCP
 * tool `get_credit_balance` (docs/providers/FISH-SETTINGS.md). Reading it never spends credits:
 * this module calls no other Fish tool. Results are cached for `FISH_ACCOUNT_TTL_MS`; a read is
 * bounded by `FISH_ACCOUNT_TIMEOUT_MS`, after which callers get the cached value and an error.
 */
import type {CallToolResult, Tool} from '@modelcontextprotocol/client';
import {log} from './log';

export const FISH_BALANCE_TOOL = 'get_credit_balance';
/** How long a balance read (successful or not) is reused before Fish is asked again. */
export const FISH_ACCOUNT_TTL_MS = 60 * 1000;
/** Upper bound on one balance read, including tool discovery and the MCP connection. */
export const FISH_ACCOUNT_TIMEOUT_MS = 10 * 1000;

export type FishAccountInfo = {plan: string; remaining: number; perCallTextLimit?: number; checkedAt: number};
export type FishAccountSnapshot = {account: FishAccountInfo | null; accountError: string};
/** The parts of `Fish` this module uses. */
export type FishBalanceSource = {
  connected(): boolean;
  tools(): Promise<Tool[]>;
  call(name: string, args: Record<string, unknown>, options?: {timeoutMs?: number}): Promise<CallToolResult>;
};

/** An error whose message is already written for the owner. */
class AccountError extends Error {}

const normalize = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');
/** Field names tried in order, after normalization (lowercase, no separators). */
const PLAN_FIELDS = [
  'plan',
  'planname',
  'plantitle',
  'plantype',
  'subscriptionplan',
  'subscription',
  'tier',
  'package',
  'packagename',
];
const REMAINING_FIELDS = [
  'remainingcredits',
  'creditsremaining',
  'remainingpackagecredits',
  'packagecreditsremaining',
  'packagecredits',
  'creditbalance',
  'availablecredits',
  'remaining',
  'balance',
  'credits',
  'credit',
];
const TEXT_LIMIT_FIELDS = [
  'percalltextlimit',
  'percallttstextbudget',
  'percalltextbudget',
  'ttstextbudget',
  'textbudget',
  'percalltextlength',
  'maxtextlength',
  'maxtextbytes',
  'maxtextchars',
  'maxcharacters',
  'maxchars',
  'textlimit',
  'percalllimit',
];
type Entry = {path: string; leaf: string; value: unknown};
function entries(value: Record<string, unknown>, prefix = '', depth = 0, out: Entry[] = []) {
  for (const [key, child] of Object.entries(value)) {
    const leaf = normalize(key),
      path = prefix + leaf;
    out.push({path, leaf, value: child});
    if (depth < 2 && child && typeof child === 'object' && !Array.isArray(child))
      entries(child as Record<string, unknown>, path, depth + 1, out);
  }
  return out;
}
function find<T>(all: Entry[], names: string[], read: (value: unknown) => T | undefined): T | undefined {
  for (const match of [(e: Entry, n: string) => e.path === n, (e: Entry, n: string) => e.leaf === n])
    for (const name of names)
      for (const entry of all)
        if (match(entry, name)) {
          const value = read(entry.value);
          if (value !== undefined) return value;
        }
}
const number = (value: unknown) => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value.replace(/,/g, '')) : value;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
};
const text = (value: unknown): string | undefined => {
  if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 120);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>;
    return text(o.name) ?? text(o.title) ?? text(o.display_name) ?? text(o.type) ?? text(o.id);
  }
};

/**
 * "Key: value" lines from a prose reply ("Plan: Plus", "Remaining package credits: 12,345"), as an
 * object whose keys the field lists below can match. Fish documents no output schema, so its text
 * form is read as well as JSON.
 */
function proseFields(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const line of text.split(/\r?\n|;\s+|\.\s+(?=[A-Z])/)) {
    const m = /^\s*[-*•]?\s*([A-Za-z][A-Za-z0-9 _/()-]{1,60}?)\s*[:=]\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1].replace(/\(.*?\)/g, '').trim(),
      value = m[2].trim(),
      amount = /^[^\d]*([\d][\d,]*(?:\.\d+)?)/.exec(value);
    out[key] = amount && /credit|balance|remaining|budget|limit|bytes|char/i.test(key) ? amount[1] : value;
  }
  // "You have 12,345 package credits remaining" with no key.
  const loose = /([\d][\d,]*(?:\.\d+)?)\s+(?:package\s+)?credits?\s+(?:remaining|left|available)/i.exec(text);
  if (loose && out.remaining === undefined) out.remaining = loose[1];
  return out;
}

/** The `get_credit_balance` payload: `structuredContent`, else a JSON text block, else prose fields. */
function payload(result: CallToolResult): Record<string, unknown> {
  const structured = (result as {structuredContent?: unknown}).structuredContent;
  if (structured && typeof structured === 'object' && !Array.isArray(structured))
    return structured as Record<string, unknown>;
  const texts = (result.content ?? []).flatMap(item => (item.type === 'text' ? [item.text] : []));
  for (const text of texts)
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  const prose = proseFields(texts.join('\n'));
  if (Object.keys(prose).length) return prose;
  throw new AccountError('Fish returned a balance this service does not recognize.');
}

/** What a reply looked like, without anything personal, so an unrecognized format can be fixed. */
export function balanceShape(result: CallToolResult) {
  const structured = (result as {structuredContent?: unknown}).structuredContent;
  const shape = (v: unknown, depth = 0): unknown =>
    v && typeof v === 'object' && !Array.isArray(v) && depth < 3
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, c]) => [k, shape(c, depth + 1)]))
      : Array.isArray(v)
        ? 'array'
        : typeof v;
  return {
    structured: structured === undefined ? null : shape(structured),
    text: (result.content ?? [])
      .flatMap(item => (item.type === 'text' ? [item.text] : [`[${item.type}]`]))
      .join('\n')
      .replace(/[^\s@]+@[^\s@]+/g, '[email]')
      .slice(0, 600),
  };
}

/**
 * Maps a `get_credit_balance` result defensively. `remaining` is required; `plan` falls back to
 * an empty string, and `perCallTextLimit` is included only when Fish states one.
 */
export function parseCreditBalance(result: CallToolResult, checkedAt: number): FishAccountInfo {
  const body = payload(result),
    all = entries(body);
  // Fish's live reply (2026-11-19): {plan, package_balance, package_extra_balance, package_cycle_ends_at,
  // tts_max_text_bytes_per_call, …}. Remaining package credits are the cycle balance plus the extra pack.
  const cycle = number(body.package_balance);
  const remaining =
    cycle !== undefined ? cycle + (number(body.package_extra_balance) ?? 0) : find(all, REMAINING_FIELDS, number);
  if (remaining === undefined) throw new AccountError('Fish returned a balance this service does not recognize.');
  const plan = find(all, PLAN_FIELDS, text) ?? '',
    perCallTextLimit = find(all, ['ttsmaxtextbytespercall', ...TEXT_LIMIT_FIELDS], v => {
      const n = number(v);
      return n !== undefined && n > 0 ? Math.floor(n) : undefined;
    });
  return {plan, remaining, ...(perCallTextLimit === undefined ? {} : {perCallTextLimit}), checkedAt};
}

/** Arguments for the balance tool from its live input schema: none, unless Fish starts requiring some. */
function balanceArguments(tool: Tool): Record<string, unknown> {
  const required = (tool.inputSchema as {required?: unknown}).required;
  if (Array.isArray(required) && required.length)
    throw new AccountError('Fish now asks for details this service does not send when reading the balance.');
  return {};
}

function plainError(error: unknown, timeoutMs: number): string {
  if (error instanceof AccountError) return error.message;
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  if (/timed? ?out|timeout/i.test(message))
    return `Fish did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s. Try Refresh in a moment.`;
  if (/unauthori[sz]ed|401|invalid_grant|invalid_token/i.test(message))
    return 'Fish did not accept this connection. Reconnect Fish Audio.';
  return 'The Fish balance could not be read right now. Try Refresh in a moment.';
}

export class FishAccount {
  private account: FishAccountInfo | null = null;
  private error = '';
  private attempted?: number;
  private flight?: Promise<void>;
  /** Bumped by `forget()` so a read that started before a disconnect cannot repopulate the cache. */
  private generation = 0;
  constructor(
    private readonly fish: FishBalanceSource,
    private readonly options: {ttlMs?: number; timeoutMs?: number; now?: () => number} = {},
  ) {}
  private now() {
    return (this.options.now ?? Date.now)();
  }
  private get timeoutMs() {
    return this.options.timeoutMs ?? FISH_ACCOUNT_TIMEOUT_MS;
  }
  /** The cached account and last error; never contacts Fish. */
  snapshot(): FishAccountSnapshot {
    if (!this.fish.connected()) return {account: null, accountError: ''};
    return {account: this.account, accountError: this.error};
  }
  /** Drops the cached account, e.g. after Fish is disconnected. */
  forget() {
    this.account = null;
    this.error = '';
    this.attempted = undefined;
    this.flight = undefined;
    this.generation++;
  }
  /**
   * The account, read from Fish when the cache is older than the TTL or `refresh` is set. Waits at
   * most the read timeout; on failure or timeout the last good value is kept and `accountError` set.
   */
  async read({refresh = false}: {refresh?: boolean} = {}): Promise<FishAccountSnapshot> {
    if (!this.fish.connected()) {
      this.forget();
      return this.snapshot();
    }
    const fresh =
      this.attempted !== undefined && this.now() - this.attempted < (this.options.ttlMs ?? FISH_ACCOUNT_TTL_MS);
    if (fresh && !refresh && !this.flight) return this.snapshot();
    if (!this.flight) this.flight = this.load();
    const flight = this.flight;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>(done => {
      timer = setTimeout(() => done('late'), this.timeoutMs);
    });
    try {
      if ((await Promise.race([flight, late])) === 'late' && this.flight === flight)
        this.error = plainError(new Error('timeout'), this.timeoutMs);
    } finally {
      clearTimeout(timer);
    }
    return this.snapshot();
  }
  private load(): Promise<void> {
    const generation = this.generation,
      current = () => generation === this.generation;
    return (async () => {
      const started = this.now();
      try {
        const tool = (await this.fish.tools()).find(t => t.name === FISH_BALANCE_TOOL);
        if (!tool) throw new AccountError('This Fish connection does not offer a credit balance.');
        const result = await this.fish.call(FISH_BALANCE_TOOL, balanceArguments(tool), {timeoutMs: this.timeoutMs});
        if (result.isError)
          throw new AccountError('Fish could not report the credit balance right now. Try Refresh in a moment.');
        let account: FishAccountInfo;
        try {
          account = parseCreditBalance(result, this.now());
        } catch (error) {
          if (error instanceof AccountError)
            log.warn('Fish balance reply not recognized', {shape: balanceShape(result)});
          throw error;
        }
        if (current()) {
          this.account = account;
          this.error = '';
        }
      } catch (error) {
        if (!(error instanceof AccountError)) log.warn('Fish balance read failed', {err: error});
        if (current()) this.error = plainError(error, this.timeoutMs);
      } finally {
        if (current()) {
          this.attempted = started;
          this.flight = undefined;
        }
      }
    })();
  }
}
