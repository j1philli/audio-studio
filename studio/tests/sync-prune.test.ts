import {test, expect} from 'bun:test';
import type {Storage} from '../app.contract.d.ts';
import {database, sql} from '../db';
import {
  BRANCH_KEEP_MS,
  ORPHAN_BACKUP_MS,
  pruneSyncFiles,
  removeDroppedRestorePoints,
  touchSyncFile,
} from '../sync-prune';
import {KEPT_BACKUPS, withRestorePoint} from '../sync-backup';
import {retentionPlan} from '../retention';
import type {TakeCache, Candidate} from '../takes';
import {cloudVersionHash} from '../sync-hash';
import {makeProject, openDocument} from '../model';
import {packDocument} from '../document-codec';
import {emptyReview} from '../review';

const DAY = 86_400_000,
  NOW = 30 * DAY,
  hex = (c: string) => c.repeat(64),
  branch = (v: string) => `app:/data/sync-branch-${v}.json`,
  backup = (id: string) => `app:/data/sync-backup-${id}.json`,
  take = (n: number) => 'app:/data/00000000-0000-4000-8000-' + String(n).padStart(12, '0') + '.wav',
  // A branch copy as cacheCloudBranch writes it: identity and parents first.
  copy = (version: string, extra: Record<string, unknown> = {}, parents: string[] = []) =>
    JSON.stringify({version, episode: 'e', device: 'd', base: parents[0] ?? null, parents, label: 'Copy', ...extra});

function memory() {
  const files = new Map<string, Uint8Array>(),
    modified = new Map<string, number>(),
    removed: string[] = [],
    put = (p: string, v: unknown, at = 0) => {
      files.set(p, new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v)));
      modified.set(p, at);
    },
    stat = async (p: string) => {
      if (!files.has(p)) throw Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
      return {
        size: files.get(p)!.length,
        modifiedMs: modified.get(p) ?? 0,
        isFile: true,
        isDirectory: false,
        isSymbolicLink: false,
      };
    },
    clock = {now: NOW},
    storage = {
      fs: {
        readFile: async (p: string) => {
          const b = files.get(p);
          if (!b) throw Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
          return b.slice().buffer;
        },
        stat,
        lstat: stat,
        readdir: async (dir: string) => [
          ...new Set(
            [...files.keys()].filter(p => p.startsWith(dir + '/')).map(p => p.slice(dir.length + 1).split('/')[0]),
          ),
        ],
        mkdir: async () => {},
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b.slice());
          modified.set(p, clock.now);
        },
        flock: async () => ({unlock: async () => {}}),
        rm: async (p: string) => {
          if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          files.delete(p);
          removed.push(p);
        },
      },
    } as unknown as Storage;
  return {files, modified, removed, put, storage, clock};
}

/**
 * One episode as the phone had it: a sync state in the database, a legacy state file, an open comparison and cloud
 * audition, edit history in a state row, and branch copies and restore points, each naming a downloaded take.
 */
