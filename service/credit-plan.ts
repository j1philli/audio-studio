/**
 * Round 4 credits (docs/podbot-feedback-2026-11-19/round4/r4c-credits.md): what an episode is expected
 * to cost, Fish's free whole-episode quote, partial generation and explicit credit holds.
 *
 * - `reserved` (cap-safe, unchanged rule): each Fish line's offline estimate (UTF-8 bytes ×1, ×2 for a
 *   known foreign PVC, +16), except that a fresh cached dry-run quote of the exact arguments replaces it.
 * - `estimate` (expected charge): the cached quote, else bytes × the credits-per-byte Fish actually
 *   charged recently (settled jobs; 1.0 until there are enough), ×2 for a known foreign PVC. Generated
 *   lines count at their settled charge (else quote, else expected). Never used for reservation.
 * - Quotes are cached by the SHA-256 of the exact speech arguments for `QUOTE_TTL_MS`.
 */
import {createHash} from 'node:crypto';
import type {Database} from 'bun:sqlite';
import {z} from 'zod';
import {stableJSON} from '../studio/stable-json';
import {
  fishCreditEstimate,
  fishSendIssue,
  sentFishText,
  speechArguments,
  type CastMember,
  type RenderWrapper,
} from '../studio/script';
import {fishPicks, type FishSend, type PronunciationRule} from '../studio/pronunciation-binding';
import {
  fishBilledBytes,
  fishBilledFields,
  fishVoiceOf,
  parseFishQuote,
  quoteShowsPvc,
  supportsDryRun,
} from './fish-credits';
import {Conflict, Invalid} from './errors';
import {log} from './log';
import type {Production} from './production';
import type {Store} from './store';
import type {FishPath} from './fish-api';

/** A cached dry-run quote is reused for a day; Fish prices rarely change, and the worker re-quotes anyway. */
export const QUOTE_TTL_MS = 24 * 60 * 60 * 1000;
/** Settled bytes needed before the observed credits-per-byte replaces the default 1.0. */
const CALIBRATION_MIN_BYTES = 2000;
/** Dry runs in flight at once for one quote_episode call. */
const QUOTE_CONCURRENCY = 4;

const utf8 = (text: string) => Buffer.byteLength(text, 'utf8');
const quoteKey = (args: Record<string, unknown>) => createHash('sha256').update(stableJSON(args)).digest('hex');

/** A fresh cached Fish quote for exactly these speech arguments (no `dry_run`), else undefined. */
export function cachedQuote(db: Database, args: Record<string, unknown>, now = Date.now()): number | undefined {
  const row = db.query('SELECT quote,created FROM fish_quotes WHERE key=?').get(quoteKey(args)) as {
    quote: number;
    created: number;
  } | null;
  return row && now - row.created < QUOTE_TTL_MS ? row.quote : undefined;
}
export function saveQuote(db: Database, args: Record<string, unknown>, quote: number, now = Date.now()) {
  db.query('INSERT OR REPLACE INTO fish_quotes VALUES (?,?,?)').run(quoteKey(args), quote, now);
}

/**
 * Credits Fish charged per UTF-8 text byte over the newest 300 settled, non-reused Fish jobs of voices
 * not known as foreign PVCs. `default` (1.0, Fish's published rate) until 2,000 bytes are settled.
 */
