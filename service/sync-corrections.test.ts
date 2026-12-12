import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {answer} from '../studio/app';
import {
  makeProject,
  openDocument,
  commit,
  editGain,
  editTiming,
  currentProject,
  duplicateClip,
  removeClip,
  splitClip,
  appendAsset,
} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {emptyReview, capture} from '../studio/review';
import {mergeReview, canonicalReview} from '../studio/sync-review';
import {importBranchHistory, heardDocument} from '../studio/sync-history';
import {referencePlan} from '../studio/audition';
import {validateCloudSnapshot} from '../studio/sync-format';
import {mergeTimeline} from '../studio/sync-merge';
import {publishSync, syncStatePath} from '../studio/sync-client';
import {wroteBehind} from './testing/external-write';
import {storedReviews, storedDocument} from './testing/stored-reviews';
function memory() {
  const files = new Map<string, Uint8Array>(),
    locks = new Map<string, Promise<void>>();
  const put = (p: string, v: unknown) => files.set(p, new TextEncoder().encode(JSON.stringify(v))),
    json = (p: string) => JSON.parse(new TextDecoder().decode(files.get(p)));
  return {
    files,
    put(p: string, v: unknown) {
      put(p, v);
      wroteBehind(this.storage, p);
    },
    json,
    storage: {
      fs: {
        readFile: async (p: string) => {
          const b = files.get(p);
          if (!b) throw Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
          return b.slice();
        },
        atomicWriteFile: async (p: string, b: Uint8Array) => {
          files.set(p, b.slice());
        },
        rm: async (p: string) => {
          files.delete(p);
        },
        readdir: async (dir: string) => [
          ...new Set(
            [...files.keys()].filter(p => p.startsWith(dir + '/')).map(p => p.slice(dir.length + 1).split('/')[0]),
          ),
        ],
        stat: async (p: string) => {
          if (!files.has(p)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
          return {size: files.get(p)!.length};
        },
        flock: async (p: string) => {
          const old = locks.get(p) ?? Promise.resolve();
          let release!: () => void;
          const turn = new Promise<void>(r => {
            release = r;
          });
          locks.set(p, turn);
          await old;
          return {unlock: async () => release()};
        },
      },
    } as any,
  };
}
async function fixture(run: (f: any) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'sync-correction-')),
    app = createService({dir, token: 'corrections-only', providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin,
    m = memory(),
    store = {get: async () => 'corrections-only', set: async () => {}} as any;
  try {
    const show = app.production.saveShow({name: 'Regression', cast: [{name: 'Maya', voiceId: '', personality: ''}]}),
      ep = app.production.prepare({
        requestKey: 'provided',
        showId: show.id,
        title: 'Regression',
        script: 'Maya: Supplied script.',
      }),
      source = 'episode:' + ep.id,
      p = {...makeProject(), src: source},
      doc = openDocument(p),
      file = join(dir, 'input.wav');
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await app.sync.audio.registerFile(file, p.assets[0].duration),
      snapshot = (document = doc, review = emptyReview()) => ({
        format: 1,
        document: packDocument(document),
        review,
        media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
      }),
      seed = app.sync.publish(
        {episode: ep.id, device: crypto.randomUUID(), requestKey: 'seed', base: null, snapshot: snapshot()},
        true,
      );
    m.put('app:/data/project.json', packDocument(doc));
    const invoke = (name: string, args: any[]) =>
      answer(name as any, args as any, store, m.storage, {
        available: true,
        later: async () => ({ok: true, ...audio}),
      } as any) as any;
    await run({app, ep, source, p, doc, snapshot, seed, m, invoke, endpoint});
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}
test.each(['before comparison', 'between comparison and adoption', 'after adoption'])(
  'an unheard third head stays in live when it arrives %s',
  async when =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint}: any) => {
      const action = (kind: string, version = '', fingerprint = '') =>
        invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]);
      expect((await action('refresh')).ok).toBe(true);
      await invoke('setGain', [source, '1', 0.4]);
      await action('share');
      const localHead = app.sync.versions.head(ep.id),
        local = unpackDocument(app.sync.versions.get(localHead).snapshot.document);
      const branch = app.sync.publish(
        {
          episode: ep.id,
          device: crypto.randomUUID(),
          requestKey: 'proposal',
          base: seed.version,
          snapshot: snapshot(commit(doc, editGain(p, '2', 0.6), 'Agent change')),
        },
        false,
      );
      let third: any;
      const arrival = () => {
        third = app.sync.publish(
          {
            episode: ep.id,
            device: crypto.randomUUID(),
            requestKey: 'third',
            base: localHead,
            snapshot: snapshot(commit(local, editGain(currentProject(local), '3', 0.2), 'Unheard third')),
          },
          true,
        );
        expect(third.published).toBe(true);
      };
      if (when === 'before comparison') {
        arrival();
        await action('refresh');
      }
      await action('compare', branch.version);
      let view = await invoke('syncStatus', [source, endpoint]);
      expect(view.ready).toBe(true);
      if (when === 'between comparison and adoption') {
        arrival();
        await action('refresh');
      }
      await invoke('setDirection', [source, '1', 'Warm and conversational']);
      expect((await action('reopen')).ok).toBe(true);
      view = await invoke('syncStatus', [source, endpoint]);
      expect(view.ready).toBe(true);
      expect((await action('adopt-merge', branch.version, view.fingerprint)).ok).toBe(true);
      if (when === 'after adoption') {
        arrival();
        await action('refresh');
      }
      expect((await action('share')).ok).toBe(true);
      // DEV-44: the share was built before the third head, so it merges onto live; the unheard change stays.
      const merged = app.sync.versions.head(ep.id);
      expect(app.sync.versions.isAncestor(third.version, merged)).toBe(true);
      expect(
        currentProject(unpackDocument(app.sync.versions.get(merged).snapshot.document)).segments.map(
          (c: any) => c.gain,
        ),
      ).toEqual([0.4, 0.6, 0.2, 1]);
      expect(
        currentProject(unpackDocument(app.sync.versions.get(third.version).snapshot.document)).segments[2].gain,
      ).toBe(0.2);
      // Hearing and merging the actual head authorizes the subsequent publication.
      await action('compare', third.version);
      view = await invoke('syncStatus', [source, endpoint]);
      expect(view.ready).toBe(true);
      expect((await action('adopt-merge', third.version, view.fingerprint)).ok).toBe(true);
      expect((await action('share')).ok).toBe(true);
      expect(
        currentProject(
          unpackDocument(app.sync.versions.get(app.sync.versions.head(ep.id)).snapshot.document),
        ).segments.map((c: any) => c.gain),
      ).toEqual([0.4, 0.6, 0.2, 1]);
    }),
  20000,
);
test(
  'adoption retains deleted remote IDs and restoring local points adds only the restore edit',
  async () =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint, m}: any) => {
      const action = (kind: string, version = '', fingerprint = '') =>
        invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]);
      await action('refresh');
      for (const gain of [0.9, 0.8, 0.7]) await invoke('setGain', [source, '1', gain]);
      let remote = commit(doc, duplicateClip(p, '1'), 'Duplicate');
      remote = commit(remote, removeClip(currentProject(remote), '5'), 'Delete duplicate');
      remote = commit(remote, editGain(currentProject(remote), '2', 0.6), 'Remote level');
      const branch = app.sync.publish(
        {
          episode: ep.id,
          device: crypto.randomUUID(),
          requestKey: 'history',
          base: seed.version,
          snapshot: snapshot(remote),
        },
        false,
      );
      await action('compare', branch.version);
      let view = await invoke('syncStatus', [source, endpoint]);
      expect((await action('adopt-cloud', branch.version, view.fingerprint)).ok).toBe(true);
      let saved = await storedDocument(m.storage);
      expect(saved.nextClipId).toBeGreaterThan(5);
      const count = saved.states.length;
      view = await invoke('syncStatus', [source, endpoint]);
      expect((await action('restore-local', view.backups[0].id)).ok).toBe(true);
      saved = await storedDocument(m.storage);
      expect(saved.states).toHaveLength(count + 1);
      expect(currentProject(saved).segments[0].gain).toBe(0.7);
      expect((await action('share')).ok).toBe(true);
      expect(
        currentProject(unpackDocument(app.sync.versions.get(app.sync.versions.head(ep.id)).snapshot.document))
          .segments[0].gain,
      ).toBe(0.7);
      const next = commit(saved, splitClip(currentProject(saved), '1', 2), 'Split after restore');
      expect(() => unpackDocument(packDocument(next))).not.toThrow();
      expect(new Set(currentProject(next).segments.map(c => c.id)).size).toBe(5);
    }),
  20000,
);
test(
  'archive prune: after Adopt cloud, the next automatic sync puts the local states it kept on the service',
  async () =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint, m}: any) => {
      const action = (kind: string, version = '', fingerprint = '') =>
        invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]);
      await action('refresh');
      await invoke('setGain', [source, '1', 0.9]);
      const remote = commit(doc, editGain(p, '2', 0.6), 'Remote level'),
        branch = app.sync.publish(
          {
            episode: ep.id,
            device: crypto.randomUUID(),
            requestKey: 'adopt',
            base: seed.version,
            snapshot: snapshot(remote),
          },
          true,
        );
      await action('compare', branch.version);
      const view = await invoke('syncStatus', [source, endpoint]);
      expect((await action('adopt-cloud', branch.version, view.fingerprint)).ok).toBe(true);
      const before = app.sync.versions.head(ep.id),
        cycle = await invoke('autoSync', [source, endpoint, '', false, false]);
      expect(cycle.ok).toBe(true);
      const head = app.sync.versions.head(ep.id);
      expect(head).not.toBe(before);
      // The service's version holds the local edit the adoption replaced, in its history.
      const shared = unpackDocument(app.sync.versions.get(head).snapshot.document);
      expect(currentProject(shared).segments.find((c: any) => c.id === '2')!.gain).toBe(0.6);
      expect(shared.states.some((s: any) => s.project.segments.find((c: any) => c.id === '1')?.gain === 0.9)).toBe(
        true,
      );
      // And the next cycle has nothing left to send.
      expect((await invoke('autoSync', [source, endpoint, '', false, false])).action).toBe('none');
      expect(app.sync.versions.head(ep.id)).toBe(head);
    }),
  20000,
);
test(
  'restoring again and again keeps ten restore points, and their files, per episode',
  async () =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint, m}: any) => {
      const action = (kind: string, version = '', fingerprint = '') =>
          invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]),
        backupFiles = () => [...m.files.keys()].filter((k: string) => k.startsWith('app:/data/sync-backup-'));
      await action('refresh');
      await invoke('setGain', [source, '1', 0.9]);
      const remote = commit(doc, editGain(p, '2', 0.6), 'Remote level'),
        branch = app.sync.publish(
          {
            episode: ep.id,
            device: crypto.randomUUID(),
            requestKey: 'cap',
            base: seed.version,
            snapshot: snapshot(remote),
          },
          false,
        );
      await action('compare', branch.version);
      let view = await invoke('syncStatus', [source, endpoint]);
      expect((await action('adopt-cloud', branch.version, view.fingerprint)).ok).toBe(true);
      for (let i = 0; i < 11; i++) {
        view = await invoke('syncStatus', [source, endpoint]);
        expect((await action('restore-local', view.backups[0].id)).ok).toBe(true);
      }
      view = await invoke('syncStatus', [source, endpoint]);
      expect(view.backups).toHaveLength(10);
      expect(new Set(view.backups.map((b: any) => b.id)).size).toBe(10);
      expect(backupFiles().sort()).toEqual(
        view.backups.map((b: any) => 'app:/data/sync-backup-' + b.id + '.json').sort(),
      );
      // Restoring the oldest point, the one the cap then drops, still works; only listed files remain.
      const oldest = view.backups[9];
      expect((await action('restore-local', oldest.id)).ok).toBe(true);
      view = await invoke('syncStatus', [source, endpoint]);
      expect(view.backups).toHaveLength(10);
      expect(view.backups.some((b: any) => b.id === oldest.id)).toBe(false);
      expect(backupFiles().sort()).toEqual(
        view.backups.map((b: any) => 'app:/data/sync-backup-' + b.id + '.json').sort(),
      );
    }),
  60000,
);
test('one Send with equal original revision numbers retains both heard plans through uncertain delivery and archive reopen', async () => {
  const m = memory(),
    source = 'episode:' + crypto.randomUUID(),
    p = {...makeProject(), src: source},
    local = commit(openDocument(p), editGain(p, '1', 0.8), 'Local'),
    remote = commit(openDocument(p), editTiming(p, '1', 10, 0, 4), 'Moved'),
    a = {...capture(currentProject(local), 1, 1, 1, 'fix', false, false, ''), id: '1', entityId: crypto.randomUUID()},
    b = {
      ...capture(currentProject(remote), 11, 11, 11, 'fix', false, false, ''),
      id: '1',
      entityId: crypto.randomUUID(),
    },
    mine = {...emptyReview(), markers: [a]},
    theirs = {...emptyReview(), markers: [b]},
    merged = mergeReview(emptyReview(), mine, theirs),
    imported = importBranchHistory(local, remote, merged.review, mine, theirs),
    doc = imported.document,
    notes = imported.review.markers,
    plans = notes.map(n => referencePlan(heardDocument(doc, imported.review, n), n).plan);
  m.put('app:/data/project.json', packDocument(doc));
  m.put('app:/data/review.json', {projects: {[source]: imported.review}});
  const store = {get: async () => 'delivery-test-only', set: async () => {}} as any,
    original = globalThis.fetch;
  let payload: any;
  try {
    expect((await answer('prepareReview', [source, 'device'], store, m.storage)).ok).toBe(true);
    const pending = (await storedReviews(m.storage)).projects[source].pending;
    expect(pending.payload.notes.map((n: any) => n.anchor.revision)).toEqual([1, 1]);
    expect(
      Object.keys((await storedReviews(m.storage)).projects[source].contexts).filter(k => k.startsWith('pending:')),
    ).toHaveLength(2);
    globalThis.fetch = (async (_url: any, init: any) => {
      payload = JSON.parse(init.body);
      return Response.json({error: 'Lost reply'}, {status: 503});
    }) as any;
    expect(
      (await answer('sendPreparedReview', [source, pending.id, 'https://delivery.example.test', ''], store, m.storage))
        .ok,
    ).toBe(false);
    globalThis.fetch = (async () => Response.json({deliveryId: pending.id, status: 'delivered', created: 123})) as any;
    expect(
      (await answer('resolveReview', [source, pending.id, 'https://delivery.example.test', ''], store, m.storage)).ok,
    ).toBe(true);
    const delivered = (await storedReviews(m.storage)).projects[source],
      receipt = delivered.receipts[0];
    expect(receipt.snapshot).toEqual(payload.notes);
    expect(
      receipt.snapshot.map((n: any) => referencePlan(heardDocument(doc, delivered, n, receipt.id), n).plan),
    ).toEqual(plans);
    const media = doc.states[0].project.assets.map(a => ({
        src: a.src,
        hash: 'a'.repeat(64),
        bytes: 100,
        duration: a.duration,
      })),
      archive = validateCloudSnapshot(
        {format: 1, document: packDocument(doc), review: canonicalReview(delivered, 'device'), media},
        source.slice(8),
      );
    expect(
      receipt.snapshot.map(
        (n: any) => referencePlan(heardDocument(archive.document, archive.snapshot.review, n, receipt.id), n).plan,
      ),
    ).toEqual(plans);
  } finally {
    globalThis.fetch = original;
  }
});
test('independent extensions merge without an episode-length decision while agreed padding is retained', () => {
  const p = makeProject(),
    a = editTiming(p, '4', p.duration + 2, p.segments[3].sourceStart, p.segments[3].sourceEnd),
    b = editTiming(p, '2', p.duration + 8, p.segments[1].sourceStart, p.segments[1].sourceEnd),
    merged = mergeTimeline(p, a, b);
  expect(merged.conflicts).toEqual([]);
  expect(merged.ready).toBe(true);
  expect(merged.project.duration).toBe(Math.max(...merged.project.segments.map(c => c.end)));
});
test('a corrupt sync state releases the publication lock before the next attempt', async () => {
  const m = memory(),
    service = 'https://sync.example.test',
    source = 'episode:' + crypto.randomUUID(),
    path = syncStatePath(service, source);
  m.files.set(path, new TextEncoder().encode('{bad'));
  await expect(
    publishSync(m.storage, service, source, async () => {
      throw new Error('No network');
    }),
  ).rejects.toThrow();
  const lock = await m.storage.fs.flock(path + '.lock');
  await lock.unlock();
});

