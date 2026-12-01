/** N7 runner. One fenced worker; injected adapters own provider transport. */
import {TaskJournal, type TaskIntent} from './journal';
import {WorkerLease, type Lease} from './lease';
import type {SpeechOutcome} from './xai-speech';
import {executeClaimed} from './execution';
export type TaskAdapter = {
  provider: TaskIntent['provider'];
  run(
    intent: Readonly<TaskIntent>,
    checkpoint: (receipt: unknown) => void,
    task: {id: string; owned: <T>(action: () => T) => T},
  ): Promise<SpeechOutcome>;
};
export class TaskWorker {
  private lease: Lease | null = null;
  private active: Promise<void> | null = null;
  private stopped = false;
  private owner = '';
  private runs = new Set<Promise<void>>();
  /** Runs inside the adopting lease transaction after the journal's own recovery; `BackgroundEngine` fans it out to every lane. */
  onRecovered: (providerTasks: number) => void = () => {};
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private readonly adapters: Map<string, TaskAdapter>;
  constructor(
    private readonly journal: TaskJournal,
    private readonly locks: WorkerLease,
    adapters: TaskAdapter[],
    private readonly retainOrphan: (task: string, outcome: unknown) => Promise<void> = async () => {},
    private readonly notify: (task: string) => void = () => {},
    private readonly eligible: (task: string) => boolean = () => true,
    private readonly cleanupCompleted: (task: string) => Promise<void> = async () => {},
  ) {
    if (journal.db !== locks.db) throw new Error('The journal and lease must share one transaction connection.');
    this.adapters = new Map(adapters.map(a => [a.provider, a]));
    if (this.adapters.size !== adapters.length) throw new Error('Duplicate task adapter.');
  }
  start(owner: string) {
    if (this.lease || this.stopped) throw new Error('Worker cannot be started twice.');
    const lease = this.locks.acquire(owner);
    if (!lease) throw new Error('Another background worker owns this service.');
    this.owner = owner;
    this.adopt(lease);
    this.heartbeat = setInterval(
      () => {
        try {
          if (this.lease) this.locks.renew(this.lease);
        } catch {
          /* Every claim/write is fenced; tick reclaims only after a fresh exclusive acquire. */
        }
      },
      Math.max(10, Math.floor(this.locks.ttl / 3)),
    );
    this.heartbeat.unref?.();
  }
  private adopt(lease: Lease) {
    this.lease = lease;
    this.active = null;
    this.locks.guarded(lease, () => {
      const recovered = this.journal.recoverInFlight();
      this.notify('*');
      this.onRecovered(recovered);
    });
  }
  private ensureOwnership() {
    if (!this.lease || this.stopped) return false;
    try {
      this.locks.guarded(this.lease, () => {});
      return true;
    } catch {
      const next = this.locks.acquire(this.owner);
      if (!next) return false;
      this.adopt(next);
      return true;
    }
  }
  capture() {
    if (!this.lease || this.stopped) throw new Error('Background worker is not active.');
    const lease = this.lease;
    this.locks.guarded(lease, () => {});
    return <T>(action: () => T) => this.locks.guarded(lease, action);
  }
  owned<T>(action: () => T): T {
    if (!this.lease || this.stopped) throw new Error('Background worker is not active.');
    return this.locks.guarded(this.lease, action);
  }
  tick(): Promise<void> {
    try {
      if (!this.ensureOwnership()) return Promise.resolve();
    } catch (error) {
      return Promise.reject(error);
    }
    if (!this.active) {
      const lease = this.lease!;
      const pending = this.run(lease).finally(() => {
        this.runs.delete(pending);
        if (this.active === pending) this.active = null;
      });
      this.active = pending;
      this.runs.add(pending);
    }
    return this.active;
  }
  private async run(lease: Lease) {
    const providers = [...this.adapters.keys()];
    if (!providers.length) return;
    let task: {id: string; provider: string} | null = null,
      after = 0;
    while (!task) {
      const page = this.locks.guarded(lease, () =>
        this.journal.db
          .query(
            "SELECT rowid AS sequence,id,provider FROM provider_tasks WHERE status='queued' AND rowid>? AND provider IN (" +
              providers.map(() => '?').join(',') +
              ') ORDER BY rowid LIMIT 100',
          )
          .all(after, ...providers),
      ) as {sequence: number; id: string; provider: string}[];
      if (!page.length) return;
      task = this.locks.guarded(lease, () => page.find(row => this.eligible(row.id)) ?? null);
      after = page.at(-1)!.sequence;
      if (!task && page.length < 100) return;
    }
    if (!task) return;
    const adapter = this.adapters.get(task.provider);
    if (!adapter) return;
    const claimed = this.locks.guarded(lease, () => {
      const row = this.journal.claim(task.id);
      if (row) this.notify(task.id);
      return row;
    });
    if (!claimed) return;
    const input = JSON.parse(claimed.payload) as TaskIntent,
      owned = <T>(action: () => T) => this.locks.guarded(lease, action);
    const checkpoint = (receipt: unknown) => owned(() => this.journal.receipt(claimed.id, receipt));
    await executeClaimed<SpeechOutcome>({
      task: claimed.id,
      lane: 'provider',
      owned,
      renew: {every: Math.max(10, Math.floor(this.locks.ttl / 3)), renew: () => this.locks.renew(lease)},
      run: () => adapter.run(input, checkpoint, {id: claimed.id, owned}),
      record: outcome => {
        if (outcome.kind === 'completed') {
          this.journal.receipt(claimed.id, outcome.receipt);
          this.journal.complete(claimed.id, outcome.artifact);
        } else if (outcome.kind === 'rejected') this.journal.rejected(claimed.id, outcome.receipt);
        else {
          if (outcome.receipt) this.journal.receipt(claimed.id, outcome.receipt);
          this.journal.uncertain(claimed.id, outcome.reason);
        }
        this.notify(claimed.id);
      },
      failed: () => {
        this.journal.uncertain(
          claimed.id,
          'Submission or local retention failed. Inspect the retained provider receipt before retrying.',
        );
        this.notify(claimed.id);
      },
      retainOrphan: outcome => this.retainOrphan(claimed.id, outcome),
      cleanup: outcome => (outcome.kind === 'completed' ? this.cleanupCompleted(claimed.id) : Promise.resolve()),
    });
  }
  async stop() {
    this.stopped = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    await Promise.allSettled([...this.runs]);
    if (this.lease) {
      try {
        this.locks.release(this.lease);
      } catch {
        /* Expired or succeeded ownership is safe to leave fenced. */
      } finally {
        this.lease = null;
      }
    }
  }
}
