import {stableJSON} from '../studio/stable-json';
import {LiveBus} from './live';
import {Database} from 'bun:sqlite';
import {mkdirSync, chmodSync, copyFileSync, existsSync, linkSync} from 'node:fs';
import {resolve} from 'node:path';
import {FISH_CREDIT_CAP, FISH_CREDIT_LIMIT_MAX, FISH_UNLIMITED_DB} from './limits';
import {migrate} from './migrations';
import {fishCallEstimate, fishVoiceOf} from './fish-credits';
/**
 * Fish job statuses whose unreconciled reservation is still held: in flight, or uncertain
 * (`needs_review`, a lost reply that is never resubmitted automatically).
 */
const FISH_HELD = "'queued','submitting','waiting','downloading','held','needs_review'";
/** What a job counts against the Fish limits: its reconciled charge, else its whole reservation. */
const COUNTED = 'COALESCE(charged,reserved)';
/** Settings key: voices whose Fish dry-run quotes showed a foreign-PVC surcharge. */
export const FISH_PVC_VOICES = 'fish.pvc-voices';
const limitError = (limit: number, show: boolean) =>
  show
    ? `This would exceed this show's Fish credit limit of ${limit.toLocaleString('en-US')} credits. The owner can raise it, or shorten the script.`
    : `This would exceed your Fish credit limit of ${limit.toLocaleString('en-US')} credits. Raise the limit in Settings › Providers & limits, or shorten the script.`;
