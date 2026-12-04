/** The `/mcp` endpoint: modern stateless and legacy MCP transports over one tool registry. */
import {Server, createMcpHandler, hostHeaderValidationResponse} from '@modelcontextprotocol/server';
import {Forbidden, toMcpResult} from '../errors';
import {newRequestId} from '../log';
import {REQUEST_BODY_BYTES} from '../limits';
import type {Caller} from '../http/auth';
import type {ToolRegistry} from './registry';

const loopback = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * Tool descriptions and results are UTF-8 (curly quotes, ×, –). Every JSON and SSE response names
 * its charset so clients that default to Latin-1 for `text/*` (Python requests) decode it correctly.
 */
export async function withUtf8Charset(response: Response | Promise<Response>): Promise<Response> {
  const res = await response,
    type = res.headers.get('content-type');
  if (!type || /;\s*charset=/i.test(type) || !/^(text\/event-stream|application\/json)\b/i.test(type)) return res;
  const headers = new Headers(res.headers);
  headers.set('content-type', `${type}; charset=utf-8`);
  return new Response(res.body, {status: res.status, statusText: res.statusText, headers});
}

export function createMcpEndpoint(options: {
  registry: ToolRegistry;
  origin: string;
  identify: (req: Request) => Caller | null;
}) {
  const {registry, identify} = options,
    host = new URL(options.origin).hostname,
    hosts = [host, ...(loopback.includes(host) ? loopback : [])];
  const handler = createMcpHandler(
    context => {
      const mcp = new Server({name: 'audio-studio-trial', version: '0.17.0'}, {capabilities: {tools: {}}});
      /** Every MCP request re-authenticates; the route already refused anonymous callers. */
      const caller = () => {
        const incoming = context.requestInfo;
        if (!incoming) throw new Error('Authenticated HTTP context is required.');
        return identify(incoming);
      };
      mcp.setRequestHandler('tools/list', async () => {
        const who = caller();
        if (!who) throw new Error('Agent connection expired or was revoked.');
        return {tools: registry.list(who.owner, who.principal)};
      });
      mcp.setRequestHandler('tools/call', async request => {
        const requestId = newRequestId(),
          who = caller();
        if (!who)
          return toMcpResult(
            new Forbidden('Agent connection expired or was revoked.', {code: 'unauthorized'}),
            requestId,
          ) as any;
        return registry.call(request.params.name, request.params.arguments, {...who, requestId});
      });
      return mcp;
    },
    {legacy: 'stateless', maxRequestBodySize: REQUEST_BODY_BYTES, maxSubscriptions: 64},
  );
  return {
    /** Refuses a foreign Host header (DNS rebinding) before dispatching to the MCP transport. */
    fetch: (req: Request) => withUtf8Charset(hostHeaderValidationResponse(req, hosts) ?? handler.fetch(req)),
    close: () => handler.close(),
  };
}
