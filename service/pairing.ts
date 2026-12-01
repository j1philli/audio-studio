/**
 * Device pairing (docs/pairing/API.md): a setup code for the first device, owner-created one-time
 * codes, and one revocable owner credential (`dev_…`) per paired device. Codes and tokens are stored
 * only as SHA-256 digests in the v3 tables (`migrations.ts`); the database must be migrated.
 */
import type {Database} from 'bun:sqlite';
import {createHash, randomBytes, randomInt, randomUUID, timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {DomainError, NotFound} from './errors';
import {log} from './log';

export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export const SETUP_CODE_MS = 24 * 60 * 60 * 1000,
  ONE_TIME_CODE_MS = 10 * 60 * 1000,
  MAX_ONE_TIME_CODES = 5,
  RATE_WINDOW_MS = 10 * 60 * 1000,
  CLIENT_FAILURES = 5,
  GLOBAL_FAILURES = 30,
  SEEN_INTERVAL_MS = 60 * 1000;

export type OwnerDevice = {id: string; name: string};
type DeviceRow = {
  id: string;
  name: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
};
type CodeRow = {id: string; kind: 'setup' | 'once'; code_hash: string};

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** Compares two hex digests without an early exit. */
const sameDigest = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex'),
    y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
};
const codePattern = new RegExp(`^[${CODE_ALPHABET}]{8}$`);
/** Upper-cases and drops spaces and hyphens; null unless the result is 8 code characters. */
export const normalizeCode = (code: string) => {
  const raw = code.toUpperCase().replace(/[\s-]/g, '');
  return codePattern.test(raw) ? raw : null;
};
const newCode = () => Array.from({length: 8}, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
const display = (raw: string) => `${raw.slice(0, 4)}-${raw.slice(4)}`;

const redeemInput = z.object({
  code: z.string().max(64),
  deviceName: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[^\p{Cc}]*$/u, 'must not contain control characters'),
});

export class PairingRateLimited extends DomainError {
  constructor(readonly retryAfterSeconds: number) {
    super('pairing_rate_limited', 429, 'Too many wrong pairing codes. Wait a few minutes, then try again.', {
      details: {retryAfterSeconds},
    });
  }
}
const invalidCode = () =>
  new DomainError(
    'pairing_code_invalid',
    401,
    'This pairing code is wrong, already used or expired. Check it, or create a new code on a paired device.',
  );

/** Sliding-window failure counts per client address and service-wide (in memory; a restart clears them). */
class FailureLimiter {
  private readonly all: number[] = [];
  private readonly clients = new Map<string, number[]>();
  constructor(private readonly now: () => number) {}
  private live(list: number[], now: number) {
    while (list.length && list[0] <= now - RATE_WINDOW_MS) list.shift();
    return list;
  }
  /** Milliseconds until `client` may try again; 0 when allowed. */
  wait(client: string) {
    const now = this.now(),
      all = this.live(this.all, now),
      mine = this.live(this.clients.get(client) ?? [], now);
    let until = 0;
    if (all.length >= GLOBAL_FAILURES) until = all[all.length - GLOBAL_FAILURES] + RATE_WINDOW_MS;
    if (mine.length >= CLIENT_FAILURES) until = Math.max(until, mine[mine.length - CLIENT_FAILURES] + RATE_WINDOW_MS);
    return until ? Math.max(1, until - now) : 0;
  }
  fail(client: string) {
    const now = this.now();
    this.all.push(now);
    const mine = this.clients.get(client) ?? [];
    mine.push(now);
    this.clients.set(client, mine);
    // The global cap bounds failures per window, so this map stays small; drop idle clients.
    if (this.clients.size > 64)
      for (const [key, list] of this.clients) if (!this.live(list, now).length) this.clients.delete(key);
  }
}

