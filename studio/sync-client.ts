import {SYNC_ARCHIVE_BYTES, syncArchiveLimitMessage} from './sync-limits';
/** Durable native sync requests, bounded audio transport, and immutable offline branch cache. */
import {z} from 'zod';
import {stableJSON, freezeArchive, yieldArchive} from './stable-json';
import {mapConcurrent} from './net-retry';
import {nextTurn} from './turns';
import {syncHashAsync, cloudVersionHash, bytesHashAsync, syncJSONBytes} from './sync-hash';
import {currentProject, type Document} from './model';
import {projectIdentity} from './proposals';
import {archiveForSync} from './document-codec';
import {cloudSnapshot, validateCloudSnapshotAsync, snapshotRecordingsAsync, type CloudSnapshot} from './sync-format';
import {canonicalHistoryAsync, historyContent, historyContentAsync} from './sync-origins';
import {canonicalReview} from './sync-review';
import type {Review} from './review';
import type {Storage, NativeModule} from './app.contract.d.ts';
import {sha256Hex} from './hash';
import {downloadBatch, downloadBatches, transferFailure, type BatchFile, type DirectSource} from './download-batch';
import {gate, inOrder, withGate} from './gates';
import {database, rows, sql} from './db';
import {pruneSyncFiles, touchSyncFile} from './sync-prune';
const digest = sha256Hex;
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.string().uuid(),
  entry = z
    .object({
      version: hash,
      label: z.string(),
      device: z.string(),
      created: z.number(),
      published: z.boolean(),
      base: hash.nullable(),
      parents: z.array(hash),
      // From the service's history route (sync-edits.ts): who made it and what became of it. Absent when
      // the service predates it.
      author: z
        .object({kind: z.enum(['agent', 'owner', 'server']), name: z.string().nullable()})
        .strict()
        .optional(),
      state: z.enum(['applied', 'waiting', 'replaced', 'reverted', 'dismissed']).nullable().optional(),
      appliedAs: hash.nullable().optional(),
      replacedBy: hash.nullable().optional(),
      revertedBy: hash.nullable().optional(),
      applies: hash.nullable().optional(),
      inHead: z.boolean().optional(),
    })
    .strict();
export type SyncEntry = z.infer<typeof entry>;
/** What the last automatic update brought: the episode's notice, while the timeline is still at `revision`. */
const arrival = z
  .object({
    version: hash,
    kind: z.enum(['agent', 'owner', 'server']),
    name: z.string(),
    label: z.string(),
    summary: z.string(),
    revision: z.number(),
    at: z.number(),
  })
  .strict();
export type SyncArrival = z.infer<typeof arrival>;
const stateSchema = z
  .object({
    format: z.literal(1),
    source: z.string(),
    service: z.string(),
    device: id,
    base: hash.nullable(),
    head: hash.nullable(),
    shared: z.string(),
    /** documentPrint of the local document when it last matched `base` (automatic sync's "no unshared edits"). */
    sharedDocument: z.string().optional(),
    items: z.array(entry),
    hasMore: z.boolean(),
    next: z.number(),
    progress: z.string(),
    completed: z.number(),
    total: z.number(),
    error: z.string(),
    backups: z
      .array(z.object({id: hash, label: z.string(), revision: z.number().int().nonnegative()}).strict())
      .optional(),
    mergeParents: z.array(hash).max(64).optional(),
    arrival: arrival.nullable().optional(),
    pending: z
      .object({
        requestKey: id,
        base: hash.nullable(),
        label: z.string(),
        fingerprint: z.string(),
        document: z.string().optional(),
        snapshot: cloudSnapshot,
        attempted: z.boolean(),
        parents: z.array(hash).max(64).optional(),
      })
      .nullable(),
  })
  .strict();
export type SyncState = z.infer<typeof stateSchema>;
export type SyncHttp = ((
  path: string,
  init?: RequestInit & {
    exactBodyFrom?: string;
    exactBodyTo?: string;
    exactTimeout?: number;
    exactIndependentHttp?: {maxResponseBytes: number};
  },
) => Promise<Response>) & {
  /** The same service and credential, for the native module's batch downloads (download-batch.ts). */
  direct?: DirectSource;
};
const encoder = new TextEncoder(),
  decoder = new TextDecoder();
export const syncStatePath = (service: string, source: string) =>
  'app:/data/sync-' + digest(stableJSON([service, source])) + '.json';
const branchName = (version: string) => 'sync-branch-' + hash.parse(version) + '.json',
  branchPath = (version: string) => 'app:/data/' + branchName(version);
export const syncValueHash = (value: unknown) => digest(stableJSON(value));
export function syncFingerprint(document: Document, review: Review) {
  const packed = archiveForSync(document),
    normalized = {...packed, states: packed.states.map(s => ({...s, header: {...s.header, showId: ''}}))};
  const {origins, ...semanticReview} = review;
  return digest(stableJSON([normalized, semanticReview]));
}
export async function syncFingerprintAsync(document: Document, review: Review) {
  const packed = archiveForSync(document),
    normalized = {...packed, states: packed.states.map(s => ({...s, header: {...s.header, showId: ''}}))};
  const {origins, ...semanticReview} = review;
  return syncHashAsync([normalized, semanticReview]);
}
export const syncValueHashAsync = syncHashAsync;
/**
 * The edit itself: the current timeline without notes, history, revision or show. Automatic sync decides
 * on this alone, so notes (which sync on their own) and imported history never make a device look edited.
 */
