import {answer} from '../../studio/app';
import {makeProject, openDocument} from '../../studio/model';
import type {Storage, Store} from '../../studio/app.contract.d.ts';
export function client(source = 'episode:00000000-0000-0000-0000-000000000001') {
  const files = new Map<string, Uint8Array>(),
    locks = new Map<string, Promise<void>>();
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return b;
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => {
        files.set(p, b.slice());
      },
      flock: async (p: string) => {
        const prior = locks.get(p) || Promise.resolve();
        let unlock!: () => void;
        const next = new Promise<void>(r => (unlock = r));
        locks.set(
          p,
          prior.then(() => next),
        );
        await prior;
        return {unlock: async () => unlock()};
      },
    },
  } as unknown as Storage;
  const store = {get: () => null, set: () => {}, forget: () => {}} as unknown as Store;
  files.set(
    'app:/data/project.json',
    new TextEncoder().encode(JSON.stringify(openDocument({...makeProject(), src: source}))),
  );
  const call = <S extends Parameters<typeof answer>[0]>(name: S, args: Parameters<typeof answer<S>>[1]) =>
    answer(name, args, store, storage);
  return {source, storage, store, call, files};
}