export class Pairing {
  /** False once any device has paired in this process; true at start when no non-revoked device exists. */
  private setupAllowed: boolean;
  private readonly limiter: FailureLimiter;
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    this.setupAllowed = !this.activeCount();
    this.limiter = new FailureLimiter(now);
  }
  private activeCount() {
    return (this.db.query('SELECT COUNT(*) AS n FROM owner_devices WHERE revoked_at IS NULL').get() as {n: number}).n;
  }

  /** Service start: replaces any earlier setup code with a fresh one (printed to the log) while no device is paired. */
  start() {
    this.db.query("DELETE FROM pairing_codes WHERE kind='setup'").run();
    this.ensureSetupCode();
  }

  /** Creates and logs a new setup code when setup is allowed and none is valid (e.g. the last one expired). */
  ensureSetupCode() {
    if (!this.setupAllowed) return;
    if (this.activeCount()) {
      this.closeSetup();
      return;
    }
    const now = this.now();
    if (this.db.query("SELECT 1 FROM pairing_codes WHERE kind='setup' AND used_at IS NULL AND expires_at>?").get(now))
      return;
    const raw = newCode(),
      expiresAt = now + SETUP_CODE_MS;
    this.db.transaction(() => {
      this.db.query("DELETE FROM pairing_codes WHERE kind='setup'").run();
      this.db
        .query(
          "INSERT INTO pairing_codes(id,kind,code_hash,created_at,expires_at,used_at) VALUES (?,'setup',?,?,?,NULL)",
        )
        .run(randomUUID(), digest(raw), now, expiresAt);
    })();
    // The only place a code is ever logged; `log` does not redact `XXXX-XXXX`.
    log.info('Pair your first device', {setupCode: display(raw), expiresAt});
  }
  private closeSetup() {
    this.setupAllowed = false;
    this.db.query("DELETE FROM pairing_codes WHERE kind='setup'").run();
  }

  status() {
    this.ensureSetupCode();
    return {setupAvailable: this.setupAllowed};
  }

  /** A one-time code valid for 10 minutes; creating a sixth outstanding code invalidates the oldest. */
  createCode() {
    const now = this.now(),
      raw = newCode(),
      expiresAt = now + ONE_TIME_CODE_MS;
    this.db
      .transaction(() => {
        this.db
          .query("DELETE FROM pairing_codes WHERE kind='once' AND (expires_at<=? OR used_at IS NOT NULL)")
          .run(now);
        const outstanding = this.db
          .query("SELECT id FROM pairing_codes WHERE kind='once' ORDER BY created_at,rowid")
          .all() as {id: string}[];
        for (const {id} of outstanding.slice(0, Math.max(0, outstanding.length - (MAX_ONE_TIME_CODES - 1))))
          this.db.query('DELETE FROM pairing_codes WHERE id=?').run(id);
        this.db
          .query(
            "INSERT INTO pairing_codes(id,kind,code_hash,created_at,expires_at,used_at) VALUES (?,'once',?,?,?,NULL)",
          )
          .run(randomUUID(), digest(raw), now, expiresAt);
      })
      .immediate();
    return {code: display(raw), expiresAt};
  }

  /** Every live code is compared (constant time, no early exit) so timing does not reveal which matched. */
  private match(raw: string, now: number): CodeRow | null {
    const hash = digest(raw),
      rows = this.db
        .query('SELECT id,kind,code_hash FROM pairing_codes WHERE used_at IS NULL AND expires_at>?')
        .all(now) as CodeRow[];
    let found: CodeRow | null = null;
    for (const row of rows)
      if (sameDigest(row.code_hash, hash) && (row.kind === 'once' || this.setupAllowed)) found = row;
    return found;
  }

  /** Exchanges a setup or one-time code for a device credential. `client` is the caller's address for rate limiting. */
  redeem(value: unknown, client: string) {
    const wait = this.limiter.wait(client);
    if (wait) throw new PairingRateLimited(Math.ceil(wait / 1000));
    const v = redeemInput.parse(value),
      raw = normalizeCode(v.code),
      now = this.now(),
      code = raw && this.match(raw, now);
    const paired =
      code &&
      this.db
        .transaction(() => {
          const used = this.db
            .query('UPDATE pairing_codes SET used_at=? WHERE id=? AND used_at IS NULL AND expires_at>?')
            .run(now, code.id, now);
          if (!used.changes) return null;
          const deviceId = randomUUID(),
            token = 'dev_' + randomBytes(32).toString('base64url');
          this.db
            .query(
              'INSERT INTO owner_devices(id,name,token_hash,created_at,last_seen_at,revoked_at) VALUES (?,?,?,?,?,NULL)',
            )
            .run(deviceId, v.deviceName, digest(token), now, now);
          this.db.query("DELETE FROM pairing_codes WHERE kind='setup'").run();
          return {deviceId, deviceName: v.deviceName, token};
        })
        .immediate();
    if (!paired) {
      this.limiter.fail(client);
      throw invalidCode();
    }
    this.setupAllowed = false;
    log.info('Device paired.', {deviceId: paired.deviceId, via: code.kind});
    return paired;
  }

  /** The non-revoked device holding `token`; refreshes `last_seen_at` at most once a minute. */
  verify(token: string): OwnerDevice | null {
    if (!/^dev_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const hash = digest(token),
      row = this.db
        .query('SELECT * FROM owner_devices WHERE token_hash=? AND revoked_at IS NULL')
        .get(hash) as DeviceRow | null;
    if (!row || !sameDigest(row.token_hash, hash)) return null;
    const now = this.now();
    if (row.last_seen_at === null || now - row.last_seen_at >= SEEN_INTERVAL_MS)
      this.db.query('UPDATE owner_devices SET last_seen_at=? WHERE id=?').run(now, row.id);
    return {id: row.id, name: row.name};
  }

  /** The device if it is still paired (used to end console sessions opened with a revoked device token). */
  active(id: string): OwnerDevice | null {
    return (
      (this.db.query('SELECT id,name FROM owner_devices WHERE id=? AND revoked_at IS NULL').get(id) as OwnerDevice) ??
      null
    );
  }

  devices(current: string | null) {
    return (
      this.db
        .query('SELECT * FROM owner_devices WHERE revoked_at IS NULL ORDER BY created_at,rowid')
        .all() as DeviceRow[]
    ).map(row => ({
      id: row.id,
      name: row.name,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      current: row.id === current,
    }));
  }

  /** Takes effect on the device's next request. The setup code returns only after a restart with no devices. */
  revoke(id: string) {
    const result = this.db
      .query('UPDATE owner_devices SET revoked_at=? WHERE id=? AND revoked_at IS NULL')
      .run(this.now(), id);
    if (!result.changes) throw new NotFound('Paired device was not found.');
    log.info('Device revoked.', {deviceId: id});
  }
}