export const documentPrint = (document: Document) => historyContent(currentProject(document));
/** `documentPrint` in bounded turns. */
export const documentPrintAsync = (document: Document) => historyContentAsync(currentProject(document));
export async function syncDevice(storage: Storage) {
  const file = 'app:/data/sync-device.json',
    lock = await gate(storage, 'app:/data/sync-device.lock');
  try {
    try {
      return id.parse(JSON.parse(decoder.decode(await storage.fs.readFile(file))).id);
    } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT') throw e;
    }
    const device = crypto.randomUUID();
    await storage.fs.atomicWriteFile(file, encoder.encode(JSON.stringify({id: device})));
    return device;
  } finally {
    await lock.unlock();
  }
}
/** The episode's sync state as stored: its database row, or the file a build before the database left. */
async function storedSync(storage: Storage, path: string): Promise<string> {
  const row = (await rows(await database(storage), 'SELECT body FROM sync_state WHERE path = ?', path))[0];
  if (row) return String(row.body);
  return decoder.decode(await storage.fs.readFile(path));
}
export async function readSync(storage: Storage, service: string, source: string): Promise<SyncState> {
  try {
    const v = stateSchema.parse(JSON.parse(await storedSync(storage, syncStatePath(service, source))));
    if (v.source !== source || v.service !== service)
      throw new Error('This sync state belongs to another episode or service.');
    return {...v, items: v.items.map(item => ({...item, published: item.version === v.head}))};
  } catch (e) {
    if ((e as {code?: string}).code !== 'ENOENT') throw e;
    return {
      format: 1,
      source,
      service,
      device: await syncDevice(storage),
      base: null,
      head: null,
      shared: '',
      items: [],
      hasMore: false,
      next: Number.MAX_SAFE_INTEGER,
      progress: 'Not shared yet',
      completed: 0,
      total: 0,
      error: '',
      pending: null,
    };
  }
}
/** The statement that stores `state` (written alone by `writeSync`, or inside a sync commit, sync-apply.ts). */
export function syncRow(state: SyncState) {
  return sql(
    'INSERT INTO sync_state(path, body) VALUES (?, ?) ON CONFLICT(path) DO UPDATE SET body = excluded.body',
    syncStatePath(state.service, state.source),
    JSON.stringify(
      stateSchema.parse({
        ...state,
        items: state.items.map(item => ({...item, published: item.version === state.head})),
      }),
    ),
  );
}
export async function writeSync(storage: Storage, state: SyncState) {
  await (await database(storage)).transaction([syncRow(state)]);
}
const syncGate = (service: string, source: string) => syncStatePath(service, source) + '.lock';
/**
 * Reads the episode's sync state, applies `change` and writes the result, holding its gate for that alone. `change`
 * is synchronous: network and native work happen before, against a snapshot, and `change` checks the snapshot
 * still holds (docs/STATE-ARCHITECTURE.md).
 */
export async function amendSync(
  storage: Storage,
  service: string,
  source: string,
  change: (state: SyncState) => SyncState,
) {
  return withGate(storage, syncGate(service, source), async () => {
    const before = await readSync(storage, service, source),
      after = change(before);
    if (after === before) return after;
    // Reading a state checks all of it, as does writing one, and a pending publication holds the whole episode:
    // a turn each (studio/turns.ts). The gate is held, so nothing changes the state between them.
    await nextTurn();
    await writeSync(storage, after);
    return after;
  });
}
async function reply(response: Response) {
  const data = await response.json();
  if (!response.ok)
    throw Object.assign(new Error(data.error ?? 'The sync service could not complete this request.'), {
      status: response.status,
    });
  return data;
}
async function nativeCall(native: NativeModule | undefined | null, request: Record<string, unknown>) {
  if (!native?.available) throw new Error('Recording sync requires the native audio app.');
  const value = await native.later(request);
  if (value.ok !== true)
    throw new Error(typeof value.error === 'string' ? value.error : 'The recording transfer failed.');
  return value;
}
type CloudBranch = {
  version: string;
  episode: string;
  device: string;
  base: string | null;
  parents: string[];
  label: string;
  created: number;
  snapshot: CloudSnapshot;
};
type Decoded = Awaited<ReturnType<typeof validateCloudSnapshotAsync>>;
export type VerifiedDecoded = Readonly<{
  snapshot: Readonly<CloudSnapshot>;
  document: Readonly<Document>;
  project: Readonly<ReturnType<typeof currentProject>>;
}>;
const branchCache = new Map<string, {bodyHash: string; value: CloudBranch}>(),
  branchDecoded = new WeakMap<object, VerifiedDecoded>();
