/** Compiled Ajv validators cached by the SHA-256 of a schema's stable JSON (ARCH-8). */
import Ajv, {type ValidateFunction} from 'ajv';
import {createHash} from 'node:crypto';
import {stableJSON} from '../studio/stable-json';

/** Bounded LRU of validators. Each entry has its own Ajv instance, so `$id` collisions cannot clash. */
export class ValidatorCache {
  private readonly entries = new Map<string, ValidateFunction>();
  constructor(readonly max = 64) {
    if (!Number.isInteger(max) || max < 1) throw new Error('Validator cache size must be a positive integer.');
  }
  get size() {
    return this.entries.size;
  }
  /** Returns the cached validator or compiles one (`strict: false`, as before). Compile errors are thrown and not cached. */
  get(schema: object | boolean): ValidateFunction {
    const key = createHash('sha256').update(stableJSON(schema)).digest('hex');
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    const validate = new Ajv({strict: false}).compile(schema);
    this.entries.set(key, validate);
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value!);
    return validate;
  }
  clear() {
    this.entries.clear();
  }
}

const shared = new ValidatorCache();
/** Shared cached validator. Validators are reused, so read `validate.errors` right after calling it. */
export const compiledValidator = (schema: object | boolean): ValidateFunction => shared.get(schema);
