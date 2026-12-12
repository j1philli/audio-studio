/**
 * The turns of automatic sync on a real episode: a share, a share merged onto live and taken at once, a
 * fast-forward, an idle cycle and a live wake (the probe), each with its longest turns. Exact holds every data-module turn to 100 ms
 * (studio/turns.ts). The service runs in its own process (testing/real-episode-service.ts) so its work never
 * counts here, and every storage, native and network call ends the turn, as each does in Exact.
 *
 *   REAL_DB=<copy of a device's app:/data/studio.db> BUN_JSC_useJIT=0 bun test ./service/autosync-turns.perf.test.ts
 *
 * With the JIT off, Bun's interpreter is near Hermes on the phone; with it on, compiled hashing and JSON hide the
 * costs that matter there (a project's history hash: 1 ms here, 50–70 ms interpreted). Turns are CPU time, as Exact
 * counts them. Other Bun threads and garbage collection can also contribute. SHOW_MS=<ms> lists long turns
 * by where they end (FROM=1 adds where they began). MAX_TURN_MS=<ms> fails on a longer turn.
 */
import {test, expect} from 'bun:test';
import {join} from 'node:path';
import {answer} from '../studio/app';
import {currentProject} from '../studio/model';
import type {Args, Source, Storage} from '../studio/app.contract.d.ts';
import {storedDocument, storedReviews} from './testing/stored-reviews';
import {testSqlite} from './testing/test-sqlite';

const REAL_DB = process.env.REAL_DB ?? '';

/** A turn's CPU time, as Exact counts it (`took … ms of its own (CPU) time`), and its wall time. */
type Turn = {ms: number; wall: number; at: string; from: string};
const turns: Turn[] = [];
/** The process's CPU time in ms: unlike wall time, other load on the machine barely moves it. */
const cpu = () => {
  const {user, system} = process.cpuUsage();
  return (user + system) / 1000;
};
let resumed = cpu(),
  resumedWall = performance.now(),
  resumedAt = '',
  measuring = false;
/** Ends the running turn at a call the runtime would answer in a new one. */
async function boundary<T>(work: () => Promise<T>): Promise<T> {
  const at = new Error().stack ?? '';
  if (measuring) turns.push({ms: cpu() - resumed, wall: performance.now() - resumedWall, at, from: resumedAt});
  try {
    return await work();
  } finally {
    await new Promise(r => setImmediate(r));
    resumed = cpu();
    resumedWall = performance.now();
    resumedAt = at;
  }
}
function instrumentTurns() {
  const env = globalThis as {scheduler?: unknown},
    before = env.scheduler;
  env.scheduler = {yield: () => boundary(async () => {})};
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      boundary(() => fetchBefore(input, init)),
    fetchBefore,
  );
  return () => {
    globalThis.fetch = fetchBefore;
    if (before === undefined) delete env.scheduler;
    else env.scheduler = before;
  };
}
const timedSqlite = (storage: object) => {
  const sqlite = testSqlite(storage);
  return {
    open: async (path: string) => {
      const db = await sqlite.open(path);
      return {
        ...db,
        query: (sql: string, params?: never[]) => boundary(() => db.query(sql, params)),
        execute: (sql: string, params?: never[]) => boundary(() => db.execute(sql, params)),
        transaction: (commands: never[]) => boundary(() => db.transaction(commands)),
      };
    },
  };
};