test(
  'a shared imported passage keeps its identity through adoption and subsequent edits',
  async () =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint, m}: any) => {
      const action = (kind: string, version = '', fingerprint = '') =>
        invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]);
      await action('refresh');
      const added = appendAsset(p, {...p.assets[0], id: 'additional-recording'}, 'Imported bed'),
        remote = commit(doc, added, 'Remote import'),
        id = currentProject(remote).segments.at(-1)!.id,
        branch = app.sync.publish(
          {
            episode: ep.id,
            device: crypto.randomUUID(),
            requestKey: 'import',
            base: seed.version,
            snapshot: snapshot(remote),
          },
          false,
        );
      await action('compare', branch.version);
      const view = await invoke('syncStatus', [source, endpoint]);
      expect((await action('adopt-cloud', branch.version, view.fingerprint)).ok).toBe(true);
      const saved = await storedDocument(m.storage);
      expect(currentProject(saved).segments.at(-1)!.id).toBe(id);
      const next = commit(saved, duplicateClip(currentProject(saved), '1'), 'Local duplicate');
      expect(currentProject(next).segments.at(-1)!.id).not.toBe(id);
      expect(() => unpackDocument(packDocument(next))).not.toThrow();
    }),
  20000,
);

test.each(['compare', 'reopen'])(
  'a locally removed adopted passage stays removed through %s',
  async method =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint, m}: any) => {
      const action = (kind: string, version = '', fingerprint = '') =>
        invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]);
      await action('refresh');
      await invoke('setGain', [source, '1', 0.4]);
      await action('share');
      const remote = commit(
          doc,
          appendAsset(p, {...p.assets[0], id: 'new-source'}, 'Imported reference'),
          'Remote import',
        ),
        branch = app.sync.publish(
          {
            episode: ep.id,
            device: crypto.randomUUID(),
            requestKey: 'reference',
            base: seed.version,
            snapshot: snapshot(remote),
          },
          false,
        );
      await action('compare', branch.version);
      let view = await invoke('syncStatus', [source, endpoint]);
      expect((await action('adopt-merge', branch.version, view.fingerprint)).ok).toBe(true);
      const saved = await storedDocument(m.storage),
        id = currentProject(saved).segments.at(-1)!.id;
      expect((await invoke('remove', [source, id])).ok).toBe(true);
      if (method === 'reopen') {
        const original = globalThis.fetch;
        try {
          globalThis.fetch = (async () => {
            throw new Error('Offline');
          }) as any;
          expect((await action('reopen')).ok).toBe(true);
        } finally {
          globalThis.fetch = original;
        }
      } else expect((await action('compare', branch.version)).ok).toBe(true);
      view = await invoke('syncStatus', [source, endpoint]);
      expect(view.ready).toBe(true);
      expect((await action('adopt-merge', branch.version, view.fingerprint)).ok).toBe(true);
      expect(currentProject(await storedDocument(m.storage)).segments.some(c => c.id === id)).toBe(false);
    }),
  20000,
);
test.each(['the compared version', 'an older version it traces back to'])(
  'offline Recompare without %s on the device says it needs a connection, then runs by itself once online',
  async missing =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint, m}: any) => {
      const action = (kind: string, version = '', fingerprint = '') =>
        invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]);
      await action('refresh');
      await invoke('setGain', [source, '1', 0.4]);
      await action('share');
      const branch = app.sync.publish(
        {
          episode: ep.id,
          device: crypto.randomUUID(),
          requestKey: 'proposal',
          base: seed.version,
          snapshot: snapshot(commit(doc, editGain(p, '2', 0.6), 'Agent change')),
        },
        false,
      );
      expect((await action('compare', branch.version)).ok).toBe(true);
      let view = await invoke('syncStatus', [source, endpoint]);
      expect(view.ready).toBe(true);
      expect(view.recompareWaiting).toBe('');
      // A local edit makes the comparison stale; then a copy the Recompare needs is not on the device.
      await invoke('setDirection', [source, '1', 'Warm and conversational']);
      const copies = [...m.files.keys()].filter((f: string) => f.startsWith('app:/data/sync-branch-')),
        gone =
          missing === 'the compared version'
            ? copies.filter((f: string) => f.includes(branch.version))
            : copies.filter((f: string) => !f.includes(branch.version));
      expect(gone.length).toBeGreaterThan(0);
      for (const f of gone) m.files.delete(f);
      const original = globalThis.fetch;
      try {
        globalThis.fetch = (async () => {
          throw new Error('Offline');
        }) as any;
        const reply = await action('reopen');
        expect(reply.ok).toBe(true);
        view = await invoke('syncStatus', [source, endpoint]);
        // Said plainly, and not as an error; no comparison is guessed without the missing version.
        expect(view.recompareWaiting).toBe(branch.version);
        expect(view.error).toBe('');
        expect(view.ready).toBe(false);
        // An automatic sync that cannot reach the service leaves it waiting.
        expect((await invoke('autoSync', [source, endpoint, '', false, false])).ok).toBe(false);
        expect((await invoke('syncStatus', [source, endpoint])).recompareWaiting).toBe(branch.version);
      } finally {
        globalThis.fetch = original;
      }
      // Back online, the next automatic sync builds the comparison by itself.
      expect((await invoke('autoSync', [source, endpoint, '', false, false])).ok).toBe(true);
      view = await invoke('syncStatus', [source, endpoint]);
      expect(view.recompareWaiting).toBe('');
      expect(view.version).toBe(branch.version);
      expect(view.ready).toBe(true);
      expect(view.hasBase).toBe(true);
      expect((await action('adopt-merge', branch.version, view.fingerprint)).ok).toBe(true);
      expect(currentProject(await storedDocument(m.storage)).segments.map((c: any) => c.gain)).toEqual([
        0.4, 0.6, 1, 1,
      ]);
    }),
  20000,
);
test(
  'a Recompare the service refuses says why, once, instead of waiting for a connection',
  async () =>
    fixture(async ({source, invoke, endpoint, m}: any) => {
      const {markRecompareWaiting} = await import('../studio/sync-workbench'),
        {serviceBase} = await import('../studio/service-url'),
        action = (kind: string, version = '', fingerprint = '') =>
          invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]);
      await action('refresh');
      const unknown = 'e'.repeat(64);
      // Online, a version the service does not have is an error, not a wait.
      const reply = await action('compare', unknown);
      expect(reply.ok).toBe(false);
      expect(reply.error).not.toBe('');
      expect((await invoke('syncStatus', [source, endpoint])).recompareWaiting).toBe('');
      // A wait left from offline that the service then refuses: the next online sync gives the reason and stops.
      await markRecompareWaiting(m.storage, serviceBase(endpoint), source, unknown);
      expect((await invoke('syncStatus', [source, endpoint])).recompareWaiting).toBe(unknown);
      expect((await invoke('autoSync', [source, endpoint, '', false, false])).ok).toBe(true);
      const view = await invoke('syncStatus', [source, endpoint]);
      expect(view.recompareWaiting).toBe('');
      expect(view.error).toStartWith('Recompare couldn’t finish: ');
      const requests: string[] = [],
        original = globalThis.fetch;
      globalThis.fetch = ((input: any, init?: any) => {
        requests.push(String(input?.url ?? input));
        return original(input, init);
      }) as typeof fetch;
      try {
        await invoke('autoSync', [source, endpoint, '', false, false]);
      } finally {
        globalThis.fetch = original;
      }
      expect(requests.some(r => r.includes('/v1/sync/versions/' + unknown))).toBe(false);
    }),
  20000,
);

