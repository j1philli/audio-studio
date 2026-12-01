import {sha256} from '@noble/hashes/sha2.js';
import {stableJSON} from './stable-json';
/** Lower-case hexadecimal of a digest. */
export const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
/** SHA-256 of a string's UTF-8 bytes, as lower-case hex. */
export const sha256Hex = (text: string) => hex(sha256(new TextEncoder().encode(text)));
/** SHA-256 of a value's canonical (stable-key-order) JSON, as lower-case hex. */
export const sha256HexJSON = (value: unknown) => sha256Hex(stableJSON(value));