export function creditsPerByte(store: Pick<Store, 'db' | 'fishPvcVoices'>) {
  // DEV-42: API jobs settle at their billed bytes by construction, so they never calibrate MCP estimates.
  const rows = store.db
    .query(
      "SELECT length(CAST(json_extract(args,'$.text') AS BLOB)) AS bytes,charged,COALESCE(json_extract(args,'$.voice_id'),json_extract(args,'$.reference_id'),json_extract(args,'$.voice'),'') AS voice FROM jobs WHERE status='succeeded' AND charged>0 AND json_extract(args,'$.fish_path') IS NULL AND NOT EXISTS (SELECT 1 FROM provider_jobs p WHERE p.job=jobs.id) ORDER BY created DESC LIMIT 300",
    )
    .all() as {bytes: number | null; charged: number; voice: string}[];
  const pvc = store.fishPvcVoices();
  let bytes = 0,
    charged = 0,
    jobs = 0;
  for (const row of rows)
    if (row.bytes && !pvc.has(row.voice)) {
      bytes += row.bytes;
      charged += row.charged;
      jobs++;
    }
  if (bytes < CALIBRATION_MIN_BYTES) return {creditsPerByte: 1, source: 'default' as const, settledJobs: jobs};
  const ratio = Math.min(2, Math.max(0.5, charged / bytes));
  return {creditsPerByte: Math.round(ratio * 10000) / 10000, source: 'history' as const, settledJobs: jobs};
}

/**
 * DEV-42: the estimate basis for a show's path. Fish's HTTP API bills exactly the UTF-8 bytes of the text, so
 * API estimates are bytes × 1 (×2 for a known foreign PVC, kept conservative); MCP keeps its calibration.
 */
export function pathBasis(store: Pick<Store, 'db' | 'fishPvcVoices'>, path: FishPath) {
  return path === 'api' ? {creditsPerByte: 1, source: 'api_bytes' as const, settledJobs: 0} : creditsPerByte(store);
}

/** Inclusive 1-based line numbers, as get_episode numbers its lines. */
export const lineRange = z
  .object({
    from: z.number().int().min(1).describe('First line number (1-based, inclusive).'),
    to: z.number().int().min(1).describe('Last line number (inclusive).'),
  })
  .strict();
export type LineRange = z.infer<typeof lineRange>;
function assertRange(range?: LineRange) {
  if (range && range.from > range.to)
    throw new Invalid('lines.from must not be after lines.to.', {code: 'invalid', details: {lines: range}});
}

/** The parts of an episode view the credit plan reads. */
type CreditEpisode = {
  id: string;
  remaining: number | null;
  show: {id: string; cast: CastMember[]; renderWrapper?: RenderWrapper};
  pronunciations?: PronunciationRule[];
  fishSend?: FishSend;
  lines: {id: string; speaker: string; text: string; provider: string; sentText: string; reusedFrom: string | null}[];
};

/** The arguments a Fish line will be sent with under `schema`, or null (another provider, no schema, invalid). */
function lineArgs(episode: CreditEpisode, line: {speaker: string; text: string}, schema: unknown) {
  const member = episode.show.cast.find(c => c.name === line.speaker);
  if (!member || (member.provider ?? 'fish') !== 'fish' || !schema) return null;
  try {
    return speechArguments(
      line.text,
      member,
      schema as Record<string, any>,
      episode.pronunciations || [],
      episode.show.renderWrapper ?? null,
      episode.fishSend,
    );
  } catch {
    return null;
  }
}

/**
 * Credit fields get_episode adds (computed without any network call; the Fish schema is the last
 * discovered one). `reservedAdjustment` replaces not-yet-queued lines' offline estimates with fresh
 * cached quotes; `estimate` is the whole episode's expected charge.
 */