async function phone() {
  const m = memory(),
    db = await database(m.storage);
  await db.transaction([
    sql(
      'INSERT INTO sync_state(path, body) VALUES (?, ?)',
      'app:/data/sync-' + hex('0') + '.json',
      JSON.stringify({
        format: 1,
        source: 'episode:one',
        base: hex('a'),
        head: hex('b'),
        mergeParents: [hex('c')],
        pending: {base: hex('d'), parents: [hex('e')]},
        arrival: {version: hex('f')},
        // History rows alone do not keep a copy: an online comparison fetches it again.
        items: [{version: hex('9')}],
        backups: [{id: hex('1'), label: 'Before update', revision: 3}],
      }),
    ),
    // The agent-edit list is history too: it keeps no copy.
    sql(
      'INSERT INTO state_files(path, body) VALUES (?, ?)',
      'app:/data/sync-edits-' + hex('0') + '.json',
      JSON.stringify({live: {items: [{version: hex('5')}]}}),
    ),
    // Any other sync row that names a version keeps it.
    sql(
      'INSERT INTO state_files(path, body) VALUES (?, ?)',
      'app:/data/sync-other-' + hex('0') + '.json',
      JSON.stringify({version: hex('6')}),
    ),
  ]);
  // A state a build before the database left, for an episode with no row.
  m.put('app:/data/sync-' + hex('2') + '.json', {
    source: 'episode:two',
    base: null,
    head: hex('3'),
    items: [{version: hex('8')}],
    backups: [{id: hex('3')}],
  });
  m.put('app:/data/sync-compare-' + hex('0') + '.json', {version: hex('7'), base: hex('4')});
  m.put('app:/data/sync-audition-episode%3Aone.json', {source: 'episode:one', version: '0123'.repeat(16)});
  m.put('app:/data/sync-recordings.json', {recordings: []});
  const old = 0;
  let n = 1;
  for (const v of ['a', 'b', 'c', 'd', 'e', 'f', '3', '6', '7', '4'])
    m.put(branch(hex(v)), copy(hex(v), {take: take(n++)}), old);
  m.put(branch('0123'.repeat(16)), copy('0123'.repeat(16), {take: take(n++)}), old);
  // Unneeded: old and named by nothing but history. Kept: one written six days ago, one this run has read.
  m.put(branch(hex('9')), copy(hex('9'), {take: take(20)}), old);
  m.put(branch(hex('8')), copy(hex('8'), {take: take(21)}), old);
  m.put(branch(hex('5')), copy(hex('5'), {take: take(24)}), old);
  m.put(branch('ab'.repeat(32)), copy('ab'.repeat(32), {take: take(22)}), NOW - BRANCH_KEEP_MS + DAY);
  m.put(branch('cd'.repeat(32)), copy('cd'.repeat(32), {take: take(23)}), old);
  // Restore points: listed by the database row, listed by the legacy file, unlisted and old, unlisted and new.
  m.put(backup(hex('1')), {take: take(30)}, old);
  m.put(backup(hex('3')), {take: take(31)}, old);
  m.put(backup('ef'.repeat(32)), {take: take(32)}, old);
  m.put(backup('fe'.repeat(32)), {take: take(33)}, NOW - ORPHAN_BACKUP_MS + 60_000);
  // Original recordings and downloaded takes.
  m.put('app:/data/recordings/original.wav', 'RIFF', old);
  for (let t = 1; t <= 40; t++) m.put(take(t), 'RIFF', old);
  return m;
}

test('only unneeded branch copies and unlisted old restore points are removed', async () => {
  const m = await phone();
  touchSyncFile(m.storage, `sync-branch-${'cd'.repeat(32)}.json`);
  const result = await pruneSyncFiles(m.storage, NOW);
  expect(result.removed.sort()).toEqual(
    [
      `sync-backup-${'ef'.repeat(32)}.json`,
      `sync-branch-${hex('5')}.json`,
      `sync-branch-${hex('8')}.json`,
      `sync-branch-${hex('9')}.json`,
    ].sort(),
  );
  expect(m.removed.every(p => /^app:\/data\/sync-(branch|backup)-[a-f0-9]{64}\.json$/.test(p))).toBe(true);
  expect(m.files.has('app:/data/recordings/original.wav')).toBe(true);
  for (const v of ['a', 'b', 'c', 'd', 'e', 'f', '3', '6', '7', '4']) expect(m.files.has(branch(hex(v)))).toBe(true);
  expect(m.files.has(branch('0123'.repeat(16)))).toBe(true);
  expect(m.files.has(branch('ab'.repeat(32)))).toBe(true);
  expect(m.files.has(branch('cd'.repeat(32)))).toBe(true);
  for (const id of [hex('1'), hex('3'), 'fe'.repeat(32)]) expect(m.files.has(backup(id))).toBe(true);
  // A week later the recent copy and the new orphan go; the one this run read stays for the run.
  expect((await pruneSyncFiles(m.storage, NOW + BRANCH_KEEP_MS)).removed.sort()).toEqual(
    [`sync-branch-${'ab'.repeat(32)}.json`, `sync-backup-${'fe'.repeat(32)}.json`].sort(),
  );
});

