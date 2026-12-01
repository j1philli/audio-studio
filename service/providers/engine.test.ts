import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TaskJournal} from './journal';
import {TaskWorker} from './worker';
import {WorkerLease} from './lease';
import {BackgroundEngine, type Lane, type LaneName} from './engine';
import {executeClaimed} from './execution';
import {setLogSink} from '../log';
import {Store} from '../store';
import {FishVoices} from '../fish-voice';

function captureLogs() {
  const lines: any[] = [];
  const restore = setLogSink(line => lines.push(JSON.parse(line)));
  return {lines, restore};
}
function fakeLane(name: LaneName, trace: string[], extra: Partial<Lane> = {}): Lane {
  return {
    name,
    failure: name + ' failed.',
    tick: async () => {
      trace.push('tick:' + name);
    },
    recover: () => {
      trace.push('recover:' + name);
      return 0;
    },
    drain: async () => {
      trace.push('drain:' + name);
    },
    ...extra,
  };
}
function engineFixture(lanes: (trace: string[], db: Database) => Lane[], clock = () => 100) {
  const db = new Database(':memory:'),
    journal = new TaskJournal(db),
    locks = new WorkerLease(db, clock, 1000),
    worker = new TaskWorker(journal, locks, []),
    trace: string[] = [];
  return {
    db,
    journal,
    locks,
    worker,
    trace,
    engine: new BackgroundEngine(worker, lanes(trace, db), {interval: 60_000}),
  };
}

test('kicks route to the same lanes as before: jobs ticks Fish and provider work, provider and voices tick only themselves', async () => {
  const f = engineFixture(trace => (['jobs', 'provider', 'voices'] as const).map(n => fakeLane(n, trace)));
  try {
    f.engine.kick();
    await Bun.sleep(0);
    expect(f.trace).toEqual(['tick:jobs', 'tick:provider']);
    f.trace.length = 0;
    f.engine.kick('provider');
    await Bun.sleep(0);
    expect(f.trace).toEqual(['tick:provider']);
    f.trace.length = 0;
    f.engine.kick('voices');
    await Bun.sleep(0);
    expect(f.trace).toEqual(['tick:voices']);
    f.trace.length = 0;
    await f.engine.tick();
    expect(f.trace).toEqual(['tick:jobs', 'tick:provider', 'tick:voices']);
    expect(() => new BackgroundEngine(f.worker, [fakeLane('jobs', []), fakeLane('jobs', [])])).toThrow('Duplicate');
  } finally {
    f.db.close();
  }
});

test('one failing lane is logged under its own name and never stops the others or rejects the tick', async () => {
  const log = captureLogs();
  const f = engineFixture(trace => [
    fakeLane('jobs', trace, {
      tick: () => {
        throw new Error('sync explosion');
      },
    }),
    fakeLane('provider', trace, {
      tick: async () => {
        throw new Error('async explosion');
      },
    }),
    fakeLane('voices', trace),
  ]);
  try {
    await f.engine.tick();
    expect(f.trace).toEqual(['tick:voices']);
    expect(log.lines.filter(l => l.level === 'warn').map(l => [l.msg, l.task, l.err.message])).toEqual([
      ['jobs failed.', 'jobs', 'sync explosion'],
      ['provider failed.', 'provider', 'async explosion'],
    ]);
  } finally {
    log.restore();
    f.db.close();
  }
});

test('lease adoption recovers every lane once inside the lease transaction; standby recovers nothing; stop drains before release', async () => {
  const log = captureLogs();
  let now = 100;
  const f = engineFixture(
    (trace, db) =>
      (['jobs', 'provider', 'voices'] as const).map(n =>
        fakeLane(n, trace, {
          recover: () => {
            trace.push('recover:' + n + (db.inTransaction ? ':locked' : ':unlocked'));
            return n === 'voices' ? 2 : 0;
          },
        }),
      ),
    () => now,
  );
  try {
    const standby = new BackgroundEngine(new TaskWorker(f.journal, f.locks, []), [fakeLane('jobs', f.trace)], {
      interval: 60_000,
    });
    f.engine.start();
    expect(f.trace).toEqual(['recover:jobs:locked', 'recover:provider:locked', 'recover:voices:locked']);
    expect(log.lines.find(l => l.task === 'background')?.recovered).toEqual({provider: 0, jobs: 0, voices: 2});
    f.trace.length = 0;
    standby.start({standby: true});
    expect(f.trace).toEqual([]);
    await standby.stop();
    f.trace.length = 0;
    expect(() => f.engine.start()).toThrow('already running');
    // A lapsed lease reclaimed by the same process is a new adoption: recover again before any new claim.
    now = 1200;
    await f.worker.tick();
    expect(f.trace).toEqual(['recover:jobs:locked', 'recover:provider:locked', 'recover:voices:locked']);
    f.trace.length = 0;
    let released = false;
    const lanes = (f.engine as any).lanes as Lane[];
    lanes[0].drain = async () => {
      f.trace.push('drain:jobs');
      expect(released).toBe(false);
    };
    const release = f.locks.release.bind(f.locks);
    f.locks.release = lease => {
      released = true;
      f.trace.push('release');
      return release(lease);
    };
    await f.engine.stop();
    expect(f.trace).toEqual(['drain:jobs', 'drain:provider', 'drain:voices', 'release']);
    expect(() => f.engine.start()).toThrow('closed');
  } finally {
    log.restore();
    f.db.close();
  }
});

