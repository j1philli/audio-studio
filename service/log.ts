/** JSON-lines logger on stderr with redaction of credentials and absolute filesystem paths. */
import {randomUUID} from 'node:crypto';

export type LogLevel = 'info' | 'warn' | 'error';
/** Conventional fields: `requestId`, `task` and `err` (serialized as `{name,message,code?}`). */
export type LogFields = {requestId?: string; task?: string; err?: unknown; [key: string]: unknown};
export type LogSink = (line: string) => void;

const stderrSink: LogSink = line => {
  process.stderr.write(line + '\n');
};
let sink: LogSink = stderrSink;

/** Absolute paths under common filesystem roots become `[path]` (or `[path]/<file.ext>`). URLs are left intact. */
const pathPattern =
  /(?<![\w.~-])\/+(?:Users|home|private|var|tmp|app|data|opt|etc|root|Volumes|srv|mnt|usr|nix|run|runner|workspaces?)(?:\/[^\s'"`,;:()<>[\]{}]*)?/g;

/**
 * Removes bearer/agent/device/provider tokens, session cookies and absolute paths from free text.
 * Pairing codes (`XXXX-XXXX`) are deliberately not matched: the setup code must be readable in the log.
 */
export function redact(text: string): string {
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [redacted]')
    .replace(/\bmcp_[A-Za-z0-9_-]{16,}/g, 'mcp_[redacted]')
    .replace(/\bdev_[A-Za-z0-9_-]{16,}/g, 'dev_[redacted]')
    .replace(/\b(sk|xai)-[A-Za-z0-9_-]{16,}/g, '$1-[redacted]')
    .replace(/\bstudio=[A-Za-z0-9_-]{32,}/g, 'studio=[redacted]')
    .replace(pathPattern, match => {
      const base = match.slice(match.lastIndexOf('/') + 1);
      return base.includes('.') ? `[path]/${base}` : '[path]';
    });
}

/** A redacted, serializable summary of a thrown value. */
export function errorFields(err: unknown): {name: string; message: string; code?: string} {
  if (err instanceof Error) {
    const code = (err as {code?: unknown}).code;
    return {name: err.name, message: redact(err.message), ...(typeof code === 'string' ? {code} : {})};
  }
  return {name: typeof err, message: redact(String(err))};
}

function write(level: LogLevel, msg: string, fields: LogFields = {}) {
  const entry = {time: new Date().toISOString(), level, msg, ...fields};
  let line: string;
  try {
    line = JSON.stringify(entry, (_key, value) =>
      typeof value === 'string'
        ? redact(value)
        : typeof value === 'bigint'
          ? String(value)
          : value instanceof Error
            ? errorFields(value)
            : value,
    );
  } catch {
    line = JSON.stringify({
      time: entry.time,
      level,
      msg: redact(msg),
      requestId: fields.requestId,
      task: fields.task,
      unserializable: true,
    });
  }
  try {
    sink(line);
  } catch {
    /* Logging must never break the caller. */
  }
}

export const log = {
  info: (msg: string, fields?: LogFields) => write('info', msg, fields),
  warn: (msg: string, fields?: LogFields) => write('warn', msg, fields),
  error: (msg: string, fields?: LogFields) => write('error', msg, fields),
};

/** A `.catch()` handler for background paths: logs the failure at `warn` instead of swallowing it. */
export function logFailure(msg: string, fields: Omit<LogFields, 'err'> = {}): (err: unknown) => void {
  return err => log.warn(msg, {...fields, err});
}

/** Redirects log lines (e.g. to capture them in tests). Pass `null` for stderr. Returns a restore function. */
export function setLogSink(next: LogSink | null): () => void {
  const previous = sink;
  sink = next ?? stderrSink;
  return () => {
    sink = previous;
  };
}

/** A fresh opaque id that correlates a client-visible failure with its log line. */
export const newRequestId = () => randomUUID();
