import {test, expect} from 'bun:test';
import {createCipheriv, randomBytes} from 'node:crypto';
import {existsSync, mkdtempSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store';
import {TaskJournal} from './providers/journal';
import {ProviderConfig} from './providers/config';
import {
  Credentials,
  CredentialUnavailable,
  KEY_FILE,
  decodeKey,
  isEnvelope,
  keyId,
  type EnvelopeV1,
} from './credentials';
import {DomainError} from './errors';

const KEK = Buffer.alloc(32, 7);
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'studio-credentials-')),
    store = new Store(dir);
  return {
    dir,
    store,
    close() {
      store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
/** Exactly what ProviderConfig wrote before v2: file key, no associated data. */
function sealV1(key: Buffer, value: string): EnvelopeV1 {
  const nonce = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, nonce),
    data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return {
    v: 1,
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

test('v2 envelopes round-trip under the purpose they were sealed for and hide the value', () => {
  const t = setup();
  try {
    const c = new Credentials({dir: t.dir});
    expect(existsSync(join(t.dir, KEY_FILE))).toBe(false);
    const sealed = c.seal('provider.credential:openai', 'dummy-secret');
    expect(sealed.v).toBe(2);
    expect(sealed.kid).toBe(c.activeKeyId());
    expect(JSON.stringify(sealed)).not.toContain('dummy-secret');
    expect(statSync(join(t.dir, KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(c.open('provider.credential:openai', sealed)).toBe('dummy-secret');
    expect(new Credentials({dir: t.dir}).open('provider.credential:openai', sealed)).toBe('dummy-secret');
    expect(c.seal('p', 'same').nonce).not.toBe(c.seal('p', 'same').nonce);
  } finally {
    t.close();
  }
});

test('tampering, a different purpose (AAD) or a missing key fails closed as credential_unavailable', () => {
  const t = setup();
  try {
    const c = new Credentials({dir: t.dir, key: KEK.toString('base64')}),
      sealed = c.seal('provider.credential:openai', 'dummy-secret');
    const flip = (s: string) => {
      const b = Buffer.from(s, 'base64');
      b[0] ^= 1;
      return b.toString('base64');
    };
    for (const bad of [
      {...sealed, data: flip(sealed.data)},
      {...sealed, tag: flip(sealed.tag)},
      {...sealed, nonce: flip(sealed.nonce)},
      {...sealed, data: 'broken'},
    ])
      expect(() => c.open('provider.credential:openai', bad)).toThrow(CredentialUnavailable);
    let caught: unknown;
    try {
      c.open('provider.credential:xai', sealed);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe('credential_unavailable');
    expect(String((caught as Error).message)).not.toContain('dummy');
    expect(() =>
      new Credentials({dir: t.dir, key: Buffer.alloc(32, 8).toString('hex')}).open(
        'provider.credential:openai',
        sealed,
      ),
    ).toThrow(CredentialUnavailable);
    expect(() => new Credentials({dir: t.dir}).open('provider.credential:openai', sealed)).toThrow(
      CredentialUnavailable,
    );
    expect(() => c.open('provider.credential:openai', {...sealed, v: 3})).toThrow(CredentialUnavailable);
    expect(() => c.open('x', 'plaintext')).toThrow(CredentialUnavailable);
  } finally {
    t.close();
  }
});

test('v1 envelopes open only where allowed, and ProviderConfig re-seals them as v2 on read', () => {
  const t = setup();
  try {
    const fileKey = randomBytes(32);
    writeFileSync(join(t.dir, KEY_FILE), fileKey, {mode: 0o600});
    const v1 = sealV1(fileKey, 'dummy-legacy-secret'),
      c = new Credentials({dir: t.dir});
    expect(c.open('provider.credential:openai', v1, {allowV1: true})).toBe('dummy-legacy-secret');
    expect(() => c.open('oauth.tokens', v1)).toThrow(CredentialUnavailable);
    expect(c.needsReseal(v1)).toBe(true);
    t.store.set('provider.credential:openai', v1);
    const config = new ProviderConfig(t.store, new TaskJournal(t.store.db), {}, Date.now, c);
    expect(config.credential('openai')).toBe('dummy-legacy-secret');
    const upgraded = t.store.get<any>('provider.credential:openai');
    expect(upgraded.v).toBe(2);
    expect(upgraded.kid).toBe(keyId(fileKey));
    expect(config.credential('openai')).toBe('dummy-legacy-secret');
    // The v2 envelope is bound to its slot: moving it to xai no longer opens.
    t.store.set('provider.credential:xai', upgraded);
    expect(() => config.credential('xai')).toThrow('could not be opened');
  } finally {
    t.close();
  }
});

test('an environment KEK becomes the active key, never creates a key file, and migrates file-key envelopes lazily', () => {
  const t = setup();
  try {
    const fileOnly = new Credentials({dir: t.dir}),
      old = fileOnly.seal('oauth.tokens', JSON.stringify({access_token: 'dummy-token'}));
    t.store.set('oauth.tokens', old);
    const withKek = new Credentials({dir: t.dir, key: KEK.toString('hex')});
    expect(withKek.activeKeyId()).toBe(keyId(KEK));
    expect(withKek.needsReseal(old)).toBe(true);
    expect(withKek.readSetting<any>(t.store, 'oauth.tokens')).toEqual({access_token: 'dummy-token'});
    const migrated = t.store.get<any>('oauth.tokens');
    expect(migrated.kid).toBe(keyId(KEK));
    rmSync(join(t.dir, KEY_FILE));
    expect(withKek.readSetting<any>(t.store, 'oauth.tokens')).toEqual({access_token: 'dummy-token'});
    const fresh = setup();
    try {
      new Credentials({dir: fresh.dir, key: KEK.toString('base64')}).seal('p', 'v');
      expect(existsSync(join(fresh.dir, KEY_FILE))).toBe(false);
    } finally {
      fresh.close();
    }
  } finally {
    t.close();
  }
});

test('plaintext settings migrate only when allowed; non-envelope data otherwise fails closed', () => {
  const t = setup();
  try {
    const c = new Credentials({dir: t.dir, key: KEK.toString('base64url')});
    t.store.set('oauth.verifier', 'dummy-verifier');
    expect(() => c.readSetting(t.store, 'oauth.verifier')).toThrow(CredentialUnavailable);
    expect(c.readSetting<string>(t.store, 'oauth.verifier', {plaintext: true})).toBe('dummy-verifier');
    const sealed = t.store.get<unknown>('oauth.verifier');
    expect(isEnvelope(sealed)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain('dummy-verifier');
    expect(c.readSetting<string>(t.store, 'oauth.verifier')).toBe('dummy-verifier');
    expect(c.readSetting(t.store, 'missing')).toBeUndefined();
  } finally {
    t.close();
  }
});

test('KEK decoding accepts hex, base64, base64url and secret files, and rejects anything else without echoing it', () => {
  const t = setup();
  try {
    expect(decodeKey(KEK.toString('hex'))).toEqual(KEK);
    expect(decodeKey(KEK.toString('base64'))).toEqual(KEK);
    expect(decodeKey(KEK.toString('base64url'))).toEqual(KEK);
    const encoded = join(t.dir, 'secret'),
      raw = join(t.dir, 'raw');
    writeFileSync(encoded, KEK.toString('base64') + '\n');
    writeFileSync(raw, KEK);
    expect(decodeKey(encoded)).toEqual(KEK);
    expect(decodeKey(raw)).toEqual(KEK);
    for (const bad of ['too-short-secret-value', Buffer.alloc(16).toString('hex'), 'x'.repeat(64)])
      expect(() => decodeKey(bad)).toThrow(/^AUDIO_STUDIO_CREDENTIAL_KEY must/);
    try {
      decodeKey('not-a-key-value');
    } catch (e) {
      expect((e as Error).message).not.toContain('not-a-key-value');
    }
    expect(() => decodeKey(join(t.dir, 'absent'))).toThrow('cannot be read');
    expect(Credentials.forDir(t.dir, {AUDIO_STUDIO_CREDENTIAL_KEY: KEK.toString('hex')}).activeKeyId()).toBe(
      keyId(KEK),
    );
    expect(Credentials.forDir(t.dir, {AUDIO_STUDIO_CREDENTIAL_KEY: ''}).external).toBe(false);
  } finally {
    t.close();
  }
});
