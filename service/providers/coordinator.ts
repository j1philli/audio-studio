/** N7 preparation. Pricing/validation adapters are trusted server modules,
 * never agent-supplied callbacks or numbers. No execution or credentials here. */
import {TaskJournal, taskIntent, type TaskIntent} from './journal';
export type TrustedPreflight = {
  provider: TaskIntent['provider'];
  /** Pure validation and conservative reservation; performs no provider submission. */
  quote(intent: Readonly<TaskIntent>): number;
};
function freeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freeze(child);
  Object.freeze(value);
}
export class TaskCoordinator {
  private readonly adapters: Map<string, TrustedPreflight>;
  constructor(
    private readonly journal: TaskJournal,
    adapters: TrustedPreflight[],
  ) {
    this.adapters = new Map(adapters.map(a => [a.provider, a]));
    if (this.adapters.size !== adapters.length) throw new Error('Duplicate provider adapter.');
  }
  requestAgain(id: string, attempt: string) {
    if (!/^[a-f0-9-]{36}$/i.test(attempt)) throw new Error('A stable new attempt identity is required.');
    const previous = this.journal.get(id);
    if (!previous) throw new Error('Task was not found.');
    const intent = taskIntent.parse(JSON.parse(previous.payload));
    if (
      !(['cancelled', 'rejected'].includes(previous.status) && previous.charged === 0) &&
      !(previous.status === 'completed' && intent.operation !== 'synthesis')
    )
      throw new Error(
        'Only cancelled, definitely rejected, or completed text work can be requested again. Uncertain work needs reconciliation.',
      );
    return this.queue({...intent, requestKey: 'again:' + id + ':' + attempt});
  }
  queue(value: unknown) {
    const intent = taskIntent.parse(value),
      previous = this.journal.find(intent.provider, intent.requestKey);
    // Exact replay does not require a key, current price or still-installed adapter.
    // The journal still compares the complete immutable source/input payload.
    if (previous) return this.journal.queue({...intent, reservation: previous.reserved});
    const adapter = this.adapters.get(intent.provider);
    if (!adapter) throw new Error('This provider has no configured adapter.');
    freeze(intent);
    const reservation = adapter.quote(intent);
    if (!Number.isSafeInteger(reservation) || reservation <= 0)
      throw new Error('The provider has no trusted positive reservation.');
    return this.journal.queue({...intent, reservation});
  }
}
