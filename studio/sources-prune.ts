// Archive prune (docs/archive-prune/PLAN.md): an archived or deleted episode leaves this device.
// Part of the data module composed in app.ts.
import type {Sources} from './app.contract.d.ts';
import {shareArchived, sweepPruned, tidyEpisodes} from './episode-prune';

export const pruneSources = {
  /** Phase 1, no network: closes the open episode when it goes, and delists every copy that can go now. */
  tidyEpisodes: async ([endpoint, keep], _store, storage, native) => tidyEpisodes(storage, endpoint, keep, native),
  /** Shares the archived copies kept only because their work isn't on the service yet. */
  shareArchived: async ([endpoint, token, stamp], store, storage, native) =>
    shareArchived(storage, store, native, endpoint, token, stamp),
  /** Phase 2, in the background: removes what delisted copies left, recordings only once proven unused (and held). */
  sweepPruned: async ([endpoint, token], store, storage, native) =>
    sweepPruned(storage, store, native, endpoint, token),
} satisfies Partial<Sources>;
