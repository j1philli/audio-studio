/** Hash in bounded turns; canonical identities are byte-for-byte unchanged. */
import {sha256} from '@noble/hashes/sha2.js';
import {stableJSONChunks, yieldArchive} from './stable-json';
import {hex} from './hash';
const encoder = new TextEncoder();
/**
 * The runtime's own SHA-256 (`crypto.subtle`, native code), or null without one. Interpreted, the hash in script is
 * most of a sync's CPU time: about 40 ms for one 58 KB project, against under 1 ms to write its JSON.
 */
const runtime = () =>
  typeof crypto !== 'undefined' && typeof crypto.subtle?.digest === 'function' ? crypto.subtle : null;
const runtimeHash = async (subtle: SubtleCrypto, bytes: Uint8Array) =>
  hex(new Uint8Array(await subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)));
/** A SHA-256 fed in parts. The runtime's digest takes the bytes whole, so for it the parts are kept until the end. */
function hasher() {
  const subtle = runtime();
  if (!subtle) {
    const hash = sha256.create();
    return {update: (part: Uint8Array) => void hash.update(part), digest: async () => hex(hash.digest())};
  }
  const parts: Uint8Array[] = [];
  return {
    update: (part: Uint8Array) => void parts.push(part),
    digest: async () => {
      const all = new Uint8Array(parts.reduce((n, part) => n + part.byteLength, 0));
      let at = 0;
      for (const part of parts) {
        all.set(part, at);
        at += part.byteLength;
      }
      return runtimeHash(subtle, all);
    },
  };
}
/** SHA-256 of a string's UTF-8 bytes, as lower-case hex: `sha256Hex` (hash.ts) by the runtime's digest. */
export async function textHashAsync(text: string) {
  return bytesHashAsync(encoder.encode(text));
}
export async function syncHashAsync(value: unknown) {
  const hash = hasher();
  await yieldArchive();
  for (const chunk of stableJSONChunks(value)) {
    hash.update(encoder.encode(chunk));
    await yieldArchive();
  }
  return hash.digest();
}
export async function cloudVersionHash(value: {
  episode: string;
  device: string;
  base: string | null;
  parents: string[];
  snapshot: unknown;
  label: string;
}) {
  const hash = hasher();
  hash.update(
    encoder.encode(JSON.stringify([value.episode, value.device, value.base, value.parents]).slice(0, -1) + ',"'),
  );
  await yieldArchive();
  for (const chunk of stableJSONChunks(value.snapshot)) {
    hash.update(encoder.encode(JSON.stringify(chunk).slice(1, -1)));
    await yieldArchive();
  }
  hash.update(encoder.encode('",' + JSON.stringify(value.label) + ']'));
  return hash.digest();
}
export async function bytesHashAsync(bytes: Uint8Array) {
  const subtle = runtime();
  if (subtle) return runtimeHash(subtle, bytes);
  const hash = sha256.create();
  for (let at = 0; at < bytes.byteLength; at += 8192) {
    hash.update(bytes.subarray(at, at + 8192));
    await yieldArchive();
  }
  return hex(hash.digest());
}

export async function syncJSONBytes(value: unknown, limit = Number.MAX_SAFE_INTEGER) {
  let bytes = 0;
  for (const chunk of stableJSONChunks(value)) {
    bytes += encoder.encode(chunk).byteLength;
    if (bytes > limit) return bytes;
    await yieldArchive();
  }
  return bytes;
}
