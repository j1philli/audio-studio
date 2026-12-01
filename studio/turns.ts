// The data module's turns: each is held to the runtime's budget (100 ms of CPU on the device), and
// one over it ends the whole answer, so long work ends its turn between steps.

/** Ends this turn; the answer goes on in a new one. Outside the runtime (unit tests) it does nothing. */
export const nextTurn = (): Promise<void> => (typeof scheduler !== 'undefined' ? scheduler.yield() : Promise.resolve());
