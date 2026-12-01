// Mutation replies. A mutation answers a refusal as data; it does not throw.
/** The message a caught error carries, as the reply's `error`. */
export const errorMessage = (e: unknown) => (e as Error).message;
/** The refusal a mutation answers when its work threw. */
export const refuse = (e: unknown) => ({ok: false, error: errorMessage(e)});