export async function decodeCloudBranch(branch: CloudBranch): Promise<VerifiedDecoded> {
  const cached = branchDecoded.get(branch);
  if (cached) return cached;
  const checked = await checkedBranch(branch, branch.version, 'episode:' + branch.episode);
  return branchDecoded.get(checked)!;
}
async function checkedBranch(value: unknown, version: string, source: string) {
  const metadata = z
    .object({
      version: hash,
      episode: id,
      device: id,
      base: hash.nullable(),
      parents: z.array(hash),
      label: z.string(),
      created: z.number(),
      snapshot: cloudSnapshot,
    })
    .passthrough()
    .parse(value) as CloudBranch;
  if (metadata.version !== version || 'episode:' + metadata.episode !== source)
    throw new Error('This cloud branch belongs to another episode.');
  await yieldArchive();
  const computed = await cloudVersionHash(metadata);
  if (computed !== version) throw new Error('The cloud archive does not match its immutable identity.');
  const decoded = await validateCloudSnapshotAsync(metadata.snapshot, metadata.episode);
  await freezeArchive(metadata);
  Object.freeze(decoded.document.states);
  Object.freeze(decoded.document.undo);
  Object.freeze(decoded.document.redo);
  Object.freeze(decoded.document);
  branchDecoded.set(metadata, Object.freeze({...decoded, snapshot: metadata.snapshot}));
  return metadata;
}
async function cacheOwnPublication(
  storage: Storage,
  state: SyncState,
  pending: NonNullable<SyncState['pending']>,
  result: {version: string; created?: number},
) {
  if (!Number.isFinite(result.created))
    throw new Error('The service did not identify the saved archive. Keep this package and check publication.');
  const parents = [...new Set([...(pending.base ? [pending.base] : []), ...(pending.parents ?? [])])].sort();
  return cacheCloudBranch(
    storage,
    {
      version: result.version,
      episode: state.source.slice(8),
      device: state.device,
      base: pending.base,
      parents,
      label: pending.label,
      created: result.created!,
      snapshot: pending.snapshot,
    },
    result.version,
    state.source,
  );
}
function rememberBranch(bodyHash: string, value: CloudBranch) {
  branchCache.delete(value.version);
  branchCache.set(value.version, {bodyHash, value});
  while (branchCache.size > 2) branchCache.delete(branchCache.keys().next().value!);
  return value;
}
export async function cacheCloudBranch(storage: Storage, value: unknown, version: string, source: string) {
  const metadata = await checkedBranch(value, version, source);
  await yieldArchive();
  const bytes = encoder.encode(JSON.stringify(metadata));
  await yieldArchive();
  touchSyncFile(storage, branchName(version), true);
  await storage.fs.atomicWriteFile(branchPath(version), bytes);
  const remembered = rememberBranch(await bytesHashAsync(bytes), metadata);
  await tidySyncFiles(storage, version);
  return remembered;
}
const tidied = new WeakMap<Storage, number>(),
  TIDY_EVERY_MS = 6 * 3_600_000;
/**
 * At most every six hours, after a branch copy is written, drops the branch copies and restore points no one needs
 * (sync-prune.ts has the rule). The copy just written gives the time, on the same clock as the files it judges. It
 * is upkeep: a failure leaves every file in place and never fails the caller.
 */
async function tidySyncFiles(storage: Storage, written: string) {
  try {
    const now = (await storage.fs.stat(branchPath(written))).modifiedMs,
      last = tidied.get(storage);
    if (!Number.isFinite(now) || (last !== undefined && Math.abs(now - last) < TIDY_EVERY_MS)) return;
    tidied.set(storage, now);
    await pruneSyncFiles(storage, now);
  } catch {}
}
export async function readCloudBranch(storage: Storage, version: string, source: string) {
  touchSyncFile(storage, branchName(version));
  const bytes = new Uint8Array(await storage.fs.readFile(branchPath(version))),
    bodyHash = await bytesHashAsync(bytes),
    known = branchCache.get(version);
  if (known?.bodyHash === bodyHash) {
    if ('episode:' + known.value.episode !== source) throw new Error('This cached branch belongs to another episode.');
    branchCache.delete(version);
    branchCache.set(version, known);
    return known.value;
  }
  await yieldArchive();
  const value = JSON.parse(decoder.decode(bytes));
  await yieldArchive();
  return rememberBranch(bodyHash, await checkedBranch(value, version, source));
}
/**
 * A page of the episode's versions: the history route (authors and states) when the service has it, else
 * the plain list an older service answers.
 */
async function versionPage(http: SyncHttp, episode: string, before: number) {
  const history = await http(`/v1/sync/episodes/${episode}/history?before=${before}`);
  if (history.status !== 404) return reply(history);
  await history.text().catch(() => '');
  return reply(await http(`/v1/sync/episodes/${episode}?before=${before}`));
}
const cloudPage = z
  .object({head: hash.nullable(), items: z.array(entry), hasMore: z.boolean(), next: z.number()})
  .strict();
