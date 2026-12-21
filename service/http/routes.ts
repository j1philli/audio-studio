/** A small ordered route table and the request pipeline: origin check → public → authenticate → principal → owner. */
import {promisify} from 'node:util';
import {gzip} from 'node:zlib';
import type {AgentPrincipal} from '../agent-tokens';
import {Forbidden, NotFound} from '../errors';
import {newRequestId} from '../log';
import type {OwnerDevice} from '../pairing';
import {type Caller, clientAddress, type RequestServer} from './auth';
import {errorResponse, json} from './respond';
import {type LiveBus, topics, withOrigin} from '../live';
import {log} from '../log';

/**
 * `public`: no credential. `principal`: the owner or any live agent token (the handler checks scopes).
 * `owner`: the master pairing token, a paired-device token or an owner session only.
 */
export type RouteAccess = 'public' | 'principal' | 'owner';
export type RouteContext = {
  req: Request;
  url: URL;
  params: string[];
  requestId: string;
  owner: boolean;
  principal: AgentPrincipal | null;
  /** The paired device whose token authenticated this owner request; null otherwise. */
  device: OwnerDevice | null;
  /** The caller's address for rate limiting (see `clientAddress`). */
  client: string;
};
export type Route = {
  method: string;
  path: string | RegExp;
  access: RouteAccess;
  handler: (context: RouteContext) => Response | Promise<Response>;
};

/** `method` is an HTTP verb or `*`; a string `path` matches exactly, a RegExp must match the whole path and its groups become `params`. */
export const route = (
  access: RouteAccess,
  method: string,
  path: string | RegExp,
  handler: Route['handler'],
): Route => ({access, method, path, handler});
/** A UUID path segment, as the service has always matched it. */
export const ID = '([a-f0-9-]{36})';
export const pattern = (source: string) => new RegExp('^' + source + '$');

export class Router {
  constructor(readonly routes: readonly Route[]) {}
  match(access: RouteAccess, method: string, path: string): {route: Route; params: string[]} | null {
    for (const route of this.routes) {
      if (route.access !== access || (route.method !== '*' && route.method !== method)) continue;
      if (typeof route.path === 'string') {
        if (route.path === path) return {route, params: []};
        continue;
      }
      const match = route.path.exec(path);
      if (match && match[0] === path) return {route, params: match.slice(1)};
    }
    return null;
  }
  /** `ACCESS METHOD PATH` lines in dispatch order (for the inventory snapshot). */
  inventory() {
    return this.routes.map(r => `${r.access} ${r.method} ${typeof r.path === 'string' ? r.path : r.path.source}`);
  }
}

export function createHttpHandler(options: {
  origin: string;
  routes: readonly Route[];
  identify: (req: Request) => Caller | null;
  /** Reverse proxies in front of the service whose `X-Forwarded-For` is trusted (TRUST_PROXY). */
  trustedProxies?: number;
  /** The live change feed, for the route fallback (live.ts). */
  live?: LiveBus;
}) {
  const router = new Router(options.routes);
  const run = async (
    hit: {route: Route; params: string[]},
    req: Request,
    url: URL,
    requestId: string,
    caller: Caller,
    client: string,
  ) => {
    try {
      const {owner, principal, device = null} = caller;
      // Live changes this request causes name the paired device that made them (live.ts `self`).
      return await withOrigin(device?.id ?? '', async request => {
        const response = await hit.route.handler({
          req,
          url,
          params: hit.params,
          requestId,
          owner,
          principal,
          device,
          client,
        });
        // A change an owner route made but did not announce still pokes the apps, coarsely, and says where a
        // publish is missing (docs/LIVE-SYNC.md).
        if (
          options.live &&
          hit.route.access === 'owner' &&
          req.method !== 'GET' &&
          req.method !== 'HEAD' &&
          response.status < 400 &&
          !request.published
        ) {
          const topic = fallbackTopic(url.pathname);
          if (topic) {
            options.live.publish(topic);
            log.info('Live change published by the route fallback.', {method: req.method, path: url.pathname, topic});
          }
        }
        return owner ? compressSnapshot(req, url.pathname, response) : response;
      });
    } catch (error) {
      return errorResponse(error, requestId);
    }
  };
  return {
    router,
    async fetch(req: Request, server?: RequestServer): Promise<Response> {
      const url = new URL(req.url),
        path = url.pathname,
        requestId = newRequestId(),
        client = clientAddress(req, server, options.trustedProxies);
      if (req.headers.get('origin') && req.headers.get('origin') !== options.origin)
        return errorResponse(new Forbidden('Origin refused', {code: 'origin_refused'}), requestId);
      const open = router.match('public', req.method, path);
      if (open) return run(open, req, url, requestId, {owner: false, principal: null}, client);
      const caller = options.identify(req);
      if (!caller)
        return json({error: 'Pairing required', code: 'pairing_required', requestId}, 401, {'X-Request-Id': requestId});
      const shared = router.match('principal', req.method, path);
      if (shared) return run(shared, req, url, requestId, caller, client);
      if (!caller.owner)
        return errorResponse(new Forbidden('Agent credentials are restricted to their MCP tools.'), requestId);
      const owned = router.match('owner', req.method, path);
      return owned
        ? run(owned, req, url, requestId, caller, client)
        : errorResponse(new NotFound('Not found'), requestId);
    },
  };
}

