/** Hash in bounded turns; canonical identities are byte-for-byte unchanged. */
import {sha256} from '@noble/hashes/sha2.js';
import {stableJSONChunks, yieldArchive} from './stable-json';
import {hex} from './hash';
const encoder = new TextEncoder();
export async function syncHashAsync(value: unknown) {
  const hash = sha256.create();
  await yieldArchive();
  for (const chunk of stableJSONChunks(value)) {
    hash.update(encoder.encode(chunk));
    await yieldArchive();
  }
  return hex(hash.digest());
}
export async function cloudVersionHash(value: {
  episode: string;
  device: string;
  base: string | null;
  parents: string[];
  snapshot: unknown;
  label: string;
}) {
  const hash = sha256.create();
  hash.update(
    encoder.encode(JSON.stringify([value.episode, value.device, value.base, value.parents]).slice(0, -1) + ',"'),
  );
  await yieldArchive();
  for (const chunk of stableJSONChunks(value.snapshot)) {
    hash.update(encoder.encode(JSON.stringify(chunk).slice(1, -1)));
    await yieldArchive();
  }
  hash.update(encoder.encode('",' + JSON.stringify(value.label) + ']'));
  return hex(hash.digest());
}
export async function bytesHashAsync(bytes: Uint8Array) {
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
