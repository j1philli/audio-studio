/** Idempotent public music imports retain credits and verified stereo audio together. */
import {z} from 'zod';
import {join} from 'node:path';
import {mkdir, rm, writeFile, rename} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {musicCredit, ownerLicense, publicLink, type MusicCredit} from '../studio/creative-resources';
import type {MusicReference} from '../studio/script';
import type {Store} from './store';
import type {AudioStore} from './sync-audio';
import {resolveMusic, searchMusic} from './music-discovery';
import {publicAudioResponse} from './public-audio';
import {downloadMedia, processMedia} from './media';
import {LoudnessCache, measureEnvelope, measureSlots} from './loudness';
import {addMusicHiddenTables} from './migrations';
import {NotFound, Conflict, Forbidden} from './errors';
import type {TrackEnvelope} from '../studio/music-loops';
import type {HTTPTransport} from './providers/http-result';
import {
  HourlyWindow,
  MUSIC_IMPORT_QUOTAS,
  quotaExceeded,
  sweepStaleEntries,
  type ImportQuotas,
  type SweepResult,
} from './quotas';
const input = z.object({id: z.string().uuid(), requestKey: z.string().min(1).max(128)}).strict();
const sha = z.string().regex(/^[a-f0-9]{64}$/, 'Use the SHA-256 of a finished sync audio upload.');
export const LICENSE_DOCUMENT_BYTES = 4 * 1024 * 1024;
/** The owner's own licensed track: a finished sync audio upload plus its license record. */
export const ownerMusicInput = z
  .object({
    requestKey: z.string().min(1).max(128),
    audioHash: sha,
    title: z.string().trim().min(1).max(300),
    creator: z.string().trim().max(300).default(''),
    source: publicLink.optional(),
    attribution: z.string().max(4000).default(''),
    license: z
      .object({
        licensor: z.string().trim().min(1).max(300),
        name: z.string().trim().min(1).max(160),
        type: z.enum(['library', 'sync', 'commissioned', 'owned', 'creative-commons', 'other']).default('library'),
        url: publicLink.optional(),
        excerpt: z.string().max(4000).optional(),
        territory: z.string().trim().max(160).optional(),
        expires: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a YYYY-MM-DD date.')
          .optional(),
      })
      .strict(),
    document: z
      .object({
        name: z.string().trim().min(1).max(200),
        contentType: z.enum(['application/pdf', 'text/plain', 'image/png', 'image/jpeg']),
        data: z
          .string()
          .max(Math.ceil((LICENSE_DOCUMENT_BYTES * 4) / 3) + 4)
          .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'Send the license document as base64.'),
      })
      .strict()
      .optional(),
  })
  .strict();
