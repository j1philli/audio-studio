/**
 * The live change feed (docs/LIVE-SYNC.md): tells the apps *what* changed, never the data itself, so each app runs
 * the pull it already has for that data, in the background, instead of waiting for a refresh button or a poll.
 *
 * Topics are plain strings ("library", "episode:<id>/notes", …; see `topics`), so new data (the review queue's) needs
 * one `publish` at its write and one subscriber in the app, nothing here.
 *
 * In memory on purpose: an event is only a hint. A process start draws a new `epoch`, and a client whose cursor names
 * another epoch, a sequence no longer remembered or one from the future gets `reset`: "assume everything you show
 * changed", one catch-up pull. No schema change.
 *
 * `publish` may run inside a SQLite transaction (bun:sqlite transactions are synchronous): topics are staged and sent
 * in a microtask, so after the outermost commit. A rolled-back write may still announce a change; the pull then finds
 * nothing new, which is harmless.
 */
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomBytes} from 'node:crypto';

/** One delivered batch: the highest `seq` it covers and its topics. `self`: the change came from this subscriber's own device. */
export type LiveChange = {topic: string; self?: true};
export type LiveBatch = {seq: number; changes: LiveChange[]};
type Subscriber = {device: string; send: (batch: LiveBatch) => void};
/** A topic's origin when more than one device (or the server) changed it: nobody's own. */
const MIXED = '*';
const merge = (a: string | undefined, b: string) => (a === undefined || a === b ? b : MIXED);

/** The topics the apps follow today. Anything else is allowed; these names are the contract with studio/live.ts. */
export const topics = {
  library: 'library',
  /** A show's settings or cast. */
  show: (id: string) => `show:${id}`,
  /** The episode's cloud versions moved (a publish, a live move, a restore, a choice). Episode topics start with the
   * app's own source id (`episode:<id>`), so a view matches them with `${project.src}/…`; the bare `episode:<id>` (the
   * route fallback) means "something in this episode". */
  sync: (episode: string) => `episode:${episode}/sync`,
  notes: (episode: string) => `episode:${episode}/notes`,
  listening: (episode: string) => `episode:${episode}/listening`,
  takes: (episode: string) => `episode:${episode}/takes`,
  /** Agent proposals, their contexts, approval and assessments. */
  proposals: (episode: string) => `episode:${episode}/proposals`,
  /** Production state the library shows: generation progress, readiness, archive. */
  status: (episode: string) => `episode:${episode}/status`,
  episode: (episode: string) => `episode:${episode}`,
  providerTasks: 'provider-tasks',
  providerTask: (id: string) => `provider-task:${id}`,
  /** Providers, agent connections and paired devices (Settings). */
  settings: 'settings',
  /** Any job's status, standalone Fish jobs included (the web console's job list). */
  jobs: 'jobs',
} as const;

/**
 * The request whose writes are being published: the paired device that made them ("" for the master token, the
 * console or background work) and whether anything published (the route fallback, http/routes.ts).
 */
type Origin = {device: string; published: boolean; open: boolean};
const origin = new AsyncLocalStorage<Origin>();
/**
 * Runs a request's handler as `device`. Background work the request starts (a worker the request kicked, a provider
 * task) keeps the async context after the handler returns; once it has, what that work changes is nobody's own, so
 * the requesting device takes its results as any other change.
 */
export function withOrigin<T>(device: string, run: (request: Origin) => T): T {
  const request = {device, published: false, open: true},
    result = origin.run(request, () => run(request));
  if (result instanceof Promise)
    return result.finally(() => {
      request.open = false;
    }) as T;
  request.open = false;
  return result;
}
/** Runs background work outside any request: its changes are announced as the server's own. */
export const detached = <T>(run: () => T): T => origin.exit(run);

