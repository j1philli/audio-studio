/** Reads a `text/event-stream` body frame by frame (tests of the live feed, live.ts). */
export type SseFrame = {event: string; data: string; id?: string; comment?: string};

/** Parses whole frames out of `buffer`; returns them and the unfinished rest. */
export function parseSse(buffer: string): {frames: SseFrame[]; rest: string} {
  const frames: SseFrame[] = [],
    parts = buffer.split('\n\n'),
    rest = parts.pop() ?? '';
  for (const part of parts) {
    const frame: SseFrame = {event: 'message', data: ''},
      data: string[] = [];
    let any = false;
    for (const line of part.split('\n')) {
      if (line.startsWith(':')) {
        frame.comment = line.slice(1).trim();
        any = true;
      } else if (line.startsWith('event: ')) {
        frame.event = line.slice(7);
        any = true;
      } else if (line.startsWith('data: ')) {
        data.push(line.slice(6));
        any = true;
      } else if (line.startsWith('id: ')) {
        frame.id = line.slice(4);
        any = true;
      }
    }
    frame.data = data.join('\n');
    if (any) frames.push(frame);
  }
  return {frames, rest};
}

/** A reader that hands out frames as they arrive; `next` waits up to `ms` for one. */
export function sseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader(),
    decoder = new TextDecoder(),
    queue: SseFrame[] = [];
  let buffer = '',
    done = false,
    reading: Promise<void> | null = null;
  // One read at a time: a wait that times out leaves its read running, and the next wait joins it.
  const pump = () => {
    reading ??= reader.read().then(
      ({value, done: end}) => {
        reading = null;
        if (end) {
          done = true;
          return;
        }
        const parsed = parseSse(buffer + decoder.decode(value, {stream: true}));
        buffer = parsed.rest;
        queue.push(...parsed.frames);
      },
      () => {
        reading = null;
        done = true;
      },
    );
    return reading;
  };
  return {
    async next(ms = 2000): Promise<SseFrame | null> {
      const deadline = Date.now() + ms;
      while (!queue.length && !done) {
        const left = deadline - Date.now();
        if (left <= 0) return null;
        const timeout = new Promise<'timeout'>(r => setTimeout(() => r('timeout'), left));
        if ((await Promise.race([pump(), timeout])) === 'timeout') return queue.shift() ?? null;
      }
      return queue.shift() ?? null;
    },
    /** The next frame that is not a comment. */
    async event(ms = 2000): Promise<SseFrame | null> {
      for (;;) {
        const frame = await this.next(ms);
        if (!frame || frame.event !== 'message' || !frame.comment) return frame;
      }
    },
    get ended() {
      return done;
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}