export function episodeCredits(
  production: Pick<Production, 'store' | 'fishSpeech' | 'fishProviderOf'>,
  episode: CreditEpisode,
  reusable: Map<string, string>,
) {
  const store = production.store,
    schema = production.fishSpeech(episode.show.id)?.schema,
    pvc = store.fishPvcVoices(),
    basis = pathBasis(store, production.fishProviderOf(episode.show.id)),
    jobs = new Map(
      (
        store.db
          .query(
            'SELECT l.line,j.status,j.reserved,j.quoted,j.charged,j.error,(SELECT reason FROM job_holds h WHERE h.job=l.job) AS hold FROM episode_lines l LEFT JOIN jobs j ON j.id=l.job WHERE l.episode=?',
          )
          .all(episode.id) as {
          line: string;
          status: string | null;
          reserved: number | null;
          quoted: number | null;
          charged: number | null;
          error: string | null;
          hold: string | null;
        }[]
      ).map(j => [j.line, j]),
    );
  let estimate = 0,
    adjustment = 0,
    quotedLines = 0;
  const open: {id: string; reserved: number; estimate: number}[] = [],
    held: {id: string; needed: number}[] = [],
    holdReasons = new Map<string, 'credits' | 'line_review'>();
  for (const line of episode.lines) {
    if (line.provider !== 'fish') continue;
    const voice = episode.show.cast.find(c => c.name === line.speaker)?.voiceId ?? '',
      multiplier = pvc.has(voice) ? 2 : 1,
      bytes = utf8(line.sentText),
      expected = Math.ceil(bytes * multiplier * basis.creditsPerByte),
      job = jobs.get(line.id);
    if (job) {
      if (line.reusedFrom) continue;
      estimate += job.charged ?? job.quoted ?? expected;
      if (job.status === 'held') {
        const credits = job.hold === 'credits' || (job.error ?? '').startsWith('Fish quoted'),
          reserved = job.reserved ?? 0;
        holdReasons.set(line.id, credits ? 'credits' : 'line_review');
        if (credits) held.push({id: line.id, needed: Math.max(0, (job.quoted ?? reserved) - reserved)});
      }
      continue;
    }
    if (reusable.has(line.id)) {
      open.push({id: line.id, reserved: 0, estimate: 0});
      continue;
    }
    const args = lineArgs(episode, line, schema),
      quote = args ? cachedQuote(store.db, args) : undefined,
      offline = fishCreditEstimate(bytes, multiplier === 2);
    if (quote !== undefined) {
      quotedLines++;
      adjustment += quote - offline;
    }
    estimate += quote ?? expected;
    open.push({id: line.id, reserved: quote ?? offline, estimate: quote ?? expected});
  }
  const started = jobs.size > 0,
    available = episode.remaining;
  // Lines of other providers have no Fish cost but still count as not generated.
  const ungeneratedIds = episode.lines.filter(l => !jobs.has(l.id)).map(l => l.id);
  return {
    reservedAdjustment: adjustment,
    estimate,
    estimateBasis: {...basis, quotedLines},
    ungenerated:
      started && ungeneratedIds.length
        ? {
            lines: ungeneratedIds,
            reserved: open.reduce((s, l) => s + l.reserved, 0),
            estimate: open.reduce((s, l) => s + l.estimate, 0),
          }
        : null,
    heldForCredits: held.length
      ? (() => {
          const needed = held.reduce((s, h) => s + h.needed, 0);
          return {
            lines: held.map(h => h.id),
            needed,
            available,
            message:
              available === null || needed <= available
                ? `${held.length} ${held.length === 1 ? 'line is' : 'lines are'} held unsubmitted for credits, and the limit now covers ${needed === 1 ? 'the 1 extra credit' : `the ${needed.toLocaleString('en-US')} extra credits`}: call resume_episode.`
                : `${held.length} ${held.length === 1 ? 'line is' : 'lines are'} held unsubmitted: Fish quoted ${needed.toLocaleString('en-US')} more credits than reserved, and ${available.toLocaleString('en-US')} remain. The owner must raise the limit, then call resume_episode.`,
          };
        })()
      : null,
    holdReasons,
  };
}

/** One candidate line for generation with what it would reserve. */
export type Candidate<T> = T & {line: {id: string}; cost: number};

/**
 * The lines a generate_episode call queues: `lines` narrows to a range; `maxCredits` takes lines in
 * order while their reservations fit min(maxCredits, available), stopping at the first that does not.
 * Without maxCredits the whole selection must fit, else `insufficient_credits`.
 */
