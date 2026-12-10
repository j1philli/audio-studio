// Opening a cloud episode, as its show row tells it: checking, downloading audio (bytes of a known
// total), preparing the editor; and after the person leaves, what stays on this device.
// Part of the data module composed in app.ts. Window-local and in memory, like the activation scope.
import type {Storage} from './app.contract.d.ts';

export type OpenPhase = 'checking' | 'downloading' | 'preparing' | 'downloaded' | 'partial' | 'failed';
type Entry = {run: number; phase: OpenPhase; done: number; total: number; error: string};

const opens = new WeakMap<Storage, Map<string, Entry>>();
let runs = 0;

/**
 * A speech line's likely size, for progress and download batching only: sized as a 24 kHz mono PCM16 WAV
 * (48 000 bytes a second and its header). Lines generated since DEV-48 may be 44.1 kHz (service/voice-format.ts);
 * the estimate then runs short and the progress bar fills early, which is all it affects.
 */
export const speechBytes = (duration: number) => Math.round(Math.max(0, duration) * 48000) + 44;

/**
 * One opening of one episode. A later opening of the same episode takes the row over, so an older
 * one that is still finishing its downloads never writes over it.
 */
export function trackOpen(storage: Storage, id: string) {
  const table = opens.get(storage) ?? new Map<string, Entry>();
  opens.set(storage, table);
  const run = ++runs,
    previous = table.get(id),
    entry: Entry = {run, phase: 'checking', done: 0, total: previous?.total ?? 0, error: ''};
  table.set(id, entry);
  const owned = () => table.get(id)?.run === run;
  let downloaded = false;
  return {
    /** The bytes this opening fetches or finds already on this device. */
    plan(total: number) {
      if (!owned()) return;
      entry.total = Math.max(0, total);
      entry.done = 0;
      entry.phase = 'downloading';
    },
    /** Bytes now on this device (downloaded, or already there from an earlier opening). */
    add(bytes: number) {
      if (!owned() || !Number.isFinite(bytes) || bytes <= 0) return;
      entry.done = Math.min(entry.total || Number.MAX_SAFE_INTEGER, entry.done + bytes);
    },
    /** Every file is on this device; what is left is local. */
    preparing() {
      downloaded = true;
      if (!owned()) return;
      entry.done = entry.total;
      entry.phase = 'preparing';
    },
    /** It opened: the row says where the episode is again. */
    opened() {
      if (owned()) table.delete(id);
    },
    /**
     * It did not open. Leaving the show while it ran keeps the files (U1 activation intent), so the
     * row says a second tap is quick; any other failure is said on the row and in the open card.
     */
    failed(error: string, superseded: boolean) {
      if (!owned()) return;
      if (superseded && downloaded) entry.phase = 'downloaded';
      else if (superseded && entry.done > 0) entry.phase = 'partial';
      else if (superseded) table.delete(id);
      else {
        entry.phase = 'failed';
        entry.error = error;
      }
    },
  };
}
export type OpenTracker = ReturnType<typeof trackOpen>;

const megabytes = (bytes: number) => {
  const mb = bytes / 1e6;
  return mb >= 10 || mb === 0 ? String(Math.round(mb)) : mb.toFixed(1);
};
/** What a row says while its episode opens, or after the opening stopped. */
export function openLabel(phase: OpenPhase, done: number, total: number) {
  const amount = total > 0 ? `${megabytes(Math.min(done, total))} of ${megabytes(total)} MB` : '';
  switch (phase) {
    case 'checking':
      return 'Opening · checking the episode…';
    case 'downloading':
      return amount ? `Downloading audio · ${amount}` : 'Downloading audio…';
    case 'preparing':
      return 'Preparing editor…';
    case 'downloaded':
      return 'Downloaded · tap to open';
    case 'partial':
      return amount ? `Partly downloaded · ${amount} · tap to resume` : 'Partly downloaded · tap to resume';
    case 'failed':
      return 'Couldn’t open · tap to try again';
  }
}
/** The `openProgress` resource: every episode that is opening or stopped opening in this window. */
export function openProgressView(storage: Storage) {
  const table = opens.get(storage) ?? new Map<string, Entry>();
  return {
    items: [...table].map(([id, e]) => ({
      id,
      phase: e.phase,
      label: openLabel(e.phase, e.done, e.total),
      busy: e.phase === 'checking' || e.phase === 'downloading' || e.phase === 'preparing',
      // -1: no measure yet (an indeterminate bar while busy).
      fraction:
        e.phase === 'preparing' || e.phase === 'downloaded'
          ? 1
          : (e.phase === 'downloading' || e.phase === 'partial') && e.total > 0
            ? Math.min(1, e.done / e.total)
            : -1,
      error: e.error,
    })),
  };
}
