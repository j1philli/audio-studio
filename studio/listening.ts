import type {Storage} from './app.contract.d.ts';
import {isDemoSource} from './demo';
import {gate} from './gates';
import {stateFs} from './state-files';
export type ListeningState = {
  source: string;
  at: number;
  selected: string;
  mode: string;
  rangeStart: number;
  rangeEnd: number;
  reviewRange: boolean;
  windowStart: number;
  zoom: number;
  follow: boolean;
  scoreKey: string;
  scoreOffset: number;
  arrangeScroll: number;
  location: string;
};
const FILE = 'app:/data/listening.json';
export function listeningDefaults(source: string): ListeningState {
  return {
    source,
    at: 0,
    selected: '1',
    mode: isDemoSource(source) || source.startsWith('episode:') ? 'listen' : 'arrange',
    rangeStart: 0,
    rangeEnd: 0,
    reviewRange: false,
    windowStart: 0,
    zoom: 1,
    follow: true,
    scoreKey: 'intro',
    scoreOffset: 0,
    arrangeScroll: 0,
    location: '',
  };
}
async function states(storage: Storage): Promise<Record<string, ListeningState>> {
  try {
    return JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(FILE)));
  } catch (e) {
    if ((e as {code: string}).code === 'ENOENT') return {};
    throw e;
  }
}
export async function listeningState(storage: Storage, source: string): Promise<ListeningState> {
  return {...listeningDefaults(source), ...(await states(storage))[source]};
}
export async function saveListening(
  storage: Storage,
  value: Pick<ListeningState, 'source' | 'at' | 'selected' | 'mode'> & Partial<ListeningState>,
) {
  const next = {
    ...listeningDefaults(value.source),
    ...Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)),
  } as ListeningState;
  if (
    ![next.at, next.rangeStart, next.rangeEnd, next.windowStart, next.zoom, next.scoreOffset, next.arrangeScroll].every(
      Number.isFinite,
    ) ||
    next.at < 0 ||
    next.rangeStart < 0 ||
    next.rangeEnd < next.rangeStart ||
    next.windowStart < 0 ||
    next.zoom < 1 ||
    !['listen', 'arrange'].includes(next.mode)
  )
    throw new Error('Invalid episode view state.');
  const lock = await gate(storage, 'app:/data/listening.lock');
  try {
    const all = await states(storage);
    all[value.source] = next;
    await stateFs(storage).atomicWriteFile(FILE, new TextEncoder().encode(JSON.stringify(all)));
  } finally {
    await lock.unlock();
  }
}
/** Archive prune: drops an episode's listening place (docs/archive-prune/PLAN.md). */
export async function forgetListening(storage: Storage, source: string) {
  const lock = await gate(storage, 'app:/data/listening.lock');
  try {
    const all = await states(storage);
    if (!Object.hasOwn(all, source)) return;
    delete all[source];
    await stateFs(storage).atomicWriteFile(FILE, new TextEncoder().encode(JSON.stringify(all)));
  } finally {
    await lock.unlock();
  }
}
