/** A small ordered route table and the request pipeline: origin check → public → authenticate → principal → owner. */
import type {AgentPrincipal} from '../agent-tokens';
import {Forbidden, NotFound} from '../errors';
import {newRequestId} from '../log';
import type {OwnerDevice} from '../pairing';
import {type Caller, clientAddress, type RequestServer} from './auth';
import {errorResponse, json} from './respond';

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
      return await hit.route.handler({req, url, params: hit.params, requestId, owner, principal, device, client});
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