export async function refreshSync(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  older = false,
  document?: Document,
  review?: Review,
  /** An automatic pull of a clean, already shared document. */
  check?: {before: SyncState; liveEditing: boolean},
) {
  if (!/^episode:[a-f0-9-]{36}$/i.test(source))
    throw new Error('Create a cloud episode before sharing its recordings.');
  // Everything up to the commit runs against this snapshot with no gate held.
  const before = check?.before ?? (await readSync(storage, service, source)),
    readPage = async () =>
      cloudPage.parse(await versionPage(http, source.slice(8), older ? before.next : Number.MAX_SAFE_INTEGER)),
    probed = check && !older && before.base ? await readPage() : null;
  // A live wake can also mean another branch arrived without moving the head. Keep the list
  // current but skip both prepare and the branch read when the device already has that head.
  if (probed && probed.head === before.base && before.head === before.base) {
    const known = before.items.slice(0, probed.items.length);
    if (syncValueHash(known) === syncValueHash(probed.items)) return before;
    return amendSync(storage, service, source, state =>
      state.head === before.head ? {...state, ...probed, error: ''} : state,
    );
  }
  // A live-editing service commits adoption to the head itself. Older services still need
  // prepare on a moved head, and first shares need it to recognize their generation.
  const reuse = check?.liveEditing && probed?.head ? probed : null,
    prepared =
      !older && !reuse
        ? await reply(await http(`/v1/sync/episodes/${source.slice(8)}/prepare`, {method: 'POST'}))
        : null,
    page = reuse ?? (await readPage());
  if (older && page.hasMore && page.next >= before.next) throw new Error('Cloud version pagination did not advance.');
  if (page.head) {
    try {
      await readCloudBranch(storage, page.head, source);
    } catch {
      await cacheCloudBranch(storage, await reply(await http('/v1/sync/versions/' + page.head)), page.head, source);
    }
  }
  // A device that already holds the cloud's edit (or the seed it was made from) adopts it as its base.
  let adopt: Pick<SyncState, 'base' | 'shared' | 'sharedDocument'> | null = null;
  if (!before.base && page.head && document && review) {
    const head = await decodeCloudBranch(await readCloudBranch(storage, page.head, source));
    if (
      (await syncFingerprintAsync(document, canonicalReview(review, before.device))) ===
      (await syncFingerprintAsync(head.document, head.snapshot.review))
    )
      adopt = {
        base: page.head,
        shared: await syncFingerprintAsync(head.document, head.snapshot.review),
        sharedDocument: await documentPrintAsync(document),
      };
  }
  if (!adopt && !before.base && prepared?.seed && document) {
    const seed =
        prepared.seed === page.head
          ? await readCloudBranch(storage, prepared.seed, source)
          : await cacheCloudBranch(
              storage,
              await reply(await http('/v1/sync/versions/' + prepared.seed)),
              prepared.seed,
              source,
            ),
      decoded = await decodeCloudBranch(seed);
    if (
      document.states.some(
        s => projectIdentity({...s.project, revision: 0}) === projectIdentity({...decoded.project, revision: 0}),
      )
    )
      adopt = {
        base: prepared.seed,
        shared: await syncFingerprintAsync(decoded.document, decoded.snapshot.review),
        sharedDocument: await documentPrintAsync(decoded.document),
      };
  }
  return amendSync(storage, service, source, state => {
    // Another page landed first: this one is stale.
    if (older && state.next !== before.next) return state;
    if (check && (state.head !== before.head || state.base !== before.base || state.pending))
      throw new Error('The episode changed during sync. The next sync tries again.');
    const next = {
      ...state,
      head: page.head,
      items: older
        ? [...state.items.filter(i => !page.items.some(n => n.version === i.version)), ...page.items]
        : page.items,
      hasMore: page.hasMore,
      next: page.next,
      error: '',
    };
    return adopt && !state.base ? {...next, ...adopt} : next;
  });
}
/** The review with every note's anchor dropped where it names one of `absent`'s recordings. */
function withoutHeardAudio(review: Review, absent: Set<string>): Review {
  const strip = <T extends {anchor?: {references?: {src: string}[]; heard?: {clips?: {src: string}[]}}}>(
    note: T,
  ): T => {
    const refs = [...(note.anchor?.references ?? []), ...(note.anchor?.heard?.clips ?? [])];
    if (!refs.some(r => absent.has(r.src))) return note;
    const {anchor: _dropped, ...rest} = note;
    return rest as T;
  };
  return {
    ...review,
    markers: review.markers.map(strip),
    receipts: review.receipts?.map(r => (r.snapshot ? {...r, snapshot: r.snapshot.map(strip)} : r)),
    pending: review.pending
      ? {...review.pending, payload: {...review.pending.payload, notes: review.pending.payload.notes.map(strip)}}
      : review.pending,
  } as Review;
}
export async function prepareSync(
  storage: Storage,
  service: string,
  source: string,
  document: Document,
  review: Review,
  label: string,
  http: SyncHttp,
  native?: NativeModule | null,
) {
  {
    const p = currentProject(document);
    if (p.src !== source || !/^episode:[a-f0-9-]{36}$/i.test(source))
      throw new Error('Open this cloud episode before syncing.');
    // Hashing and validation run against this snapshot with no gate held; the commit checks it still holds.
    const state = await readSync(storage, service, source);
    if (state.pending) return state;
    if (
      (await syncJSONBytes({format: 1, document: archiveForSync(document), review, media: []}, SYNC_ARCHIVE_BYTES)) >
      SYNC_ARCHIVE_BYTES
    )
      throw new Error(syncArchiveLimitMessage);
    let normalized = await canonicalHistoryAsync(document, canonicalReview(review, state.device), state.device);
    // A note taken from another device can name the recording it was heard on there, which this device may
    // never have had. Its words and place still sync; only its "as heard" audio stays behind.
    const timeline = new Set(document.states.flatMap(s => s.project.assets.map(a => a.src))),
      found = new Map<string, Record<string, unknown>>(),
      absent = new Set<string>();
    for (const file of await snapshotRecordingsAsync(document, normalized)) {
      try {
        found.set(file.src, await nativeCall(native, {op: 'syncHash', src: file.src}));
      } catch (error) {
        if (timeline.has(file.src) || !native?.available) throw error;
        absent.add(file.src);
      }
    }
    if (absent.size) normalized = withoutHeardAudio(normalized, absent) as typeof normalized;
    const fingerprint = await syncFingerprintAsync(document, normalized),
      media = [];
    if (state.shared === fingerprint) {
      const print = await documentPrintAsync(document),
        now = await amendSync(storage, service, source, s =>
          s.shared === fingerprint && s.sharedDocument !== print ? {...s, sharedDocument: print} : s,
        );
      return {...now, progress: 'Your edits are already shared', error: ''};
    }
    for (const file of await snapshotRecordingsAsync(document, normalized)) {
      const value = found.get(file.src) ?? (await nativeCall(native, {op: 'syncHash', src: file.src}));
      if (Math.abs(Number(value.duration) - file.duration) > 3 / 44100)
        throw new Error('A recording no longer matches the episode. Your versions are kept.');
      media.push({
        src: file.src,
        hash: String(value.hash),
        bytes: Number(value.bytes),
        duration: Number(value.duration),
        chunks: value.chunks as string[],
      });
    }
    const snapshot = {
      format: 1 as const,
      document: archiveForSync(document),
      review: normalized,
      media: media.map(({chunks, ...m}) => m),
    };
    if ((await syncJSONBytes(snapshot, SYNC_ARCHIVE_BYTES)) > SYNC_ARCHIVE_BYTES)
      throw new Error(syncArchiveLimitMessage);
    await validateCloudSnapshotAsync(snapshot, source.slice(8));
    const parsed = cloudSnapshot.parse(snapshot),
      total = media.reduce((n, m) => n + m.bytes, 0),
      parents = JSON.stringify(state.mergeParents ?? []),
      print = await documentPrintAsync(document);
    return amendSync(storage, service, source, current =>
      // Another snapshot was prepared, or the base moved, meanwhile: the next sync prepares again.
      current.pending || current.base !== state.base || JSON.stringify(current.mergeParents ?? []) !== parents
        ? current
        : {
            ...current,
            error: '',
            progress: 'Ready to share',
            completed: 0,
            total,
            pending: {
              requestKey: crypto.randomUUID(),
              base: current.base,
              label,
              fingerprint,
              document: print,
              snapshot: parsed,
              attempted: false,
              parents: current.mergeParents ?? [],
            },
          },
    );
  }
}
/**
 * Sends the saved publication: its audio, then the snapshot under its request key. An episode's outbox sends
 * (publish, resolve) run one at a time (`inOrder`); the sync state's gate is taken only for each short update,
 * and an update applies only while the same publication is still pending.
 */
