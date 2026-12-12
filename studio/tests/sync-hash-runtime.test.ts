import {test, expect} from 'bun:test';
import {makeProject} from '../model';
import {sha256Hex, sha256HexJSON} from '../hash';
import {bytesHashAsync, syncHashAsync, textHashAsync} from '../sync-hash';
import {historyContent, historyContentAsync} from '../sync-origins';

test('identities are the same bytes by the runtime digest, by script, and in one step', async () => {
  const value = {b: [1, 'é', {z: null, a: '😀'.repeat(5000)}], a: 'x'.repeat(20000)},
    bytes = new TextEncoder().encode(JSON.stringify(value)),
    project = makeProject(),
    expected = {
      value: sha256HexJSON(value),
      text: sha256Hex('héllo'),
      bytes: sha256Hex(JSON.stringify(value)),
      project: historyContent(project),
    },
    all = async () => ({
      value: await syncHashAsync(value),
      text: await textHashAsync('héllo'),
      bytes: await bytesHashAsync(bytes),
      project: await historyContentAsync({...project}),
    });
  expect(typeof crypto.subtle.digest).toBe('function');
  expect(await all()).toEqual(expected);
  // A runtime without `crypto.subtle` hashes in script.
  const subtle =
    Object.getOwnPropertyDescriptor(crypto, 'subtle') ??
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(crypto), 'subtle')!;
  Object.defineProperty(crypto, 'subtle', {value: undefined, configurable: true});
  try {
    expect(crypto.subtle).toBeUndefined();
    expect(await all()).toEqual(expected);
  } finally {
    delete (crypto as {subtle?: unknown}).subtle;
    if (crypto.subtle === undefined) Object.defineProperty(crypto, 'subtle', subtle);
  }
  expect(typeof crypto.subtle.digest).toBe('function');
});
