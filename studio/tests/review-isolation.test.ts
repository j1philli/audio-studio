import {test, expect} from 'bun:test';
import {answer} from '../app';
import {makeProject} from '../model';
import type {Storage, Store} from '../app.contract.d.ts';
import {wroteBehind} from '../../service/testing/external-write';
import {storedPacked} from '../../service/testing/stored-reviews';

test('review notes, delivery drafts and mutes stay with their source recording', async () => {
  const files = new Map<string, Uint8Array>();
  const storage = {
    fs: {
      flock: async () => ({unlock: async () => {}}),
      readFile: async (path: string) => {
        const bytes = files.get(path);
        if (!bytes) throw Object.assign(new Error('Missing file'), {code: 'ENOENT'});
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      atomicWriteFile: async (path: string, bytes: Uint8Array) => {
        files.set(path, bytes.slice());
      },
    },
  } as unknown as Storage;
  const secrets = {get: () => null, set: () => {}, forget: () => {}} as unknown as Store;
  await answer('setDirection', ['assets/trial.wav', '1', '[whispering]'], secrets, storage);
  await answer('captureNote', ['assets/trial.wav', 0, 2, 2, 3, 'fix', false, true, '', ''], secrets, storage);
  await answer('setMuted', [(await answer('project', [], secrets, storage)).src, 'Maya', true], secrets, storage);
  const initial = await answer('workspace', [true], secrets, storage);
  expect(initial.clips[0].direction).toBe('[whispering]');
  expect(initial.markers).toHaveLength(1);
  const original = new TextEncoder().encode(JSON.stringify(await storedPacked(storage)));
  const other = {...makeProject(), src: 'app:/data/other-take.wav'};
  files.set('app:/data/project.json', new TextEncoder().encode(JSON.stringify(other)));
  wroteBehind(storage, 'app:/data/project.json');
  const switched = await answer('workspace', [true], secrets, storage);
  expect(switched.clips[0].direction).toBe('');
  expect(switched.markers).toHaveLength(0);
  expect(switched.muted).toHaveLength(0);
  await answer(
    'setDirection',
    [(await answer('project', [], secrets, storage)).src, '1', 'A calm delivery'],
    secrets,
    storage,
  );
  files.set('app:/data/project.json', original);
  wroteBehind(storage, 'app:/data/project.json');
  const reopened = await answer('workspace', [true], secrets, storage);
  expect(reopened.clips[0].direction).toBe('[whispering]');
  expect(reopened.markers).toHaveLength(1);
  expect(reopened.muted).toEqual(['Maya']);
});
