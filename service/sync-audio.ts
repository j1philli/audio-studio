/** Immutable audio blobs and resumable bounded pieces (kept only until a day after the blob is verified). */
import type {Database} from 'bun:sqlite';
import {createHash, randomUUID} from 'node:crypto';
import {mkdir, writeFile, rename, rm, open, link, copyFile, readdir} from 'node:fs/promises';
import {createReadStream, statSync, renameSync, existsSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {Conflict} from './errors';
import {
  UPLOAD_QUOTAS,
  UNNAMED_AGENT,
  latestChange,
  pathBytes,
  quotaExceeded,
  sweepStaleEntries,
  type SweepResult,
  type UploadQuotas,
} from './quotas';
export const CHUNK = 4 * 1024 * 1024,
  LIMIT = 800 * 1024 * 1024;
const sha = z.string().regex(/^[a-f0-9]{64}$/),
  manifest = z
    .object({
      hash: sha,
      bytes: z.number().int().min(45).max(LIMIT),
      duration: z.number().positive().max(7200),
      chunks: z.array(sha).min(1).max(200),
    })
    .strict()
    .refine(v => v.chunks.length === Math.ceil(v.bytes / CHUNK), 'Wrong audio part count.');
type Manifest = z.infer<typeof manifest>;
/**
 * How far a declared duration may differ from the measured one: one frame at 44.1 kHz or 1 ms,
 * whichever is larger. Duration always means PCM frames ÷ sample rate; the measured value is stored.
 */
export const DURATION_TOLERANCE = Math.max(1 / 44100, 0.001);
export const durationMatches = (a: number, b: number) => Math.abs(a - b) <= DURATION_TOLERANCE;
/**
 * Who began each unready upload and when it last made progress, kept as `settings` rows
 * `sync.audio.claim:<hash>` = {principal, touched} (principal null = owner/internal, unmetered).
 * The statement is store.ts's own, so a bare test database gets the same table.
 */
const SETTINGS = 'CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)';
const claimKey = (hash: string) => 'sync.audio.claim:' + hash;
const CLAIMED = "JOIN settings c ON c.key='sync.audio.claim:'||a.hash",
  PRINCIPAL = "json_extract(c.value,'$.principal')",
  TOUCHED = "json_extract(c.value,'$.touched')";
const UUID_SUFFIX = /\.wav\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export class AudioStore {
  readonly quotas: Readonly<UploadQuotas>;
  constructor(
    readonly db: Database,
    readonly dir: string,
    private readonly verify: (path: string) => Promise<{duration: number}>,
    quotas: Partial<UploadQuotas> = {},
  ) {
    this.quotas = {...UPLOAD_QUOTAS, ...quotas};
    db.exec(
      `CREATE TABLE IF NOT EXISTS sync_audio(hash TEXT PRIMARY KEY,bytes INTEGER NOT NULL,duration REAL NOT NULL,ready INTEGER NOT NULL DEFAULT 0,chunks TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 1); CREATE TABLE IF NOT EXISTS sync_audio_parts(hash TEXT NOT NULL,generation INTEGER NOT NULL,part INTEGER NOT NULL,digest TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(hash,generation,part));`,
    );
    db.exec(SETTINGS);
  }
  private row(id: string) {
    return this.db.query('SELECT * FROM sync_audio WHERE hash=?').get(sha.parse(id)) as
      | (Omit<Manifest, 'chunks'> & {ready: number; chunks: string; generation: number})
      | null;
  }
  /** Inside `begin`'s transaction: reserve quota for a newly unready manifest, or record activity. */
  private claim(current: {hash: string; bytes: number; ready: number}, principal: string | null) {
    if (current.ready) return;
    const now = Date.now();
    if (this.touch(current.hash, now)) return;
    if (principal !== null) this.charge(principal, current.bytes);
    this.db
      .query('INSERT INTO settings VALUES(?,?)')
      .run(claimKey(current.hash), JSON.stringify({principal, touched: now}));
  }
  private touch(hash: string, now = Date.now()) {
    return (
      this.db.query("UPDATE settings SET value=json_set(value,'$.touched',?) WHERE key=?").run(now, claimKey(hash))
        .changes > 0
    );
  }
  private charge(principal: string, bytes: number) {
    const q = this.quotas,
      held = (where: string, ...args: string[]) =>
        this.db
          .query(
            `SELECT COUNT(*) AS n,COALESCE(SUM(a.bytes),0) AS bytes FROM sync_audio a ${CLAIMED} WHERE a.ready=0 AND ${where}`,
          )
          .get(...args) as {n: number; bytes: number};
    const mine = held(`${PRINCIPAL}=?`, principal),
      all = held(`${PRINCIPAL} IS NOT NULL`);
    if (mine.n >= q.principalUnreadyManifests)
      throw quotaExceeded(
        'count',
        `Finish or abandon an unfinished upload first: this credential already has ${mine.n} incomplete uploads.`,
        {limit: q.principalUnreadyManifests, scope: 'principal'},
      );
    if (all.n >= q.totalUnreadyManifests)
      throw quotaExceeded(
        'count',
        'Too many agent uploads are incomplete on this service. Try again after they finish or expire.',
        {limit: q.totalUnreadyManifests, scope: 'service'},
      );
    if (mine.bytes + bytes > q.principalUnverifiedBytes)
      throw quotaExceeded(
        'bytes',
        'This upload would exceed the unverified storage allowed for this credential. Finish earlier uploads first.',
        {limit: q.principalUnverifiedBytes, held: mine.bytes, requested: bytes, scope: 'principal'},
      );
    if (all.bytes + bytes > q.totalUnverifiedBytes)
      throw quotaExceeded(
        'bytes',
        'This upload would exceed the unverified storage allowed for agents on this service. Try again after other uploads finish or expire.',
        {limit: q.totalUnverifiedBytes, requested: bytes, scope: 'service'},
      );
  }
  path(id: string) {
    return join(this.dir, 'blobs', sha.parse(id) + '.wav');
  }
  /**
   * Registers (or resumes) an upload. `principal` names the agent whose quota pays for a new unready
   * manifest; `null` is unmetered (owner). When omitted, owner-capable callers (`mayReplaceUnverified`)
   * are unmetered and everyone else shares the unnamed agent bucket.
   *
   * `duration` is PCM frames ÷ sample rate; a value within `DURATION_TOLERANCE` of an existing
   * manifest is the same identity. Verified audio is immutable: registering the identical file again
   * (same bytes, parts and duration within tolerance) returns its status, with its measured duration;
   * any other metadata for it is refused, naming the measured duration. An unverified manifest
   * may be corrected by the owner, by the credential that began it, or by anyone once its claim
   * lapsed: a duration-only correction keeps the uploaded parts; other changes start a new generation.
   */
  async begin(value: unknown, mayReplaceUnverified = false, principal?: string | null) {
    const v = manifest.parse(value),
      meter = principal === undefined ? (mayReplaceUnverified ? null : UNNAMED_AGENT) : principal;
    const generation = this.db
      .transaction(() => {
        const old = this.row(v.hash),
          sameFile = old && old.bytes === v.bytes && old.chunks === JSON.stringify(v.chunks),
          changed = old && (!sameFile || !durationMatches(old.duration, v.duration));
        if (changed) {
          if (old.ready)
            throw new Error(
              sameFile
                ? `Audio identity was reused with different metadata: this file is already verified, measuring ${old.duration} s (PCM frames ÷ sample rate). Begin again with that duration to read its status.`
                : 'Audio identity was reused with different metadata.',
            );
          if (!mayReplaceUnverified && !this.mayReplace(old.hash, meter))
            throw new Error(
              'Audio identity was reused with different metadata while another credential is uploading it.',
            );
          if (sameFile)
            // Only the declared duration was wrong: the retained parts are still the same bytes.
            this.db.query('UPDATE sync_audio SET duration=? WHERE hash=?').run(v.duration, v.hash);
          else {
            // Corrected metadata replaces the pending manifest; its parts restart in a new generation.
            this.db
              .query('UPDATE sync_audio SET bytes=?,duration=?,chunks=?,generation=generation+1 WHERE hash=?')
              .run(v.bytes, v.duration, JSON.stringify(v.chunks), v.hash);
            // The claim's quota was charged for the old size: charge the corrected one afresh.
            this.release(v.hash);
          }
        } else
          this.db
            .query('INSERT OR IGNORE INTO sync_audio(hash,bytes,duration,chunks) VALUES(?,?,?,?)')
            .run(v.hash, v.bytes, v.duration, JSON.stringify(v.chunks));
        const current = this.row(v.hash)!;
        this.claim(current, meter);
        return current.ready ? null : current.generation;
      })
      .immediate();
    // Verified audio takes no parts, so re-registering it leaves no empty part folder behind.
    if (generation !== null) await mkdir(join(this.dir, 'parts', v.hash, String(generation)), {recursive: true});
    return this.status(v.hash);
  }
  /**
   * Whether `principal` may replace the unverified manifest `hash`: it began it, or nobody holds it.
   * The shared unnamed-agent bucket never proves who began an upload.
   */
  private mayReplace(hash: string, principal: string | null) {
    const claim = this.db.query('SELECT value FROM settings WHERE key=?').get(claimKey(hash)) as {
      value: string;
    } | null;
    if (!claim) return true;
    const holder = (JSON.parse(claim.value) as {principal: string | null}).principal;
    return holder !== null && holder !== UNNAMED_AGENT && holder === principal;
  }
  /** Downloads read the verified blob. Checking every retained upload part on each range or
   * part request would turn an N-part download into N² synchronous filesystem checks. */
  downloadInfo(id: string) {
    const v = this.row(id);
    if (!v) throw new Error('Audio manifest not registered.');
    return this.readyManifest(v);
  }
  /** Batched download/readiness check for up to 500 hashes in one SQLite query (no part scans). */
  downloadManifests(ids: readonly string[]) {
    const unique = [...new Set(ids.map(id => sha.parse(id)))];
    if (!unique.length) return {} as Record<string, ReturnType<AudioStore['downloadInfo']>>;
    const placeholders = unique.map(() => '?').join(','),
      rows = this.db.query(`SELECT * FROM sync_audio WHERE hash IN (${placeholders})`).all(...unique) as (Omit<
        Manifest,
        'chunks'
      > & {ready: number; chunks: string; generation: number})[];
    const items: Record<string, ReturnType<AudioStore['downloadInfo']>> = {};
    for (const v of rows) items[v.hash] = this.readyManifest(v);
    return items;
  }
  private readyManifest(v: Omit<Manifest, 'chunks'> & {ready: number; chunks: string; generation: number}) {
    let ready = false;
    try {
      ready = !!v.ready && statSync(this.path(v.hash)).size === v.bytes;
    } catch {}
    return {...v, chunks: JSON.parse(v.chunks) as string[], parts: Math.ceil(v.bytes / CHUNK), ready};
  }
  status(id: string) {
    const v = this.downloadInfo(id);
    const present = (
      this.db
        .query('SELECT part FROM sync_audio_parts WHERE hash=? AND generation=? ORDER BY part')
        .all(v.hash, v.generation) as {part: number}[]
    )
      .map(p => p.part)
      .filter(part => {
        try {
          return (
            statSync(join(this.dir, 'parts', id, String(v.generation), String(part))).size ===
            Math.min(CHUNK, v.bytes - part * CHUNK)
          );
        } catch {
          return false;
        }
      });
    return {...v, present};
  }
  async part(id: string, index: number, digest: string, body: Uint8Array, expectedGeneration?: number) {
    const v = this.row(id);
    if (!v) throw new Error('Register the audio before uploading.');
    if (expectedGeneration !== undefined && v.generation !== expectedGeneration)
      throw new Error('Audio upload restarted. Refresh its manifest.');
    sha.parse(digest);
    if (!Number.isSafeInteger(index) || index < 0 || index >= Math.ceil(v.bytes / CHUNK))
      throw new Error('Invalid audio part.');
    if (JSON.parse(v.chunks)[index] !== digest) throw new Error('Audio part does not match its declared identity.');
    const size = Math.min(CHUNK, v.bytes - index * CHUNK);
    if (body.byteLength !== size) throw new Error('Audio part is incomplete or exceeds its bound.');
    if (createHash('sha256').update(body).digest('hex') !== digest) throw new Error('Audio part digest mismatch.');
    // A verified blob already holds these bytes, and its parts may have been swept: nothing to store.
    if (v.ready) return this.status(id);
    const old = this.db
      .query('SELECT digest,bytes FROM sync_audio_parts WHERE hash=? AND generation=? AND part=?')
      .get(id, v.generation, index) as {digest: string; bytes: number} | null;
    if (old && (old.digest !== digest || old.bytes !== size)) throw new Error('A retained audio part is immutable.');
    if (!existsSync(join(this.dir, 'parts', id, String(v.generation))))
      throw new Conflict('This upload expired after inactivity. Begin it again to resume.', {code: 'upload_expired'});
    const target = join(this.dir, 'parts', id, String(v.generation), String(index)),
      temp = target + '.' + randomUUID();
    try {
      await writeFile(temp, body, {flag: 'wx'});
      this.db
        .transaction(() => {
          if (this.row(id)!.generation !== v.generation)
            throw new Error('Audio upload restarted. Refresh its manifest.');
          renameSync(temp, target);
          this.db
            .query('INSERT OR IGNORE INTO sync_audio_parts VALUES(?,?,?,?,?)')
            .run(id, v.generation, index, digest, size);
          this.touch(id);
        })
        .immediate();
    } finally {
      await rm(temp, {force: true});
    }
    return this.status(id);
  }
  assertReady(hash: string, bytes: number, duration: number) {
    const info = this.downloadInfo(hash);
    if (!info.ready || info.bytes !== bytes || !durationMatches(info.duration, duration))
      throw new Error('Upload and verify every referenced recording before publishing.');
  }
  async registerFile(source: string, expectedDuration: number) {
    await mkdir(join(this.dir, 'blobs'), {recursive: true});
    const staging = join(this.dir, 'blobs', 'incoming-' + randomUUID() + '.wav');
    try {
      try {
        await link(source, staging);
      } catch {
        await copyFile(source, staging);
      }
      const whole = createHash('sha256');
      let piece = createHash('sha256'),
        inPiece = 0,
        bytes = 0;
      const chunks: string[] = [];
      for await (const chunk of createReadStream(staging)) {
        const data = chunk as Buffer;
        bytes += data.length;
        if (bytes > LIMIT) throw new Error('This recording exceeds the 800 MiB sync limit.');
        whole.update(data);
        let at = 0;
        while (at < data.length) {
          const count = Math.min(CHUNK - inPiece, data.length - at);
          piece.update(data.subarray(at, at + count));
          at += count;
          inPiece += count;
          if (inPiece === CHUNK) {
            chunks.push(piece.digest('hex'));
            piece = createHash('sha256');
            inPiece = 0;
          }
        }
      }
      if (inPiece) chunks.push(piece.digest('hex'));
      const hash = whole.digest('hex'),
        metadata = await this.verify(staging);
      if (!Number.isFinite(expectedDuration) || !durationMatches(metadata.duration, expectedDuration))
        throw new Error('The existing recording no longer matches its episode.');
      const started = await this.begin({hash, bytes, duration: metadata.duration, chunks}, true);
      this.db
        .transaction(() => {
          if (this.row(hash)!.generation !== started.generation)
            throw new Error('Audio upload restarted. Refresh its manifest.');
          renameSync(staging, this.path(hash));
          this.db.query('UPDATE sync_audio SET ready=1 WHERE hash=?').run(hash);
          this.release(hash);
        })
        .immediate();
      return this.status(hash);
    } finally {
      await rm(staging, {force: true});
    }
  }
  /** Whether the blob for `id` has exactly `bytes` bytes and hashes to `id`. */
  private async blobIntact(id: string, bytes: number) {
    try {
      let seen = 0;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(this.path(id))) {
        seen += (chunk as Buffer).length;
        if (seen > bytes) return false;
        hash.update(chunk as Buffer);
      }
      return seen === bytes && hash.digest('hex') === id;
    } catch {
      return false;
    }
  }
  /**
   * Explicit integrity check, never generation. A damaged blob is rebuilt from its retained parts
   * while they are kept (see `sweepStale`); after that its original must be uploaded again.
   */
  async repair(id: string) {
    const v = this.status(id);
    let valid = false;
    try {
      valid = await this.blobIntact(id, v.bytes);
      if (valid) {
        const metadata = await this.verify(this.path(id));
        valid = durationMatches(metadata.duration, v.duration);
      }
    } catch {}
    if (valid) {
      if (!this.db.query('UPDATE sync_audio SET ready=1 WHERE hash=? AND generation=?').run(id, v.generation).changes)
        throw new Error('Audio upload restarted. Refresh its manifest.');
      this.release(id);
      return this.status(id);
    }
    if (!this.db.query('UPDATE sync_audio SET ready=0 WHERE hash=? AND generation=?').run(id, v.generation).changes)
      throw new Error('Audio upload restarted. Refresh its manifest.');
    if (v.present.length === v.parts) return this.finish(id, v.generation);
    throw new Error(
      'The cloud copy needs its verified original uploaded again. Existing branches and recordings are retained; no generation was requested.',
    );
  }
  async finish(id: string, expectedGeneration?: number) {
    const v = this.status(id);
    if (expectedGeneration !== undefined && v.generation !== expectedGeneration)
      throw new Error('Audio upload restarted. Refresh its manifest.');
    if (v.ready) return v;
    if (v.present.length !== v.parts) throw new Error('Audio upload is incomplete.');
    await mkdir(join(this.dir, 'blobs'), {recursive: true});
    const target = this.path(id),
      temp = target + '.' + randomUUID(),
      output = await open(temp, 'wx');
    let bytes = 0;
    const hash = createHash('sha256');
    try {
      for (let i = 0; i < v.parts; i++) {
        const partHash = createHash('sha256');
        let partBytes = 0;
        try {
          for await (const chunk of createReadStream(join(this.dir, 'parts', id, String(v.generation), String(i)))) {
            const b = chunk as Buffer;
            bytes += b.length;
            partBytes += b.length;
            if (bytes > v.bytes) throw new Error('Audio exceeds its declared bound.');
            hash.update(b);
            partHash.update(b);
            let at = 0;
            while (at < b.length) {
              const w = await output.write(b, at, b.length - at);
              if (!w.bytesWritten) throw new Error('Audio staging write made no progress.');
              at += w.bytesWritten;
            }
          }
          if (partBytes !== Math.min(CHUNK, v.bytes - i * CHUNK) || partHash.digest('hex') !== v.chunks[i])
            throw new Error('Retained audio part digest mismatch.');
        } catch (error) {
          this.db
            .query('DELETE FROM sync_audio_parts WHERE hash=? AND generation=? AND part=?')
            .run(id, v.generation, i);
          throw error;
        }
      }
      await output.sync();
      await output.close();
      if (bytes !== v.bytes || hash.digest('hex') !== id) throw new Error('Complete audio digest mismatch.');
      const metadata = await this.verify(temp);
      if (!durationMatches(metadata.duration, v.duration))
        throw new Error(
          `Audio duration does not match: declared ${v.duration} s, measured ${metadata.duration} s (frames ÷ sample rate; tolerance ${DURATION_TOLERANCE} s). Begin the upload again with the measured duration; the same hash replaces this unfinished manifest.`,
        );
      this.db
        .transaction(() => {
          if (this.row(id)!.generation !== v.generation)
            throw new Error('Audio upload restarted. Refresh its manifest.');
          renameSync(temp, target);
          this.db.query('UPDATE sync_audio SET ready=1,duration=? WHERE hash=?').run(metadata.duration, id);
          this.release(id);
        })
        .immediate();
      return this.status(id);
    } finally {
      await output.close().catch(() => {});
      await rm(temp, {force: true});
    }
  }
  private release(hash: string) {
    this.db.query('DELETE FROM settings WHERE key=?').run(claimKey(hash));
  }
  /** Quota held by unready uploads: per principal (NULL = owner) with counts and declared bytes. */
  usage() {
    return this.db
      .query(
        `SELECT ${PRINCIPAL} AS principal,COUNT(*) AS manifests,COALESCE(SUM(a.bytes),0) AS bytes FROM sync_audio a ${CLAIMED} WHERE a.ready=0 GROUP BY 1 ORDER BY 1`,
      )
      .all() as {principal: string | null; manifests: number; bytes: number}[];
  }
  /**
   * Deletes the retained parts of unready uploads idle for `staleAfterMs` and releases their quota.
   * Manifest rows stay, so `begin` resumes them (re-reserving quota). Also removes orphaned part
   * directories and interrupted staging files. Ready audio is never touched; its parts go once they
   * are idle for `verifiedPartsAfterMs` and the blob still hashes to its identity, since the blob is the copy
   * that serves, renders and uploads, and the parts are only a duplicate on the same disk.
   */
  async sweepStale(now = Date.now()): Promise<SweepResult> {
    const cutoff = now - this.quotas.staleAfterMs,
      result: SweepResult = {removed: [], bytes: 0};
    const rows = this.db
      .query(`SELECT a.hash AS hash,${TOUCHED} AS touched FROM sync_audio a LEFT ${CLAIMED} WHERE a.ready=0`)
      .all() as {hash: string; touched: number | null}[];
    for (const row of rows) {
      const folder = join(this.dir, 'parts', row.hash),
        touched = row.touched ?? (await latestChange(folder));
      if (touched === undefined || touched >= cutoff) continue;
      const released = this.db
        .transaction(() => {
          const current = this.row(row.hash),
            claim = this.db
              .query("SELECT json_extract(value,'$.touched') AS touched FROM settings WHERE key=?")
              .get(claimKey(row.hash)) as {touched: number} | null;
          if (!current || current.ready || (claim && claim.touched >= cutoff)) return false;
          this.db.query('DELETE FROM sync_audio_parts WHERE hash=?').run(row.hash);
          this.release(row.hash);
          return true;
        })
        .immediate();
      if (!released) continue;
      result.bytes += await pathBytes(folder);
      await rm(folder, {recursive: true, force: true});
      result.removed.push(row.hash);
    }
    const verifiedCutoff = now - this.quotas.verifiedPartsAfterMs;
    for (const name of await readdir(join(this.dir, 'parts')).catch(() => [] as string[])) {
      const v = sha.safeParse(name).success ? this.row(name) : null;
      if (!v?.ready) continue;
      const folder = join(this.dir, 'parts', name),
        touched = await latestChange(folder);
      if (touched === undefined || touched >= verifiedCutoff || !(await this.blobIntact(name, v.bytes))) continue;
      const bytes = await pathBytes(folder);
      // Synchronous, so no begin/part/repair can run between the re-check and the delete. A row that
      // is no longer ready, or a blob of the wrong size, means finish or repair may still need the parts.
      const removed = this.db
        .transaction(() => {
          const current = this.row(name);
          if (!current?.ready) return false;
          try {
            if (statSync(this.path(name)).size !== current.bytes) return false;
          } catch {
            return false;
          }
          this.db.query('DELETE FROM sync_audio_parts WHERE hash=?').run(name);
          rmSync(folder, {recursive: true, force: true});
          return true;
        })
        .immediate();
      if (!removed) continue;
      result.bytes += bytes;
      result.removed.push(name);
    }
    const orphans = await sweepStaleEntries(
      join(this.dir, 'parts'),
      cutoff,
      name => sha.safeParse(name).success && !this.db.query('SELECT 1 FROM sync_audio WHERE hash=?').get(name),
    );
    const staging = await sweepStaleEntries(
      join(this.dir, 'blobs'),
      cutoff,
      name => name.startsWith('incoming-') || UUID_SUFFIX.test(name),
    );
    for (const extra of [orphans, staging]) {
      result.removed.push(...extra.removed);
      result.bytes += extra.bytes;
    }
    return result;
  }
}
