/**
 * Deleting an episode takes it off this device as well (2026-11-25: on the iPhone, a deleted episode with a
 * copy on the phone stayed listed as "On this device", and deleting it again silently replayed the delete).
 */
import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {answer} from '../studio/app';
import {isDemoSource} from '../studio/demo';
import type {Storage} from '../studio/app.contract.d.ts';

const TOKEN = 'episode-delete-owner';

function device(audio: {hash: string; bytes: number; duration: number; chunks: string[]}) {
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
  const store = {get: async () => TOKEN, set: async () => {}} as any,
    native = {available: true, later: async () => ({ok: true, error: '', ...audio})} as any;
  const call = async (name: string, args: unknown[]) => answer(name as any, args as any, store, storage, native) as any;
  return {call, files};
}

test('deleting an episode removes its copy here, open or kept', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'episode-delete-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({
        name: 'Delete',
        cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}],
      }),
      file = join(dir, 'input.wav');
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await app.sync.audio.registerFile(file, makeProject().assets[0].duration);
    const episode = (key: string) => {
      const ep = app.production.prepare({requestKey: key, showId: show.id, title: key, script: 'Maya: Hello.'});
      app.sync.publish(
        {
          episode: ep.id,
          device: crypto.randomUUID(),
          requestKey: 'seed-' + key,
          base: null,
          snapshot: {
            format: 1,
            document: packDocument(openDocument({...makeProject(), src: 'episode:' + ep.id, episode: key})),
            review: emptyReview(),
            media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
          },
        },
        true,
      );
      return ep.id;
    };
    const kept = episode('Kept'),
      open = episode('Open'),
      phone = device(audio);
    // "Kept" is opened, then "Open": Kept's copy stays on the phone as a saved session.
    expect((await phone.call('openProduction', [endpoint, '', kept, '', 0, 1])).ok).toBe(true);
    expect((await phone.call('openProduction', [endpoint, '', open, '', 0, 1])).ok).toBe(true);
    const listed = async () => (await phone.call('navigation', [])).items.map((i: {source: string}) => i.source);
    expect(await listed()).toContain('episode:' + kept);

    // The kept copy goes from the list at once; its file goes with the archive-prune sweep (episode-prune.ts), which
    // first lists the recordings only it names.
    const before = new Set(phone.files.keys());
    expect(await phone.call('deleteCloudEpisode', [endpoint, TOKEN, kept, 'a'])).toMatchObject({ok: true});
    expect(await listed()).not.toContain('episode:' + kept);
    expect(await phone.call('sweepPruned', [endpoint, TOKEN])).toMatchObject({ok: true});
    expect([...before].filter(p => !phone.files.has(p)).length).toBeGreaterThan(0);

    // The open episode closes; the sample opens in its place.
    expect(await phone.call('deleteCloudEpisode', [endpoint, TOKEN, open, 'b'])).toMatchObject({ok: true});
    expect(await listed()).not.toContain('episode:' + open);
    const nav = await phone.call('navigation', []);
    expect(nav.items.some((i: {current: boolean; source: string}) => i.current && isDemoSource(i.source))).toBe(true);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 30000);
