// Device pairing (docs/pairing/API.md): redeem a code for this device's own credential, show which
// device this is, give another device a one-time code, list and revoke paired devices.
// The credential is kept under `trial.service`, where every owner request already reads it.
import type {Store as SecretStore} from './app.contract.d.ts';
import {unreachable} from './app-service';
import {serviceBase} from './service-url';

const CREDENTIAL = 'trial.service';
const ALPHABET = /^[ABCDEFGHJKMNPQRSTVWXYZ23456789]{8}$/;

/** A typed code as the service compares it: upper case, without spaces or hyphens. */
export const normalizePairingCode = (code: string) => code.toUpperCase().replace(/[\s-]+/g, '');

type Answer = {status: number; body: any; date: number};

/** One pairing request. A request that never reached the service throws `unreachable`'s words. */
async function call(endpoint: string, method: string, path: string, credential: string, body?: unknown) {
  let response: Response;
  try {
    response = await fetch(serviceBase(endpoint) + path, {
      method,
      headers: {
        ...(credential ? {Authorization: `Bearer ${credential}`} : {}),
        ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
      },
      exactTimeout: 30000,
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
  } catch (e) {
    throw new Error(unreachable(endpoint, e));
  }
  const parsed = await response.json().catch(() => ({}));
  return {status: response.status, body: parsed ?? {}, date: Date.parse(response.headers.get('date') || '')} as Answer;
}

function refusal(a: Answer, words: string) {
  if (a.status === 401 || a.status === 403) return 'This device isn’t paired with the service anymore. Pair it again.';
  if (a.status === 429) return 'Too many tries. Wait a few minutes.';
  return typeof a.body.error === 'string' && a.body.error ? a.body.error : `${words} (error ${a.status}).`;
}

const stored = async (store: SecretStore) => ((await store.get(CREDENTIAL)) || '').trim();

/** Whether this device is paired, which device it is, and whether the service offers a setup code. */
export async function pairingState(endpoint: string, store: SecretStore) {
  const credential = await stored(store);
  const view = {
    checked: true,
    paired: credential !== '',
    deviceId: '',
    deviceName: '',
    viaToken: false,
    setupKnown: false,
    setupAvailable: false,
    notice: '',
    error: '',
  };
  if (!/^https?:\/\/[^/\s]+/.test(serviceBase(endpoint))) return view;
  try {
    if (!credential) {
      const status = await call(endpoint, 'GET', '/v1/pairing/status', '');
      if (status.status === 200 && typeof status.body.setupAvailable === 'boolean')
        return {...view, setupKnown: true, setupAvailable: status.body.setupAvailable};
      return view;
    }
    const me = await call(endpoint, 'GET', '/v1/pairing/me', credential);
    if (me.status === 401 || me.status === 403)
      return {...view, paired: false, notice: 'This device was unpaired. Pair it again to reconnect.'};
    // A service without pairing (404) still takes the stored token: paired, device unnamed.
    if (me.status !== 200) return view;
    const device = me.body.device;
    if (device && typeof device.id === 'string')
      return {...view, deviceId: device.id, deviceName: String(device.name || '')};
    return {...view, viaToken: true};
  } catch (e) {
    return {...view, error: (e as Error).message};
  }
}

/** Trade a pairing code for this device's credential and keep it where the pairing token was kept. */
export async function redeemPairing(endpoint: string, code: string, deviceName: string, store: SecretStore) {
  const normalized = normalizePairingCode(code),
    name = deviceName.trim().slice(0, 80);
  if (!ALPHABET.test(normalized)) return {ok: false, error: 'Enter the 8-character code, like ABCD-2345.'};
  if (!name) return {ok: false, error: 'Name this device.'};
  try {
    const a = await call(endpoint, 'POST', '/v1/pairing/redeem', '', {code: normalized, deviceName: name});
    if (a.status === 200 && typeof a.body.token === 'string' && a.body.token) {
      await store.set(CREDENTIAL, a.body.token);
      return {ok: true, error: ''};
    }
    if (a.status === 401 || a.body.code === 'pairing_code_invalid')
      return {ok: false, error: 'That code didn’t work. It may be mistyped, already used or expired.'};
    if (a.status === 429) return {ok: false, error: 'Too many tries. Wait a few minutes.'};
    if (a.status === 404)
      return {ok: false, error: 'This service doesn’t take pairing codes yet. Use a pairing token instead.'};
    return {ok: false, error: refusal(a, 'The service couldn’t pair this device')};
  } catch (e) {
    return {ok: false, error: (e as Error).message};
  }
}

const owner = async (store: SecretStore) => {
  const credential = await stored(store);
  if (!credential) throw new Error('Pair this device in Settings first.');
  return credential;
};

/** A one-time code for another device. Its minutes left are measured on the service's clock. */
export async function createPairingCode(endpoint: string, now: number, store: SecretStore) {
  try {
    const a = await call(endpoint, 'POST', '/v1/pairing/codes', await owner(store), {});
    if (a.status !== 200 || typeof a.body.code !== 'string' || typeof a.body.expiresAt !== 'number')
      return {ok: false, error: refusal(a, 'The service couldn’t make a code'), code: '', minutes: 0};
    const from = Number.isFinite(a.date) ? a.date : now;
    return {
      ok: true,
      error: '',
      code: a.body.code,
      minutes: Math.max(1, Math.round((a.body.expiresAt - from) / 60000)),
    };
  } catch (e) {
    return {ok: false, error: (e as Error).message, code: '', minutes: 0};
  }
}

/** When a device was last seen, against the service's clock. */
export function lastSeen(at: number, now: number) {
  if (!Number.isFinite(at) || at <= 0) return 'Not seen yet';
  const minutes = Math.floor(Math.max(0, now - at) / 60000);
  if (minutes < 2) return 'Active now';
  if (minutes < 60) return `Last seen ${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Last seen ${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'Last seen yesterday';
  return `Last seen ${new Intl.DateTimeFormat(undefined, {month: 'short', day: 'numeric', year: 'numeric'}).format(new Date(at))}`;
}

export async function pairedDevices(endpoint: string, store: SecretStore) {
  try {
    const a = await call(endpoint, 'GET', '/v1/pairing/devices', await owner(store));
    if (a.status !== 200 || !Array.isArray(a.body.devices))
      return {ok: false, error: refusal(a, 'The service couldn’t list devices'), devices: []};
    const now = Number.isFinite(a.date)
      ? a.date
      : Math.max(0, ...a.body.devices.map((d: any) => Number(d.lastSeenAt) || 0));
    return {
      ok: true,
      error: '',
      devices: a.body.devices.map((d: any) => ({
        id: String(d.id),
        name: String(d.name || 'Unnamed device'),
        lastSeen: d.current ? 'Active now' : lastSeen(Number(d.lastSeenAt), now),
        current: d.current === true,
      })),
    };
  } catch (e) {
    return {ok: false, error: (e as Error).message, devices: []};
  }
}

/** Revoke a paired device. Revoking this one also forgets its credential, so the app reads as not paired. */
export async function revokePairedDevice(endpoint: string, id: string, current: boolean, store: SecretStore) {
  try {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error('Choose a device.');
    const a = await call(endpoint, 'DELETE', `/v1/pairing/devices/${id}`, await owner(store));
    if (a.status !== 200) return {ok: false, error: refusal(a, 'The service couldn’t revoke that device'), current};
    if (current) await store.forget(CREDENTIAL);
    return {ok: true, error: '', current};
  } catch (e) {
    return {ok: false, error: (e as Error).message, current};
  }
}
