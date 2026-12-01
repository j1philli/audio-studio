import {savedProject} from './test-project';
import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {makeProject, openDocument, commit, editGain, currentProject} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {answer} from '../studio/app';
import {emptyReview, capture} from '../studio/review';
import {heardDocument} from '../studio/sync-history';
import {referencePlan} from '../studio/audition';
import type {Storage} from '../studio/app.contract.d.ts';
import {storedReviews, storedDocument, storedState} from './testing/stored-reviews';
function memory() {
  const files = new Map<string, Uint8Array>();
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => {
        files.set(p, b.slice());
      },
      flock: async () => ({unlock: async () => {}}),
      rm: async (p: string) => files.delete(p),
      stat: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return {size: b.length};
      },
    },
  } as unknown as Storage;
  return {files, storage, json: (p: string) => JSON.parse(new TextDecoder().decode(files.get(p)))};
}
test('native sources share, compare a competing agent branch, merge, keep heard notes and recover a lost publication without a provider call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-native-source-')),
    app = createService({dir, token: 'source-sync-only', providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin,
    m = memory(),
    store = {get: async () => 'source-sync-only', set: async () => {}} as any;
  try {
    const show = app.production.saveShow({
        name: 'Source sync',
        cast: [{name: 'Maya', voiceId: 'synthetic', personality: 'Warm'}],
      }),
      ep = app.production.prepare({
        requestKey: 'provided',
        showId: show.id,
        title: 'Sync test',
        script: 'Maya: Hello.',
      }),
      source = 'episode:' + ep.id,
      p = {...makeProject(), src: source},
      base = openDocument(p),
      audio = await (async () => {
        const file = join(dir, 'input.wav');
        await Bun.write(file, Bun.file('studio/assets/trial.wav'));
        return app.sync.audio.registerFile(file, p.assets[0].duration);
      })(),
      snapshot = (doc = base, review = emptyReview()) => ({
        format: 1,
        document: packDocument(doc),
        review,
        media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
      }),
      seed = app.sync.publish(
        {episode: ep.id, device: crypto.randomUUID(), requestKey: 'seed', base: null, snapshot: snapshot()},
        true,
      );
    m.files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(packDocument(base))));
    const invoke = async (name: string, args: any[]) =>
      answer(name as any, args as any, store, m.storage, {
        available: true,
        later: async () => ({
          ok: true,
          error: '',
          hash: audio.hash,
          bytes: audio.bytes,
          duration: audio.duration,
          chunks: audio.chunks,
        }),
      } as any) as any;
    expect((await invoke('syncAction', [source, endpoint, '', 'refresh', '', ''])).ok).toBe(true);
    expect((await invoke('setGain', [source, '1', 0.4])).ok).toBe(true);
    expect((await invoke('syncAction', [source, endpoint, '', 'share', '', ''])).ok).toBe(true);
    const localHead = app.sync.versions.head(ep.id)!;
    expect(localHead).not.toBe(seed.version);
    const remote = commit(base, editGain(p, '2', 0.6), 'Agent cloud edit'),
      note = {
        ...capture(currentProject(remote), 6, 6, 6, 'fix', true, false, ''),
        id: '1',
        entityId: crypto.randomUUID(),
        comment: 'Cloud heard Eli.',
      },
      branch = app.sync.publish(
        {
          episode: ep.id,
          device: crypto.randomUUID(),
          requestKey: 'agent',
          base: seed.version,
          snapshot: snapshot(remote, {...emptyReview(), markers: [note]}),
        },
        false,
      );
    expect((await invoke('syncAction', [source, endpoint, '', 'compare', branch.version, ''])).ok).toBe(true);
    const view = await invoke('syncStatus', [source, endpoint]);
    expect(view.ready).toBe(true);
    expect(view.changes.length).toBe(2);
    const adoption = await invoke('syncAction', [
      source,
      endpoint,
      '',
      'adopt-merge',
      branch.version,
      view.fingerprint,
    ]);
    expect(adoption).toEqual({source, ok: true, error: ''});
    const saved = await storedDocument(m.storage);
    expect(currentProject(saved).segments[0].gain).toBe(0.4);
    expect(currentProject(saved).segments[1].gain).toBe(0.6);
    const review = (await storedReviews(m.storage)).projects[source];
    expect(review.markers[0]).toEqual(note);
    expect(referencePlan(heardDocument(saved, review, note), note).plan.clips.find(c => c.id === '2')?.gain).toBe(0.6);
    expect((await invoke('syncAction', [source, endpoint, '', 'share', '', ''])).ok).toBe(true);
    expect(app.sync.versions.list(ep.id).items.length).toBe(4);
    const latest = app.sync.versions.head(ep.id)!;
    const heardNote = app.sync.reviewNote(latest, note.entityId) as any;
    expect(heardNote.heard.plan.clips.find((c: any) => c.id === '2').gain).toBe(0.6);
    expect(heardNote.note).toEqual(note);
    expect(currentProject(unpackDocument(app.sync.versions.get(latest).snapshot.document)).segments[1].gain).toBe(0.6);
    const backups = (await invoke('syncStatus', [source, endpoint])).backups;
    expect(backups.length).toBe(1);
    expect((await invoke('syncAction', [source, endpoint, '', 'restore-local', backups[0].id, ''])).ok).toBe(true);
    expect((await invoke('workspace', [false])).clips[1].gain).toBe(1);
    expect((await storedReviews(m.storage)).projects[source].markers).toHaveLength(0);
    const fresh = memory(),
      open = await answer('openProduction', [endpoint, '', ep.id, '', 0, 1], store, fresh.storage, {
        available: true,
        later: async () => ({
          ok: true,
          hash: audio.hash,
          bytes: audio.bytes,
          duration: audio.duration,
          chunks: audio.chunks,
        }),
      } as any);
    expect(open.ok).toBe(true);
    const opened = await savedProject(store, fresh.storage);
    expect(opened.src).toBe(source);
    expect(opened.segments[1].gain).toBe(0.6);
    expect(app.store.used()).toBe(0);
    expect(app.providerJournal.used('openai')).toBe(0);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 20000);
