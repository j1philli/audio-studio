/** Durable provider ledger. Pricing and settlement are internal service boundaries. */
import {assertMayStart} from '../episode-archive';
import {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {z} from 'zod';
const provider = z.enum(['openai', 'xai']);
type JSONValue = null | boolean | string | number | JSONValue[] | {[key: string]: JSONValue};
const jsonValue: z.ZodType<JSONValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.string(), z.number().finite(), z.array(jsonValue), z.record(jsonValue)]),
);
const taskInput = z
  .object({
    provider,
    operation: z.enum(['synthesis', 'transcription', 'assistant', 'research']),
    requestKey: z.string().min(1).max(160),
    source: z
      .object({
        episode: z.string().uuid(),
        revision: z.number().int().nonnegative(),
        clips: z.array(z.string().min(1).max(128)).max(2000),
      })
      .strict(),
    input: z.record(jsonValue),
    reservation: z.number().int().positive().max(1000000000),
  })
  .strict();
export const taskIntent = taskInput.omit({reservation: true});
export type TaskIntent = import('zod').infer<typeof taskIntent>;
export type ProviderTask = {
  id: string;
  provider: string;
  request_key: string;
  payload: string;
  digest: string;
  status: string;
  reserved: number;
  charged: number | null;
  receipt: string | null;
  result: string | null;
  created: number;
  updated: number;
};
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map(key => JSON.stringify(key) + ':' + canonical((value as any)[key]))
      .join(',') +
    '}'
  );
}
export class TaskJournal {
  constructor(
    readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    // Connection PRAGMAs (busy_timeout, WAL) are set by Store; tables also come from migrations.ts.
    db.exec(`CREATE TABLE IF NOT EXISTS provider_limits(provider TEXT PRIMARY KEY,cap INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS provider_tasks(id TEXT PRIMARY KEY,provider TEXT NOT NULL,request_key TEXT NOT NULL,payload TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,reserved INTEGER NOT NULL,charged INTEGER,receipt TEXT,result TEXT,created INTEGER NOT NULL,updated INTEGER NOT NULL,UNIQUE(provider,request_key));
   CREATE TABLE IF NOT EXISTS provider_billing(task TEXT PRIMARY KEY,charged INTEGER NOT NULL,reference TEXT NOT NULL,created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS provider_activity(sequence INTEGER PRIMARY KEY,task TEXT NOT NULL,kind TEXT NOT NULL,data TEXT NOT NULL,created INTEGER NOT NULL);`);
  }
  /** Call once after acquiring exclusive worker ownership at service startup.
   * Creating a request-scoped journal must never interrupt a running submission. */
  recoverInFlight() {
    const db = this.db;
    return db
      .transaction(() => {
        const tasks = db.query("SELECT id FROM provider_tasks WHERE status='submitting'").all() as {id: string}[];
        db.query("UPDATE provider_tasks SET status='needs_review',updated=? WHERE status='submitting'").run(this.now());
        for (const t of tasks) this.event(t.id, 'uncertain_restart', {});
        return tasks.length;
      })
      .immediate();
  }
  setLimit(name: 'openai' | 'xai', cap: number) {
    provider.parse(name);
    if (!Number.isSafeInteger(cap) || cap < 0 || cap > 1000000000) throw new Error('Invalid micro-dollar budget.');
    this.db.query('INSERT OR REPLACE INTO provider_limits VALUES (?,?)').run(name, cap);
  }
  used(name: string) {
    return (
      this.db
        .query('SELECT COALESCE(SUM(COALESCE(charged,reserved)),0) AS n FROM provider_tasks WHERE provider=?')
        .get(name) as {n: number}
    ).n;
  }
  totals(name: string) {
    return this.db
      .query(
        'SELECT COALESCE(SUM(charged),0) AS charged,COALESCE(SUM(CASE WHEN charged IS NULL THEN reserved ELSE 0 END),0) AS reserved FROM provider_tasks WHERE provider=?',
      )
      .get(name) as {charged: number; reserved: number};
  }
  billing(id: string) {
    return this.db.query('SELECT charged,reference,created FROM provider_billing WHERE task=?').get(id) as {
      charged: number;
      reference: string;
      created: number;
    } | null;
  }
  settleOwner(id: string, charged: number, reference: string) {
    const evidence = z.string().trim().min(1).max(1000).parse(reference);
    return this.db
      .transaction(() => {
        const task = this.get(id);
        if (!task || !['completed', 'needs_review'].includes(task.status) || !task.receipt)
          throw new Error('Wait for a retained provider receipt before recording its verified charge.');
        const old = this.billing(id);
        if (old) {
          if (old.charged !== charged || old.reference !== evidence)
            throw new Error('The verified charge and evidence are already recorded.');
          return old;
        }
        this.settle(id, charged);
        this.db.query('INSERT INTO provider_billing VALUES (?,?,?,?)').run(id, charged, evidence, this.now());
        this.event(id, 'owner_verified_charge', {charged, reference: evidence});
        return this.billing(id)!;
      })
      .immediate();
  }
  limit(name: 'openai' | 'xai') {
    return (
      (this.db.query('SELECT cap FROM provider_limits WHERE provider=?').get(name) as {cap: number} | null)?.cap ?? 0
    );
  }
  list(episode: string, before = Number.MAX_SAFE_INTEGER, summary = false) {
    if (!Number.isSafeInteger(before) || before < 1) throw new Error('Invalid task page.');
    const selection = summary
      ? `rowid AS sequence,id,provider,request_key,payload,digest,status,reserved,charged,created,updated,NULL AS receipt,
   CASE WHEN json_extract(result,'$.type')='assistant' THEN json_object('type','assistant','message',json_extract(result,'$.message'),'proposalId',json_extract(result,'$.proposalId'))
    WHEN json_extract(result,'$.type')='pronunciation' THEN json_object('type','pronunciation','summary',json_extract(result,'$.summary'),'alternatives',json_array_length(json_extract(result,'$.alternatives')))
    WHEN json_extract(result,'$.type')='transcription' THEN json_object('type','transcription','characters',length(json_extract(result,'$.text')))
    WHEN json_extract(result,'$.path') IS NOT NULL THEN json_object('type','audio','bytes',json_extract(result,'$.bytes')) ELSE NULL END AS result`
      : 'rowid AS sequence,*';
    const rows = this.db
      .query(
        'SELECT ' +
          selection +
          " FROM provider_tasks WHERE json_extract(payload,'$.source.episode')=? AND rowid<? ORDER BY rowid DESC LIMIT 201",
      )
      .all(episode, before) as (ProviderTask & {sequence: number})[];
    const tasks = rows.slice(0, 200).map(task => {
      const intent = JSON.parse(task.payload) as TaskIntent;
      return {
        id: task.id,
        provider: task.provider,
        operation: intent.operation,
        source: intent.source,
        status: task.status,
        reserved: task.reserved,
        charged: task.charged,
        billing: task.charged === null ? 'reserved' : 'reconciled',
        created: task.created,
        updated: task.updated,
        result: task.result ? JSON.parse(task.result) : null,
      };
    });
    return {items: tasks, hasMore: rows.length > 200, next: rows.slice(0, 200).at(-1)?.sequence ?? before};
  }
  /** Only locally retained, complete synthesis artifacts may repair execution. Billing stays reserved. */
  recoverArtifact(id: string, result: unknown) {
    this.db
      .transaction(() => {
        const task = this.get(id),
          intent = task && taskIntent.parse(JSON.parse(task.payload));
        if (!task || task.status !== 'needs_review' || intent?.operation !== 'synthesis' || !task.receipt)
          throw new Error('Only an interrupted synthesis with a retained receipt can be repaired.');
        const body = JSON.stringify(result);
        if (!body || body.length > 1048576) throw new Error('Result exceeds its bound.');
        this.db
          .query("UPDATE provider_tasks SET status='completed',result=?,updated=? WHERE id=?")
          .run(body, this.now(), id);
        this.event(id, 'recovered_retained_artifact', {billing: 'reservation retained'});
      })
      .immediate();
  }
  listOwner(before = Number.MAX_SAFE_INTEGER) {
    if (!Number.isSafeInteger(before) || before < 1) throw new Error('Invalid task page.');
    const rows = this.db
      .query(
        "SELECT t.rowid AS sequence,t.id,json_extract(t.payload,'$.source.episode') AS episode,json_extract(e.data,'$.title') AS title,json_extract(e.data,'$.show.name') AS show,t.provider,json_extract(t.payload,'$.operation') AS operation,t.status FROM provider_tasks t JOIN episodes e ON e.id=json_extract(t.payload,'$.source.episode') WHERE t.rowid<? ORDER BY t.rowid DESC LIMIT 101",
      )
      .all(before) as {
      sequence: number;
      id: string;
      episode: string;
      title: string;
      show: string;
      provider: string;
      operation: string;
      status: string;
    }[];
    return {
      items: rows.slice(0, 100).map(({sequence, ...item}) => item),
      hasMore: rows.length > 100,
      next: rows.slice(0, 100).at(-1)?.sequence ?? before,
    };
  }
  activity(episode: string, after = 0, limit = 100) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new Error('Invalid activity page.');
    const rows = this.db
      .query(
        "SELECT a.* FROM provider_activity a JOIN provider_tasks t ON t.id=a.task WHERE json_extract(t.payload,'$.source.episode')=? AND a.sequence>? ORDER BY a.sequence LIMIT ?",
      )
      .all(episode, after, limit + 1) as {
      sequence: number;
      task: string;
      kind: string;
      data: string;
      created: number;
    }[];
    const events = rows.slice(0, limit).map(row => ({...row, data: JSON.parse(row.data)}));
    return {events, hasMore: rows.length > limit, next: events.at(-1)?.sequence ?? after};
  }
  find(name: string, key: string) {
    return this.db
      .query('SELECT * FROM provider_tasks WHERE provider=? AND request_key=?')
      .get(name, key) as ProviderTask | null;
  }
  get(id: string) {
    return this.db.query('SELECT * FROM provider_tasks WHERE id=?').get(id) as ProviderTask | null;
  }
  /** reservation must come from the trusted adapter quote, not an agent-supplied price. */
  queue(value: unknown) {
    const input = taskInput.parse(value),
      {reservation, ...immutable} = input,
      payload = canonical(immutable);
    if (Buffer.byteLength(payload) > 2 * 1024 * 1024) throw new Error('Task input exceeds its bound.');
    const digest = createHash('sha256').update(payload).digest('hex');
    return this.db
      .transaction(() => {
        const existing = this.db
          .query('SELECT * FROM provider_tasks WHERE provider=? AND request_key=?')
          .get(input.provider, input.requestKey) as ProviderTask | null;
        if (existing) {
          if (existing.digest !== digest || existing.payload !== payload)
            throw new Error('Request key already has different immutable input.');
          return existing;
        }
        // DEV-43: no new provider work (a request, a retry or "again") on a deleted or archived episode.
        // Checked in the transaction that reserves, after the exact replay above.
        assertMayStart(this.db, input.source.episode, 'new provider work');
        const cap =
          (
            this.db.query('SELECT cap FROM provider_limits WHERE provider=?').get(input.provider) as {
              cap: number;
            } | null
          )?.cap ?? 0;
        if (this.used(input.provider) + input.reservation > cap)
          throw new Error('Provider generation is disabled or its authorized budget is exhausted.');
        const id = crypto.randomUUID();
        this.db
          .query(
            "INSERT INTO provider_tasks(id,provider,request_key,payload,digest,status,reserved,created,updated) VALUES (?,?,?,?,?,'queued',?,?,?)",
          )
          .run(id, input.provider, input.requestKey, payload, digest, input.reservation, this.now(), this.now());
        this.event(id, 'queued', {source: input.source, reservation: input.reservation});
        return this.get(id)!;
      })
      .immediate();
  }
  claim(id: string) {
    return this.db
      .transaction(() => {
        const result = this.db
          .query("UPDATE provider_tasks SET status='submitting',updated=? WHERE id=? AND status='queued'")
          .run(this.now(), id);
        if (!result.changes) return null;
        this.event(id, 'submission_intent', {});
        return this.get(id)!;
      })
      .immediate();
  }
  receipt(id: string, value: unknown) {
    const body = JSON.stringify(value);
    if (!body || body.length > 1048576) throw new Error('Receipt exceeds its bound.');
    this.db
      .transaction(() => {
        const task = this.get(id);
        if (!task || !['submitting', 'needs_review'].includes(task.status))
          throw new Error('Task does not accept a provider receipt.');
        this.db.query('UPDATE provider_tasks SET receipt=?,updated=? WHERE id=?').run(body, this.now(), id);
        this.event(id, 'provider_receipt', value);
      })
      .immediate();
  }
  settle(id: string, charged: number) {
    this.db
      .transaction(() => {
        const task = this.get(id);
        if (
          !task ||
          !task.receipt ||
          !['submitting', 'needs_review', 'completed'].includes(task.status) ||
          !Number.isSafeInteger(charged) ||
          charged < 0 ||
          charged > 1000000000
        )
          throw new Error('A retained provider receipt and exact bounded charge are required.');
        if (task.charged !== null) {
          if (task.charged === charged) return;
          throw new Error('A settled charge cannot be rewritten.');
        }
        // A provider can exceed its quote: preserve the actual bill and block future work.
        this.db.query('UPDATE provider_tasks SET charged=?,updated=? WHERE id=?').run(charged, this.now(), id);
        this.event(id, 'billing_reconciled', {
          charged,
          executionStatus: task.status,
          overReservation: charged > task.reserved,
        });
      })
      .immediate();
  }
  /** Success with an unreconciled bill retains the full reservation. */
  complete(id: string, result: unknown) {
    this.db
      .transaction(() => {
        const task = this.get(id);
        if (!task || task.status !== 'submitting' || !task.receipt)
          throw new Error('A retained receipt is required before completion.');
        const body = JSON.stringify(result);
        if (!body || body.length > 1048576) throw new Error('Result exceeds its bound.');
        this.db
          .query("UPDATE provider_tasks SET status='completed',result=?,updated=? WHERE id=?")
          .run(body, this.now(), id);
        this.event(id, 'completed_with_reserved_charge', {result, billing: 'unreconciled'});
      })
      .immediate();
  }
  /** Only a trusted adapter can classify an explicit rejection as uncharged. */
  rejected(id: string, receipt: unknown) {
    this.db
      .transaction(() => {
        const task = this.get(id);
        if (!task || task.status !== 'submitting') throw new Error('Task is not submitting.');
        this.receipt(id, receipt);
        this.db.query("UPDATE provider_tasks SET status='rejected',charged=0,updated=? WHERE id=?").run(this.now(), id);
        this.event(id, 'provider_rejected_before_generation', {});
      })
      .immediate();
  }
  uncertain(id: string, reason: string) {
    this.db
      .transaction(() => {
        const task = this.get(id);
        if (!task || task.status !== 'submitting') throw new Error('Task is not submitting.');
        this.db.query("UPDATE provider_tasks SET status='needs_review',updated=? WHERE id=?").run(this.now(), id);
        this.event(id, 'uncertain_submission', {reason: reason.slice(0, 1000)});
      })
      .immediate();
  }
  cancel(id: string) {
    this.db
      .transaction(() => {
        const task = this.get(id);
        if (!task) throw new Error('Task missing.');
        if (task.status !== 'queued')
          throw new Error('Submitted work cannot be cleared by cancellation. Inspect the retained outcome.');
        this.db
          .query("UPDATE provider_tasks SET status='cancelled',charged=0,updated=? WHERE id=?")
          .run(this.now(), id);
        this.event(id, 'cancelled_before_submission', {});
      })
      .immediate();
  }
  private event(id: string, kind: string, data: unknown) {
    this.db
      .query('INSERT INTO provider_activity(task,kind,data,created) VALUES (?,?,?,?)')
      .run(id, kind, JSON.stringify(data), this.now());
  }
}