/** Who changed a Fish limit: `actor` is `owner` or `device:<id>`; `label` is shown ("Owner" or the device name). */
export type LimitActor = {actor: string; label: string};
const OWNER: LimitActor = {actor: 'owner', label: 'Owner'};
export type EnqueueOptions = {
  /**
   * A fresh Fish dry-run quote for exactly these arguments (round 4 quote cache): reserved and recorded
   * as `quoted` instead of the offline estimate. The worker still quotes again before submitting.
   */
  quote?: number;
  /** Argument fields Fish bills on (`fishBilledFields` of the live schema); default `text` only. */
  billedFields?: readonly string[];
  /** The show this job spends for; its per-show Fish limit applies too. */
  show?: string;
  /**
   * R3a take reuse: when a succeeded Fish job of the same show has identical arguments, its audio is
   * reused (a new succeeded job charged 0 credits that records `reusedFrom`) instead of calling Fish.
   */
  reuse?: boolean;
};
export class Store {
  db: Database;
  /** The live change feed (live.ts): every module that writes what an app shows publishes its topic here. */
  readonly live = new LiveBus();
  constructor(public dir = resolve(process.env.DATA_DIR || '.runtime')) {
    mkdirSync(dir, {recursive: true, mode: 0o700});
    chmodSync(dir, 0o700);
    this.db = new Database(resolve(dir, 'studio.sqlite'), {create: true});
    chmodSync(resolve(dir, 'studio.sqlite'), 0o600);
    // Connection behaviour belongs to the connection, not to whichever module is constructed first.
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
    migrate(this.db);
  }
  get<T>(key: string): T | undefined {
    const row = this.db.query('SELECT value FROM settings WHERE key=?').get(key) as {value: string} | null;
    return row ? JSON.parse(row.value) : undefined;
  }
  set(key: string, value: unknown) {
    this.db.query('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, JSON.stringify(value));
  }
  remove(key: string) {
    this.db.query('DELETE FROM settings WHERE key=?').run(key);
  }
  /**
   * Fish credits counted against the limit: each job's reconciled charge, else its reservation.
   * Jobs never reconciled (all rows from before reconciliation existed) keep counting in full.
   */
  used(): number {
    return (this.db.query(`SELECT COALESCE(SUM(${COUNTED}),0) AS n FROM jobs`).get() as {n: number}).n;
  }
  /** The owner's Fish credit limit; installs that never set one keep the former 10,000 default. */
  fishLimit(): number | null {
    const row = this.db.query("SELECT cap FROM provider_limits WHERE provider='fish'").get() as {cap: number} | null;
    return row?.cap === FISH_UNLIMITED_DB ? null : (row?.cap ?? FISH_CREDIT_CAP);
  }
  /**
   * Owner settings only (`ProviderConfig.update`); in-flight jobs keep their reservations. A change
   * of value is recorded with who made it (`by`, default the owner) for `limitChangedAt`/`By`.
   */
  setFishLimit(cap: number | 'unlimited', by: LimitActor = OWNER) {
    if (cap !== 'unlimited' && (!Number.isSafeInteger(cap) || cap < 0 || cap > FISH_CREDIT_LIMIT_MAX))
      throw new Error('Invalid Fish credit limit.');
    const previous = this.db.query("SELECT cap FROM provider_limits WHERE provider='fish'").get() as {
      cap: number;
    } | null;
    const stored = cap === 'unlimited' ? FISH_UNLIMITED_DB : cap;
    this.db.query("INSERT OR REPLACE INTO provider_limits VALUES ('fish',?)").run(stored);
    if (previous?.cap !== stored) this.recordLimitChange('owner', cap === 'unlimited' ? null : cap, by);
    return stored;
  }
  private recordLimitChange(scope: string, cap: number | null, by: LimitActor) {
    this.db
      .query('INSERT INTO fish_limit_changes(scope,cap,actor,label,created) VALUES (?,?,?,?,?)')
      .run(scope, cap, by.actor, by.label, Date.now());
  }
  /**
   * When the owner's Fish limit (no `show`) or a show's own limit last changed value, and who changed
   * it: a device name when the owner's device is known, else "Owner". Limits changed before v10 fall
   * back to the provider-settings log (who is then "Owner"); null when never changed.
   */
  fishLimitChange(show?: string): {at: number; by: string} | null {
    const row = this.db
      .query('SELECT label,created FROM fish_limit_changes WHERE scope=? ORDER BY sequence DESC LIMIT 1')
      .get(show ?? 'owner') as {label: string; created: number} | null;
    if (row) return {at: row.created, by: row.label};
    if (show) return null;
    const events = this.db
      .query("SELECT cap,created FROM provider_configuration_events WHERE provider='fish' ORDER BY sequence")
      .all() as {cap: number; created: number}[];
    let previous = FISH_CREDIT_CAP,
      changed: number | null = null;
    for (const e of events) {
      if (e.cap !== previous) changed = e.created;
      previous = e.cap;
    }
    return changed === null ? null : {at: changed, by: OWNER.label};
  }
  /** The owner's optional Fish credit limit for one show (null = only the global limit applies). */
  showFishLimit(show: string): number | null {
    const row = this.db.query('SELECT cap FROM show_fish_limits WHERE show=?').get(show) as {cap: number} | null;
    return row?.cap ?? null;
  }
  /** Owner only. `null` removes the show's limit. Like the global limit, it never touches reserved work. */
  setShowFishLimit(show: string, cap: number | null, by: LimitActor = OWNER) {
    const previous = this.showFishLimit(show);
    if (cap === null) {
      this.db.query('DELETE FROM show_fish_limits WHERE show=?').run(show);
      if (previous !== null) this.recordLimitChange(show, null, by);
      return;
    }
    if (!Number.isSafeInteger(cap) || cap < 0 || cap > FISH_CREDIT_LIMIT_MAX)
      throw new Error(`A show's Fish credit limit must be 0–${FISH_CREDIT_LIMIT_MAX.toLocaleString('en-US')} credits.`);
    this.db.query('INSERT OR REPLACE INTO show_fish_limits VALUES (?,?)').run(show, cap);
    if (previous !== cap) this.recordLimitChange(show, cap, by);
  }
  /** Fish credits counted against one show: every take of its episodes (generation and retakes). */
  showFishUsage(show: string): {used: number; reserved: number; charged: number} {
    const row = this.db
      .query(
        `SELECT COALESCE(SUM(CASE WHEN j.charged IS NULL AND j.status IN (${FISH_HELD}) THEN j.reserved ELSE 0 END),0) AS reserved,COALESCE(SUM(COALESCE(j.charged,j.reserved)),0) AS total,COALESCE(SUM(COALESCE(j.charged,0)),0) AS charged FROM jobs j JOIN episode_takes t ON t.job=j.id JOIN episodes e ON e.id=t.episode WHERE json_extract(e.data,'$.show.id')=?`,
      )
      .get(show) as {reserved: number; total: number; charged: number};
    return {used: row.total - row.reserved, reserved: row.reserved, charged: row.charged};
  }
  /** The show a Fish job spends for, when it belongs to an episode. */
  jobShow(id: string): string | null {
    const row = this.db
      .query(
        "SELECT json_extract(e.data,'$.show.id') AS show FROM episode_takes t JOIN episodes e ON e.id=t.episode WHERE t.job=?",
      )
      .get(id) as {show: string | null} | null;
    return row?.show ?? null;
  }
  /** Keep show budgets independent so a settings refresh can lift the global cap on a prepared draft. */
  showFishAvailable(): Record<string, number> {
    const limits = this.db.query('SELECT show,cap FROM show_fish_limits').all() as {show: string; cap: number}[];
    if (!limits.length) return {};
    // Read each episode's show once, then total all capped shows together. As in showFishUsage,
    // every take counts, including retakes, at its settled charge or its reservation.
    const usage = this.db
      .query(
        `WITH capped AS MATERIALIZED (
           SELECT e.id, l.show FROM episodes e JOIN show_fish_limits l ON l.show=json_extract(e.data,'$.show.id')
         )
         SELECT c.show, SUM(COALESCE(j.charged,j.reserved)) AS total
         FROM capped c JOIN episode_takes t ON t.episode=c.id JOIN jobs j ON j.id=t.job GROUP BY c.show`,
      )
      .all() as {show: string; total: number}[];
    const spent = new Map(usage.map(row => [row.show, row.total]));
    return Object.fromEntries(limits.map(({show, cap}) => [show, Math.max(0, cap - (spent.get(show) ?? 0))]));
  }
  /** Credits still available under the owner's Fish limit, and under `show`'s own limit when given. */
  fishRemaining(show?: string): number | null {
    const limit = this.fishLimit(),
      global = limit === null ? null : Math.max(0, limit - this.used()),
      cap = show ? this.showFishLimit(show) : null;
    if (cap === null) return global;
    const usage = this.showFishUsage(show!);
    return Math.min(global ?? Infinity, Math.max(0, cap - usage.used - usage.reserved));
  }
  /**
   * Fish usage split like the other providers: `reserved` is held by unreconciled work in flight or
   * uncertain; `used` is reconciled charges plus unreconciled finished work at its reservation
   * (historical rows keep their old reservation as used); `charged` is the reconciled part of `used`.
   */
  fishUsage(): {used: number; reserved: number; charged: number} {
    const row = this.db
      .query(
        `SELECT COALESCE(SUM(CASE WHEN charged IS NULL AND status IN (${FISH_HELD}) THEN reserved ELSE 0 END),0) AS reserved,COALESCE(SUM(${COUNTED}),0) AS total,COALESCE(SUM(COALESCE(charged,0)),0) AS charged FROM jobs`,
      )
      .get() as {reserved: number; total: number; charged: number};
    return {used: row.total - row.reserved, reserved: row.reserved, charged: row.charged};
  }
  /** Voices whose Fish dry-run quotes showed a foreign-PVC surcharge (×2). */
  fishPvcVoices(): Set<string> {
    return new Set(this.get<string[]>(FISH_PVC_VOICES) ?? []);
  }
  /** Records what a dry-run quote revealed about a voice's rate. */
  rememberFishVoice(voice: string, pvc: boolean) {
    if (!voice) return;
    const voices = this.fishPvcVoices();
    if (voices.has(voice) === pvc) return;
    if (pvc) voices.add(voice);
    else voices.delete(voice);
    this.set(FISH_PVC_VOICES, [...voices].sort());
  }
  /** Throws when `extra` more credits would pass the global limit (or `budget`), or `show`'s limit. */
  private checkFishLimits(extra: number, show: string | null, budget = Number.POSITIVE_INFINITY) {
    const limit = Math.min(budget, this.fishLimit() ?? Infinity);
    if (Number.isFinite(limit) && extra + this.used() > limit) throw new Error(limitError(limit, false));
    const cap = show ? this.showFishLimit(show) : null;
    if (cap !== null) {
      const usage = this.showFishUsage(show!);
      if (extra + usage.used + usage.reserved > cap) throw new Error(limitError(cap, true));
    }
  }
  /**
   * Queues one Fish job and reserves its offline estimate (`fishCallEstimate`: billed UTF-8 bytes,
   * ×2 for a known foreign PVC voice, plus a 16-credit margin); the worker replaces it with Fish's
   * dry-run quote before submitting. The configured limits are read inside the transaction, so every
   * caller enforces the same limits; `budget` can only lower the global one. A replayed request key
   * returns its job unchanged, so lowering a limit never affects work that is already reserved.
   */
  enqueue(args: Record<string, unknown>, key: string, budget?: number, options: EnqueueOptions = {}): Job {
    return this.db.transaction(() => {
      const previous = this.db.query('SELECT * FROM jobs WHERE request_key=?').get(key) as Job | null;
      if (previous) {
        if (stableJSON(JSON.parse(previous.args)) !== stableJSON(args))
          throw new Error('This request key already names different generation content.');
        return previous;
      }
      if (budget !== undefined && (!Number.isInteger(budget) || budget < 0 || budget > FISH_CREDIT_LIMIT_MAX))
        throw new Error(`Fish credit budget must be 0–${FISH_CREDIT_LIMIT_MAX.toLocaleString('en-US')} credits.`);
      if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text must be nonempty.');
      const source = options.reuse && options.show ? this.reusableFish(args, options.show) : null;
      if (source) return this.reuseFish(source, args, key);
      const quoted = Number.isSafeInteger(options.quote) && options.quote! >= 0 ? options.quote! : null,
        reserved =
          quoted ??
          fishCallEstimate(args, {
            billedFields: options.billedFields,
            pvc: this.fishPvcVoices().has(fishVoiceOf(args)),
          });
      this.checkFishLimits(reserved, options.show ?? null, budget);
      const id = crypto.randomUUID();
      this.db
        .query('INSERT INTO jobs(id,request_key,args,status,reserved,created,quoted) VALUES (?,?,?,?,?,?,?)')
        .run(id, key, JSON.stringify(args), 'queued', reserved, Date.now(), quoted);
      this.event(id, 'queued');
      return this.job(id);
    })();
  }
  /**
   * Replaces a queued job's reservation with Fish's exact dry-run quote. A quote above the current
   * reservation that no longer fits a limit holds the job unsubmitted (`held`); resuming the episode
   * after the owner raises the limit quotes it again. Returns whether the job may be submitted.
   */
  applyFishQuote(id: string, quote: number): boolean {
    return this.db.transaction(() => {
      const job = this.job(id);
      if (!job || job.status !== 'queued') return false;
      const counted = job.charged ?? job.reserved;
      if (quote > counted)
        try {
          this.checkFishLimits(quote - counted, this.jobShow(id));
        } catch (error) {
          this.db.query('UPDATE jobs SET quoted=? WHERE id=?').run(quote, id);
          this.update(id, 'held', {
            error: `Fish quoted ${quote.toLocaleString('en-US')} credits for this line, more than its ${counted.toLocaleString('en-US')}-credit estimate. ${(error as Error).message} Nothing was submitted; resume the episode after raising the limit.`,
          });
          this.recordCreditHold(id, quote, counted);
          return false;
        }
      this.db.query('UPDATE jobs SET quoted=?,reserved=? WHERE id=?').run(quote, quote, id);
      return true;
    })();
  }
  /**
   * Round 4: a line held for credits is never silent. Records the hold's reason and numbers
   * (`job_holds`, read by get_episode's heldForCredits) and an agent activity event on its episode.
   */
  private recordCreditHold(id: string, quoted: number, reserved: number) {
    const take = this.db.query('SELECT episode,line FROM episode_takes WHERE job=?').get(id) as {
        episode: string;
        line: string;
      } | null,
      show = this.jobShow(id),
      data = {quoted, reserved, needed: quoted - reserved, available: this.fishRemaining(show ?? undefined)},
      now = Date.now();
    this.db.query('INSERT OR REPLACE INTO job_holds VALUES (?,?,?,?)').run(id, 'credits', JSON.stringify(data), now);
    if (take)
      this.db
        .query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)')
        .run(
          take.episode,
          'line_held_for_credits',
          take.line,
          JSON.stringify({line: take.line, job: id, ...data}),
          now,
        );
  }
  /**
   * R3a take reuse. The newest succeeded Fish job for `show` whose arguments are identical to `args` (every
   * argument sent: the text as sent after the wrapper and respellings, voice, model, speed, language,
   * instructions and every billed field), preferring a take some episode line has adopted. Only jobs whose
   * audio is retained qualify. Never failed, uncertain or in-flight jobs, span retakes (their audio is
   * spliced into another take) or other providers' jobs.
   */
  reusableFish(args: Record<string, unknown>, show: string): (Job & {reusedFrom: string}) | null {
    if (typeof args.text !== 'string') return null;
    const wanted = stableJSON(args),
      rows = this.db
        .query(
          `SELECT j.*,EXISTS (SELECT 1 FROM episode_lines l WHERE l.job=j.id) AS adopted FROM jobs j WHERE j.status='succeeded' AND j.result IS NOT NULL AND json_extract(j.args,'$.text')=? AND NOT EXISTS (SELECT 1 FROM provider_jobs p WHERE p.job=j.id) AND NOT EXISTS (SELECT 1 FROM take_splices s WHERE s.job=j.id) AND EXISTS (SELECT 1 FROM episode_takes t JOIN episodes e ON e.id=t.episode WHERE t.job=j.id AND json_extract(e.data,'$.show.id')=?) ORDER BY adopted DESC,j.created DESC,j.rowid DESC LIMIT 50`,
        )
        .all(args.text, show) as (Job & {adopted: number})[];
    for (const {adopted: _, ...row} of rows) {
      let result: {project?: unknown; reusedFrom?: string};
      try {
        if (stableJSON(JSON.parse(row.args)) !== wanted) continue;
        result = JSON.parse(row.result!);
      } catch {
        continue;
      }
      if (!result?.project || !existsSync(resolve(this.dir, `${row.id}.wav`))) continue;
      return {...row, reusedFrom: result.reusedFrom ?? row.id};
    }
    return null;
  }
  /** A succeeded job that reuses `source`'s retained audio: 0 reserved, 0 charged, Fish never called. */
  private reuseFish(source: Job & {reusedFrom: string}, args: Record<string, unknown>, key: string): Job {
    const id = crypto.randomUUID(),
      from = resolve(this.dir, `${source.id}.wav`),
      to = resolve(this.dir, `${id}.wav`);
    try {
      linkSync(from, to);
    } catch {
      copyFileSync(from, to);
    }
    const result = {...JSON.parse(source.result!), reusedFrom: source.reusedFrom};
    this.db
      .query(
        "INSERT INTO jobs(id,request_key,args,status,reserved,created,result,charged) VALUES (?,?,?,'succeeded',0,?,?,0)",
      )
      .run(id, key, JSON.stringify(args), Date.now(), JSON.stringify(result));
    this.event(id, 'reused');
    return this.job(id);
  }
  /** The job a reused take's audio came from (`reusedFrom`), else null. */
  reusedFrom(job: Pick<Job, 'result'> | null | undefined): string | null {
    if (!job?.result) return null;
    try {
      const from = JSON.parse(job.result)?.reusedFrom;
      return typeof from === 'string' ? from : null;
    } catch {
      return null;
    }
  }
  /** Records a job's actual Fish charge and releases the rest of its reservation (0 refunds it). */
  settleFish(id: string, charged: number) {
    this.db.query('UPDATE jobs SET charged=? WHERE id=?').run(Math.max(0, Math.ceil(charged)), id);
  }
  event(id: string, action: string) {
    this.db.query('INSERT INTO events(job,action,created) VALUES (?,?,?)').run(id, action, Date.now());
  }
  job(id: string) {
    return this.db.query('SELECT * FROM jobs WHERE id=?').get(id) as Job;
  }
  enqueueExternal(id: string, provider: 'openai' | 'xai', args: Record<string, unknown>, key: string): Job {
    if (!/^[a-f0-9-]{36}$/i.test(id) || !['openai', 'xai'].includes(provider))
      throw new Error('Invalid external recording identity.');
    const body = JSON.stringify(args),
      existing = this.db.query('SELECT * FROM jobs WHERE request_key=?').get(key) as Job | null;
    if (existing) {
      if (existing.id !== id || existing.args !== body || existing.reserved !== 0)
        throw new Error('Recording request key belongs to different provider work.');
      return existing;
    }
    this.db
      .query("INSERT INTO jobs(id,request_key,args,status,reserved,created) VALUES (?,?,?,'queued',0,?)")
      .run(id, key, body, Date.now());
    this.event(id, provider + '_queued');
    return this.job(id);
  }
  update(
    id: string,
    status: string,
    extra: {
      task_id?: string;
      result?: unknown;
      error?: string;
      retry_count?: number;
      next_attempt?: number;
      poll_started?: number;
    } = {},
  ) {
    this.db
      .query(
        'UPDATE jobs SET status=?,task_id=COALESCE(?,task_id),result=COALESCE(?,result),error=?,retry_count=COALESCE(?,retry_count),next_attempt=COALESCE(?,next_attempt),poll_started=COALESCE(?,poll_started) WHERE id=?',
      )
      .run(
        status,
        extra.task_id ?? null,
        extra.result ? JSON.stringify(extra.result) : null,
        extra.error ?? null,
        extra.retry_count ?? null,
        extra.next_attempt ?? null,
        extra.poll_started ?? null,
        id,
      );
    this.event(id, status);
  }
  /**
   * Job summaries, newest first (ties in insertion order). With no options this is every job, as before.
   * `before` is the id of the last job on the previous page; `limit` bounds the page (1–1000).
   */
  list({limit, before}: {limit?: number; before?: string} = {}): JobSummary[] {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000))
      throw new Error('Job page size must be 1–1,000.');
    let where = '',
      params: (string | number)[] = [];
    if (before !== undefined) {
      const cursor = this.db.query('SELECT rowid AS seq,created FROM jobs WHERE id=?').get(before) as {
        seq: number;
        created: number;
      } | null;
      if (!cursor) throw new Error('Invalid job page.');
      where = ' WHERE created<? OR (created=? AND rowid>?)';
      params = [cursor.created, cursor.created, cursor.seq];
    }
    return this.db
      .query(
        'SELECT id,status,reserved,created,error FROM jobs' +
          where +
          ' ORDER BY created DESC,rowid ASC' +
          (limit === undefined ? '' : ' LIMIT ' + limit),
      )
      .all(...params) as JobSummary[];
  }
}
export type JobSummary = Pick<Job, 'id' | 'status' | 'reserved' | 'created' | 'error'>;
export type Job = {
  id: string;
  request_key: string;
  args: string;
  status: string;
  reserved: number;
  task_id: string | null;
  result: string | null;
  error: string | null;
  created: number;
  retry_count: number;
  next_attempt: number;
  poll_started: number;
  /** Fish's dry-run quote (null = none was available). */
  quoted?: number | null;
  /** The reconciled Fish charge (null = unreconciled; the job counts at `reserved`). */
  charged?: number | null;
};