test(
  'a background Recompare that a newer compare overtakes writes nothing over it',
  async () =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint, m}: any) => {
      const {markRecompareWaiting} = await import('../studio/sync-workbench'),
        {serviceBase} = await import('../studio/service-url'),
        action = (kind: string, version = '', fingerprint = '') =>
          invoke('syncAction', [source, endpoint, '', kind, version, fingerprint]);
      await action('refresh');
      await invoke('setGain', [source, '1', 0.4]);
      await action('share');
      const publish = (key: string, clip: string) =>
          app.sync.publish(
            {
              episode: ep.id,
              device: crypto.randomUUID(),
              requestKey: key,
              base: seed.version,
              snapshot: snapshot(commit(doc, editGain(p, clip, 0.6), 'Agent ' + key)),
            },
            false,
          ),
        older = publish('older', '2'),
        newer = publish('newer', '3');
      // Recompare of `older` waited offline; once online it starts, and while it fetches, the person compares `newer`.
      await markRecompareWaiting(m.storage, serviceBase(endpoint), source, older.version);
      const original = globalThis.fetch;
      let overtaken = false;
      globalThis.fetch = (async (input: any, init?: any) => {
        const url = String(input?.url ?? input);
        if (!overtaken && url.includes('/v1/sync/versions/' + older.version)) {
          overtaken = true;
          globalThis.fetch = original;
          expect((await action('compare', newer.version)).ok).toBe(true);
        }
        return original(input, init);
      }) as typeof fetch;
      try {
        expect((await invoke('autoSync', [source, endpoint, '', false, false])).ok).toBe(true);
      } finally {
        globalThis.fetch = original;
      }
      expect(overtaken).toBe(true);
      const view = await invoke('syncStatus', [source, endpoint]);
      expect(view.version).toBe(newer.version);
      expect(view.recompareWaiting).toBe('');
      expect(view.error).toBe('');
    }),
  20000,
);
test(
  'oversized local preparation is refused before upload while a near-limit lost publication remains recoverable',
  async () =>
    fixture(async ({app, ep, source, doc, snapshot, invoke, endpoint, m}: any) => {
      const {SYNC_ARCHIVE_BYTES, SYNC_RESPONSE_BYTES} = await import('../studio/sync-limits');
      expect((await invoke('syncAction', [source, endpoint, '', 'refresh', '', ''])).ok).toBe(true);
      function sized(target: number) {
        const review = emptyReview(),
          base = Buffer.byteLength(JSON.stringify(snapshot(doc, review))),
          initial = Math.max(0, Math.floor((target - base) / 4032));
        for (let i = 0; i < initial; i++)
          review.directions['padding_' + i] = String(i).padStart(8, '0') + 'x'.repeat(3992);
        let count = initial,
          bytes = Buffer.byteLength(JSON.stringify(snapshot(doc, review)));
        while (target - bytes > 3900) {
          review.directions['padding_' + count++] = 'x'.repeat(3800);
          bytes = Buffer.byteLength(JSON.stringify(snapshot(doc, review)));
        }
        review.directions.final = '';
        bytes = Buffer.byteLength(JSON.stringify(snapshot(doc, review)));
        review.directions.final = 'x'.repeat(Math.max(0, target - bytes));
        return review;
      }
      const tooBig = sized(SYNC_ARCHIVE_BYTES + 1);
      expect(Buffer.byteLength(JSON.stringify(snapshot(doc, tooBig)))).toBe(SYNC_ARCHIVE_BYTES + 1);
      m.put('app:/data/review.json', {projects: {[source]: tooBig}});
      const before = app.sync.versions.head(ep.id);
      const refused = await invoke('syncAction', [source, endpoint, '', 'share', '', '']);
      expect(refused.ok).toBe(false);
      expect(refused.error).toContain('4 MiB');
      expect(app.sync.versions.head(ep.id)).toBe(before);
      expect(() =>
        app.sync.publish(
          {
            episode: ep.id,
            device: crypto.randomUUID(),
            requestKey: 'oversized',
            base: before,
            snapshot: snapshot(doc, tooBig),
          },
          true,
        ),
      ).toThrow('4 MiB');
      const small = sized(SYNC_ARCHIVE_BYTES - 65536);
      m.put('app:/data/review.json', {projects: {[source]: small}});
      const original = globalThis.fetch;
      let lost = false;
      try {
        globalThis.fetch = (async (input: any, init: any) => {
          const response = await original(input, init);
          if (String(input).endsWith('/publish') && response.ok && !lost) {
            lost = true;
            return Response.json({error: 'Lost reply'}, {status: 503});
          }
          return response;
        }) as any;
        expect((await invoke('syncAction', [source, endpoint, '', 'share', '', ''])).ok).toBe(false);
      } finally {
        globalThis.fetch = original;
      }
      expect(lost).toBe(true);
      expect((await invoke('syncStatus', [source, endpoint])).pending).toBe(true);
      expect((await invoke('syncAction', [source, endpoint, '', 'check', '', ''])).ok).toBe(true);
      expect((await invoke('syncStatus', [source, endpoint])).pending).toBe(false);
      const stored = app.sync.versions.get(app.sync.versions.head(ep.id));
      expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThan(SYNC_RESPONSE_BYTES);
      expect(stored.snapshot.review.directions.final).toBe(small.directions.final);
    }),
  30000,
);

