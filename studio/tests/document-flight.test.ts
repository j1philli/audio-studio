import {test, expect} from 'bun:test';
import {ExactReadFlight} from '../document-flight';
import {answer} from '../app';
import {makeProject, openDocument} from '../model';
import {packDocument} from '../document-codec';
import type {Storage, Store} from '../app.contract.d.ts';
import {database} from '../db';
function memory() {
  const p = makeProject();
  p.src = 'local:flight';
  p.assets[0].src = 'app:/data/known.wav';
  const files = new Map<string, Uint8Array>([
    ['app:/data/project.json', new TextEncoder().encode(JSON.stringify(packDocument(openDocument(p))))],
    ['app:/data/known.wav', new Uint8Array([1])],
  ]);
  const storage = {
    fs: {
      flock: async () => ({unlock: async () => {}}),
      readFile: async (path: string) => {
        const value = files.get(path);
        if (!value) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return value.slice();
      },
      stat: async (path: string) => {
        if (!files.has(path)) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return {size: files.get(path)!.length};
      },
      atomicWriteFile: async (path: string, body: Uint8Array) => {
        files.set(path, body.slice());
      },
    },
  } as unknown as Storage;
  return {p, storage, store: {get: () => null, set: () => {}, forget: () => {}} as unknown as Store};
}
test('overlapping file reads share work, completed reads still inspect fresh file contents', async () => {
  const gate = new ExactReadFlight<string>(),
    owner = {};
  let file = 'old',
    reads = 0;
  const read = () =>
    gate.read(owner, async () => {
      reads++;
      await Promise.resolve();
      return file;
    });
  expect(await Promise.all([read(), read(), read()])).toEqual(['old', 'old', 'old']);
  expect(reads).toBe(1);
  file = 'new';
  expect(await read()).toBe('new');
  expect(reads).toBe(2);
});
test('an atomic write invalidates an older read and its cleanup cannot erase the replacement', async () => {
  const gate = new ExactReadFlight<string>(),
    owner = {};
  let release!: () => void;
  const held = new Promise<void>(r => {
    release = r;
  });
  const old = gate.read(owner, async current => {
    await held;
    return current() ? 'old' : 'invalidated';
  });
  gate.invalidate(owner);
  let finish!: () => void;
  const wait = new Promise<void>(r => {
    finish = r;
  });
  const fresh = gate.read(owner, async () => {
    await wait;
    return 'new';
  });
  release();
  expect(await old).toBe('invalidated');
  expect(
    gate.read(owner, async () => {
      throw new Error('duplicate read');
    }),
  ).toBe(fresh);
  finish();
  expect(await fresh).toBe('new');
});
test('the episode document is read from disk once: overlapping first reads share it and later reads use memory', async () => {
  const m = memory(),
    read = m.storage.fs.readFile;
  let reads = 0,
    release!: () => void;
  const held = new Promise<void>(r => {
    release = r;
  });
  m.storage.fs.readFile = async path => {
    if (path === 'app:/data/project.json') {
      reads++;
      await held;
    }
    return read(path);
  };
  const project = Promise.resolve(answer('project', [], m.store, m.storage)),
    workspace = Promise.resolve(answer('workspace', [true], m.store, m.storage));
  await Promise.resolve();
  release();
  expect((await project).src).toBe(m.p.src);
  expect((await workspace).clips.length).toBe(4);
  expect(reads).toBe(1);
  await answer('project', [], m.store, m.storage);
  await answer('workspace', [false], m.store, m.storage);
  expect(reads).toBe(1);
});
test('a read during an edit answers the saved document, and every read after it answers the edit', async () => {
  const m = memory();
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(0);
  let landed!: () => void;
  const writing = new Promise<void>(r => {
    landed = r;
  });
  const db = await database(m.storage),
    transaction = db.transaction.bind(db);
  db.transaction = async (commands, options) => {
    await writing;
    return transaction(commands, options);
  };
  const edit = Promise.resolve(answer('setGain', [m.p.src, '1', 0.5], m.store, m.storage));
  await new Promise(r => setTimeout(r, 0));
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(0);
  landed();
  expect((await edit).ok).toBe(true);
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(1);
  expect((await answer('workspace', [false], m.store, m.storage)).clips[0].gain).toBe(0.5);
});
test('a write that lands and then reports an error makes the next read load what landed', async () => {
  const m = memory();
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(0);
  const db = await database(m.storage),
    transaction = db.transaction.bind(db);
  db.transaction = async (commands, options) => {
    await transaction(commands, options);
    throw new Error('Write acknowledgement lost');
  };
  expect((await answer('setGain', [m.p.src, '1', 0.25], m.store, m.storage)).ok).toBe(false);
  db.transaction = transaction;
  expect((await answer('project', [], m.store, m.storage)).revision).toBe(1);
  expect((await answer('workspace', [false], m.store, m.storage)).clips[0].gain).toBe(0.25);
});