test('takes named by kept sync files stay protected from download cleanup; no recording is ever removed', async () => {
  const m = await phone();
  touchSyncFile(m.storage, `sync-branch-${'cd'.repeat(32)}.json`);
  await pruneSyncFiles(m.storage, NOW);
  const candidate = (n: number): Candidate => ({
      id: String(n),
      text: 'Take ' + n,
      direction: '',
      created: n,
      status: 'succeeded',
      error: '',
      reserved: 0,
      duration: 1,
      adopted: false,
      original: false,
      sourceStart: 0,
      sourceEnd: 1,
      asset: {id: String(n), src: take(n), duration: 1, bins: []},
    }),
    numbers = Array.from({length: 40}, (_, i) => i + 1),
    cache: TakeCache = {nextRequest: 1, entries: {one: {audioRevision: 0, total: 40, takes: numbers.map(candidate)}}},
    plan = await retentionPlan(m.storage, cache, 1, NOW),
    freed = new Set(plan.files.map(f => Number(f.id)));
  // Named by kept branch copies (state, comparison, audition, other sync rows, recent, read this run) and listed
  // restore points.
  for (const n of [...Array.from({length: 11}, (_, i) => i + 1), 22, 23, 30, 31, 33]) expect(freed.has(n)).toBe(false);
  // Named only by the removed copies (history-only versions) and the unlisted restore point.
  for (const n of [20, 21, 24, 32]) expect(freed.has(n)).toBe(true);
  expect(m.removed.some(p => p.endsWith('.wav'))).toBe(false);
});

test('an unreadable sync state stops the sweep before anything is removed', async () => {
  const m = await phone();
  m.put('app:/data/sync-' + hex('7') + '.json', '{broken');
  await expect(pruneSyncFiles(m.storage, NOW)).rejects.toThrow();
  expect(m.removed).toEqual([]);
  const db = await database(m.storage);
  await db.transaction([sql('DELETE FROM sync_state')]);
  m.files.delete('app:/data/sync-' + hex('7') + '.json');
  await db.transaction([sql('INSERT INTO sync_state(path, body) VALUES (?, ?)', 'x', 'not json')]);
  await expect(pruneSyncFiles(m.storage, NOW)).rejects.toThrow();
  expect(m.removed).toEqual([]);
});

test('caching a branch tidies old unneeded copies, at most every six hours', async () => {
  const {cacheCloudBranch} = await import('../sync-client'),
    m = memory();
  await database(m.storage);
  const episode = crypto.randomUUID(),
    p = {...makeProject(), src: 'episode:' + episode},
    metadata = (label: string) => ({
      episode,
      device: crypto.randomUUID(),
      base: null,
      parents: [],
      label,
      created: 1,
      snapshot: {
        format: 1,
        document: packDocument(openDocument(p)),
        review: emptyReview(),
        media: [{src: 'assets/trial.wav', hash: 'a'.repeat(64), duration: p.assets[0].duration, bytes: 100}],
      },
    }),
    cache = async (label: string) => {
      const value = metadata(label),
        version = await cloudVersionHash(value);
      await cacheCloudBranch(m.storage, {...value, version}, version, p.src);
      return version;
    };
  m.put(branch(hex('9')), copy(hex('9')), 0);
  m.put(backup(hex('9')), {}, 0);
  const first = await cache('First');
  expect(m.files.has(branch(hex('9')))).toBe(false);
  expect(m.files.has(backup(hex('9')))).toBe(false);
  expect(m.files.has(branch(first))).toBe(true);
  m.put(branch(hex('8')), copy(hex('8')), 0);
  m.clock.now = NOW + 3_600_000;
  await cache('Second');
  expect(m.files.has(branch(hex('8')))).toBe(true);
  m.clock.now = NOW + 7 * 3_600_000;
  const third = await cache('Third');
  expect(m.files.has(branch(hex('8')))).toBe(false);
  expect(m.files.has(branch(first))).toBe(true);
  expect(m.files.has(branch(third))).toBe(true);
});

