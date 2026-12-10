/**
 * ARCH-5: the single background entry point.
 *
 * The provider journal's `TaskWorker` owns the one generation-fenced lease. Every background system is
 * a lane that runs under that lease, is recovered when the lease is adopted, and logs its failures:
 * - `jobs`: legacy Fish speech (`jobs` table, `Worker`): submit → poll → download state machine.
 * - `provider`: OpenAI/xAI tasks in `provider_tasks` (bridged to `jobs` by `ProviderJobs.sync`).
 * - `voices`: Fish voice operations (`fish_voice_tasks`); executed by the journal's `executeClaimed`.
 *
 * Invariants every lane keeps: work is claimed only under the lease; a submission interrupted by a
 * restart or ownership loss becomes `needs_review` and is never resubmitted automatically; Request
 * again is always a new, explicitly requested row. Each lane keeps its own table as its ledger, so
 * existing receipts, HTTP and MCP views read exactly as before.
 *
 * Not yet folded (see the ARCH-5 report): Fish speech's post-submission phases (poll with a retained
 * Fish task id, bounded download retries, 30-minute window) have no journal equivalent, so `jobs`
 * still runs its own state machine under the shared lease rather than through `executeClaimed`.
 */
import {detached} from '../live';
import {log} from '../log';
import type {Fence} from './execution';
import type {TaskWorker} from './worker';
import type {Worker} from '../worker';
import type {FishVoices} from '../fish-voice';

export type LaneName = 'jobs' | 'provider' | 'voices';
/** Mutation nudges: `jobs` (default) = Fish jobs and provider tasks, `provider`, or `voices`. */
export type KickTarget = LaneName;
export type Lane = {
  name: LaneName;
  /** Logged (at `warn`, with `task: name`) when a tick fails. */
  failure: string;
  /** Binds the lane to the shared lease once, when the engine starts. */
  attach?(owned: Fence, capture: () => Fence): void;
  /** Turns interrupted submissions into `needs_review`; runs inside the adopting lease transaction. */
  recover?(): number;
  tick(capture: () => Fence): Promise<void>;
  /** Settles when the lane's current run has finished. */
  drain?(): Promise<unknown> | null | undefined;
};

const kickLanes: Record<KickTarget, LaneName[]> = {
  jobs: ['jobs', 'provider'],
  provider: ['provider'],
  voices: ['voices'],
};

/** Ticks are looked up at call time so tests may replace `worker.tick` and friends. */
export const fishJobLane = (worker: Worker): Lane => ({
  name: 'jobs',
  failure: 'Fish job tick failed.',
  attach: (owned, capture) => worker.useOwnership(owned, capture),
  recover: () => worker.recoverInFlight(),
  tick: () => worker.tick(),
  drain: () => worker.inflight,
});
export const providerLane = (worker: TaskWorker): Lane => ({
  name: 'provider',
  failure: 'Provider task tick failed.',
  tick: () => worker.tick(),
});
export const voiceLane = (voices: FishVoices): Lane => ({
  name: 'voices',
  failure: 'Voice operation tick failed.',
  recover: () => voices.recover(),
  tick: capture => voices.tick(capture),
  drain: () => voices.close(),
});

export class BackgroundEngine {
  private timer: ReturnType<typeof setInterval> | undefined;
  private active = false;
  private closing = false;
  constructor(
    private readonly worker: TaskWorker,
    private readonly lanes: readonly Lane[],
    private readonly options: {interval?: number; housekeeping?: () => void} = {},
  ) {
    if (new Set(lanes.map(l => l.name)).size !== lanes.length) throw new Error('Duplicate background lane.');
    // One recovery path: the journal recovers its own rows, then every other lane, in the same lease transaction.
    worker.onRecovered = providerTasks => this.recover(providerTasks);
  }
  private recover(providerTasks: number) {
    const counts: Record<string, number> = {provider: providerTasks};
    for (const lane of this.lanes) if (lane.recover) counts[lane.name] = lane.recover();
    if (Object.values(counts).some(n => n > 0))
      log.warn('Interrupted submissions are retained for review and will not be resubmitted automatically.', {
        task: 'background',
        recovered: counts,
      });
  }
  private readonly capture = () => this.worker.capture();
  private run(lane: Lane): Promise<void> {
    let pending: Promise<void>;
    try {
      pending = lane.tick(this.capture);
    } catch (err) {
      pending = Promise.reject(err);
    }
    return pending.catch(err => log.warn(lane.failure, {task: lane.name, err}));
  }
  /** Ticks the named lanes (all by default). Never rejects: each lane's failure is logged and the others still run. */
  tick(names: readonly LaneName[] = this.lanes.map(l => l.name)): Promise<void> {
    return Promise.all(this.lanes.filter(l => names.includes(l.name)).map(l => this.run(l))).then(() => {});
  }
  /** Nudges background work after a mutation. */
  readonly kick = (target: KickTarget = 'jobs') => {
    // Outside the request's live origin (live.ts): the work's results reach the device that asked for it too.
    detached(() => void this.tick(kickLanes[target]));
  };
  /** Takes the lease (or, with `standby`, waits for it) and ticks every lane on an interval. */
  start(start: {standby?: boolean} = {}) {
    if (this.timer || this.closing) throw new Error('Background lifecycle is already running or closed.');
    for (const lane of this.lanes) lane.attach?.(action => this.worker.owned(action), this.capture);
    const claim = () => {
      try {
        this.worker.start(crypto.randomUUID());
      } catch (error) {
        if (start.standby && (error as Error).message.includes('Another background worker')) return false;
        throw error;
      }
      this.active = true;
      return true;
    };
    claim();
    this.timer = setInterval(() => {
      try {
        if (!this.active && !claim()) return;
      } catch (err) {
        log.error('Background worker could not take ownership.', {task: 'background', err});
        return;
      }
      try {
        this.options.housekeeping?.();
      } catch (err) {
        log.warn('Background housekeeping failed.', {task: 'background', err});
      }
      void this.tick();
    }, this.options.interval ?? 1000);
  }
  /** Stops the interval, waits for every lane's in-flight run, then releases the lease. */
  async stop() {
    this.closing = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const lane of this.lanes)
      await Promise.resolve(lane.drain?.()).catch(err =>
        log.warn('A background lane failed while stopping.', {task: lane.name, err}),
      );
    await this.worker.stop();
    this.active = false;
  }
}
