/** One lazy, serial CPU detector per service. Only the mixer can supply its PCM. */
import {join} from 'node:path';
import {z} from 'zod';
import {DomainError} from './errors';
import type {Env} from './env';

const response = z.object({
  hits: z.number().int().nonnegative(),
  misses: z.number().int().nonnegative(),
  scoresSha256: z.string().regex(/^[a-f0-9]{64}$/),
  events: z
    .array(
      z.object({
        kind: z.enum(['noise', 'reverb', 'bandwidth', 'possible_clipping']),
        start: z.number().min(0).max(7200),
        end: z.number().min(0).max(7200),
        score: z.number().min(0).max(1),
      }),
    )
    .max(36000),
});
export type NeuralStream = {
  start(frames: number): Promise<void>;
  push(pcm: Uint8Array): Promise<void>;
  finish(): Promise<z.infer<typeof response>>;
};

type Config = NonNullable<Env['aadd']>;
function launch(config: Config) {
  const child = Bun.spawn(
    [config.python, '-I', join(import.meta.dir, 'aadd_worker.py'), config.dir, String(config.threads)],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        OMP_NUM_THREADS: String(config.threads),
        OPENBLAS_NUM_THREADS: '1',
      },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    },
  );
  const reader = child.stdout.getReader();
  return {child, reader};
}

function unavailable() {
  return new DomainError(
    'neural_unavailable',
    503,
    'The local AADD detector is unavailable. Check the server configuration or retry without neural analysis.',
  );
}

export class NeuralAudit {
  private worker?: ReturnType<typeof launch>;
  private idle?: ReturnType<typeof setTimeout>;
  private queue = Promise.resolve();
  private stopped = false;
  constructor(private config?: Config) {}
  private reset() {
    clearTimeout(this.idle);
    this.worker?.child.kill('SIGKILL');
    this.worker = undefined;
  }
  async stop() {
    this.stopped = true;
    const child = this.worker?.child;
    this.reset();
    await child?.exited;
    await this.queue;
  }
  run<T>(episode: string, fn: (stream: NeuralStream) => Promise<T>): Promise<T> {
    if (!this.config) throw unavailable();
    const config = this.config;
    const pending = this.queue.then(async () => {
      if (this.stopped) throw unavailable();
      clearTimeout(this.idle);
      let worker: ReturnType<typeof launch>;
      try {
        if (this.worker && this.worker.child.exitCode !== null) this.reset();
        worker = this.worker ??= launch(config);
      } catch {
        throw unavailable();
      }
      const {child, reader} = worker;
      const timeout = setTimeout(() => child.kill('SIGKILL'), 30 * 60_000);
      const write = async (data: string | Uint8Array) => {
        try {
          child.stdin.write(data);
          await child.stdin.flush();
        } catch {
          throw unavailable();
        }
      };
      const stream: NeuralStream = {
        start: frames => write(JSON.stringify({frames, episode}) + '\n'),
        push: write,
        async finish() {
          // Only one request is in flight. The worker returns one ASCII JSON line.
          try {
            const decoder = new TextDecoder();
            let line = '';
            while (!line.endsWith('\n')) {
              const {done, value} = await reader.read();
              if (done) throw unavailable();
              line += decoder.decode(value);
              if (line.length > 4 * 1024 * 1024) throw unavailable();
            }
            return response.parse(JSON.parse(line));
          } catch {
            throw unavailable();
          }
        },
      };
      try {
        const result = await fn(stream);
        this.idle = setTimeout(() => this.reset(), 600_000);
        this.idle.unref();
        return result;
      } catch (error) {
        // A failed mix may leave the worker part-way through a binary request.
        this.reset();
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    });
    this.queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
}