test('an episode keeps at most ten restore points, newest first, a repeat moving to the front', () => {
  const point = (n: number) => ({id: String(n).padStart(64, '0'), label: 'Before ' + n, revision: n}),
    list = Array.from({length: 12}, (_, i) => point(i + 1)),
    next = withRestorePoint(list, point(99));
  expect(KEPT_BACKUPS).toBe(10);
  expect(next.kept).toHaveLength(10);
  expect(next.kept[0]).toEqual(point(99));
  expect(next.kept.slice(1).map(b => b.revision)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(next.dropped.map(b => b.revision)).toEqual([10, 11, 12]);
  const again = withRestorePoint(next.kept, point(5));
  expect(again.kept.map(b => b.revision)).toEqual([5, 99, 1, 2, 3, 4, 6, 7, 8, 9]);
  expect(again.dropped).toEqual([]);
  expect(withRestorePoint(undefined, point(1))).toEqual({kept: [point(1)], dropped: []});
});

test('a removal never lands on a copy another flow marks or rewrites while the sweep runs', async () => {
  const m = await phone(),
    orphan = `sync-backup-${'ef'.repeat(32)}.json`,
    stale = `sync-branch-${hex('9')}.json`,
    lstat = m.storage.fs.lstat;
  // A retried adopt rewrites the orphan's content-addressed name, and a comparison reads the stale copy, both
  // between the sweep's checks and its removal.
  m.storage.fs.lstat = (async (p: string) => {
    const s = await lstat(p);
    if (p.endsWith(orphan)) {
      touchSyncFile(m.storage, orphan);
      await m.storage.fs.atomicWriteFile(p, new TextEncoder().encode('{}'));
    }
    if (p.endsWith(stale)) touchSyncFile(m.storage, stale);
    return s;
  }) as typeof lstat;
  const result = await pruneSyncFiles(m.storage, NOW);
  expect(result.removed).not.toContain(orphan);
  expect(result.removed).not.toContain(stale);
  expect(m.files.has('app:/data/' + orphan)).toBe(true);
  expect(m.files.has('app:/data/' + stale)).toBe(true);
});

test('a dropped restore point another service still lists for the episode is kept', async () => {
  const m = await phone(),
    shared = 'ab'.repeat(32),
    alone = 'ba'.repeat(32),
    db = await database(m.storage);
  await db.transaction([
    sql(
      'INSERT INTO sync_state(path, body) VALUES (?, ?)',
      'app:/data/sync-' + hex('8') + '.json',
      JSON.stringify({format: 1, source: 'episode:one', base: null, head: null, backups: [{id: shared}]}),
    ),
  ]);
  m.put(backup(shared), {}, NOW);
  m.put(backup(alone), {}, NOW);
  await removeDroppedRestorePoints(m.storage, [shared, alone]);
  expect(m.files.has(backup(shared))).toBe(true);
  expect(m.files.has(backup(alone))).toBe(false);
  // Upkeep never fails the committed change that called it.
  m.put('app:/data/sync-' + hex('7') + '.json', '{broken');
  await removeDroppedRestorePoints(m.storage, [shared]);
});

test('offline ancestry with a copy missing is unknown (undefined), not "no shared version" (null)', async () => {
  const {cacheCloudBranch, cachedSyncAncestor} = await import('../sync-client'),
    m = memory(),
    episode = crypto.randomUUID(),
    p = {...makeProject(), src: 'episode:' + episode},
    device = crypto.randomUUID(),
    cache = async (label: string, parents: string[]) => {
      const value = {
          episode,
          device,
          base: parents[0] ?? null,
          parents,
          label,
          created: 1,
          snapshot: {
            format: 1,
            document: packDocument(openDocument(p)),
            review: emptyReview(),
            media: [{src: 'assets/trial.wav', hash: 'a'.repeat(64), duration: p.assets[0].duration, bytes: 100}],
          },
        },
        version = await cloudVersionHash(value);
      await cacheCloudBranch(m.storage, {...value, version}, version, p.src);
      return version;
    };
  const root = await cache('Root', []),
    left = await cache('Left', [root]),
    right = await cache('Right', [root]),
    other = await cache('Other root', []);
  expect(await cachedSyncAncestor(m.storage, p.src, [left], right)).toBe(root);
  expect(await cachedSyncAncestor(m.storage, p.src, [left], other)).toBeNull();
  m.files.delete(branch(root));
  expect(await cachedSyncAncestor(m.storage, p.src, [left], right)).toBeUndefined();
});

test('a stale pre-database state file that a database row replaced is never read, so it cannot stall the sweep', async () => {
  const m = await phone();
  // The row for episode one is keyed by this path; the app reads the row and never this file.
  m.put('app:/data/sync-' + hex('0') + '.json', '{broken');
  expect((await pruneSyncFiles(m.storage, NOW)).removed).toContain(`sync-branch-${hex('9')}.json`);
});

test('cleanup keeps every older copy a kept one traces back to, however old, so offline Recompare can walk it', async () => {
  const m = await phone(),
    [root, middle, sibling] = ['1a', '2b', '3c'].map(c => c.repeat(32));
  // The state's head (hex b) descends from middle, which descends from root; sibling is history beside them.
  m.put(branch(root), copy(root, {take: take(25)}), 0);
  m.put(branch(middle), copy(middle, {take: take(26)}, [root]), 0);
  m.put(branch(sibling), copy(sibling, {take: take(27)}, [root]), 0);
  m.put(branch(hex('b')), copy(hex('b'), {take: take(2)}, [middle]), 0);
  const result = await pruneSyncFiles(m.storage, NOW + 365 * DAY);
  expect(m.files.has(branch(root))).toBe(true);
  expect(m.files.has(branch(middle))).toBe(true);
  expect(result.removed).toContain(`sync-branch-${sibling}.json`);
});

test('a copy kept only for being recent keeps its old ancestors too', async () => {
  const m = await phone(),
    [root, recent] = ['4d', '5e'].map(c => c.repeat(32));
  // Neither is named anywhere; recent is a day old (kept for a week), root is a year old.
  m.put(branch(root), copy(root, {take: take(28)}), NOW - 365 * DAY);
  m.put(branch(recent), copy(recent, {take: take(29)}, [root]), NOW - DAY);
  const result = await pruneSyncFiles(m.storage, NOW);
  expect(result.removed).not.toContain(`sync-branch-${root}.json`);
  expect(m.files.has(branch(root))).toBe(true);
  // A week on, neither is kept.
  expect((await pruneSyncFiles(m.storage, NOW + 7 * DAY)).removed).toEqual(
    expect.arrayContaining([`sync-branch-${root}.json`, `sync-branch-${recent}.json`]),
  );
});

test('a flow reaching for a branch copy during the sweep stops branch removals until the next one', async () => {
  const m = await phone(),
    [root, tip] = ['6f', '7a'].map(c => c.repeat(32)),
    lstat = m.storage.fs.lstat;
  m.put(branch(root), copy(root, {take: take(30)}), 0);
  m.put(branch(tip), copy(tip, {take: take(31)}, [root]), 0);
  // Recompare opens the old tip after the sweep chose what to remove, then would walk to root.
  let opened = false;
  m.storage.fs.rm = (async (p: string) => {
    if (!opened) {
      opened = true;
      touchSyncFile(m.storage, `sync-branch-${tip}.json`);
    }
    m.files.delete(p);
    m.removed.push(p);
  }) as typeof m.storage.fs.rm;
  m.storage.fs.lstat = lstat;
  const result = await pruneSyncFiles(m.storage, NOW + 365 * DAY);
  expect(m.files.has(branch(tip))).toBe(true);
  expect(m.files.has(branch(root))).toBe(true);
  expect(result.removed.filter(n => n.startsWith('sync-branch-')).length).toBeLessThanOrEqual(1);
});

test('a kept copy whose parents cannot be read keeps every branch copy, and restore points are still tidied', async () => {
  const m = await phone();
  m.put(branch(hex('b')), JSON.stringify({snapshot: {}, version: hex('b'), parents: []}), 0);
  const result = await pruneSyncFiles(m.storage, NOW + 365 * DAY);
  expect(result.removed.filter(n => n.startsWith('sync-branch-'))).toEqual([]);
  expect(result.removed.some(n => n.startsWith('sync-backup-'))).toBe(true);
});