export function selectLines<T>(
  candidates: Candidate<T>[],
  options: {lines?: LineRange; maxCredits?: number},
  available: number | null,
  refusal: (needed: number, available: number, count: number) => Error,
): Candidate<T>[] {
  assertRange(options.lines);
  const pool = options.lines
    ? candidates.filter(c => Number(c.line.id) >= options.lines!.from && Number(c.line.id) <= options.lines!.to)
    : candidates;
  if (!pool.length)
    throw new Invalid(
      'No ungenerated lines are in that range. Read get_episode (ungenerated lists them) and choose another range.',
      {code: 'no_lines', details: {lines: options.lines ?? null}},
    );
  if (options.maxCredits !== undefined) {
    const budget = Math.min(options.maxCredits, available ?? Infinity),
      taken: Candidate<T>[] = [];
    let sum = 0;
    for (const c of pool) {
      if (sum + c.cost > budget) break;
      sum += c.cost;
      taken.push(c);
    }
    if (!taken.length) throw refusal(pool[0].cost, budget, 1);
    return taken;
  }
  const needed = pool.reduce((s, c) => s + c.cost, 0);
  if (available !== null && needed > available) throw refusal(needed, available, pool.length);
  return pool;
}

/** The 409 `insufficient_credits` refusal, with needed vs available. */
export function insufficientCredits(
  needed: number,
  available: number,
  context: {lines: number; creditLimit: number | null; showCreditLimit: number | null; partial: boolean},
) {
  const n = (v: number) => v.toLocaleString('en-US');
  const limits = [
    context.creditLimit === null ? '' : `your ${n(context.creditLimit)}-credit limit`,
    context.showCreditLimit === null ? '' : `this show's ${n(context.showCreditLimit)}-credit limit`,
    context.partial ? 'the maxCredits you passed' : '',
  ]
    .filter(Boolean)
    .join(' and ');
  return new Conflict(
    `This needs ${n(needed)} Fish credits for ${context.lines} ${context.lines === 1 ? 'line' : 'lines'}, but only ${n(available)} remain under ${limits}. Nothing was queued. Raise the limit in Settings › Providers & limits, shorten the script, or generate part of it: pass lines {from, to} or maxCredits (quote_episode shows Fish's exact total and how far the credits reach).`,
    {
      code: 'insufficient_credits',
      details: {
        needed,
        available,
        shortBy: Math.max(0, needed - available),
        creditLimit: context.creditLimit,
        showCreditLimit: context.showCreditLimit,
      },
    },
  );
}

/** Runs `task` over `items` with at most `limit` in flight, keeping order. */
async function pool<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({length: Math.min(limit, items.length)}, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await task(items[i]);
      }
    }),
  );
  return results;
}

/** Line states request_line_retake accepts (an in-flight line must finish first). */
const RETAKEABLE = new Set(['succeeded', 'failed', 'needs_review']);
export const RETAKE_QUOTE_NOTE =
  'Already-generated lines (includeGenerated) are priced as request_line_retake would send their current text now (show wrapper, current picks and dictionary; no direction), on the show’s current Fish path: estimates from the billed UTF-8 bytes of that request (the text, tags included, plus any field the schema bills; 1 credit per byte, ×2 for a known foreign professional clone; on MCP the expected charge also applies the observed credits per byte). No Fish call or dry run is made for them. A retake reserves `reserved` (billed bytes, ×2 for a known foreign clone, +16) when it is queued (on MCP the worker then reserves Fish’s free dry-run quote instead, just before sending) and settles at its actual charge; generate_episode never regenerates these lines.';

/**
 * quote_episode: Fish's free dry-run quote for every Fish line not generated yet (or `lines`), reusing
 * cached quotes for identical arguments. Lines that will reuse an identical take cost 0 and are not
 * quoted. A line whose quote fails falls back to its offline estimate (source `estimate`, error).
 * DEV-42 follow-up: `includeGenerated` also prices already-generated lines as a retake of each would cost
 * now (labelled byte estimates, `retake: true`, never a Fish call). Off by default: those lines are skipped.
 * Nothing is reserved, queued or generated.
 */
