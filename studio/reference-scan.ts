/**
 * Finds the recordings a saved JSON file names without parsing it into objects (retention.ts). It reads the bytes
 * once, checks they are well-formed JSON (a damaged file stops cleanup, as JSON.parse did), and ends the turn every
 * `step` bytes so a large file never holds the data module's 100 ms turn (turns.ts).
 *
 * It finds exactly what `referencedAudio(JSON.parse(text))` finds, keys and values alike, with one difference on
 * the safe side: a value a repeated key replaces still counts.
 */
import {nextTurn} from './turns';

const decoder = new TextDecoder(),
  PREFIX = [...new TextEncoder().encode('app:/data/')],
  SUFFIX = [...new TextEncoder().encode('.wav')],
  /** A path can be no longer than this; an escaped string longer than it is not decoded (no file has such a name). */
  ESCAPED_LIMIT = 65536,
  MAX_DEPTH = 100000;
const OBJECT = 0,
  ARRAY = 1;
const VALUE = 0,
  AFTER = 1,
  KEY = 2,
  COLON = 3;

export const isReference = (text: string) => text.startsWith('app:/data/') && text.endsWith('.wav');

function rawReference(bytes: Uint8Array, start: number, end: number) {
  if (end - start < PREFIX.length + SUFFIX.length) return false;
  for (let k = 0; k < PREFIX.length; k++) if (bytes[start + k] !== PREFIX[k]) return false;
  for (let k = 0; k < SUFFIX.length; k++) if (bytes[end - SUFFIX.length + k] !== SUFFIX[k]) return false;
  return true;
}
const hex = (c: number | undefined) =>
  c !== undefined && ((c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102));
const space = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

/** Adds every app:/data/….wav string in the JSON `bytes` to `found`; throws a SyntaxError on malformed JSON. */
export async function scanReferences(bytes: Uint8Array, found = new Set<string>(), step = 65536) {
  const n = bytes.length,
    stack: number[] = [];
  let i = n >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0,
    next = i + step,
    mode = VALUE,
    /** Just after { or [, where the closing bracket may follow at once. */
    opened = false;
  const fail = (what: string): never => {
    throw new SyntaxError(`Malformed JSON at byte ${i}: ${what}`);
  };
  // Every token, every run of white space and every long string or number checks the step: no shape of file
  // scans more than `step` bytes in one turn.
  const turn = async () => {
    if (i >= next) {
      await nextTurn();
      next = i + step;
    }
  };
  for (;;) {
    if (i >= next) await turn();
    while (i < n && space(bytes[i])) {
      i++;
      if (i >= next) await turn();
    }
    if (mode === AFTER) {
      if (!stack.length) {
        if (i < n) fail('text after the end');
        return found;
      }
      const c = bytes[i],
        top = stack[stack.length - 1];
      if (c === 44) {
        i++;
        mode = top === OBJECT ? KEY : VALUE;
      } else if (c === 125 && top === OBJECT) {
        i++;
        stack.pop();
      } else if (c === 93 && top === ARRAY) {
        i++;
        stack.pop();
      } else fail(i >= n ? 'unexpected end' : 'expected , or a closing bracket');
      continue;
    }
    if (i >= n) fail('unexpected end');
    const c = bytes[i];
    if (mode === COLON) {
      if (c !== 58) fail('expected :');
      i++;
      mode = VALUE;
      continue;
    }
    if (opened) {
      opened = false;
      if (c === (stack[stack.length - 1] === OBJECT ? 125 : 93)) {
        i++;
        stack.pop();
        mode = AFTER;
        continue;
      }
    }
    if (mode === KEY && c !== 34) fail('expected a key');
    if (c === 34) {
      // A string: keys and values both name recordings (referencedAudio).
      const start = ++i;
      let escaped = false;
      for (;;) {
        if (i >= next) await turn();
        if (i >= n) fail('unterminated string');
        const b = bytes[i];
        if (b === 34) break;
        if (b < 0x20) fail('control character in a string');
        if (b === 92) {
          escaped = true;
          const e = bytes[i + 1];
          if (e === 117) {
            if (!hex(bytes[i + 2]) || !hex(bytes[i + 3]) || !hex(bytes[i + 4]) || !hex(bytes[i + 5]))
              fail('bad \\u escape');
            i += 6;
          } else if (e === 34 || e === 92 || e === 47 || e === 98 || e === 102 || e === 110 || e === 114 || e === 116)
            i += 2;
          else fail('bad escape');
          continue;
        }
        i++;
      }
      const end = i++;
      if (escaped) {
        if (end - start <= ESCAPED_LIMIT) {
          const text = JSON.parse(decoder.decode(bytes.subarray(start - 1, end + 1))) as string;
          if (isReference(text)) found.add(text);
        }
      } else if (rawReference(bytes, start, end)) found.add(decoder.decode(bytes.subarray(start, end)));
      mode = mode === KEY ? COLON : AFTER;
      continue;
    }
    if (c === 123 || c === 91) {
      i++;
      if (stack.length >= MAX_DEPTH) fail('nested too deeply');
      stack.push(c === 123 ? OBJECT : ARRAY);
      mode = c === 123 ? KEY : VALUE;
      opened = true;
      continue;
    }
    if (c === 116 || c === 102 || c === 110) {
      const word = c === 116 ? 'true' : c === 102 ? 'false' : 'null';
      for (let k = 0; k < word.length; k++) if (bytes[i + k] !== word.charCodeAt(k)) fail('bad literal');
      i += word.length;
      mode = AFTER;
      continue;
    }
    if (c === 45 || (c >= 48 && c <= 57)) {
      if (bytes[i] === 45) i++;
      const digit = (k: number) => bytes[k] !== undefined && bytes[k] >= 48 && bytes[k] <= 57;
      // Digits of the whole part, the fraction and the exponent; a run checks the step like a string does.
      for (let part = 0; part < 3; part++) {
        if (part === 1) {
          if (bytes[i] !== 46) continue;
          i++;
        } else if (part === 2) {
          if (bytes[i] !== 101 && bytes[i] !== 69) break;
          i++;
          if (bytes[i] === 43 || bytes[i] === 45) i++;
        } else if (bytes[i] === 48) {
          i++;
          continue;
        }
        if (!digit(i)) fail('bad number');
        while (digit(i)) {
          i++;
          if (i >= next) await turn();
        }
      }
      mode = AFTER;
      continue;
    }
    fail('unexpected character');
  }
}
