// Replies used when the native audio engine is unavailable.
// Part of the data module composed in app.ts.
export const unavailable = {ok: false, error: 'The local audio engine is unavailable. Reopen the native app.'};
export const liveBlank = (source: string, ticket: number) => ({
  ...unavailable,
  source,
  ticket,
  ready: false,
  playing: false,
  at: 0,
  duration: 0,
  underruns: 0,
  buffered: 0,
  peak: 0,
  clipped: 0,
  generation: 0,
});