const gzipAsync = promisify(gzip);
const SNAPSHOT = /^\/v1\/(?:library$|status$|episodes\/|sync\/(?:episodes|versions|drafts)\/)/;
const MANIFESTS = '/v1/sync/audio/manifests';

/** Only buffered owner snapshots. Never read a stream, audio file, range, credential or MCP reply here. */
async function compressSnapshot(req: Request, path: string, response: Response) {
  if (!(req.method === 'GET' && SNAPSHOT.test(path)) && !(req.method === 'POST' && path === MANIFESTS)) return response;
  if (
    response.status !== 200 ||
    response.headers.has('content-encoding') ||
    !response.headers.get('content-type')?.startsWith('application/json')
  )
    return response;
  response.headers.append('Vary', 'Accept-Encoding');
  const accepts = req.headers
    .get('accept-encoding')
    ?.split(',')
    .some(item => {
      const match = /^\s*(?:x-)?gzip\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(item);
      return match && (match[1] === undefined || Number(match[1]) > 0);
    });
  if (!accepts) return response;
  const bytes = await response.bytes();
  const headers = new Headers(response.headers);
  // Keep zlib off the request thread. Compression failure must not lose the original reply.
  if (bytes.byteLength >= 1024) {
    const encoded = await gzipAsync(bytes, {level: 1}).catch(() => null);
    if (encoded && encoded.byteLength < bytes.byteLength) {
      headers.set('Content-Encoding', 'gzip');
      headers.set('Content-Length', String(encoded.byteLength));
      return new Response(encoded, {headers});
    }
  }
  return new Response(bytes, {headers});
}

/**
 * POSTs that change nothing an app shows (a prepare that only reads, a lookup of a lost reply, an agent context the
 * app itself just sent): no fallback poke, or two devices would poke each other's pulls forever.
 */
const QUIET = [/\/prepare$/, /\/resolve$/, /^\/v1\/agent\/contexts$/, /^\/session$/];
const UUID = '([a-f0-9-]{36})';
/** The coarse topic for an owner write that published nothing: its episode, its show, settings or the library. */
export function fallbackTopic(path: string): string | null {
  if (path === MANIFESTS || QUIET.some(q => q.test(path))) return null;
  const episode = new RegExp(`^/v1/(?:sync/)?episodes/${UUID}(?:/|$)`).exec(path);
  if (episode) return topics.episode(episode[1]!);
  const show = new RegExp(`^/v1/shows/${UUID}(?:/|$)`).exec(path);
  if (show) return topics.show(show[1]!);
  if (/^\/v1\/provider-tasks(?:\/|$)/.test(path)) return topics.providerTasks;
  if (/^\/(?:connect$|v1\/(?:pairing|providers|agent-connections|agent-tokens|fish)(?:\/|$))/.test(path))
    return topics.settings;
  return topics.library;
}
