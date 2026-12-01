/** Cache against actual atomic-file text, never size/mtime. One active document per
 * storage owner bounds retained memory. Pending decodes can be shared safely. */
export class ExactTextCache<T> {
  private entries = new WeakMap<object, {text: string; promise: Promise<T>}>();
  load(owner: object, text: string, decode: () => Promise<T>): Promise<T> {
    const known = this.entries.get(owner);
    if (known?.text === text) return known.promise;
    const entry = {text, promise: Promise.resolve().then(decode)};
    this.entries.set(owner, entry);
    void entry.promise.catch(() => {
      if (this.entries.get(owner) === entry) this.entries.delete(owner);
    });
    return entry.promise;
  }
  install(owner: object, text: string, value: T) {
    this.entries.set(owner, {text, promise: Promise.resolve(value)});
  }
  forget(owner: object, text: string) {
    if (this.entries.get(owner)?.text === text) this.entries.delete(owner);
  }
}
