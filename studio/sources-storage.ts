// Audio, export and take-download caches and their retention.
// Part of the data module composed in app.ts.
import {readDocument, withProject, withSyncProject} from './app-document';
import {currentProject, renderSpec} from './model';
import {assertSource} from './navigation';
import {validatePlan} from './audition';
import {auditionAssets} from './app-audition';
import {readCache, removeTakeWaveforms, writeTakeCache} from './takes';
import {retentionPlan, validateRetentionScan, withoutDownloadedAssets} from './retention';
import type {Sources} from './app.contract.d.ts';
import {errorMessage} from './reply';
import {gate} from './gates';
import {syncTouchCount, syncWrittenSince} from './sync-prune';
export const storageSources = {
  exportCache: async ([keep, protect], _store, _storage, native) => {
    const blank = {
      ok: false,
      error: 'Native export cache unavailable.',
      bytes: 0,
      count: 0,
      canFree: 0,
      removed: 0,
      freed: 0,
      kept: 0,
    };
    if (!native?.available) return blank;
    try {
      return (await native.later({op: 'exportCacheInspect', keep, protect: [protect]})) as typeof blank;
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  pruneExportCache: async ([keep, protect], _store, _storage, native) => {
    const blank = {
      ok: false,
      error: 'Native export cache unavailable.',
      bytes: 0,
      count: 0,
      canFree: 0,
      removed: 0,
      freed: 0,
      kept: 0,
    };
    if (!native?.available) return blank;
    try {
      return (await native.later({op: 'exportCachePrune', keep, protect: [protect]})) as typeof blank;
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  audioCacheStatus: async ([source, limit, _stamp, spec, mix, exported], _store, storage, native) => {
    const blank = {
      ok: false,
      error: 'Native audio cache unavailable.',
      bytes: 0,
      protectedBytes: 0,
      recentBytes: 0,
      canFree: 0,
      removed: 0,
      freed: 0,
      remaining: 0,
      limit,
    };
    try {
      if (!native?.available) return blank;
      const doc = await readDocument(storage),
        p = currentProject(doc);
      assertSource(p, source);
      const plans = [renderSpec(p), ...(spec ? [validatePlan(spec, await auditionAssets(storage, doc))] : [])];
      return (await native.later({
        op: 'cacheInspect',
        limitBytes: limit,
        plans,
        protect: [mix, exported],
      })) as typeof blank;
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  pruneAudioCache: async ([source, limit, spec, mix, exported], _store, storage, native) => {
    const blank = {
      ok: false,
      error: 'Native audio cache unavailable.',
      bytes: 0,
      protectedBytes: 0,
      recentBytes: 0,
      canFree: 0,
      removed: 0,
      freed: 0,
      remaining: 0,
      limit,
    };
    try {
      if (!native?.available) return blank;
      return await withProject(storage, async () => {
        const doc = await readDocument(storage),
          p = currentProject(doc);
        assertSource(p, source);
        const plans = [renderSpec(p), ...(spec ? [validatePlan(spec, await auditionAssets(storage, doc))] : [])];
        return (await native.later({
          op: 'cachePrune',
          limitBytes: limit,
          plans,
          protect: [mix, exported],
        })) as typeof blank;
      });
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  retentionStatus: async ([keep, now, _revision], _store, storage, native) => {
    const blank = {ok: false, error: '', count: 0, bytes: 0, protected: 0, files: []};
    try {
      if (native?.available) {
        const clock = await native.later({op: 'cacheClock'});
        if (clock.ok !== true || !Number.isFinite(clock.now) || Number(clock.now) <= 0)
          throw new Error('The native file clock is unavailable. No copies were removed.');
        now = Number(clock.now);
      }
      const cache = await readCache(storage),
        plan = await retentionPlan(storage, cache, keep, now);
      return {
        ...blank,
        ok: true,
        count: plan.files.length,
        bytes: plan.bytes,
        protected: plan.protected,
        files: plan.files.slice(0, 20).map(f => ({
          id: f.id,
          bytes: f.bytes,
          label:
            Object.values(cache.entries)
              .flatMap(e => e.takes)
              .find(t => t.id === f.id)
              ?.text.slice(0, 160) || 'Unused downloaded take',
        })),
      };
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  pruneTakeDownloads: async ([keep, now, spec], _store, storage, native) => {
    let removed = 0,
      bytes = 0;
    try {
      if (native?.available) {
        const clock = await native.later({op: 'cacheClock'});
        if (clock.ok !== true || !Number.isFinite(clock.now) || Number(clock.now) <= 0)
          throw new Error('The native file clock is unavailable. No copies were removed.');
        now = Number(clock.now);
      }
      return await withSyncProject(storage, async () => {
        const lock = await gate(storage, 'app:/data/takes.lock');
        try {
          // A branch copy or restore point written from here on may name a recording the plan would remove.
          const since = syncTouchCount();
          const cache = await readCache(storage),
            doc = await readDocument(storage),
            allowed = await auditionAssets(storage, doc),
            active = spec ? validatePlan(spec, allowed).clips.map(c => c.src) : [],
            plan = await retentionPlan(storage, cache, keep, now, active);
          await validateRetentionScan(storage, plan);
          const deleted = new Set<string>();
          for (const file of plan.files) {
            // Checked and issued in one turn: no write can land between them.
            if (syncWrittenSince(storage, since))
              throw new Error('New sync data arrived during cleanup. Nothing else was removed; scan again.');
            await storage.fs.rm(file.src);
            deleted.add(file.src);
            removed++;
            bytes += file.bytes;
          }
          const next = withoutDownloadedAssets(cache, deleted);
          await writeTakeCache(storage, next, cache);
          await removeTakeWaveforms(storage, cache, deleted);
          await storage.fs.atomicWriteFile(
            'app:/data/cache-cleanup-log.json',
            new TextEncoder().encode(JSON.stringify({created: now, removed, bytes, keep})),
          );
          return {ok: true, error: '', removed, bytes};
        } finally {
          await lock.unlock();
        }
      });
    } catch (e) {
      return {
        ok: false,
        error:
          errorMessage(e) +
          (removed
            ? ' ' +
              removed +
              ' unused copies were removed; their server recordings and all saved edits remain retained.'
            : ''),
        removed,
        bytes,
      };
    }
  },
} satisfies Partial<Sources>;