export type MusicLibraryItem = {
  id: string;
  source: 'owner' | 'openverse';
  /** The catalog source id (Openverse) or the item id (owner). */
  catalog: string;
  title: string;
  creator: string;
  duration: number;
  license: string;
  licenseURL: string;
  attribution: string;
  ownerLicense: MusicCredit['ownerLicense'] | null;
  audio: {hash: string; bytes: number};
  /** Integrated loudness (LUFS, null when silent) and true peak at unity; null until measured. */
  loudness: {integrated: number | null; truePeak: number | null} | null;
};
/** What is stored with a retained music record: integrated loudness and true peak at unity. */
type StoredLoudness = {integrated: number | null; truePeak: number | null};
const signatures: Record<string, (b: Uint8Array) => boolean> = {
  'application/pdf': b => new TextDecoder().decode(b.subarray(0, 5)) === '%PDF-',
  'image/png': b => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/jpeg': b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'text/plain': b => {
    try {
      new TextDecoder('utf-8', {fatal: true}).decode(b);
      return !b.includes(0);
    } catch {
      return false;
    }
  },
};
export class MusicLibrary {
  private flights = new Map<string, Promise<any>>();
  private searches: number[] = [];
  readonly quotas: Readonly<ImportQuotas>;
  private requests: HourlyWindow;
  /** Loudness by audio content (`blob:<sha256>`), shared with level matching on cloud versions. */
  readonly loudness: LoudnessCache;
  /** Round 4: measures a track's loudness envelope (loop ends, heard loudness, peaks). Swappable for tests. */
  envelopeOf: (path: string, timeoutMs: number) => Promise<TrackEnvelope> = measureEnvelope;
  private envelopeFailed = new Map<string, number>();
  constructor(
    private readonly store: Store,
    private readonly audio: AudioStore,
    private readonly transport: HTTPTransport = fetch,
    private readonly download: (url: string) => Promise<Response> = publicAudioResponse,
    quotas: Partial<ImportQuotas> = {},
  ) {
    this.quotas = {...MUSIC_IMPORT_QUOTAS, ...quotas};
    this.requests = new HourlyWindow(this.quotas.requestsPerHour);
    this.loudness = new LoudnessCache(store.db);
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS music_imports(key TEXT PRIMARY KEY,catalog TEXT NOT NULL,id TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT NOT NULL);',
    );
    addMusicHiddenTables(store.db);
  }
  /** Openverse imports of one catalog recording share the first ready library row. Owner ids are distinct. */
  private libraryId(id: string) {
    const row = this.store.db
      .query(
        `SELECT id FROM music_imports WHERE status='ready' AND result IS NOT NULL AND catalog NOT LIKE 'owner:%'
       AND catalog=(SELECT catalog FROM music_imports WHERE id=? LIMIT 1) ORDER BY rowid LIMIT 1`,
      )
      .get(id) as {id: string} | null;
    return row?.id ?? id;
  }
  /** Ids of hidden tracks (music_hidden). */
  hiddenIds(): Set<string> {
    return new Set(
      (this.store.db.query('SELECT track FROM music_hidden').all() as {track: string}[]).map(r => r.track),
    );
  }
  /** True when the track was taken out of the library with hide_music_track. */
  isHidden(id: string): boolean {
    return !!this.store.db.query('SELECT 1 FROM music_hidden WHERE track=?').get(this.libraryId(id));
  }
  /** An Openverse catalog recording can be retained under several distinct audio paths. */
  recordingSources(id: string): Set<string> {
    const rows = this.store.db
      .query(
        `SELECT json_extract(result,'$.src') AS src FROM music_imports
       WHERE status='ready' AND result IS NOT NULL AND (id=? OR
       (catalog NOT LIKE 'owner:%' AND catalog=(SELECT catalog FROM music_imports WHERE id=? LIMIT 1)))`,
      )
      .all(id, id) as {src: string}[];
    return new Set(rows.map(r => r.src));
  }
  /**
   * Soft-hides (or unhides) a retained track: it leaves library(), references() and owner search, while
   * record() keeps returning it so versions that already play it still read and render. Unknown ids are
   * refused (track_not_found). An owner can adopt an agent hide, retaining the original hidden time.
   */
  setHidden(
    id: string,
    hidden: boolean,
    by: {kind: 'owner' | 'agent'; id: string; label: string},
    reason = '',
    now = Date.now(),
  ) {
    return this.store.db
      .transaction(() => {
        const libraryId = this.libraryId(id),
          record = this.record(libraryId);
        if (!record)
          throw new NotFound('No retained music track has this id. See list_music_library.', {code: 'track_not_found'});
        const prior = this.store.db
          .query('SELECT hidden_at,by_kind FROM music_hidden WHERE track=?')
          .get(libraryId) as {hidden_at: number; by_kind: string} | null;
        if (!hidden) {
          if (prior?.by_kind === 'owner' && by.kind !== 'owner')
            throw new Forbidden('Only the owner can restore a track the owner hid.', {code: 'owner_hidden'});
          if (prior) this.store.db.query('DELETE FROM music_hidden WHERE track=?').run(libraryId);
          return {record, changed: !!prior, hiddenAt: null};
        }
        const changed = !prior || (prior.by_kind === 'agent' && by.kind === 'owner');
        const hiddenAt = prior?.hidden_at ?? now;
        if (changed)
          this.store.db
            .query(
              'INSERT OR REPLACE INTO music_hidden(track,hidden_at,by_kind,by_id,by_label,reason) VALUES(?,?,?,?,?,?)',
            )
            .run(libraryId, hiddenAt, by.kind, by.id, by.label, reason);
        return {record, changed, hiddenAt};
      })
      .immediate();
  }
  private assertCatalogVisible(catalog: string) {
    if (this.store.db.query('SELECT 1 FROM music_imports JOIN music_hidden ON id=track WHERE catalog=?').get(catalog))
      throw new Conflict('This music source is hidden. Unhide the retained track first.', {code: 'track_hidden'});
  }
  async search(value: unknown) {
    const now = Date.now();
    this.searches = this.searches.filter(t => t > now - 60000);
    if (this.searches.length >= 30)
      throw new Error('Music search reached its per-minute limit. Saved sources remain available.');
    this.searches.push(now);
    const result = await searchMusic(value, this.transport);
    const hidden = new Set(
      (
        this.store.db.query('SELECT catalog FROM music_imports JOIN music_hidden ON id=track').all() as {
          catalog: string;
        }[]
      ).map(r => r.catalog),
    );
    return {...result, items: result.items.filter(i => !hidden.has(i.id))};
  }
  async import(value: unknown) {
    const v = input.parse(value),
      owned = this.record(v.id);
    // The owner's own tracks are already retained: importing one by its id just returns it (the app's preview path).
    if (owned?.credit.catalog === 'owner') {
      if (this.isHidden(v.id)) throw new Conflict('This track is hidden.', {code: 'track_hidden'});
      return owned;
    }
    const row = this.store.db
      .transaction(() => {
        const prior = this.store.db.query('SELECT * FROM music_imports WHERE key=?').get(v.requestKey) as {
          catalog: string;
          id: string;
          result: string | null;
        } | null;
        if (prior) {
          if (prior.catalog !== v.id) throw new Error('This import request already names a different music source.');
          if (prior.result) return prior;
        }
        this.assertCatalogVisible(v.id);
        if (prior) return prior;
        if ((this.store.db.query('SELECT COUNT(*) AS n FROM music_imports').get() as {n: number}).n >= 1000)
          throw new Error('The service music library reached 1,000 retained imports. Existing sources are preserved.');
        const retained = this.retainedBytes();
        if (retained >= this.quotas.retainedBytes)
          throw quotaExceeded(
            'bytes',
            'The service music library reached its storage allowance. Existing sources are preserved.',
            {limit: this.quotas.retainedBytes, held: retained},
          );
        this.requests.take('Music import');
        const id = crypto.randomUUID();
        this.store.db
          .query('INSERT INTO music_imports VALUES(?,?,?,?,NULL,?)')
          .run(v.requestKey, v.id, id, 'queued', '');
        return {catalog: v.id, id, result: null};
      })
      .immediate();
    if (row.result) return JSON.parse(row.result);
    const running = this.flights.get(v.requestKey);
    if (running) return running;
    if (this.flights.size >= 2)
      throw new Error('Two music imports are already processing. Resume this saved request when one finishes.');
    const task = this.perform(v, row.id).finally(() => {
      if (this.flights.get(v.requestKey) === task) this.flights.delete(v.requestKey);
    });
    this.flights.set(v.requestKey, task);
    return task;
  }

  private async perform(v: z.infer<typeof input>, id: string) {
    const folder = join(this.store.dir, 'music-imports'),
      attempt = id + '-' + crypto.randomUUID(),
      raw = join(folder, attempt + '.raw'),
      wav = join(folder, attempt + '.wav');
    await mkdir(folder, {recursive: true});
    try {
      this.store.db
        .query('UPDATE music_imports SET status=?,error=? WHERE key=? AND result IS NULL')
        .run('downloading', '', v.requestKey);
      const candidate = await resolveMusic(v.id, this.transport),
        response = await this.download(candidate.download);
      if (!response.ok) throw new Error('The original music recording is unavailable.');
      await downloadMedia(response, raw, 64 * 1024 * 1024, 180000);
      this.store.db
        .query('UPDATE music_imports SET status=? WHERE key=? AND result IS NULL')
        .run('normalizing', v.requestKey);
      const project = await processMedia(raw, wav, 'tools/audio_metadata.py', {
          seconds: 3600,
          stereo: true,
          processMs: 600000,
        }),
        file = await this.audio.registerFile(wav, project.duration),
        loudness = await this.measure(file.hash, wav),
        envelope = await this.envelope(file.hash, wav),
        result = {
          id,
          src: 'app:/data/recordings/' + id + '.wav',
          duration: project.duration,
          peaks: project.peaks,
          credit: candidate.credit,
          audio: {hash: file.hash, bytes: file.bytes, duration: file.duration, chunks: file.chunks},
          ...(loudness ? {loudness} : {}),
          ...(envelope ? {envelope} : {}),
        };
      return this.store.db
        .transaction(() => {
          const prior = this.store.db.query('SELECT result FROM music_imports WHERE key=?').get(v.requestKey) as {
            result: string | null;
          };
          if (prior.result) return JSON.parse(prior.result);
          // An older import finishing after a hide would otherwise become the first ready catalog row.
          this.assertCatalogVisible(v.id);
          this.store.db
            .query('UPDATE music_imports SET status=?,result=?,error=? WHERE key=?')
            .run('ready', JSON.stringify(result), '', v.requestKey);
          return result;
        })
        .immediate();
    } catch (e) {
      const prior = this.store.db.query('SELECT result FROM music_imports WHERE key=?').get(v.requestKey) as {
        result: string | null;
      };
      if (prior.result) return JSON.parse(prior.result);
      this.store.db
        .query('UPDATE music_imports SET status=?,error=? WHERE key=? AND result IS NULL')
        .run('failed', (e as Error).message.slice(0, 1000), v.requestKey);
      throw e;
    } finally {
      await Promise.all([rm(raw, {force: true}), rm(wav, {force: true})]);
    }
  }
  /** Integrated loudness and true peak of retained audio (by content), or null when measuring failed. */
  private async measure(hash: string, path: string): Promise<StoredLoudness | null> {
    const m = await this.loudness.ensure('blob:' + hash, path);
    return m ? {integrated: m.integrated, truePeak: m.truePeak} : null;
  }
  /** Round 4: the loudness envelope of retained audio, or null when measuring failed (retried after a minute). */
  private async envelope(hash: string, path: string): Promise<TrackEnvelope | null> {
    if ((this.envelopeFailed.get(hash) ?? 0) > Date.now() - 60_000) return null;
    // One measurement per track at a time, inside the service-wide measurement slots (R4 gap 11).
    let flight = this.envelopeFlights.get(hash);
    if (!flight) {
      flight = measureSlots
        .run(() => this.envelopeOf(path, 300_000))
        .then(
          envelope => {
            this.envelopeFailed.delete(hash);
            return envelope;
          },
          () => {
            this.envelopeFailed.set(hash, Date.now());
            return null;
          },
        )
        .finally(() => this.envelopeFlights.delete(hash));
      this.envelopeFlights.set(hash, flight);
    }
    return flight;
  }
  private envelopeFlights = new Map<string, Promise<TrackEnvelope | null>>();
  /**
   * Lazy backfill: measures a retained item imported before loudness (round 3) or its envelope (round 4) was
   * stored, and saves it with the record. Returns the stored loudness (null when it cannot be measured now).
   */
  async ensureLoudness(id: string): Promise<StoredLoudness | null> {
    const record = this.record(id);
    if (!record) return null;
    if (record.loudness && record.envelope) return record.loudness;
    let path: string;
    try {
      path = this.audio.path(record.audio.hash);
    } catch {
      return record.loudness ?? null;
    }
    if (!existsSync(path)) return record.loudness ?? null;
    if (!record.envelope) {
      const envelope = await this.envelope(record.audio.hash, path);
      if (envelope)
        this.store.db
          .query(
            "UPDATE music_imports SET result=json_set(result,'$.envelope',json(?)) WHERE id=? AND result IS NOT NULL AND json_extract(result,'$.envelope') IS NULL",
          )
          .run(JSON.stringify(envelope), id);
    }
    if (record.loudness) return record.loudness;
    const loudness = await this.measure(record.audio.hash, path);
    if (loudness)
      this.store.db
        .query(
          "UPDATE music_imports SET result=json_set(result,'$.loudness',json(?)) WHERE id=? AND result IS NOT NULL AND json_extract(result,'$.loudness') IS NULL",
        )
        .run(JSON.stringify(loudness), id);
    return loudness;
  }
  /** Backfills up to `limit` retained items that have no loudness yet (list_music_library calls it). */
  async backfillLoudness(limit = 25, includeHidden = false) {
    let measured = 0;
    for (const item of this.library(includeHidden))
      if (!item.loudness && measured < limit) {
        await this.ensureLoudness(item.id);
        measured++;
      }
    return measured;
  }
  /** Verified bytes retained by completed imports (each import counted once per request key). */
  retainedBytes() {
    return (
      this.store.db
        .query(
          "SELECT COALESCE(SUM(json_extract(result,'$.audio.bytes')),0) AS n FROM music_imports WHERE result IS NOT NULL",
        )
        .get() as {n: number}
    ).n;
  }
  /** Removes staging files left by interrupted imports (a live import finishes well within `staleAfterMs`). */
  sweepStale(now = Date.now()): Promise<SweepResult> {
    return sweepStaleEntries(join(this.store.dir, 'music-imports'), now - this.quotas.staleAfterMs, name =>
      /\.(raw|wav)$/.test(name),
    );
  }
  /**
   * Every retained music item (Openverse imports and owner tracks), oldest first, one per source. Hidden
   * tracks are left out unless `includeHidden` (record() still returns them).
   */
  library(includeHidden = false): MusicLibraryItem[] {
    const hidden = includeHidden ? new Set<string>() : this.hiddenIds(),
      rows = this.store.db
        .query("SELECT result FROM music_imports WHERE result IS NOT NULL AND status='ready' ORDER BY rowid")
        .all() as {result: string}[],
      seen = new Set<string>(),
      items: MusicLibraryItem[] = [];
    for (const row of rows) {
      let value: any;
      try {
        value = JSON.parse(row.result);
        value.credit = musicCredit.parse(value.credit);
      } catch {
        continue;
      }
      const credit = value.credit as MusicCredit,
        source = credit.catalog === 'owner' ? 'owner' : 'openverse',
        catalog = source === 'owner' ? value.id : credit.id;
      if (seen.has(catalog)) continue;
      seen.add(catalog);
      if (hidden.has(value.id)) continue;
      items.push({
        id: value.id,
        source,
        catalog,
        title: credit.title,
        creator: credit.creator,
        duration: value.duration,
        license: credit.license + (credit.licenseVersion ? ' ' + credit.licenseVersion : ''),
        licenseURL: credit.licenseURL,
        attribution: credit.attribution,
        ownerLicense: credit.ownerLicense ?? null,
        audio: {hash: value.audio.hash, bytes: value.audio.bytes},
        loudness: value.loudness
          ? {integrated: value.loudness.integrated ?? null, truePeak: value.loudness.truePeak ?? null}
          : null,
      });
    }
    return items;
  }
  /** What a [MUSIC: …] cue may cite: the item id, its catalog source id, or its title. */
  references(includeHidden = false): (MusicReference & {hidden?: boolean})[] {
    const hidden = includeHidden ? this.hiddenIds() : null;
    return this.library(includeHidden).map(i => ({
      ...(hidden?.has(i.id) ? {hidden: true} : {}),
      id: i.id,
      title: i.title,
      catalog: i.catalog,
      source: i.source,
      duration: i.duration,
    }));
  }
  /** The retained import result (src, peaks, credit, audio) for a library item id. */
  record(id: string): {
    id: string;
    src: string;
    duration: number;
    peaks: number[];
    credit: MusicCredit;
    audio: any;
    loudness?: StoredLoudness | null;
    envelope?: TrackEnvelope | null;
  } | null {
    if (!/^[a-f0-9-]{36}$/.test(id)) return null;
    const row = this.store.db
      .query(
        "SELECT result FROM music_imports WHERE id=? AND result IS NOT NULL AND status='ready' ORDER BY rowid LIMIT 1",
      )
      .get(id) as {result: string} | null;
    return row ? JSON.parse(row.result) : null;
  }
  /** Case-insensitive search of the owner's own tracks (title, creator, licensor or license name). */
  searchOwner(query: string) {
    const q = query.trim().toLocaleLowerCase();
    return this.library()
      .filter(i => i.source === 'owner')
      .filter(
        i =>
          !q ||
          [i.title, i.creator, i.license, i.ownerLicense?.licensor ?? ''].some(f => f.toLocaleLowerCase().includes(q)),
      )
      .slice(0, 50);
  }
  licensePath(hash: string) {
    return join(this.store.dir, 'music-licenses', sha.parse(hash));
  }
  /**
   * Imports the owner's own licensed track from a finished sync audio upload (any PCM16 WAV), normalized to
   * stereo PCM like Openverse imports, with its license record and optional license document kept alongside.
   * Idempotent by requestKey; the same key with different content is refused.
   */
  async importOwner(value: unknown) {
    const v = ownerMusicInput.parse(value),
      document = v.document ? Buffer.from(v.document.data, 'base64') : undefined;
    if (document && (document.byteLength === 0 || document.byteLength > LICENSE_DOCUMENT_BYTES))
      throw new Error('Attach a license document of at most 4 MiB.');
    if (document && !signatures[v.document!.contentType](document))
      throw new Error(`The license document is not a valid ${v.document!.contentType} file.`);
    const documentHash = document ? createHash('sha256').update(document).digest('hex') : null,
      record = {
        licensor: v.license.licensor,
        name: v.license.name,
        type: v.license.type,
        ...(v.license.url ? {url: v.license.url} : {}),
        ...(v.license.excerpt?.trim() ? {excerpt: v.license.excerpt} : {}),
        ...(v.license.territory ? {territory: v.license.territory} : {}),
        ...(v.license.expires ? {expires: v.license.expires} : {}),
        ...(document
          ? {
              document: {
                hash: documentHash!,
                bytes: document.byteLength,
                name: v.document!.name,
                contentType: v.document!.contentType,
              },
            }
          : {}),
      };
    ownerLicense.parse(record);
    const fingerprint = createHash('sha256')
        .update(JSON.stringify([v.audioHash, v.title, v.creator, v.source ?? '', v.attribution, record]))
        .digest('hex'),
      catalog = 'owner:' + fingerprint;
    const row = this.store.db
      .transaction(() => {
        const prior = this.store.db.query('SELECT * FROM music_imports WHERE key=?').get(v.requestKey) as {
          catalog: string;
          id: string;
          result: string | null;
        } | null;
        if (prior) {
          if (prior.catalog !== catalog)
            throw new Error('This import request already names a different track or license. Use a new requestKey.');
          return prior;
        }
        if ((this.store.db.query('SELECT COUNT(*) AS n FROM music_imports').get() as {n: number}).n >= 1000)
          throw new Error('The service music library reached 1,000 retained imports. Existing sources are preserved.');
        const retained = this.retainedBytes();
        if (retained >= this.quotas.retainedBytes)
          throw quotaExceeded(
            'bytes',
            'The service music library reached its storage allowance. Existing sources are preserved.',
            {limit: this.quotas.retainedBytes, held: retained},
          );
        const id = crypto.randomUUID();
        this.store.db
          .query('INSERT INTO music_imports VALUES(?,?,?,?,NULL,?)')
          .run(v.requestKey, catalog, id, 'queued', '');
        return {catalog, id, result: null};
      })
      .immediate();
    if (row.result) return JSON.parse(row.result);
    const running = this.flights.get(v.requestKey);
    if (running) return running;
    const task = this.performOwner(v, row.id, record, document, documentHash).finally(() => {
      if (this.flights.get(v.requestKey) === task) this.flights.delete(v.requestKey);
    });
    this.flights.set(v.requestKey, task);
    return task;
  }
  private async performOwner(
    v: z.infer<typeof ownerMusicInput>,
    id: string,
    license: Record<string, unknown>,
    document: Buffer | undefined,
    documentHash: string | null,
  ) {
    const folder = join(this.store.dir, 'music-imports'),
      wav = join(folder, id + '-' + crypto.randomUUID() + '.wav');
    await mkdir(folder, {recursive: true});
    try {
      const upload = (() => {
        try {
          return this.audio.status(v.audioHash);
        } catch {
          return null;
        }
      })();
      if (!upload?.ready)
        throw new Error(
          'Finish the audio upload first: begin_sync_audio_upload, PUT every part, then POST finish. The track must be PCM16 WAV.',
        );
      this.store.db
        .query('UPDATE music_imports SET status=?,error=? WHERE key=? AND result IS NULL')
        .run('normalizing', '', v.requestKey);
      if (document && documentHash) {
        const target = this.licensePath(documentHash);
        if (!existsSync(target)) {
          await mkdir(join(this.store.dir, 'music-licenses'), {recursive: true});
          const temp = target + '.' + crypto.randomUUID();
          await writeFile(temp, document, {flag: 'wx'});
          await rename(temp, target);
        }
      }
      const project = await processMedia(this.audio.path(v.audioHash), wav, 'tools/audio_metadata.py', {
          seconds: 3600,
          stereo: true,
          processMs: 600000,
        }),
        file = await this.audio.registerFile(wav, project.duration),
        credit = musicCredit.parse({
          id,
          catalog: 'owner',
          title: v.title,
          creator: v.creator,
          source: v.source ?? '',
          license: v.license.name,
          licenseVersion: '',
          licenseURL: v.license.url ?? '',
          attribution: v.attribution,
          retrieved: Date.now(),
          ownerLicense: license,
        }),
        loudness = await this.measure(file.hash, wav),
        envelope = await this.envelope(file.hash, wav),
        result = {
          id,
          src: 'app:/data/recordings/' + id + '.wav',
          duration: project.duration,
          peaks: project.peaks,
          credit,
          audio: {hash: file.hash, bytes: file.bytes, duration: file.duration, chunks: file.chunks},
          ...(loudness ? {loudness} : {}),
          ...(envelope ? {envelope} : {}),
        };
      return this.store.db
        .transaction(() => {
          const prior = this.store.db.query('SELECT result FROM music_imports WHERE key=?').get(v.requestKey) as {
            result: string | null;
          };
          if (prior.result) return JSON.parse(prior.result);
          this.store.db
            .query('UPDATE music_imports SET status=?,result=?,error=? WHERE key=?')
            .run('ready', JSON.stringify(result), '', v.requestKey);
          return result;
        })
        .immediate();
    } catch (e) {
      this.store.db
        .query('UPDATE music_imports SET status=?,error=? WHERE key=? AND result IS NULL')
        .run('failed', (e as Error).message.slice(0, 1000), v.requestKey);
      throw e;
    } finally {
      await rm(wav, {force: true});
    }
  }
  status(requestKey: string) {
    const v = z.string().min(1).max(128).parse(requestKey);
    return this.store.db.query('SELECT key,catalog,id,status,error FROM music_imports WHERE key=?').get(v) as {
      key: string;
      catalog: string;
      id: string;
      status: string;
      error: string;
    } | null;
  }
}
