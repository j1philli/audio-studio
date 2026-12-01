/** N7 worker ownership prototype. No network/provider calls. */
import {Database} from 'bun:sqlite';
export type Lease = {owner: string; generation: number};
export class WorkerLease {
  constructor(
    readonly db: Database,
    readonly clock: () => number,
    readonly ttl = 30000,
  ) {
    if (!Number.isSafeInteger(ttl) || ttl < 100 || ttl > 300000) throw new Error('Invalid worker lease duration.');
    db.exec(
      'CREATE TABLE IF NOT EXISTS worker_lease (slot INTEGER PRIMARY KEY CHECK(slot=1),owner TEXT NOT NULL,generation INTEGER NOT NULL,expires INTEGER NOT NULL)',
    );
  }
  acquire(owner: string): Lease | null {
    if (!owner || owner.length > 160) throw new Error('Invalid worker identity.');
    return this.db
      .transaction(() => {
        const now = this.clock(),
          row = this.db.query('SELECT * FROM worker_lease WHERE slot=1').get() as {
            owner: string;
            generation: number;
            expires: number;
          } | null;
        if (row && row.expires > now && row.expires <= now + this.ttl * 2) return null;
        const generation = (row?.generation ?? 0) + 1;
        this.db.query('INSERT OR REPLACE INTO worker_lease VALUES (1,?,?,?)').run(owner, generation, now + this.ttl);
        return {owner, generation};
      })
      .immediate();
  }
  /** The synchronous transaction fences claims and receipt writes atomically. */
  guarded<T>(lease: Lease, action: () => T): T {
    return this.db
      .transaction(() => {
        const row = this.db.query('SELECT owner,generation,expires FROM worker_lease WHERE slot=1').get() as {
          owner: string;
          generation: number;
          expires: number;
        } | null;
        const now = this.clock();
        if (
          !row ||
          row.owner !== lease.owner ||
          row.generation !== lease.generation ||
          row.expires <= now ||
          row.expires > now + this.ttl * 2
        )
          throw new Error('Worker ownership expired. Retain the uncertain submission for review.');
        const result = action();
        if (result instanceof Promise) throw new Error('Lease transactions must be synchronous.');
        return result;
      })
      .immediate();
  }
  renew(lease: Lease) {
    return this.guarded(lease, () => {
      this.db.query('UPDATE worker_lease SET expires=? WHERE slot=1').run(this.clock() + this.ttl);
    });
  }
  release(lease: Lease) {
    return this.guarded(lease, () => {
      this.db.query('UPDATE worker_lease SET expires=? WHERE slot=1').run(this.clock());
    });
  }
}
