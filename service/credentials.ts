/** Sealed server credentials (SEC-1): AES-256-GCM envelopes bound to their purpose. */
import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto';
import {chmodSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {DomainError} from './errors';
import {loadEnv} from './env';
import type {Store} from './store';

/** Legacy envelope written by `ProviderConfig` before v2: file key, no associated data. */
export type EnvelopeV1 = {v: 1; nonce: string; tag: string; data: string};
/** Current envelope: `kid` names the key, `purpose` is authenticated as associated data. */
export type EnvelopeV2 = {v: 2; kid: string; nonce: string; tag: string; data: string};
export type Envelope = EnvelopeV1 | EnvelopeV2;
export type OpenOptions = {
  /** Accept a legacy v1 envelope (only where v1 was ever written, i.e. provider API keys). */
  allowV1?: boolean;
};
export type ReadSettingOptions = OpenOptions & {
  /** AAD purpose; defaults to the settings key. */
  purpose?: string;
  /** Accept a plaintext value written before sealing existed, re-sealing it in place. */
  plaintext?: boolean;
};

/** File name of the fallback key, beside `studio.sqlite` (kept for compatibility with v1 envelopes). */
export const KEY_FILE = 'provider-credential-key';
const AAD_PREFIX = 'audio-studio/credential/v2\0';

/** The credential cannot be opened (wrong or missing key, tampering, or purpose mismatch). */
export class CredentialUnavailable extends DomainError {
  constructor(
    message = 'A saved credential could not be opened. Restore the server credential key or replace the credential.',
    options: {cause?: unknown} = {},
  ) {
    super('credential_unavailable', 503, message, options);
  }
}

/**
 * Decodes `AUDIO_STUDIO_CREDENTIAL_KEY`: 32 bytes as base64/base64url or 64 hex characters, or an
 * absolute path to a file (e.g. a Docker/Coolify secret mount) holding either encoding or raw bytes.
 * Errors never include the value.
 */
export function decodeKey(raw: string): Buffer {
  const invalid = () =>
    new Error(
      'AUDIO_STUDIO_CREDENTIAL_KEY must be 32 bytes as base64 or hex, or an absolute path to a file containing it.',
    );
  let text = raw.trim();
  if (isAbsolute(text)) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(text);
    } catch {
      throw new Error('AUDIO_STUDIO_CREDENTIAL_KEY names a key file that cannot be read.');
    }
    if (bytes.length === 32) return bytes;
    text = bytes.toString('utf8').trim();
  }
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/_-]{43}={0,1}$/.test(text)) {
    const bytes = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (bytes.length === 32) return bytes;
  }
  throw invalid();
}

/** Non-secret key identifier stored in v2 envelopes. */
export function keyId(key: Buffer): string {
  return createHash('sha256').update('audio-studio/credential-kid\0').update(key).digest('hex').slice(0, 16);
}

/** True for anything shaped like a v1 or v2 envelope (as opposed to legacy plaintext). */
export function isEnvelope(value: unknown): value is Envelope {
  const v = value as Record<string, unknown> | null;
  return (
    !!v &&
    typeof v === 'object' &&
    (v.v === 1 || (v.v === 2 && typeof v.kid === 'string')) &&
    typeof v.nonce === 'string' &&
    typeof v.tag === 'string' &&
    typeof v.data === 'string'
  );
}

export type CredentialsOptions = {
  /** Directory holding the fallback key file (the data directory). */
  dir: string;
  /** Raw `AUDIO_STUDIO_CREDENTIAL_KEY`. When set it is the active key and no key file is created. */
  key?: string;
};

/**
 * Seals and opens credentials. The active key is the KEK from `AUDIO_STUDIO_CREDENTIAL_KEY` when
 * configured, otherwise `DATA_DIR/provider-credential-key` (created 0600 on first seal). Envelopes
 * sealed with the other key, or as v1, still open and report `needsReseal`.
 */