export async function quoteEpisode(
  production: Production,
  id: string,
  options: {lines?: LineRange; reuseTakes?: boolean; refresh?: boolean; includeGenerated?: boolean} = {},
) {
  assertRange(options.lines);
  // Round 6: quote with the show's live picks (and refresh the episode's copy to them).
  production.livePronunciations(id);
  const episode = {...production.episode(id), fishSend: production.fishSendOf(id)},
    store = production.store,
    reuseTakes = options.reuseTakes !== false;
  let schema: unknown,
    quoteError = '';
  const inRange = (l: {id: string}) =>
    !options.lines || (Number(l.id) >= options.lines.from && Number(l.id) <= options.lines.to);
  const open = episode.lines.filter(l => !l.jobId && inRange(l));
  // Already-generated lines a retake could replace now (opt-in; in-flight lines must finish first).
  const generated = options.includeGenerated
    ? episode.lines.filter(l => l.jobId && inRange(l) && RETAKEABLE.has(l.status))
    : [];
  // Fish lines in flight or held: a retake must wait for them, so they are counted, not priced.
  const notReady = options.includeGenerated
    ? episode.lines.filter(l => l.provider === 'fish' && l.jobId && inRange(l) && !RETAKEABLE.has(l.status)).length
    : 0;
  // DEV-42: the show's path. Fish's HTTP API has no free quote, so API lines are priced by their bytes
  // (labelled estimates) and no Fish call is made; an API show without a key is refused like generation.
  const path = production.fishProviderOf(episode.show.id);
  if (generated.some(l => l.provider === 'fish')) {
    // A retake on this path would be refused without a key, and is checked against the last known schema
    // (no network call: retake quotes never contact Fish).
    production.assertFishPathReady(path);
    if (!open.some(l => l.provider === 'fish')) {
      schema = production.fishSpeech(episode.show.id)?.schema;
      if (path === 'api')
        quoteError =
          'Fish’s HTTP API has no free quote: these are estimates from the bytes sent (1 credit = 1 UTF-8 byte of the text, tags included; Fish bills the API in USD per million UTF-8 bytes). No Fish call was made.';
    }
  }
  if (open.some(l => l.provider === 'fish') && path === 'api') {
    production.assertFishPathReady(path);
    schema = production.fishSpeech(episode.show.id)?.schema;
    quoteError =
      'Fish’s HTTP API has no free quote: these are estimates from the bytes sent (1 credit = 1 UTF-8 byte of the text, tags included; Fish bills the API in USD per million UTF-8 bytes). No Fish call was made.';
  } else if (open.some(l => l.provider === 'fish'))
    try {
      schema = (await production.fish.tools()).find(t => t.name === 'text_to_speech')?.inputSchema;
      if (!schema) quoteError = 'Fish text_to_speech is unavailable. Connect Fish and refresh its schema.';
      else if (!supportsDryRun(schema))
        quoteError = 'This Fish connection offers no free dry-run quotes; offline estimates are shown.';
    } catch (error) {
      quoteError = `Fish could not be reached for quotes (${(error as Error).message}); offline estimates are shown.`;
    }
  // DEV-41: a dictionary or latency Fish's live schema doesn't take refuses the quote (no dry run is sent), as
  // it would refuse generation: estimates without the dictionary would price lines that can't be sent.
  const sendIssue = schema ? fishSendIssue(schema as Record<string, any>, episode.fishSend) : null;
  if (sendIssue) throw new Invalid(sendIssue.message, {code: sendIssue.code});
  const pvc = store.fishPvcVoices(),
    basis = pathBasis(store, path),
    canQuote = path === 'mcp' && !!schema && supportsDryRun(schema);
  type Row = {
    id: string;
    speaker: string;
    provider: string;
    bytes: number;
    credits: number;
    source: 'dry_run' | 'cached' | 'estimate' | 'reused' | 'not_fish';
    estimate: number;
    reserved: number;
    reusedFrom?: string;
    error?: string;
    /** includeGenerated: an already-generated line, priced as a retake (never a Fish call). */
    retake?: true;
    /** A retake of this line needs the owner's confirmUncertain (an earlier take awaits review). */
    needsOwnerConfirmation?: true;
  };
  const rows = await pool(open, QUOTE_CONCURRENCY, async (line): Promise<Row> => {
    const base = {id: line.id, speaker: line.speaker, provider: line.provider};
    if (line.provider !== 'fish') return {...base, bytes: 0, credits: 0, source: 'not_fish', estimate: 0, reserved: 0};
    const voice = episode.show.cast.find(c => c.name === line.speaker)?.voiceId ?? '',
      bytes = utf8(line.sentText),
      isPvc = pvc.has(voice),
      offline = fishCreditEstimate(bytes, isPvc),
      expected = Math.ceil(bytes * (isPvc ? 2 : 1) * basis.creditsPerByte),
      args = lineArgs(episode, line, schema);
    const reuse = args && reuseTakes ? store.reusableFish(args, episode.show.id) : null;
    if (reuse)
      return {...base, bytes, credits: 0, source: 'reused', estimate: 0, reserved: 0, reusedFrom: reuse.reusedFrom};
    const fallback = (error?: string): Row => ({
      ...base,
      bytes,
      credits: expected,
      source: 'estimate',
      estimate: expected,
      reserved: offline,
      ...(error ? {error} : {}),
    });
    if (!args || !canQuote) return fallback();
    const cached = options.refresh ? undefined : cachedQuote(store.db, args);
    if (cached !== undefined)
      return {...base, bytes, credits: cached, source: 'cached', estimate: cached, reserved: cached};
    let quote: number | undefined,
      error = '';
    try {
      const result = await production.fish.call('text_to_speech', {...args, dry_run: true}, {timeoutMs: 30000});
      quote = parseFishQuote(result);
      if (quote === undefined) error = 'Fish returned no recognizable quote.';
    } catch (e) {
      error = `The dry-run quote failed: ${(e as Error).message}`;
      log.warn('Fish dry-run quote failed during quote_episode.', {episode: id, line: line.id, err: e});
    }
    if (quote === undefined) return fallback(error);
    saveQuote(store.db, args, quote);
    store.rememberFishVoice(fishVoiceOf(args), quoteShowsPvc(quote, fishBilledBytes(args)));
    return {...base, bytes, credits: quote, source: 'dry_run', estimate: quote, reserved: quote};
  });
  // Retake estimates: the billed bytes of what a retake of the line's current text would send now, reserved
  // as request_line_retake's enqueue would (billed fields of the schema, PVC basis read after any dry runs above).
  const picks = fishPicks(episode.pronunciations || [], episode.fishSend),
    pvcNow = store.fishPvcVoices(),
    billedFields = fishBilledFields(schema),
    uncertain = new Set(
      (
        store.db
          .query(
            "SELECT DISTINCT t.line FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=? AND j.status='needs_review'",
          )
          .all(episode.id) as {line: string}[]
      ).map(r => r.line),
    );
  const retakeRows = generated.map((line): Row => {
    const base = {
      id: line.id,
      speaker: line.speaker,
      provider: line.provider,
      retake: true as const,
      ...(uncertain.has(line.id) ? {needsOwnerConfirmation: true as const} : {}),
    };
    if (line.provider !== 'fish') return {...base, bytes: 0, credits: 0, source: 'not_fish', estimate: 0, reserved: 0};
    const voice = episode.show.cast.find(c => c.name === line.speaker)?.voiceId ?? '',
      args = lineArgs(episode, line, schema),
      bytes = args
        ? fishBilledBytes(args, billedFields)
        : utf8(sentFishText(line.text, episode.show.renderWrapper, picks)),
      isPvc = pvcNow.has(voice),
      expected = Math.ceil(bytes * (isPvc ? 2 : 1) * basis.creditsPerByte);
    return {
      ...base,
      bytes,
      credits: expected,
      source: 'estimate',
      estimate: expected,
      reserved: fishCreditEstimate(bytes, isPvc),
    };
  });
  const byLine = (a: Row, b: Row) => Number(a.id) - Number(b.id);
  const allRows = [...rows, ...retakeRows].sort(byLine);
  const remaining = store.fishRemaining(episode.show.id),
    total = allRows.reduce((s, r) => s + r.credits, 0),
    reserved = allRows.reduce((s, r) => s + r.reserved, 0),
    reused = rows.filter(r => r.source === 'reused');
  // How far the remaining credits reach, in order (what generate_episode {maxCredits} would queue: retake rows
  // are not part of it).
  let sum = 0,
    fitsThrough: string | null = null;
  for (const r of rows) {
    if (remaining !== null && sum + r.reserved > remaining) break;
    sum += r.reserved;
    fitsThrough = r.id;
  }
  const savedCredits = reused.reduce((s, r) => {
    const member = episode.show.cast.find(c => c.name === r.speaker);
    return s + Math.ceil(r.bytes * (member && pvc.has(member.voiceId) ? 2 : 1) * basis.creditsPerByte);
  }, 0);
  return {
    episodeId: episode.id,
    revision: episode.revision,
    status: episode.status,
    quoted: allRows.every(r => r.source !== 'estimate'),
    ...(quoteError ? {quoteError} : {}),
    /** DEV-42: the path these lines would go out on, and what a credit means there. */
    fishProvider: path,
    unit:
      path === 'api'
        ? 'credits = UTF-8 bytes of the text sent (tags included); Fish bills its HTTP API in USD per million UTF-8 bytes. Estimates only: the API has no free quote.'
        : 'Fish credits (1 per UTF-8 byte of the text sent, tags included).',
    total,
    reserved,
    lines: allRows,
    /** Lines priced by a Fish dry-run quote (fresh or cached), as before. */
    quotedLines: allRows.filter(r => r.source === 'dry_run' || r.source === 'cached').length,
    /** Fish lines priced in total: dry-run quotes and labelled estimates (not reused lines or other providers). */
    pricedLines: allRows.filter(r => r.source === 'dry_run' || r.source === 'cached' || r.source === 'estimate').length,
    alreadyGenerated: episode.lines.filter(l => l.jobId).length,
    includeGenerated: !!options.includeGenerated,
    ...(options.includeGenerated
      ? {
          retakes: {
            lines: retakeRows.filter(r => r.provider === 'fish').length,
            credits: retakeRows.reduce((s, r) => s + r.credits, 0),
            reserved: retakeRows.reduce((s, r) => s + r.reserved, 0),
            notReady,
            note: RETAKE_QUOTE_NOTE,
          },
        }
      : {}),
    reuse: {lines: reused.length, savedCredits},
    creditLimit: episode.creditLimit,
    showCreditLimit: episode.showCreditLimit,
    available: remaining,
    fits: remaining === null || reserved <= remaining,
    shortBy: remaining === null ? 0 : Math.max(0, reserved - remaining),
    fitsThrough,
    estimateBasis: basis,
  };
}