test('shared execution: a late outcome after lease loss is retained, never recorded; failures are recorded as uncertain', async () => {
  const log = captureLogs();
  let valid = true;
  const calls: string[] = [];
  const owned = <T>(action: () => T) => {
    if (!valid) throw new Error('Worker ownership expired.');
    return action();
  };
  const base = {
    task: 't',
    lane: 'test',
    owned,
    record: (o: any) => calls.push('record:' + o.kind),
    failed: () => calls.push('failed'),
    retainOrphan: async (o: any) => {
      calls.push('orphan:' + o.kind);
    },
  };
  try {
    await executeClaimed({
      ...base,
      run: async () => {
        valid = false;
        return {kind: 'completed' as const};
      },
    });
    expect(calls).toEqual(['orphan:completed']);
    valid = true;
    calls.length = 0;
    await executeClaimed({
      ...base,
      run: async () => {
        throw new Error('adapter crash');
      },
    });
    expect(calls).toEqual(['failed']);
    calls.length = 0;
    await executeClaimed({
      ...base,
      record: () => {
        throw new Error('ledger refused');
      },
      run: async () => ({kind: 'uncertain' as const}),
    });
    expect(calls).toEqual(['failed']);
    calls.length = 0;
    await executeClaimed({
      ...base,
      run: async () => ({kind: 'completed' as const}),
      cleanup: async () => {
        throw new Error('cleanup failed');
      },
    });
    expect(calls).toEqual(['record:completed']);
    expect(log.lines.some(l => l.err?.message === 'cleanup failed')).toBe(true);
    // A failed renewal fences the run even if the lease still checks out afterwards: the outcome is
    // retained privately and the task is held as uncertain, never recorded as completed.
    calls.length = 0;
    await executeClaimed({
      ...base,
      renew: {
        every: 5,
        renew: () => {
          throw new Error('SQLITE_BUSY');
        },
      },
      run: async () => {
        await Bun.sleep(30);
        return {kind: 'completed' as const};
      },
    });
    expect(calls).toEqual(['orphan:completed', 'failed']);
  } finally {
    log.restore();
  }
});

test('a Fish voice reply that arrives after lease loss is kept as a private orphan and never replayed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'voice-fence-')),
    store = new Store(dir);
  let calls = 0,
    valid = true;
  const fish = {
    tools: async () => [
      {
        name: 'design_voice',
        inputSchema: {
          type: 'object',
          required: ['description'],
          properties: {description: {type: 'string'}},
          additionalProperties: false,
        },
      },
    ],
    call: async () => {
      calls++;
      valid = false;
      store.db.query("UPDATE fish_voice_tasks SET status='needs_review',error='successor'").run();
      return {structuredContent: {voice_id: 'late-voice'}};
    },
  } as any;
  const fence = <T>(action: () => T) => {
    if (!valid) throw new Error('Worker ownership expired.');
    return action();
  };
  try {
    const voices = new FishVoices(store, fish, {} as any),
      op = await voices.propose({tool: 'design_voice', args: {description: 'Fixture'}, requestKey: 'fenced'});
    voices.approve(op.id, {speaker: 'Synthetic', rights: true});
    await voices.tick(() => fence);
    expect(voices.view(op.id)).toMatchObject({status: 'needs_review', error: 'successor', receipt: ''});
    const orphan = readdirSync(dir).filter(n => n.startsWith('fish-voice-orphan-' + op.id));
    expect(orphan).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, orphan[0]), 'utf8'))).toEqual({
      structuredContent: {voice_id: 'late-voice'},
    });
    valid = true;
    await voices.tick(() => fence);
    expect(calls).toBe(1);
  } finally {
    store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
});
