// The hand-off of where the person was listening, between their devices: each device reports its place in a
// cloud episode as it moves, and a device that is paused takes up a place another device reported later.
// Part of the data module composed in app.ts.
import type {Storage, Store as SecretStore} from './app.contract.d.ts';
import {api, reviewConnection} from './app-service';
import {errorMessage, refuse} from './reply';
import {changeLibrary, readLibrary} from './production';
import {stateFs} from './state-files';

/** This device's identity, the one its review notes carry; `stamp` makes it on first use. */
export async function deviceId(storage: Storage, stamp: string) {
  const known = (await readLibrary(storage)).clientId;
  if (known) return known;
  const made = await changeLibrary(storage, stamp, l => l);
  if (!made.ok) throw new Error(made.error);
  return (await readLibrary(storage)).clientId;
}

type Spot = {
  clientId: string;
  at: number;
  playing: boolean;
  selected: string;
  mode: 'listen' | 'arrange';
  rangeStart: number;
  rangeEnd: number;
  reviewRange: boolean;
  updated: number;
};
/** When each episode's place was last taken from another device (the service's clock), so it is taken once. */
const TAKEN = 'app:/data/handoff.json';
async function taken(storage: Storage): Promise<Record<string, number>> {
  try {
    return JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(TAKEN)));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return {};
    throw e;
  }
}
export async function shareListening(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  stamp: string,
  place: Omit<Spot, 'updated' | 'clientId'>,
) {
  if (!source.startsWith('episode:')) return {ok: true, error: ''};
  try {
    const connection = await reviewConnection(endpoint, token, store),
      spot = {...place, clientId: await deviceId(storage, stamp)};
    await api(connection.base, `/v1/episodes/${source.slice(8)}/listening`, connection.credential, store, spot);
    return {ok: true, error: ''};
  } catch (e) {
    return refuse(e);
  }
}
const nothing = {
  found: false,
  at: 0,
  selected: '',
  mode: 'listen',
  rangeStart: 0,
  rangeEnd: 0,
  reviewRange: false,
};
/** The place another device reported in this episode since this one last took one; `found` false otherwise. */
export async function takeListening(
  storage: Storage,
  source: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  stamp: string,
) {
  if (!source.startsWith('episode:')) return {ok: true, error: '', source, ...nothing};
  try {
    const clientId = await deviceId(storage, stamp),
      connection = await reviewConnection(endpoint, token, store),
      {listening: spot} = (await api(
        connection.base,
        `/v1/episodes/${source.slice(8)}/listening`,
        connection.credential,
        store,
      )) as {listening: Spot | null};
    if (!spot || spot.clientId === clientId) return {ok: true, error: '', source, ...nothing};
    const all = await taken(storage);
    if ((all[source] ?? 0) >= spot.updated) return {ok: true, error: '', source, ...nothing};
    all[source] = spot.updated;
    await stateFs(storage).atomicWriteFile(TAKEN, new TextEncoder().encode(JSON.stringify(all)));
    return {
      ok: true,
      error: '',
      source,
      found: true,
      at: spot.at,
      selected: spot.selected,
      mode: spot.mode,
      rangeStart: spot.rangeStart,
      rangeEnd: Math.max(spot.rangeStart, spot.rangeEnd),
      reviewRange: spot.reviewRange,
    };
  } catch (e) {
    return {ok: false, error: errorMessage(e), source, ...nothing};
  }
}
