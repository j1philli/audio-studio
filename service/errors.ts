/** One error model for HTTP routes and MCP tool results (ARCH-2, SEC-2). */
import {ZodError} from 'zod';
import {log, redact} from './log';

export type ErrorIssue = {path: string; message: string; code: string};
export type DomainErrorOptions = {
  /** When false the client sees a generic message; the original is logged. Default true. */
  expose?: boolean;
  /** Extra machine-readable fields merged into the HTTP body / MCP structuredContent. */
  details?: Record<string, unknown>;
  cause?: unknown;
};
type SubclassOptions = DomainErrorOptions & {code?: string};

/** Message shown for unexpected failures (unchanged from the previous HTTP catch-all). */
export const INTERNAL_MESSAGE =
  'The service could not complete this operation. Your saved work is preserved; check the service log.';

/** An expected failure with a stable `code` and an HTTP `status`. */
export class DomainError extends Error {
  readonly expose: boolean;
  readonly details?: Record<string, unknown>;
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    options: DomainErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : {cause: options.cause});
    this.name = new.target.name;
    this.expose = options.expose ?? true;
    this.details = options.details;
  }
}
/** 404 `not_found`. */
export class NotFound extends DomainError {
  constructor(message = 'Not found.', options: SubclassOptions = {}) {
    super(options.code ?? 'not_found', 404, message, options);
  }
}
/** 409 `conflict`; use for every expectedRevision / expectedHead mismatch. */
export class Conflict extends DomainError {
  constructor(message = 'The resource changed. Refresh and try again.', options: SubclassOptions = {}) {
    super(options.code ?? 'conflict', 409, message, options);
  }
}
/** 403 `forbidden`. */
export class Forbidden extends DomainError {
  constructor(message = 'This credential cannot perform this action.', options: SubclassOptions = {}) {
    super(options.code ?? 'forbidden', 403, message, options);
  }
}
/** 400 `invalid` (or 422 via `status`), optionally carrying a per-field issue list. */
export class Invalid extends DomainError {
  readonly issues: ErrorIssue[];
  constructor(
    message = 'The request is invalid.',
    options: SubclassOptions & {issues?: ErrorIssue[]; status?: 400 | 422} = {},
  ) {
    super(options.code ?? 'invalid', options.status ?? 400, message, options);
    this.issues = options.issues ?? [];
  }
  static fromZod(error: ZodError): Invalid {
    const issues = error.issues
      .slice(0, 50)
      .map(i => ({path: i.path.join('.'), message: redact(i.message), code: i.code}));
    const summary = issues
      .slice(0, 3)
      .map(i => (i.path ? `${i.path}: ${i.message}` : i.message))
      .join('; ');
    return new Invalid(summary ? `Invalid request: ${summary}` : 'The request is invalid.', {issues, cause: error});
  }
}

/** True when a message probably reveals storage internals, paths or credentials. */
export function looksInternal(message: string): boolean {
  return (
    /SQLITE|database|ENOENT|EACCES|EPERM|\/Users\/|\/private\/|\/app\/|\/data\//i.test(message) ||
    redact(message) !== message
  );
}

export type DescribeOptions = {
  /** Transitional: map plain `Error`s to 400 `request_failed` with their (non-internal) message
   *  instead of 500 `internal`. Matches the pre-Stage-1 HTTP catch-all. Default false. */
  exposeUnknown?: boolean;
};
export type ErrorDescription = {
  status: number;
  code: string;
  message: string;
  issues?: ErrorIssue[];
  details?: Record<string, unknown>;
  /** True when the client-facing message differs from the original or status ≥ 500; such errors are logged. */
  hidden: boolean;
};

/** Classifies any thrown value into status, code and a client-safe message. */
export function describeError(error: unknown, options: DescribeOptions = {}): ErrorDescription {
  const value = error instanceof ZodError ? Invalid.fromZod(error) : error;
  if (value instanceof DomainError) {
    const message = value.expose ? value.message : INTERNAL_MESSAGE;
    return {
      status: value.status,
      code: value.code,
      message,
      ...(value instanceof Invalid && value.issues.length ? {issues: value.issues} : {}),
      ...(value.details ? {details: value.details} : {}),
      hidden: message !== value.message || value.status >= 500,
    };
  }
  const original = error instanceof Error ? error.message : String(error);
  if (options.exposeUnknown) {
    const internal = looksInternal(original);
    return {status: 400, code: 'request_failed', message: internal ? INTERNAL_MESSAGE : original, hidden: internal};
  }
  return {status: 500, code: 'internal', message: INTERNAL_MESSAGE, hidden: true};
}

function report(error: unknown, d: ErrorDescription, surface: 'http' | 'mcp', requestId?: string) {
  if (!d.hidden) return;
  (d.status >= 500 ? log.error : log.warn)('request failed', {
    surface,
    requestId,
    code: d.code,
    status: d.status,
    err: error,
  });
}

/** HTTP response `{error, code, requestId, issues?, ...details}` with `Cache-Control: no-store`. Logs hidden failures. */
export function toHttp(
  error: unknown,
  requestId: string,
  options: DescribeOptions & {headers?: Record<string, string>} = {},
): Response {
  const d = describeError(error, options);
  report(error, d, 'http', requestId);
  return Response.json(
    {...d.details, error: d.message, code: d.code, requestId, ...(d.issues ? {issues: d.issues} : {})},
    {status: d.status, headers: {'Cache-Control': 'no-store', 'X-Request-Id': requestId, ...options.headers}},
  );
}

export type McpErrorResult = {
  isError: true;
  content: {type: 'text'; text: string}[];
  structuredContent: {error: string; code: string; requestId?: string; issues?: ErrorIssue[]; [key: string]: unknown};
  [key: string]: unknown;
};
/** MCP `tools/call` result with `isError: true` (instead of a JSON-RPC protocol error). Logs hidden failures. */
export function toMcpResult(error: unknown, requestId?: string, options: DescribeOptions = {}): McpErrorResult {
  const d = describeError(error, options);
  report(error, d, 'mcp', requestId);
  return {
    isError: true,
    content: [{type: 'text', text: d.message}],
    structuredContent: {
      ...d.details,
      error: d.message,
      code: d.code,
      ...(requestId ? {requestId} : {}),
      ...(d.issues ? {issues: d.issues} : {}),
    },
  };
}