export class Credentials {
  private envKey?: Buffer;
  private fileKey?: Buffer;
  constructor(private readonly options: CredentialsOptions) {}
  /** Uses `AUDIO_STUDIO_CREDENTIAL_KEY` from `process.env` (read through `loadEnv`). */
  static forDir(dir: string, source: Record<string, string | undefined> = process.env) {
    return new Credentials({
      dir,
      key: loadEnv({AUDIO_STUDIO_CREDENTIAL_KEY: source.AUDIO_STUDIO_CREDENTIAL_KEY}).credentialKey,
    });
  }
  /** True when the KEK comes from the environment rather than the key file. */
  get external() {
    return !!this.options.key;
  }
  private env() {
    if (!this.options.key) return;
    return (this.envKey ??= decodeKey(this.options.key));
  }
  private file(create: boolean) {
    if (this.fileKey) return this.fileKey;
    const path = join(this.options.dir, KEY_FILE);
    if (!existsSync(path) && create) {
      try {
        writeFileSync(path, randomBytes(32), {flag: 'wx', mode: 0o600});
      } catch (error) {
        if (!existsSync(path)) throw error;
      }
    }
    if (!existsSync(path)) return;
    const bytes = readFileSync(path);
    if (bytes.length !== 32) throw new CredentialUnavailable('The server credential key file is damaged.');
    chmodSync(path, 0o600);
    return (this.fileKey = bytes);
  }
  private active() {
    const env = this.env();
    if (env) return env;
    return this.file(true)!;
  }
  /** Key id new envelopes are written with. Creates the key file when no KEK is configured. */
  activeKeyId() {
    return keyId(this.active());
  }
  seal(purpose: string, value: string): EnvelopeV2 {
    if (!purpose) throw new Error('A credential purpose is required.');
    const key = this.active(),
      nonce = randomBytes(12),
      cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(AAD_PREFIX + purpose, 'utf8'));
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return {
      v: 2,
      kid: keyId(key),
      nonce: nonce.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: body.toString('base64'),
    };
  }
  /** Opens an envelope sealed for `purpose`. Throws `CredentialUnavailable` on any failure. */
  open(purpose: string, envelope: unknown, options: OpenOptions = {}): string {
    try {
      if (!isEnvelope(envelope)) throw new Error('Not an envelope');
      let key: Buffer | undefined, aad: Buffer | undefined;
      if (envelope.v === 1) {
        if (!options.allowV1) throw new Error('v1 not accepted for this purpose');
        key = this.file(false);
      } else {
        const env = this.env();
        key = env && keyId(env) === envelope.kid ? env : undefined;
        if (!key) {
          const file = this.file(false);
          if (file && keyId(file) === envelope.kid) key = file;
        }
        aad = Buffer.from(AAD_PREFIX + purpose, 'utf8');
      }
      if (!key) throw new Error('Key unavailable');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'));
      if (aad) decipher.setAAD(aad);
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8');
    } catch (error) {
      if (error instanceof CredentialUnavailable) throw error;
      throw new CredentialUnavailable(undefined, {cause: error});
    }
  }
  /** True when an envelope should be rewritten: legacy v1, or sealed with a key other than the active one. */
  needsReseal(envelope: Envelope) {
    return envelope.v !== 2 || envelope.kid !== this.activeKeyId();
  }

  /**
   * Reads a sealed JSON value from `settings`. Lazily migrates: plaintext (when allowed), v1 and
   * other-key envelopes are re-sealed as v2 under the active key and written back.
   */
  readSetting<T>(store: Store, key: string, options: ReadSettingOptions = {}): T | undefined {
    const stored = store.get<unknown>(key);
    if (stored === undefined) return;
    const purpose = options.purpose ?? key;
    if (!isEnvelope(stored)) {
      if (!options.plaintext) throw new CredentialUnavailable();
      store.set(key, this.seal(purpose, JSON.stringify(stored)));
      return stored as T;
    }
    const text = this.open(purpose, stored, options);
    let value: T;
    try {
      value = JSON.parse(text) as T;
    } catch (error) {
      throw new CredentialUnavailable(undefined, {cause: error});
    }
    if (this.needsReseal(stored)) store.set(key, this.seal(purpose, text));
    return value;
  }
  /** Writes `value` as a sealed JSON v2 envelope. */
  writeSetting(store: Store, key: string, value: unknown, purpose = key) {
    store.set(key, this.seal(purpose, JSON.stringify(value)));
  }
}
