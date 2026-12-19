/**
 * The live feed (docs/LIVE-SYNC.md): one server-sent event stream per device from the service's `GET /v1/events`,
 * saying *what* changed. members-live.contract turns each topic into the pull the app already has for that data.
 *
 * The stream's value is cumulative: a counter per topic (a local tick, so a new server epoch never moves one back) and
 * a `resets` count. Exact maps every message but may commit only the last value of a burst, so a value that held only
 * the latest change would lose the others. The cursor and the counters live here, not in the resource's arguments:
 * new arguments would reopen the stream on every event.
 *
 * Changes this device made itself (`self`) are skipped, except the episode's sync topic: a publish the service merged
 * onto a newer live version (DEV-44) still has to be taken.
 */
import type {Sources, Store as SecretStore} from './app.contract.d.ts';
import {serviceBase} from './service-url';

export type LiveTopic = {topic: string; n: number};
/**
 * `open`: connected. `down`: ended or failed; the view reconnects with backoff and polls meanwhile. `unsupported`: the
 * service has no feed (an older service): polling as before, no retries. `unauthorized`: the credential was refused.
 */
export type LiveStatus = 'open' | 'down' | 'unsupported' | 'unauthorized';
export type LiveFeed = {status: LiveStatus; resets: number; topics: LiveTopic[]};
/** An Exact stream event: a server-sent event, or the end. */
export type LiveEvent = {
  type: string;
  data?: unknown;
  lastEventId?: string;
  /** The end (`type` "error"): Network, Refused, Aborted, or Response with the reply's status. */
  kind?: string;
  status?: number;
  message?: string;
};

/** Topics held in the value: far more than one screen follows; the least recently changed go first. */
const KEPT = 128;
// The service can replay 5,000 topics in one event. Bound the JSON and topic work of a mapper turn.
const MAX_CHANGE_CHARS = 64 * 1024;

export function liveFeedState() {
  return {service: '', cursor: '', tick: 0, resets: 0, topics: new Map<string, number>()};
}
export type LiveFeedState = ReturnType<typeof liveFeedState>;

const snapshot = (feed: LiveFeedState, status: LiveStatus): LiveFeed => ({
  status,
  resets: feed.resets,
  topics: [...feed.topics].map(([topic, n]) => ({topic, n})),
});

/** Starts a connection to `service`: a different service starts over, and everything shown is pulled once. */
export function openLive(feed: LiveFeedState, service: string) {
  if (feed.service === service) return;
  feed.service = service;
  feed.cursor = '';
  feed.topics.clear();
  feed.resets++;
}

/** The URL that resumes after the last change this device took. */
export const liveUrl = (feed: LiveFeedState) =>
  `${feed.service}/v1/events${feed.cursor ? `?since=${encodeURIComponent(feed.cursor)}` : ''}`;

/** Folds one stream event into the feed and returns the value to commit. Pure: no I/O (Exact refuses it in a mapper). */
export function mapLive(feed: LiveFeedState, event: LiveEvent): LiveFeed {
  if (event.type === 'error') {
    const {kind, status} = event;
    if (kind === 'Response' && (status === 404 || status === 405)) return snapshot(feed, 'unsupported');
    if (kind === 'Response' && (status === 401 || status === 403)) return snapshot(feed, 'unauthorized');
    return snapshot(feed, 'down');
  }
  const id =
    typeof event.lastEventId === 'string' && /^[0-9a-f]+:\d+$/.test(event.lastEventId) ? event.lastEventId : '';
  // Every view's key includes resets. One catch-up covers the entire batch without parsing it
  // or temporarily adding thousands of entries to the map. Resume after the covered batch.
  if (event.type === 'change' && typeof event.data === 'string' && event.data.length > MAX_CHANGE_CHARS) {
    feed.resets++;
    if (id) feed.cursor = id;
    return snapshot(feed, 'open');
  }
  let message: {epoch?: unknown; seq?: unknown; changes?: unknown} = {};
  try {
    message = typeof event.data === 'string' ? JSON.parse(event.data) : {};
  } catch {
    return snapshot(feed, 'open');
  }
  if (event.type === 'hello') {
    // A first connection has nothing to replay: what is shown may be old, so it is pulled once. A resumed one
    // gets its replay (or a reset) next.
    // The cursor moves only with what this device took: a resumed connection that ends before its replay asks
    // again from the same place.
    if (!feed.cursor) {
      feed.resets++;
      if (id) feed.cursor = id;
    }
  } else if (event.type === 'reset') {
    feed.resets++;
    if (id) feed.cursor = id;
  } else if (event.type === 'change') {
    const changes = Array.isArray(message.changes) ? message.changes : [];
    for (const change of changes) {
      const topic = typeof change?.topic === 'string' ? change.topic : '';
      // This device's own notes and listening spot are already here. Anything else it caused (a merged head, a
      // provider task's later completion, which runs under the request that started it) is pulled as any change.
      if (!topic || (change.self === true && (topic.endsWith('/notes') || topic.endsWith('/listening')))) continue;
      feed.topics.delete(topic);
      feed.topics.set(topic, ++feed.tick);
    }
    // Forgetting a topic could hide its change from a view that never saw it (a burst commits only its last value),
    // so whatever is shown is pulled once more instead.
    if (feed.topics.size > KEPT) {
      while (feed.topics.size > KEPT) feed.topics.delete(feed.topics.keys().next().value!);
      feed.resets++;
    }
    if (id) feed.cursor = id;
  }
  return snapshot(feed, 'open');
}

const feed = liveFeedState();

/** The `liveFeed` source: the open stream, or the state the view acts on when it cannot open. */
export async function liveFeed(endpoint: string, token: string, store: SecretStore): Promise<LiveFeed> {
  let credential = token.trim();
  try {
    credential ||= (await store.get('trial.service')) ?? '';
  } catch {
    credential = '';
  }
  if (!endpoint.trim() || !credential) return snapshot(feed, 'unauthorized');
  openLive(feed, serviceBase(endpoint));
  return fetch(liveUrl(feed), {
    headers: {Authorization: `Bearer ${credential}`, Accept: 'text/event-stream'},
    // The service comments every 20 s: a stream quiet for 45 s is a dead connection (a network change).
    exactIdleTimeout: 45000,
    exactStream: (event: LiveEvent) => mapLive(feed, event),
  } as RequestInit) as unknown as Promise<LiveFeed>;
}

export const liveSources = {
  liveFeed: async ([endpoint, token], store) => liveFeed(endpoint, token, store),
} satisfies Partial<Sources>;
