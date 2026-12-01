import {test, expect} from 'bun:test';
import {cachePolicy, cachedPolicy} from '../approval-cache';
import type {MailStorage} from '../proposal-mailbox';
import {gatesHeld} from '../gates';
import {database} from '../db';
import {stateFs} from '../state-files';
function memory() {
  const files = new Map<string, Uint8Array>();
  let commits = 0;
  const storage = {
    fs: {
      readFile: async (p: string) => {
        if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return files.get(p)!.buffer;
      },
      atomicWriteFile: async (p: string, v: Uint8Array) => void files.set(p, v.slice()),
      rm: async (p: string) => void files.delete(p),
    },
  } as unknown as MailStorage;
  return {
    files,
    storage,
    /** Each cachePolicy call writes the show's rules and the episode's pointer under one gate. */
    get locks() {
      return commits / 2;
    },
    /** While set, the test's own writes (simulating lost state) are not counted or checked. */
    quiet: false,
    /** Counts the state writes and checks each happens under the episode gate (publication shares it). */
    async watch(this: {quiet: boolean}) {
      const db = await database(storage as never),
        transaction = db.transaction.bind(db);
      db.transaction = async (commands, options) => {
        if (!this.quiet) {
          expect(gatesHeld()).toBe(1);
          commits++;
        }
        return transaction(commands, options);
      };
    },
  };
}
const policy = {
  showId: '11111111-1111-4111-8111-111111111111',
  revision: 1,
  policy: {enabled: true, minimumConfidence: 1, maxChangedClips: 3, maxAffectedSeconds: 6, allowRemoval: false},
  supportedChecks: ['structural-level-v1'],
};
test('saving show rules through one episode invalidates every cached episode and stale responses cannot restore a revoked grant', async () => {
  const m = memory(),
    a = 'episode:a',
    b = 'episode:b';
  await m.watch();
  await cachePolicy(m.storage, a, 'https://service.test', policy);
  await cachePolicy(m.storage, b, 'https://service.test', policy);
  await cachePolicy(m.storage, a, 'https://service.test', {
    ...policy,
    revision: 2,
    policy: {...policy.policy, enabled: false},
  });
  expect((await cachedPolicy(m.storage, b, 'https://service.test'))?.policy.enabled).toBe(false);
  expect((await cachedPolicy(m.storage, b, 'https://service.test'))?.revision).toBe(2);
  expect((await cachePolicy(m.storage, b, 'https://service.test', policy)).revision).toBe(2);
  expect((await cachedPolicy(m.storage, a, 'https://service.test'))?.revision).toBe(2);
  expect(m.locks).toBe(4);
  await expect(cachePolicy(m.storage, a, 'https://service.test', {...policy, revision: 2})).rejects.toThrow(
    'same revision',
  );
  expect((await cachedPolicy(m.storage, a, 'https://service.test'))?.policy.enabled).toBe(false);
});
test('show caches never cross services or shows and missing shared state disables automatic use', async () => {
  const m = memory(),
    source = 'episode:a',
    other = {...policy, showId: '22222222-2222-4222-8222-222222222222'};
  await m.watch();
  await cachePolicy(m.storage, source, 'https://one.test', policy);
  await cachePolicy(m.storage, 'episode:b', 'https://one.test', other);
  await cachePolicy(m.storage, 'episode:c', 'https://two.test', policy);
  await cachePolicy(m.storage, source, 'https://one.test', {
    ...policy,
    revision: 2,
    policy: {...policy.policy, enabled: false},
  });
  expect((await cachedPolicy(m.storage, 'episode:b', 'https://one.test'))?.policy.enabled).toBe(true);
  expect((await cachedPolicy(m.storage, 'episode:c', 'https://two.test'))?.policy.enabled).toBe(true);
  expect(await cachedPolicy(m.storage, source, 'https://two.test')).toBeNull();
  // The shared show state is lost (as if never synced to this device).
  const db = await database(m.storage as never);
  m.quiet = true;
  for (const row of (await db.query("SELECT path FROM state_files WHERE path LIKE '%approval-show-%'")).rows)
    await stateFs(m.storage).rm(String(row[0]));
  m.quiet = false;
  expect(await cachedPolicy(m.storage, source, 'https://one.test')).toBeNull();
});
