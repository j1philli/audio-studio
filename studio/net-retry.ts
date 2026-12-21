// Retrying requests that a flaky connection dropped before the service answered.
// Part of the data module composed in app.ts.
//
// iOS reports a pooled connection the CDN already closed, or a network switch mid-request,
// as `TypeError: Failed to fetch — The network connection was lost.` (NSURLErrorNetworkConnectionLost).
// Such a request never produced a reply, so an idempotent one is simply sent again.

/** Waits before the second and third attempts; tests shorten it. */
export const retryTiming = {delays: [500, 1500]};

const TRANSIENT =
  /network connection was lost|connection (?:was )?(?:lost|reset|closed|refused|aborted)|timed out|timeout|network (?:has )?changed|network is (?:down|unreachable)|not connected|appears to be offline|offline|could not connect to the server|hostname could not be found|cannot find host|dns|name resolution|enotfound|eai_again|econnreset|econnrefused|etimedout|epipe|broken pipe|socket hang up|no response/i;
// A refusal by policy, a bound or a certificate is not cured by asking again.
const PERMANENT =
  /redirect|exceeded|limit|cancel|certificate|ssl|tls|not allowed|grant|permission|invalid|unsupported|aborterror|was aborted/i;

/** True for a request the network dropped (connection lost, timed out, network changed, offline, DNS). */
export function transientNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  if (PERMANENT.test(message) && !/timed out|timeout/i.test(message)) return false;
  // A platform message in another language still says "Failed to fetch" with no stated cause.
  return TRANSIENT.test(message) || /(?:^|: )Failed to fetch(?: — .*)?$/i.test(message);
}

const wait = (ms: number) =>
  ms > 0 && typeof setTimeout === 'function'
    ? new Promise<void>(resolve => setTimeout(resolve, ms))
    : Promise.resolve();

/**
 * Runs `attempt` up to three times while it throws a transient network error. Only call it for a
 * request that is safe to repeat (a GET, a download that resumes, a POST the service replays by key).
 * `stop` ends the retries early, for a request its caller cancelled.
 */
export async function withNetworkRetry<T>(attempt: () => Promise<T>, stop?: () => boolean): Promise<T> {
  const delays = retryTiming.delays;
  for (let index = 0; ; index++) {
    try {
      return await attempt();
    } catch (error) {
      if (index >= delays.length || !transientNetworkError(error) || stop?.()) throw error;
      await wait(delays[index]);
      if (stop?.()) throw error;
    }
  }
}

/** A method that may be repeated without a second effect. */
export const idempotentMethod = (method: string | undefined) =>
  ['GET', 'HEAD', 'OPTIONS'].includes((method || 'GET').toUpperCase());

/** Read independent replies in order with at most `limit` in flight. After an error, drain the
 * requests already started before handing the failure back to the caller. */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let next = 0,
    failure: {error: unknown} | undefined;
  const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
    while (next < items.length && !failure) {
      const index = next++;
      try {
        results[index] = await work(items[index]);
      } catch (error) {
        failure ??= {error};
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure.error;
  return results;
}
