/** Response helpers shared by every HTTP surface (owner routes, sync, creative). */
import {ZodError} from 'zod';
import {DomainError, Invalid, looksInternal, toHttp} from '../errors';

/** JSON with `Cache-Control: no-store` (the service's default for API responses). */
export const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(value, {status, headers: {'Cache-Control': 'no-store', ...headers}});

/** Parses a JSON request body; a malformed body is a 400 `invalid` rather than a parser message. */
export async function readJson(req: Request): Promise<any> {
  try {
    return await req.json();
  } catch (cause) {
    throw new Invalid('The request body must be valid JSON.', {cause});
  }
}

/**
 * Maps any thrown value to `{error, code, requestId}`. Typed DomainErrors and ZodErrors keep their
 * status; other errors keep the transitional 400 with their message (internal-looking messages are
 * replaced and logged). `fallbackCode` names that 400 for surfaces with an established code.
 */
export function errorResponse(
  error: unknown,
  requestId: string,
  options: {fallbackCode?: string; headers?: Record<string, string>} = {},
): Response {
  if (options.fallbackCode && !(error instanceof DomainError) && !(error instanceof ZodError)) {
    const message = error instanceof Error ? error.message : String(error);
    error = new DomainError(options.fallbackCode, 400, message, {expose: !looksInternal(message), cause: error});
  }
  return toHttp(error, requestId, {exposeUnknown: true, headers: options.headers});
}
