/**
 * ARCH-5: the journal's fenced one-shot execution, shared by every background adapter
 * (provider tasks in `TaskWorker`, Fish voice operations in `FishVoices`).
 *
 * A claimed submission ends in exactly one recorded outcome, written under the lease that claimed it.
 * If ownership was lost while the provider call was in flight, the late outcome is retained privately
 * (`retainOrphan`) and never recorded over the successor's state. Nothing here retries or resubmits:
 * an unexpected failure is recorded through `failed`, which must classify it as uncertain.
 */
import {log} from '../log';

/** Runs a synchronous action inside the claiming lease's transaction, or throws if that lease is gone. */
export type Fence = <T>(action: () => T) => T;
export type Outcome = {kind: 'completed' | 'rejected' | 'uncertain'};

export type Execution<O extends Outcome> = {
  /** Task id and lane name, for logs. */
  task: string;
  lane: string;
  owned: Fence;
  /** Optional per-run lease renewal; a failed renewal marks the run as fenced. */
  renew?: {every: number; renew: () => void};
  /** The single provider submission and any fenced checkpoints it makes. */
  run: () => Promise<O>;
  /** Records the outcome; called inside `owned`. */
  record: (outcome: O) => void;
  /** Records an unexpected failure as uncertain; called inside `owned`. */
  failed: (error: unknown) => void;
  /** Keeps a late outcome after ownership loss. It is never applied to the ledger. */
  retainOrphan: (outcome: O) => Promise<void>;
  /** Post-commit cleanup; failures are logged and do not change the outcome. */
  cleanup?: (outcome: O) => Promise<void>;
};

export async function executeClaimed<O extends Outcome>(e: Execution<O>): Promise<void> {
  let fenced = false;
  const timer = e.renew
    ? setInterval(() => {
        try {
          e.renew!.renew();
        } catch {
          fenced = true;
        }
      }, e.renew.every)
    : null;
  try {
    const outcome = await e.run();
    try {
      if (fenced) throw new Error('Worker ownership expired.');
      e.owned(() => {});
    } catch (lost) {
      log.warn('Background ownership was lost before the outcome was recorded; retaining it privately for review.', {
        task: e.task,
        lane: e.lane,
        outcome: outcome.kind,
        err: lost,
      });
      await e.retainOrphan(outcome);
      throw lost;
    }
    e.owned(() => e.record(outcome));
    if (e.cleanup)
      await e
        .cleanup(outcome)
        .catch(err =>
          log.warn('Background cleanup failed after the outcome was recorded.', {task: e.task, lane: e.lane, err}),
        );
  } catch (error) {
    // If fenced, only the successor owns this row and recovers its claimed state.
    // Never overwrite its newer status or submit this task a second time.
    try {
      e.owned(() => e.failed(error));
      log.warn('Background submission failed and is retained for review; it will not be retried automatically.', {
        task: e.task,
        lane: e.lane,
        err: error,
      });
    } catch (err) {
      log.warn('Background outcome could not be recorded; the current lease owner keeps the task for review.', {
        task: e.task,
        lane: e.lane,
        err,
        cause: error,
      });
    }
  } finally {
    if (timer) clearInterval(timer);
  }
}
