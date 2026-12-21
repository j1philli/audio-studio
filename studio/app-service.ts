// Requests to the generation service: authenticated JSON calls, connections and sync HTTP.
// Part of the data module composed in app.ts.
import type {Storage, Store as SecretStore} from './app.contract.d.ts';
import {changeLibrary} from './production';
import {SYNC_RESPONSE_BYTES} from './sync-limits';
import type {SyncHttp} from './sync-client';
import {serviceBase} from './service-url';
import {idempotentMethod, withNetworkRetry} from './net-retry';
/**
 * The service credential read now, before the answer's first await, for an answer that runs long
 * (downloads): its later requests read this copy, as the store cannot be read once the runtime has
 * let the answer go. That only changes which error a let-go answer reports; what keeps an answer
 * alive is keeping each turn within its budget (`turns.ts`). A read that fails (a locked secret) is
 * said when a request needs the credential, not before, so a local open still works. Other names go
 * to the store.
 */
export function holdServiceCredential(store: SecretStore, token: string): SecretStore {
  let kept: string | null = null,
    failure: unknown = null;
  try {
    // A token given with the request is kept now, as `api` would keep it, while the store is reachable.
    if (token.trim()) store.set('trial.service', token.trim());
    kept = token.trim() || store.get('trial.service');
  } catch (e) {
    failure = e;
  }
  const held = () => {
    if (failure) throw failure;
    return kept;
  };
  return {
    get: name => (name === 'trial.service' ? held() : store.get(name)),
    set: (name, value) => {
      if (name !== 'trial.service') return store.set(name, value);
      if (value === held()) return;
      store.set(name, value);
      kept = value;
    },
    forget: name => {
      store.forget(name);
      if (name === 'trial.service') kept = null;
    },
    has: name => (name === 'trial.service' ? !!held() : store.has(name)),
    locked: name => store.locked(name),
    unlock: (name, options) => store.unlock(name, options),
    protect: name => store.protect(name),
    unprotect: (name, options) => store.unprotect(name, options),
    keepKey: (name, pair) => store.keepKey(name, pair),
    key: name => store.key(name),
  };
}
export async function api(endpoint: string, path: string, token: string, store: SecretStore, body?: unknown) {
  return (await dated(endpoint, path, token, store, body)).result;
}
/** `api`, with the service's clock from the reply's Date header (data sources have no clock). */
export async function dated(endpoint: string, path: string, token: string, store: SecretStore, body?: unknown) {
  if (token.trim()) await store.set('trial.service', token.trim());
  const credential = token.trim() || (await store.get('trial.service'));
  if (!credential) throw new Error('Pair this device in Settings first.');
  const send = async () => {
    const response = await fetch(serviceBase(endpoint) + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json'},
      exactTimeout: 30000,
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
    // The body is read inside the attempt, so a connection lost mid-reply is retried too.
    return {response, text: await response.text()};
  };
  let response: Response, text: string;
  try {
    ({response, text} = replaySafe(path, body) ? await withNetworkRetry(send) : await send());
  } catch (e) {
    throw new Error(unreachable(endpoint, e));
  }
  let result = {} as Awaited<ReturnType<Response['json']>>;
  try {
    result = JSON.parse(text);
  } catch {}
  if (!response.ok)
    throw Object.assign(
      new Error(
        response.status === 401 || response.status === 403
          ? 'The service didn’t accept this device. Pair it again in Settings.'
          : result.error || `The service couldn’t do that (error ${response.status}).`,
      ),
      {code: typeof result.code === 'string' ? result.code : ''},
    );
  return {result, date: Date.parse(response.headers.get('date') || '')};
}
/**
 * A request `api` may send again after the network dropped it: every GET, and a POST the service
 * replays by its `requestKey` (`/v1/episodes`, `Production.submitDraft`, returns the same episode), and
 * a show delete (`Production.deleteShow` replays), and archive/unarchive (target states).
 * Every other POST is sent once.
 */
function replaySafe(path: string, body: unknown) {
  if (body === undefined) return true;
  // Deleting a show replays: the service answers a second delete with the first one's result.
  if (/^\/v1\/shows\/[a-f0-9-]{36}\/delete$/.test(path)) return true;
  // DEV-43: archive and unarchive set a target state, so a repeat changes nothing.
  if (/^\/v1\/episodes\/[a-f0-9-]{36}\/(archive|unarchive)$/.test(path)) return true;
  return path === '/v1/episodes' && typeof (body as {requestKey?: unknown} | null)?.requestKey === 'string';
}
/** A request that never reached the service, in words a person can act on. */
export function unreachable(endpoint: string, e: unknown) {
  const message = e instanceof Error ? e.message : String(e),
    base = serviceBase(endpoint),
    address = base.replace(/^https?:\/\//, '');
  if (base === '') return 'Enter your service’s address, like audio.example.com.';
  if (!/^https?:\/\/[^/\s]+(\/|$)/.test(base))
    return `${address} isn’t a web address. Enter your service’s address, like audio.example.com.`;
  if (/grant|net\.fetch|not allowed|permission/i.test(message))
    return 'This address isn’t allowed. Use your service’s https:// address.';
  const detail = networkDetail(e);
  if (/timeout|timed out|abort/i.test(message))
    return `${address} didn’t answer in time. Check that the service is running, then try again.${detail}`;
  return `Couldn’t reach ${address}. Check the address and your connection, then try again.${detail}`;
}
/** The platform's own reason, kept short, so a failure on one device can be diagnosed from its screen. */
function networkDetail(e: unknown) {
  const err = e as {name?: unknown; kind?: unknown; message?: unknown} | null;
  const parts = [err?.kind ?? err?.name, err?.message ?? String(e)]
    .filter(v => typeof v === 'string' && v.trim() !== '')
    .map(v => String(v).trim());
  const text = [...new Set(parts)].join(': ').replace(/\s+/g, ' ').slice(0, 160);
  return text ? ` (Details: ${text})` : '';
}
export async function reviewConnection(endpoint: string, token: string, store: SecretStore) {
  const base = serviceBase(endpoint);
  const url = new URL(base);
  if (url.username || url.password)
    throw new Error('Remove the name and password from the service address. Pair this device in Settings instead.');
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Enter an HTTP or HTTPS service address.');
  const credential = token.trim() || (await store.get('trial.service'));
  if (!credential) throw new Error('Pair this device in Settings first.');
  if (token.trim()) await store.set('trial.service', credential);
  return {base, credential};
}
export async function saveProviderAvailability(storage: Storage, status: any) {
  if (!Array.isArray(status.providers)) throw new Error('The service returned no provider connection status.');
  const providerStatus: Partial<Record<'openai' | 'xai', {configured: boolean; available: number}>> = {};
  for (const p of status.providers) {
    // Fish's connection and limit are read from /v1/status; only the key providers are kept here.
    if (p?.provider === 'fish') continue;
    if (
      !['openai', 'xai'].includes(p.provider) ||
      typeof p.configured !== 'boolean' ||
      !Number.isSafeInteger(p.available) ||
      p.available < 0
    )
      throw new Error('Invalid provider connection status.');
    providerStatus[p.provider as 'openai' | 'xai'] = {configured: p.configured, available: p.available};
  }
  const result = await changeLibrary(storage, '', l => ({...l, providerStatus}));
  if (!result.ok) throw new Error(result.error);
}
export async function syncHttp(endpoint: string, token: string, store: SecretStore) {
  const connection = await reviewConnection(endpoint, token, store);
  return {
    service: connection.base,
    http: Object.assign(
      (path: string, init: Parameters<SyncHttp>[1] = {}) => {
        const request = {
          exactIndependentHttp: {maxResponseBytes: SYNC_RESPONSE_BYTES},
          ...init,
          headers: {...Object.fromEntries(new Headers(init.headers)), Authorization: `Bearer ${connection.credential}`},
        };
        // GETs (metadata, branches and resumable audio parts) and the read-only manifest batch lookup
        // are sent again after a dropped connection; uploads and publishes are sent once.
        const send = () => fetch(connection.base + path, request),
          retryable =
            idempotentMethod(init.method) ||
            (path === '/v1/sync/audio/manifests' && (init.method || '').toUpperCase() === 'POST');
        return (retryable ? withNetworkRetry(send, () => !!init.signal?.aborted) : send()).catch((e: unknown) => {
          if (init.signal?.aborted) throw e;
          // Tagged so a flow can tell "no connection" from an answer (sources-sync.ts buildComparison).
          throw Object.assign(new Error(unreachable(connection.base, e)), {unreachable: true});
        });
      },
      {direct: {base: connection.base, authorization: `Bearer ${connection.credential}`}},
    ) as SyncHttp,
  };
}