/**
 * Round 4: a partly generated episode (status `partial`, or lines held for credits) is refused by
 * renders and generated-audio contexts with `episode_incomplete`, naming the lines without audio,
 * rather than rendered with silence in their place. Null when the episode is not partly generated.
 */
export function incompleteEpisode(ep: {
  status: string;
  heldForCredits: {lines: string[]} | null;
  lines: {id: string; status: string}[];
}): Conflict | null {
  if (ep.status === 'ready_for_review' || (ep.status !== 'partial' && !ep.heldForCredits)) return null;
  const missing = ep.lines.filter(l => l.status !== 'succeeded').map(l => l.id),
    shown =
      missing.length > 12 ? `${missing.slice(0, 12).join(', ')} and ${missing.length - 12} more` : missing.join(', ');
  return new Conflict(
    `This episode is only partly generated: ${missing.length === 1 ? 'line' : 'lines'} ${shown} ${missing.length === 1 ? 'has' : 'have'} no audio yet${ep.heldForCredits ? ` (${ep.heldForCredits.lines.length} held for credits)` : ''}. A partial episode is never rendered with silence in their place. Generate the rest (quote_episode, then generate_episode; resume_episode for held lines), then try again.`,
    {code: 'episode_incomplete', details: {missingLines: missing, heldForCredits: ep.heldForCredits?.lines ?? []}},
  );
}