export function publishSync(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  native?: NativeModule | null,
  retain = false,
) {
  return inOrder(storage, 'outbox:' + syncGate(service, source), () =>
    publishOnce(storage, service, source, http, native, retain),
  );
}
const AUDIO_MANIFEST_BATCH = 256,
  METADATA_CONCURRENCY = 8,
  AUDIO_DURATION_TOLERANCE = Math.max(1 / 44100, 0.001);
type AudioManifest = {
  hash: string;
  bytes: number;
  duration: number;
  chunks: string[];
  ready: boolean;
};
/**
 * Batched manifest lookup (`POST /v1/sync/audio/manifests`) to replace N sequential per-recording
 * metadata or upload-check round trips. Returns null when the service predates the batch route (404/405),
 * so callers fall back to per-recording endpoints seamlessly.
 */
async function fetchAudioManifests(
  http: SyncHttp,
  hashes: readonly string[],
  guard?: DownloadGuard,
): Promise<Map<string, AudioManifest> | null> {
  const unique = [...new Set(hashes)];
  if (!unique.length) return new Map();
  const found = new Map<string, AudioManifest>();
  for (let i = 0; i < unique.length; i += AUDIO_MANIFEST_BATCH) {
    guard?.check();
    const chunk = unique.slice(i, i + AUDIO_MANIFEST_BATCH);
    const response = await http('/v1/sync/audio/manifests', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({hashes: chunk}),
    });
    if (response.status === 404 || response.status === 405) {
      await response.text().catch(() => '');
      return null;
    }
    const data = await reply(response);
    if (!data || typeof data.items !== 'object' || data.items === null || Array.isArray(data.items)) return null;
    for (const [key, value] of Object.entries(data.items as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const item = value as Partial<AudioManifest>;
      if (
        item.hash === key &&
        typeof item.bytes === 'number' &&
        typeof item.duration === 'number' &&
        Number.isFinite(item.duration) &&
        Array.isArray(item.chunks) &&
        typeof item.ready === 'boolean'
      )
        found.set(key, item as AudioManifest);
    }
  }
  return found;
}
async function publishOnce(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  native: NativeModule | null | undefined,
  retain: boolean,
) {
  const state = await readSync(storage, service, source),
    pending = state.pending;
  if (!pending) throw new Error('Prepare a local snapshot before publishing.');
  const same = (s: SyncState) => s.pending?.requestKey === pending.requestKey;
  try {
    // Batch the server checks. A pending publication can survive a restart, so still verify
    // every local original against the saved hash before publishing, even on a server hit.
    const existing =
      pending.snapshot.media.length > 1
        ? await fetchAudioManifests(
            http,
            pending.snapshot.media.map(a => a.hash),
          )
        : null;
    let completed = 0;
    for (const audio of pending.snapshot.media) {
      const file = await nativeCall(native, {op: 'syncHash', src: audio.src, expectedHash: audio.hash}),
        known = existing?.get(audio.hash);
      if (
        known?.ready &&
        known.bytes === audio.bytes &&
        Math.abs(known.duration - audio.duration) <= AUDIO_DURATION_TOLERANCE
      ) {
        completed += audio.bytes;
        continue;
      }
      const upload = await reply(
        await http('/v1/sync/uploads', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({hash: audio.hash, bytes: audio.bytes, duration: audio.duration, chunks: file.chunks}),
        }),
      );
      if (!upload.ready) {
        for (let index = 0; index < (file.chunks as string[]).length; index++) {
          if (upload.present.includes(index)) continue;
          const progress = `Uploading recording · part ${index + 1} of ${(file.chunks as string[]).length}`;
          await amendSync(storage, service, source, s => (same(s) ? {...s, progress, completed} : s));
          const part = await nativeCall(native, {
            op: 'syncUploadPart',
            src: audio.src,
            hash: audio.hash,
            bytes: audio.bytes,
            index,
            partHash: (file.chunks as string[])[index],
          });
          try {
            await reply(
              await http(`/v1/sync/uploads/${audio.hash}/${upload.generation}/parts/${index}`, {
                method: 'PUT',
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'X-Part-SHA256': (file.chunks as string[])[index],
                },
                exactBodyFrom: String(part.path),
                exactTimeout: 180000,
              }),
            );
          } finally {
            await storage.fs.rm(String(part.path)).catch(() => {});
          }
        }
        await reply(await http(`/v1/sync/uploads/${audio.hash}/${upload.generation}/finish`, {method: 'POST'}));
      }
      completed += audio.bytes;
    }
    // Marked as attempted before the request, so a lost reply is resolved under the same key, never resent blind.
    const sending = await amendSync(storage, service, source, s =>
      same(s)
        ? {...s, completed, progress: 'Publishing the saved snapshot', pending: {...s.pending!, attempted: true}}
        : s,
    );
    if (!same(sending)) throw new Error('This publication changed while its audio uploaded. The next sync retries.');
    const result = await reply(
      await http(`/v1/sync/episodes/${source.slice(8)}/${retain ? 'retain' : 'publish'}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          device: state.device,
          requestKey: pending.requestKey,
          base: pending.base,
          label: pending.label,
          parents: pending.parents ?? [],
          snapshot: pending.snapshot,
        }),
      }),
    );
    await cacheOwnPublication(storage, state, pending, result);
    const after = await amendSync(storage, service, source, s =>
      same(s)
        ? {
            ...s,
            head: result.head,
            base: result.published ? result.version : s.base,
            shared: result.published ? pending.fingerprint : s.shared,
            sharedDocument: result.published ? (pending.document ?? s.sharedDocument) : s.sharedDocument,
            pending: null,
            mergeParents: result.published ? [] : [result.version],
            progress: result.published ? 'Saved to cloud' : 'Both branches kept · compare before publishing',
            error: '',
          }
        : s,
    );
    return {...result, state: after};
  } catch (error) {
    await amendSync(storage, service, source, s =>
      same(s)
        ? {...s, error: (error as Error).message, progress: 'Local snapshot kept · retry or check publication'}
        : s,
    ).catch(() => {});
    throw error;
  }
}
export async function downloadBranchAudio(
  storage: Storage,
  branch: Awaited<ReturnType<typeof readCloudBranch>>,
  http: SyncHttp,
  native?: NativeModule | null,
  progress?: DownloadProgress,
  guard?: DownloadGuard,
) {
  return downloadAudioFiles(storage, branch.snapshot.media, http, native, progress, guard);
}
/** Told the bytes of each file, or part of one, now on this device (an opening's row counts them). */
export type DownloadProgress = {add(bytes: number): void};
/**
 * Throws once the opening that asked for the downloads was superseded: no further batch is started,
 * so two opens of one recording never fetch into its parts' folder at once. (The one-at-a-time path
 * needs no check: the runtime refuses the fetches of an answer it let go.)
 */
export type DownloadGuard = {check(): void};
const PART = 4 * 1024 * 1024;
/**
 * Fetches the recordings this device lacks, each verified part by part (`syncDownloadPlan`) and as a
 * whole (`syncAssemble`). Parts already on this device are kept, so a second call resumes. With the
 * native module's batch downloads (`http.direct`), the parts of every recording are fetched several at
 * a time and each recording is assembled once its parts are in; otherwise one part at a time.
 */
const downloading = new WeakMap<object, number>();
/** Recording downloads running now, per storage: the archive-prune sweep removes nothing while one runs. */
export const downloadsInFlight = (storage: object) => downloading.get(storage) ?? 0;
export async function downloadAudioFiles(
  storage: Storage,
  media: CloudSnapshot['media'],
  http: SyncHttp,
  native?: NativeModule | null,
  progress?: DownloadProgress,
  guard?: DownloadGuard,
) {
  downloading.set(storage, downloadsInFlight(storage) + 1);
  try {
    return await downloadAudioFilesNow(storage, media, http, native, progress, guard);
  } finally {
    downloading.set(storage, downloadsInFlight(storage) - 1);
  }
}
async function downloadAudioFilesNow(
  storage: Storage,
  media: CloudSnapshot['media'],
  http: SyncHttp,
  native?: NativeModule | null,
  progress?: DownloadProgress,
  guard?: DownloadGuard,
) {
  type Planned = {
    audio: CloudSnapshot['media'][number];
    manifest: {hash: string; bytes: number; duration: number; chunks: string[]};
    folder: string;
    missing: Set<number>;
    count(bytes: number): void;
  };
  const planned: Planned[] = [],
    seenMissing = new Set<string>(),
    missingAudio: CloudSnapshot['media'] = [],
    later: CloudSnapshot['media'] = [];
  for (const audio of media) {
    // One recording cued twice (two paths, one hash) shares its part folder: the second waits for the first.
    if (seenMissing.has(audio.hash)) {
      later.push(audio);
      continue;
    }
    if (await present(audio)) {
      progress?.add(audio.bytes);
      continue;
    }
    seenMissing.add(audio.hash);
    missingAudio.push(audio);
  }
  const batched =
    missingAudio.length >= 2
      ? await fetchAudioManifests(
          http,
          missingAudio.map(a => a.hash),
          guard,
        )
      : null;
  const metas = new Map<string, {hash: string; bytes: number; duration: number; chunks: string[]}>();
  const needSingle: CloudSnapshot['media'] = [];
  for (const audio of missingAudio) {
    const item = batched?.get(audio.hash);
    if (item?.ready) metas.set(audio.hash, item);
    else needSingle.push(audio);
  }
  if (needSingle.length) {
    const fetched = await mapConcurrent(needSingle, METADATA_CONCURRENCY, async audio => {
      guard?.check();
      return [audio.hash, await reply(await http('/v1/sync/audio/' + audio.hash))] as const;
    });
    for (const [audioHash, meta] of fetched) metas.set(audioHash, meta);
  }
  for (const audio of missingAudio) {
    let counted = 0;
    const count = (bytes: number) => {
      const step = Math.max(0, Math.min(bytes, audio.bytes - counted));
      counted += step;
      progress?.add(step);
    };
    const meta = metas.get(audio.hash)!;
    if (meta.hash !== audio.hash || meta.bytes !== audio.bytes || Math.abs(meta.duration - audio.duration) > 3 / 44100)
      throw new Error('Cloud audio metadata does not match this branch.');
    const manifest = {hash: audio.hash, bytes: audio.bytes, duration: audio.duration, chunks: meta.chunks},
      plan = await nativeCall(native, {op: 'syncDownloadPlan', ...manifest}),
      share = meta.chunks.length > 0 ? Math.ceil(audio.bytes / meta.chunks.length) : 0,
      missing = new Set<number>();
    for (let index = 0; index < meta.chunks.length; index++)
      if ((plan.present as number[]).includes(index)) count(share);
      else missing.add(index);
    planned.push({audio, manifest, folder: String(plan.folder), missing, count});
  }
  const partPath = (p: Planned, index: number) => p.folder + '/' + index + '.part';
  const assemble = async (p: Planned) => {
    await nativeCall(native, {op: 'syncAssemble', src: p.audio.src, ...p.manifest});
    p.count(p.audio.bytes);
  };
  const queue = planned.flatMap(p =>
    [...p.missing].map(index => ({
      planned: p,
      index,
      file: {
        path: `/v1/sync/audio/${p.audio.hash}/parts/${index}`,
        to: partPath(p, index),
        max: PART,
        bytes: Math.min(PART, p.audio.bytes - index * PART),
        sha256: p.manifest.chunks[index],
      } as BatchFile,
    })),
  );
  // Recordings with nothing to fetch (every part kept from an earlier open) are assembled first.
  for (const p of planned) if (!p.missing.size) await assemble(p);
  for (const batch of http.direct ? downloadBatches(queue) : []) {
    guard?.check();
    const results = await downloadBatch(
      native,
      http.direct,
      batch.map(b => b.file),
    );
    if (!results) break;
    const failed = new Map<Planned, Error>();
    for (let i = 0; i < batch.length; i++) {
      const {planned: p, index} = batch[i],
        result = results[i];
      if (result.ok) {
        p.missing.delete(index);
        p.count(result.bytes);
      } else if (!failed.has(p)) failed.set(p, partFailure(http.direct!.base, result));
    }
    // Another open of the same recording (a second tap, another episode with this bed) may have
    // assembled it and removed the parts' folder under this batch: then it is here, and nothing failed.
    let failure: Error | undefined;
    for (const [p, error] of failed) {
      if (await present(p.audio)) {
        p.missing.clear();
        p.count(p.audio.bytes);
      } else failure ??= error;
    }
    for (const p of new Set(batch.map(b => b.planned))) if (!p.missing.size && !failed.has(p)) await assemble(p);
    if (failure) throw failure;
  }
  // Without batch downloads: one part at a time through the runtime.
  for (const p of planned) {
    if (!p.missing.size) continue;
    for (const index of [...p.missing].sort((a, b) => a - b)) {
      const path = partPath(p, index),
        response = await http(`/v1/sync/audio/${p.audio.hash}/parts/${index}`, {
          exactBodyTo: path,
          exactTimeout: 180000,
          exactIndependentHttp: {maxResponseBytes: PART},
        });
      if (!response.ok) throw new Error('The cloud recording could not be downloaded. Resume keeps completed parts.');
      const streamed = response as Response & {exactBodyTo?: {path: string; bytes: number}};
      if (streamed.exactBodyTo) {
        if (streamed.exactBodyTo.path !== path) throw new Error('Recording part was saved to an unexpected path.');
        p.count(Number.isSafeInteger(streamed.exactBodyTo.bytes) ? streamed.exactBodyTo.bytes : PART);
      } else {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > PART) throw new Error('Recording part exceeds its bound.');
        await storage.fs.atomicWriteFile(path, bytes);
        p.count(bytes.length);
      }
      p.missing.delete(index);
    }
    await assemble(p);
  }
  if (later.length) {
    guard?.check();
    await downloadAudioFiles(storage, later, http, native, progress, guard);
  }
  async function present(audio: CloudSnapshot['media'][number]) {
    try {
      const value = await nativeCall(native, {op: 'syncHash', src: audio.src, expectedHash: audio.hash});
      return Number(value.bytes) === audio.bytes;
    } catch {
      return false;
    }
  }
}
/** A part the batch could not fetch, said as the one-at-a-time path says it. */
function partFailure(base: string, result: {kind: string; error: string}) {
  const transfer = transferFailure(base, result);
  if (transfer) return transfer;
  switch (result.kind) {
    case 'bound':
      return new Error('Recording part exceeds its bound.');
    case 'integrity':
      return new Error('A downloaded recording part is incomplete. Resume to repair it without generation.');
    default:
      return new Error('The cloud recording could not be downloaded. Resume keeps completed parts.');
  }
}
/** An absent publication is retired server-side before replacing its local outbox. */
export function resolveSync(storage: Storage, service: string, source: string, http: SyncHttp) {
  return inOrder(storage, 'outbox:' + syncGate(service, source), () => resolveOnce(storage, service, source, http));
}
async function resolveOnce(storage: Storage, service: string, source: string, http: SyncHttp) {
  const state = await readSync(storage, service, source),
    pending = state.pending;
  if (!pending) return state;
  const same = (s: SyncState) => s.pending?.requestKey === pending.requestKey;
  if (!pending.attempted)
    return amendSync(storage, service, source, s =>
      same(s) && !s.pending!.attempted
        ? {...s, pending: null, error: '', progress: 'Unpublished snapshot removed · edits kept'}
        : s,
    );
  const result = await reply(
    await http(`/v1/sync/episodes/${source.slice(8)}/resolve`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({device: state.device, requestKey: pending.requestKey, kind: 'publish'}),
    }),
  );
  if (result.arrived) await cacheOwnPublication(storage, state, pending, result);
  return amendSync(storage, service, source, s => {
    if (!same(s)) return s;
    const arrived = result.arrived
      ? {
          base: result.published ? result.version : s.base,
          shared: result.published ? pending.fingerprint : s.shared,
          sharedDocument: result.published ? (pending.document ?? s.sharedDocument) : s.sharedDocument,
          mergeParents: result.published ? [] : [result.version],
        }
      : {};
    return {
      ...s,
      ...arrived,
      head: result.head,
      pending: null,
      error: '',
      progress: result.arrived
        ? 'Publication found · branch retained'
        : 'Publication retired · no delayed request can publish it',
    };
  });
}
export async function fetchSyncBranch(storage: Storage, source: string, version: string, http: SyncHttp) {
  return cacheCloudBranch(
    storage,
    await reply(await http('/v1/sync/versions/' + hash.parse(version))),
    version,
    source,
  );
}
export async function findSyncAncestor(
  storage: Storage,
  source: string,
  local: string | string[],
  remote: string,
  http: SyncHttp,
) {
  const result = await reply(
    await http(`/v1/sync/episodes/${source.slice(8)}/ancestor`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({local, remote}),
    }),
  );
  if (result.version) await fetchSyncBranch(storage, source, result.version, http);
  return result.version as string | null;
}
export async function allowSyncAudition(storage: Storage, source: string, version: string, verified?: CloudBranch) {
  if (
    !verified ||
    verified.version !== version ||
    'episode:' + verified.episode !== source ||
    !branchDecoded.has(verified)
  )
    await readCloudBranch(storage, version, source);
  await storage.fs.atomicWriteFile(
    'app:/data/sync-audition-' + encodeURIComponent(source) + '.json',
    encoder.encode(JSON.stringify({source, version})),
  );
}
export async function syncAuditionAssets(storage: Storage, source: string) {
  try {
    const ref = JSON.parse(
      decoder.decode(await storage.fs.readFile('app:/data/sync-audition-' + encodeURIComponent(source) + '.json')),
    );
    if (ref.source !== source) throw new Error('Cloud listening context belongs to another episode.');
    const branch = await readCloudBranch(storage, ref.version, source);
    return new Map(branch.snapshot.media.map(m => [m.src, m.duration]));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return new Map<string, number>();
    throw e;
  }
}
/**
 * Offline ancestry is usable only when the complete ancestor graph is already cached. null: the versions share no
 * single older version. undefined: a copy the walk needs was never fetched or was tidied away (sync-prune.ts), so the
 * comparison waits for a connection (sources-sync.ts) rather than offering no merge or a wrong base.
 */
export async function cachedSyncAncestor(
  storage: Storage,
  source: string,
  a: string | string[],
  b: string,
): Promise<string | null | undefined> {
  const parents = new Map<string, string[]>();
  async function collect(root: string | string[]) {
    const seen = new Set<string>(),
      queue = typeof root === 'string' ? [root] : [...root];
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      if (seen.has(id)) continue;
      seen.add(id);
      let p = parents.get(id);
      if (!p) {
        p = (await readCloudBranch(storage, id, source)).parents;
        parents.set(id, p);
      }
      queue.push(...p);
    }
    return seen;
  }
  try {
    const left = await collect(a),
      right = await collect(b),
      common = new Set([...left].filter(id => right.has(id))),
      older = new Set<string>();
    for (const id of common)
      for (const ancestor of await collect(id)) if (ancestor !== id && common.has(ancestor)) older.add(ancestor);
    const lowest = [...common].filter(id => !older.has(id));
    return lowest.length === 1 ? lowest[0] : null;
  } catch (error) {
    // A copy this walk needs is not on the device: only the service can say which version is shared.
    if ((error as {code?: string}).code === 'ENOENT') return undefined;
    throw error;
  }
}
