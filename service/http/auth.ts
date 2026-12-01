/** Owner credentials (master pairing token, paired-device token or session cookie) and agent-token identification. */
import {randomBytes, timingSafeEqual} from 'node:crypto';
import type {AgentPrincipal, AgentTokens} from '../agent-tokens';
import type {OwnerDevice} from '../pairing';

/**
 * Who is calling: the owner, or an agent principal with scopes. `device` is the paired device when the
 * owner presented a device token as `Authorization: Bearer`; null for the master token or a console session.
 */
export type Caller = {owner: boolean; principal: AgentPrincipal | null; device?: OwnerDevice | null};
export const bearer = (req: Request) => req.headers.get('authorization')?.replace(/^Bearer /, '') || '';

/** Paired-device credentials (implemented by `Pairing`). */
export type DeviceCredentials = {
  verify(token: string): OwnerDevice | null;
  active(id: string): OwnerDevice | null;
};
/** Bun's `server.requestIP`, as passed to `fetch(req, server)`. */
export type RequestServer = {requestIP(req: Request): {address: string} | null};

/**
 * The address rate limits key on. The socket peer, unless the service runs behind `trustedProxies`
 * reverse proxies (TRUST_PROXY): then the address the outermost trusted proxy appended to
 * `X-Forwarded-For`. Without TRUST_PROXY the header is ignored, so it cannot be spoofed.
 */
export function clientAddress(req: Request, server: RequestServer | undefined, trustedProxies = 0): string {
  let direct = 'unknown';
  try {
    direct = server?.requestIP(req)?.address || 'unknown';
  } catch {
    /* Not a live socket request (tests, internal calls). */
  }
  if (!trustedProxies) return direct;
  const hops = (req.headers.get('x-forwarded-for') || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return hops[hops.length - trustedProxies] ?? hops[0] ?? direct;
}

const SESSION_MS = 8 * 60 * 60 * 1000,
  MAX_SESSIONS = 1000;

export class OwnerAuth {
  /** Console sessions; `device` is set when the session was opened with a device token, so revocation ends it. */
  private readonly sessions = new Map<string, {until: number; device: string | null}>();
  constructor(
    private readonly token: string,
    private readonly secure: boolean,
    private readonly devices?: DeviceCredentials,
  ) {}
  /** Constant-time comparison with the master pairing token. */
  matches(value: unknown) {
    if (typeof value !== 'string') return false;
    const a = Buffer.from(value),
      b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  /** The master token (`device: null`) or a non-revoked device token; null for anything else. */
  credential(value: unknown): {device: OwnerDevice | null} | null {
    if (this.matches(value)) return {device: null};
    const device = typeof value === 'string' && value ? this.devices?.verify(value) : null;
    return device ? {device} : null;
  }
  /** The owner credential on `req` (bearer token, then session cookie), or null. */
  owner(req: Request): {device: OwnerDevice | null} | null {
    const presented = this.credential(bearer(req));
    if (presented) return presented;
    const cookie =
      (req.headers.get('cookie') || '')
        .split(';')
        .map(c => c.trim())
        .find(c => c.startsWith('studio='))
        ?.slice(7) || '';
    const session = this.sessions.get(cookie);
    if (session && session.until > Date.now() && (!session.device || this.devices?.active(session.device)))
      return {device: null};
    if (session) this.sessions.delete(cookie);
    return null;
  }
  authorized(req: Request) {
    return this.owner(req) !== null;
  }
  /** A new 8-hour HttpOnly session; the oldest is evicted beyond 1000 sessions. */
  sessionCookie(device: string | null = null) {
    const now = Date.now();
    for (const [key, session] of this.sessions) if (session.until <= now) this.sessions.delete(key);
    if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    const session = randomBytes(32).toString('base64url');
    this.sessions.set(session, {until: now + SESSION_MS, device});
    return `studio=${session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${this.secure ? '; Secure' : ''}`;
  }
}

/** Resolves the caller, or null when neither an owner credential nor a live agent token is present. */
export function identifier(auth: OwnerAuth, tokens: AgentTokens) {
  return (req: Request): Caller | null => {
    const owner = auth.owner(req);
    if (owner) return {owner: true, principal: null, device: owner.device};
    const principal = tokens.verify(bearer(req));
    return principal ? {owner: false, principal} : null;
  };
}