test('a local episode becomes a separate cloud copy with notes/history retained and its shared draft can be reopened offline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-local-fork-')),
    app = createService({dir, token: 'fork-owner', providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin,
    m = memory(),
    store = {get: async () => 'fork-owner', set: async () => {}} as any;
  try {
    const original = await savedProject(store, m.storage);
    await answer('setGain', [original.src, '1', 0.4], store, m.storage);
    const p = await savedProject(store, m.storage);
    await answer('captureNote', [p.src, p.revision, 1, 1, 1, 'fix', true, false, '', ''], store, m.storage);
    const fork = await answer('enableEpisodeSync', [original.src, endpoint, '', '', 0, 2], store, m.storage);
    expect(fork.ok).toBe(true);
    const copy = await savedProject(store, m.storage);
    expect(copy.src).toStartWith('episode:');
    expect(copy.revision).toBe(p.revision);
    expect(copy.segments[0].gain).toBe(0.4);
    const library = await storedState(m.storage, 'app:/data/production.json');
    expect(library.sessions.some((s: any) => s.src === original.src)).toBe(true);
    expect((await storedReviews(m.storage)).projects[copy.src].markers.length).toBe(1);
    const inputFile = join(dir, 'source.wav');
    await Bun.write(inputFile, Bun.file('studio/assets/trial.wav'));
    const audio = await app.sync.audio.registerFile(inputFile, copy.assets[0].duration),
      native = {
        available: true,
        later: async () => ({
          ok: true,
          hash: audio.hash,
          bytes: audio.bytes,
          duration: audio.duration,
          chunks: audio.chunks,
        }),
      } as any;
    expect((await answer('syncAction', [copy.src, endpoint, '', 'share', '', ''], store, m.storage, native)).ok).toBe(
      true,
    );
    const ep = app.production.episode(copy.src.slice(8));
    expect(ep.lines.every(l => !l.jobId)).toBe(true);
    expect((await answer('cloudDraft', ['1', '1', ep.id, endpoint, '', 'fork-client'], store, m.storage)).ok).toBe(
      true,
    );
    server.stop(true);
    const production = await answer('production', [], store, m.storage);
    expect(production.script).toContain('Welcome to Signal');
    expect(production.showId).not.toBe('1');
    expect(production.cast.find(c => c.name === 'Maya')?.personality).toContain('Warm');
    expect((await storedState(m.storage, 'app:/data/production.json')).shows[0].cast[0].personality).toContain('Warm');
    expect(app.store.used()).toBe(0);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 20000);
test('a first-launch read-only workspace and sync panel work before a project file exists', async () => {
  const m = memory(),
    store = {get: async () => null, set: async () => {}} as any;
  const workspace = await answer('workspace', [false], store, m.storage);
  expect(workspace.source).toBe('assets/trial.wav');
  expect(workspace.clips).toHaveLength(4);
  const sync = await answer('syncStatus', ['assets/trial.wav', 'https://audio.example.test'], store, m.storage);
  expect(sync.enabled).toBe(false);
  expect(sync.items).toEqual([]);
});
test('a cloud-qualified episode link resolves each device’s local show owner without accepting a foreign show', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-cold-link-')),
    app = createService({dir, token: 'link-owner'}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    m = memory(),
    store = {get: async () => 'link-owner', set: async () => {}} as any;
  try {
    const show = app.production.saveShow({name: 'Linked show', cast: [{name: 'Maya', voiceId: '', personality: ''}]}),
      ep = app.production.prepare({requestKey: 'link', showId: show.id, title: 'Linked audio', script: 'Maya: Hello.'}),
      p = {...makeProject(), src: 'episode:' + ep.id},
      file = join(dir, 'input.wav');
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await app.sync.audio.registerFile(file, p.assets[0].duration),
      version = app.sync.publish(
        {
          episode: ep.id,
          device: crypto.randomUUID(),
          requestKey: 'seed',
          base: null,
          snapshot: {
            format: 1,
            document: packDocument(openDocument(p)),
            review: emptyReview(),
            media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
          },
        },
        true,
      ),
      location = `/shows/${show.id}/episodes/${encodeURIComponent(p.src)}/sync/${version.version}`,
      native = {
        available: true,
        later: async () => ({
          ok: true,
          hash: audio.hash,
          bytes: audio.bytes,
          duration: audio.duration,
          chunks: audio.chunks,
        }),
      } as any;
    const wrong = await answer(
      'activateRoute',
      [crypto.randomUUID(), p.src, location, server.url.origin, '', 0, 3],
      store,
      m.storage,
      native,
    );
    expect(wrong.ok).toBe(false);
    expect((await savedProject(store, m.storage)).src).toBe('assets/trial.wav');
    const opened = await answer(
      'activateRoute',
      [show.id, p.src, location, server.url.origin, '', 0, 4],
      store,
      m.storage,
      native,
    );
    expect(opened.ok).toBe(true);
    expect(opened.location).toContain('/shows/remote%3A' + show.id + '/');
    expect(opened.location).toEndWith('/sync/' + version.version);
    expect((await savedProject(store, m.storage)).src).toBe(p.src);
    expect(app.store.used()).toBe(0);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