export class LiveBus {
  /** Random per process start: a cursor from another epoch is reset. */
  readonly epoch = randomBytes(6).toString('hex');
  private seq = 0;
  /** The latest change of each topic (oldest first): replay is "the topics changed after your cursor". */
  private readonly latest = new Map<string, {seq: number; origin: string}>();
  /** Cursors before this no longer replay (their topics were evicted): they reset. */
  private floor = 0;
  private staged = new Map<string, string>();
  /** Topics held back by the per-topic gap, with when each was last sent. */
  private readonly held = new Map<string, string>();
  private readonly sentAt = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly subscribers = new Set<Subscriber>();
  private readonly closers = new Set<() => void>();
  /**
   * `keep`: topics remembered for replay. `gapMs`: a topic goes out at most this often (the trailing change still goes),
   * so a generation's progress is a poke a second, not hundreds.
   */
  constructor(
    private readonly keep = 5000,
    private readonly gapMs = 1000,
    private readonly now = () => Date.now(),
  ) {}

  get head() {
    return this.seq;
  }
  /** Announce that `topic` changed. Safe inside a transaction; the batch goes out after the current task. */
  publish(topic: string) {
    if (!topic) return;
    const request = origin.getStore()?.open ? origin.getStore() : undefined;
    if (request) request.published = true;
    if (!this.staged.size) queueMicrotask(() => this.flush());
    this.staged.set(topic, merge(this.staged.get(topic), request?.device ?? ''));
  }
  /** Sends what is staged now (tests call it to skip the microtask). */
  flush() {
    const staged = this.staged,
      now = this.now(),
      ready = new Map<string, string>();
    this.staged = new Map();
    for (const [topic, from] of staged) {
      const last = this.sentAt.get(topic);
      if (this.gapMs > 0 && last !== undefined && now - last < this.gapMs && !this.held.has(topic)) {
        this.held.set(topic, from);
        this.schedule(last + this.gapMs - now);
      } else if (this.held.has(topic)) this.held.set(topic, merge(this.held.get(topic), from));
      else ready.set(topic, from);
    }
    this.send(ready, now);
  }
  private schedule(ms: number) {
    if (this.timer) return;
    this.timer = setTimeout(() => this.release(), Math.max(0, ms));
    (this.timer as {unref?: () => void}).unref?.();
  }
  /** Sends the held topics whose gap has passed; waits again for the rest. */
  private release() {
    this.timer = null;
    const now = this.now(),
      ready = new Map<string, string>();
    let wait = Infinity;
    for (const [topic, from] of this.held) {
      const due = (this.sentAt.get(topic) ?? 0) + this.gapMs;
      if (due <= now) {
        ready.set(topic, from);
        this.held.delete(topic);
      } else wait = Math.min(wait, due - now);
    }
    this.send(ready, now);
    if (wait !== Infinity) this.schedule(wait);
  }
  private send(ready: Map<string, string>, now: number) {
    if (!ready.size) return;
    const fresh: {seq: number; topic: string; origin: string}[] = [];
    for (const [topic, from] of ready) {
      const seq = ++this.seq;
      this.latest.delete(topic);
      this.latest.set(topic, {seq, origin: from});
      this.sentAt.set(topic, now);
      fresh.push({seq, topic, origin: from});
    }
    while (this.latest.size > this.keep) {
      const [oldest, entry] = this.latest.entries().next().value!;
      this.latest.delete(oldest);
      this.sentAt.delete(oldest);
      this.floor = entry.seq;
    }
    const seq = this.seq;
    for (const subscriber of this.subscribers)
      try {
        subscriber.send({
          seq,
          changes: fresh.map(e =>
            subscriber.device !== '' && e.origin === subscriber.device
              ? {topic: e.topic, self: true}
              : {topic: e.topic},
          ),
        });
      } catch {
        // A broken stream is closed by its own cancel; one subscriber never stops the others.
      }
  }
  /**
   * What a client resuming from `cursor` ("<epoch>:<seq>") missed: the topics changed after it (never marked self: the
   * topic may have changed elsewhere too), or `reset` when the epoch differs, the cursor is from the future, or its
   * topics were evicted.
   */
  since(cursor: string | null): {reset: boolean; batch: LiveBatch | null} {
    const match = /^([0-9a-f]+):(\d+)$/.exec(cursor ?? '');
    if (!match) return {reset: cursor !== null && cursor !== '', batch: null};
    const [, epoch, raw] = match,
      after = Number(raw);
    if (epoch !== this.epoch || after > this.seq || after < this.floor) return {reset: true, batch: null};
    const changes = [...this.latest].filter(([, e]) => e.seq > after).map(([topic]) => ({topic}));
    return {reset: false, batch: changes.length ? {seq: this.seq, changes} : null};
  }
  /**
   * Registers a subscriber and returns its replay in the same synchronous step, so nothing published in between is
   * lost or delivered twice: `hello` is the high-water mark the replay runs to; later batches arrive through `send`.
   */
  subscribe(cursor: string | null, device: string, send: (batch: LiveBatch) => void) {
    const replay = this.since(cursor),
      subscriber: Subscriber = {device, send};
    this.subscribers.add(subscriber);
    return {hello: {epoch: this.epoch, seq: this.seq}, ...replay, stop: () => this.subscribers.delete(subscriber)};
  }
  get listeners() {
    return this.subscribers.size;
  }
  /** Registers a stream's closer, run by `close` (shutdown). */
  onClose(close: () => void) {
    this.closers.add(close);
    return () => this.closers.delete(close);
  }
  /** Ends every open stream, so a graceful stop does not wait on them. */
  close() {
    for (const close of [...this.closers]) close();
    this.closers.clear();
    this.subscribers.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** Seconds between `: keep-alive` comments: under Bun's 120 s idle timeout and Cloudflare's 100 s. */
export const HEARTBEAT_MS = 20_000;
/** Frames a stream may hold unread before it is ended. */
const MAX_QUEUED = 256;
const encoder = new TextEncoder();
const frame = (event: string, data: unknown, id?: string) =>
  encoder.encode(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

/**
 * `GET /v1/events` as a server-sent event stream: `hello {epoch, seq}`, then either `reset {epoch, seq}` or the replay
 * after `since`, then live `change` batches, with a comment every `HEARTBEAT_MS`. `still()` is checked at each
 * heartbeat so a revoked device or an expired console session ends its stream.
 */
export function liveStream(
  bus: LiveBus,
  options: {cursor: string | null; device: string; still: () => boolean; heartbeatMs?: number},
): Response {
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const write = (bytes: Uint8Array) => {
        if (!open) return;
        // A client that stopped reading (a suspended app whose socket stayed up) would hold every frame in memory:
        // end its stream instead; it resumes from its cursor when it reads again.
        if ((controller.desiredSize ?? 0) < -MAX_QUEUED) return end(true);
        try {
          controller.enqueue(bytes);
        } catch {
          end();
        }
      };
      const sub = bus.subscribe(options.cursor, options.device, batch =>
        write(frame('change', batch, `${bus.epoch}:${batch.seq}`)),
      );
      const timer = setInterval(() => {
        if (!options.still()) return end(true);
        write(encoder.encode(': keep-alive\n\n'));
      }, options.heartbeatMs ?? HEARTBEAT_MS);
      const unregister = bus.onClose(() => end(true));
      function end(closeController = false) {
        if (!open) return;
        open = false;
        clearInterval(timer);
        sub.stop();
        unregister();
        if (closeController)
          try {
            controller.close();
          } catch {}
      }
      stop = () => end();
      write(encoder.encode('retry: 3000\n\n'));
      write(frame('hello', sub.hello, `${sub.hello.epoch}:${sub.hello.seq}`));
      if (sub.reset) write(frame('reset', sub.hello, `${sub.hello.epoch}:${sub.hello.seq}`));
      else if (sub.batch) write(frame('change', sub.batch, `${bus.epoch}:${sub.batch.seq}`));
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
