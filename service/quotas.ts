/** Agent resource quotas and stale-storage sweeping (SEC-3). Owner flows are not metered. */
import {readdir, rm, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {DomainError} from './errors';
import {log} from './log';

const MiB = 1024 * 1024,
  GiB = 1024 * MiB,
  DAY = 24 * 60 * 60 * 1000;

/** Resumable sync-audio uploads begun by agent principals. Declared bytes are reserved at `begin`. */
export type UploadQuotas = {
  /** Unverified (declared, not yet ready) bytes one principal may hold. */
  principalUnverifiedBytes: number;
  /** Unready manifests one principal may hold. */
  principalUnreadyManifests: number;
  /** Unverified bytes held by all agent principals together. */
  totalUnverifiedBytes: number;
  /** Unready manifests held by all agent principals together. */
  totalUnreadyManifests: number;
  /** Parts of an unready upload idle this long are swept and its reservation released. */
  staleAfterMs: number;
  /**
   * Parts of verified audio idle this long are swept: the verified blob is the copy that serves,
   * and the parts are only a duplicate on the same disk. Until then, repair can rebuild from them.
   */
  verifiedPartsAfterMs: number;
};
export const UPLOAD_QUOTAS: Readonly<UploadQuotas> = {
  principalUnverifiedBytes: 2 * GiB,
  principalUnreadyManifests: 8,
  totalUnverifiedBytes: 8 * GiB,
  totalUnreadyManifests: 32,
  staleAfterMs: 7 * DAY,
  verifiedPartsAfterMs: DAY,
};

/** Music imports and retained pronunciation audio (global: their routes carry no principal). */
export type ImportQuotas = {
  /** Verified bytes all completed imports may retain. New request keys are refused beyond it. */
  retainedBytes: number;
  /** New request keys accepted per rolling hour (repeats of a saved key are never limited). */
  requestsPerHour: number;
  /** Staging files left by an interrupted import are swept after this long. */
  staleAfterMs: number;
};
export const MUSIC_IMPORT_QUOTAS: Readonly<ImportQuotas> = {
  retainedBytes: 8 * GiB,
  requestsPerHour: 60,
  staleAfterMs: DAY,
};
export const REFERENCE_AUDIO_QUOTAS: Readonly<ImportQuotas> = {
  retainedBytes: 1 * GiB,
  requestsPerHour: 120,
  staleAfterMs: DAY,
};

/** Service-side mix renders (W5). Agent requests are metered; owner renders and cache hits are not. */
export type RenderQuotas = {
  /** Queued or running renders one agent principal may hold. */
  principalActive: number;
  /** Queued or running agent renders on the whole service. */
  totalActive: number;
  /** New (uncached) renders one agent principal may request per rolling hour. */
  principalPerHour: number;
  /** Bytes all finished render files may retain; least recently used files are evicted beyond it. */
  retainedBytes: number;
  /** Render files not downloaded or read for this long are swept. */
  staleAfterMs: number;
  /** New (uncached) renders with a video one agent principal may request per rolling hour (R3). */
  principalVideoPerHour: number;
};
export const RENDER_QUOTAS: Readonly<RenderQuotas> = {
  principalActive: 2,
  totalActive: 4,
  principalPerHour: 20,
  principalVideoPerHour: 4,
  retainedBytes: 8 * GiB,
  staleAfterMs: 7 * DAY,
};

/** Principal bucket used when an agent call does not name its principal. */
export const UNNAMED_AGENT = 'agent';

/** A refused allocation: 413 for byte budgets, 429 for count and rate limits. Code `quota_exceeded`. */
export function quotaExceeded(
  kind: 'bytes' | 'count' | 'rate',
  message: string,
  details: Record<string, unknown> = {},
): DomainError {
  return new DomainError('quota_exceeded', kind === 'bytes' ? 413 : 429, message, {details: {quota: kind, ...details}});
}

/** Sliding one-hour window of accepted new requests (in-process, like the music search limit). */
export class HourlyWindow {
  private stamps: number[] = [];
  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
  ) {}
  /** Records one request or throws `quota_exceeded` (429). */
  take(what: string) {
    this.check(what);
    this.stamps.push(this.now());
  }
  /** Throws `quota_exceeded` (429) when the window is full, without recording a request. */
  check(what: string) {
    const now = this.now();
    this.stamps = this.stamps.filter(t => t > now - 3600000);
    if (this.stamps.length >= this.limit)
      throw quotaExceeded(
        'rate',
        `${what} reached ${this.limit} new requests this hour. Saved requests can still be resumed.`,
        {limit: this.limit},
      );
  }
}

export type SweepResult = {removed: string[]; bytes: number};
/** Bytes under `path` (file or directory). Missing paths count as zero. */
export async function pathBytes(path: string): Promise<number> {
  try {
    const s = await stat(path);
    if (!s.isDirectory()) return s.size;
    let total = 0;
    for (const name of await readdir(path)) total += await pathBytes(join(path, name));
    return total;
  } catch {
    return 0;
  }
}
/** Latest modification time under `path` (directory contents included); undefined when missing. */
export async function latestChange(path: string): Promise<number | undefined> {
  try {
    const s = await stat(path);
    let latest = s.mtimeMs;
    if (s.isDirectory())
      for (const name of await readdir(path)) {
        const inner = await latestChange(join(path, name));
        if (inner !== undefined && inner > latest) latest = inner;
      }
    return latest;
  } catch {
    return;
  }
}
/**
 * Removes direct entries of `dir` whose newest change is older than `cutoff` and whose name passes
 * `select`. Used for abandoned staging files; never follows into unrelated directories.
 */
export async function sweepStaleEntries(
  dir: string,
  cutoff: number,
  select: (name: string) => boolean = () => true,
): Promise<SweepResult> {
  const result: SweepResult = {removed: [], bytes: 0};
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return result;
  }
  for (const name of names) {
    if (!select(name)) continue;
    const path = join(dir, name),
      changed = await latestChange(path);
    if (changed === undefined || changed >= cutoff) continue;
    const bytes = await pathBytes(path);
    await rm(path, {recursive: true, force: true});
    result.removed.push(name);
    result.bytes += bytes;
  }
  return result;
}

type Sweepable = {sweepStale(now?: number): Promise<SweepResult>};
/**
 * One sweep over every quota-bearing store. Intended for the background tick, at most hourly:
 * failures are logged and never thrown.
 */
export async function sweepStorage(
  stores: {audio?: Sweepable; music?: Sweepable; reference?: Sweepable; renders?: Sweepable},
  now = Date.now(),
): Promise<Record<string, SweepResult>> {
  const out: Record<string, SweepResult> = {};
  for (const [name, store] of Object.entries(stores)) {
    if (!store) continue;
    try {
      out[name] = await store.sweepStale(now);
      if (out[name].removed.length)
        log.info('swept stale storage', {store: name, removed: out[name].removed.length, bytes: out[name].bytes});
    } catch (err) {
      log.warn('storage sweep failed', {store: name, err});
    }
  }
  return out;
}
