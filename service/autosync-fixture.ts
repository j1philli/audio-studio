/**
 * Two (or more) in-memory app clients and one real local service, for the automatic sync tests
 * (episode-autosync.test.ts, agent-edits-app.test.ts). Each client is the app's data module (`answer`)
 * over a memory file system and a stand-in native module whose every recording is `audio`.
 */
import {expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {makeProject, openDocument, currentProject} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {answer} from '../studio/app';
import type {Storage} from '../studio/app.contract.d.ts';
import {storedReviews, storedDocument} from './testing/stored-reviews';

const TOKEN = 'autosync-owner';
export function device(audio: {hash: string; bytes: number; duration: number; chunks: string[]}) {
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
    ops: string[] = [],
    native = {
      available: true,
      later: async (request: {op: string; command?: string}) => {
        ops.push(request.op + (request.command ? ':' + request.command : ''));
        return {ok: true, error: '', ...audio};
      },
    } as any;
  const call = async (name: string, args: unknown[]) => answer(name as any, args as any, store, storage, native) as any;
  const json = (p: string) => JSON.parse(new TextDecoder().decode(files.get(p)));
  return {
    call,
    files,
    ops,
    project: async () => currentProject(await storedDocument(storage)),
    document: async () => storedDocument(storage),
    review: async (source: string) => (await storedReviews(storage)).projects[source],
  };
}

export async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'episode-autosync-')),
    app = createService({dir, token: TOKEN, providerKeys: {}});
  const show = app.production.saveShow({
      name: 'Autosync',
      cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}],
    }),
    ep = app.production.prepare({requestKey: 'autosync', showId: show.id, title: 'Review', script: 'Maya: Hello.'}),
    source = 'episode:' + ep.id,
    p = {...makeProject(), src: source},
    file = join(dir, 'input.wav');
  await Bun.write(file, Bun.file('studio/assets/trial.wav'));
  const audio = await app.sync.audio.registerFile(file, p.assets[0].duration);
  app.sync.publish(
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
  );
  return {
    app,
    ep,
    source,
    audio,
    versions: () => app.sync.versions.list(ep.id).items.length,
    head: () => app.sync.versions.head(ep.id),
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      await rm(dir, {recursive: true, force: true});
    },
  };
}

export async function open(f: Awaited<ReturnType<typeof fixture>>, endpoint: string) {
  const d = device(f.audio);
  expect((await d.call('openProduction', [endpoint, '', f.ep.id, '', 0, 1])).ok).toBe(true);
  expect((await d.project()).src).toBe(f.source);
  return d;
}
