import {test, expect} from 'bun:test';
import {ExactTextCache} from '../document-cache';
test('simultaneous hydration shares a decode without confusing equal-size replacements', async () => {
  const cache = new ExactTextCache<{gain: number}>(),
    owner = {};
  let decodeCount = 0,
    release!: () => void;
  const held = new Promise<void>(resolve => (release = resolve)),
    first = cache.load(owner, '{"gain":0.5}', async () => {
      decodeCount++;
      await held;
      return {gain: 0.5};
    }),
    second = cache.load(owner, '{"gain":0.5}', async () => {
      throw new Error('Duplicate decode');
    });
  await Promise.resolve();
  expect(decodeCount).toBe(1);
  release();
  expect((await first).gain).toBe(0.5);
  expect(await second).toEqual({gain: 0.5});
  expect(await cache.load(owner, '{"gain":0.6}', async () => ({gain: 0.6}))).toEqual({gain: 0.6});
});
test('a completed older decode cannot overwrite the exact state installed after a write', async () => {
  const cache = new ExactTextCache<number>(),
    owner = {};
  let release!: () => void;
  const held = new Promise<void>(resolve => (release = resolve)),
    older = cache.load(owner, 'old', async () => {
      await held;
      return 1;
    });
  cache.install(owner, 'new', 2);
  release();
  expect(await older).toBe(1);
  expect(
    await cache.load(owner, 'new', async () => {
      throw new Error('Lost installed new revision');
    }),
  ).toBe(2);
  cache.forget(owner, 'old');
  expect(
    await cache.load(owner, 'new', async () => {
      throw new Error('An old invalidation erased a new write');
    }),
  ).toBe(2);
});