test(
  'review conflict status describes the heard note without exposing its source references',
  async () =>
    fixture(async ({app, ep, source, p, doc, snapshot, seed, invoke, endpoint, m}: any) => {
      const entityId = crypto.randomUUID(),
        note = {...capture(p, 5.5, 5.5, 6.5, 'fix', false, false, ''), entityId, id: '1', comment: 'Original'},
        base = {...emptyReview(), markers: [note]},
        published = app.sync.publish(
          {
            episode: ep.id,
            device: crypto.randomUUID(),
            requestKey: 'noted',
            base: seed.version,
            snapshot: snapshot(doc, base),
          },
          true,
        );
      m.put('app:/data/review.json', {projects: {[source]: base}});
      await invoke('syncAction', [source, endpoint, '', 'refresh', '', '']);
      m.put('app:/data/review.json', {
        projects: {[source]: {...base, markers: [{...note, comment: 'Soften my ending'}]}},
      });
      const remote = app.sync.publish(
        {
          episode: ep.id,
          device: crypto.randomUUID(),
          requestKey: 'changed-note',
          base: published.version,
          snapshot: snapshot(doc, {...base, markers: [{...note, comment: 'Cloud ending'}]}),
        },
        false,
      );
      expect((await invoke('syncAction', [source, endpoint, '', 'compare', remote.version, ''])).ok).toBe(true);
      const view = await invoke('syncStatus', [source, endpoint]),
        conflict = view.conflicts.find((c: any) => c.id.startsWith('review:note:'));
      expect(conflict.local).toContain('Soften my ending');
      expect(conflict.remote).toContain('Cloud ending');
      expect(conflict.local).not.toContain('sourceStart');
      expect(conflict.local).not.toContain('assetId');
    }),
  20000,
);