function device(
  media: {src: string; hash: string; bytes: number; duration: number}[],
  chunks: Record<string, string[]>,
) {
  const files = new Map<string, Uint8Array>(),
    bySrc = new Map(media.map(m => [m.src, m]));
  const fs = {
    readFile: async (p: string) => {
      const b = files.get(p);
      if (!b) throw Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    atomicWriteFile: async (p: string, b: Uint8Array) => void files.set(p, b.slice()),
    flock: async () => ({unlock: async () => {}}),
    rm: async (p: string) => files.delete(p),
    stat: async (p: string) => {
      const b = files.get(p);
      if (!b && bySrc.has(p)) return {size: bySrc.get(p)!.bytes};
      if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
      return {size: b.length};
    },
  };
  const storage = {
    sqlite: timedSqlite(files),
    fs: Object.fromEntries(
      Object.entries(fs).map(([k, f]) => [
        k,
        (...a: unknown[]) => boundary(() => (f as (...args: unknown[]) => Promise<unknown>)(...a)),
      ]),
    ),
  } as unknown as Storage;
  const store = {get: async () => 'autosync-owner', set: async () => {}} as never,
    native = {
      available: true,
      later: (request: {op: string; src?: string}) =>
        boundary(async () => {
          const m = (request.src && bySrc.get(request.src)) || media[0];
          return {
            ok: true,
            error: '',
            mediaStatus: true,
            available: true,
            hash: m.hash,
            bytes: m.bytes,
            duration: m.duration,
            chunks: chunks[m.src],
          };
        }),
    } as never;
  const call = async <S extends Source>(name: S, args: Args<S>) => answer(name, args, store, storage, native);
  return {
    call,
    project: async () => currentProject(await storedDocument(storage)),
    notes: async (source: string) => (await storedReviews(storage)).projects[source]?.markers.length ?? 0,
  };
}

/** Runs `work` and returns its turns, longest first. */
async function timed(work: () => Promise<unknown>) {
  turns.length = 0;
  resumed = cpu();
  resumedWall = performance.now();
  measuring = true;
  try {
    await work();
    turns.push({ms: cpu() - resumed, wall: performance.now() - resumedWall, at: 'answer', from: resumedAt});
  } finally {
    measuring = false;
  }
  return [...turns].sort((a, b) => b.ms - a.ms);
}
const where = (t: Turn) => (process.env.FROM ? stackLine(t.from) + '  →  ' : '') + stackLine(t.at);
const stackLine = (at: string) =>
  at
    .split('\n')
    .slice(2)
    .filter(l => l.includes('/studio/'))
    .slice(0, 4)
    .map(l =>
      l
        .trim()
        .replace(/^at /, '')
        .replace(/\(.*\/studio\//, '('),
    )
    .join(' ← ');

test.skipIf(!REAL_DB)(
  'automatic sync of a real episode, turn by turn: share, merge onto live, fast-forward, idle',
  async () => {
    const service = Bun.spawn([process.execPath, join(import.meta.dir, 'testing/real-episode-service.ts'), REAL_DB], {
      stdout: 'pipe',
      stderr: 'inherit',
    });
    const restore = instrumentTurns();
    try {
      const reader = service.stdout.getReader();
      let text = '';
      const decoder = new TextDecoder();
      while (!text.includes('\n')) {
        const {value, done} = await reader.read();
        if (done) throw new Error('Fixture service exited before it reported its endpoint');
        text += decoder.decode(value, {stream: true});
      }
      const {endpoint, episode, source, media, chunks} = JSON.parse(text);
      const phone = device(media, chunks),
        mac = device(media, chunks),
        auto = (d: typeof phone, probe = false) => d.call('autoSync', [source, endpoint, '', false, probe]);
      for (const d of [phone, mac])
        expect(await d.call('openProduction', [endpoint, '', episode, '', 0, 1])).toMatchObject({ok: true});
      const segments = (await phone.project()).segments;
      console.log(`${segments.length} lines, ${await phone.notes(source)} notes`);
      const report = (name: string, list: Turn[]) => {
        console.log(
          `${name}: ${list.length} turns; longest ${list
            .slice(0, 5)
            .map(t => t.ms.toFixed(1))
            .join(', ')} ms CPU (longest wall ${Math.max(0, ...list.map(t => t.wall)).toFixed(1)} ms)`,
        );
        const groups = new Map<string, number[]>();
        for (const t of list.filter(t => t.ms > Number(process.env.SHOW_MS ?? 1e9)))
          groups.set(where(t), [...(groups.get(where(t)) ?? []), t.ms]);
        for (const [w, ms] of groups) console.log(`  ${ms.length}× max ${Math.max(...ms).toFixed(1)} ms  ${w}`);
        return list[0]?.ms ?? 0;
      };
      // The Mac shares an edit; the phone, editing the older version, shares too: the service merges it onto
      // live and the phone takes the merged version at once (followMerge). The Mac then fast-forwards to it.
      expect((await mac.call('setGain', [source, segments[0].id, 0.5])).ok).toBe(true);
      let longest = 0;
      longest = Math.max(
        longest,
        report(
          'mac share',
          await timed(async () => expect(await auto(mac)).toMatchObject({ok: true, action: 'shared'})),
        ),
      );
      expect((await phone.call('setGain', [source, segments[1].id, 0.4])).ok).toBe(true);
      longest = Math.max(
        longest,
        report(
          'phone share + merge',
          await timed(async () => expect(await auto(phone)).toMatchObject({ok: true, action: 'updated'})),
        ),
      );
      longest = Math.max(
        longest,
        report(
          'mac fast-forward',
          await timed(async () => expect(await auto(mac)).toMatchObject({ok: true, action: 'updated'})),
        ),
      );
      longest = Math.max(
        longest,
        report(
          'idle cycle',
          await timed(async () => expect(await auto(mac)).toMatchObject({ok: true, action: 'none'})),
        ),
      );
      // A live wake (members-live.contract) for the head the Mac already has: the probe alone, no cycle.
      longest = Math.max(
        longest,
        report(
          'live wake',
          await timed(async () => expect(await auto(mac, true)).toMatchObject({ok: true, action: 'none'})),
        ),
      );
      if (process.env.MAX_TURN_MS) expect(longest).toBeLessThan(Number(process.env.MAX_TURN_MS));
    } finally {
      restore();
      service.kill();
      await service.exited;
    }
  },
  120000,
);
