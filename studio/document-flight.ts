/** Share only overlapping reads. A completed read is never a file-freshness claim. */
export class ExactReadFlight<T> {
  private pending = new WeakMap<object, {promise: Promise<T>}>();
  read(owner: object, run: (current: () => boolean) => Promise<T>): Promise<T> {
    const known = this.pending.get(owner);
    if (known) return known.promise;
    const entry = {promise: null as unknown as Promise<T>};
    entry.promise = Promise.resolve()
      .then(() => run(() => this.pending.get(owner) === entry))
      .finally(() => {
        if (this.pending.get(owner) === entry) this.pending.delete(owner);
      });
    this.pending.set(owner, entry);
    return entry.promise;
  }
  invalidate(owner: object) {
    this.pending.delete(owner);
  }
}
