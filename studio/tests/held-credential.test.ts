// A long open reads the service credential before its first await; its later requests use that copy,
// as the store cannot be read once the runtime has let the answer go ("no store here").
import {expect, test} from 'bun:test';
import {holdServiceCredential} from '../app-service';
import type {Store} from '../app.contract.d.ts';

function store(initial: Record<string, string>) {
  const kept = new Map(Object.entries(initial));
  let reachable = true;
  const guard = <T>(op: string, run: () => T) => {
    if (!reachable) throw new Error(`store.${op}: no store here`);
    return run();
  };
  const value = {
    get: (name: string) => guard('get', () => kept.get(name) ?? null),
    set: (name: string, v: string) => guard('set', () => void kept.set(name, v)),
    has: (name: string) => guard('has', () => kept.has(name)),
  } as unknown as Store;
  return {value, kept, letGo: () => (reachable = false)};
}

test('the service credential is read once at the start and still answers when the store cannot be read', () => {
  const s = store({'trial.service': 'paired-secret'});
  const held = holdServiceCredential(s.value, '');
  s.letGo();
  expect(held.get('trial.service')).toBe('paired-secret');
  expect(held.has('trial.service')).toBe(true);
  // Re-keeping the same credential (as `api` does with a token) needs no store.
  expect(() => held.set('trial.service', 'paired-secret')).not.toThrow();
  // Anything else still goes to the store, and says so when it cannot.
  expect(() => held.get('other')).toThrow('no store here');
});

test('a token sent with the request is kept at once and used for the rest of the answer', () => {
  const s = store({});
  const held = holdServiceCredential(s.value, ' new-token ');
  expect(s.kept.get('trial.service')).toBe('new-token');
  s.letGo();
  expect(held.get('trial.service')).toBe('new-token');
});

test('a credential that cannot be read is said only when a request needs it', () => {
  const locked = {
    get: () => {
      throw new Error('InvalidAccessError: locked');
    },
    set: () => {},
    forget: () => {},
    has: () => true,
  } as unknown as Store;
  const held = holdServiceCredential(locked, '');
  expect(() => held.get('trial.service')).toThrow('locked');
});

test('forgetting or replacing the credential mid-answer is kept in the held copy', () => {
  const s = store({'trial.service': 'old'});
  const held = holdServiceCredential(s.value, '');
  held.set('trial.service', 'new');
  expect([s.kept.get('trial.service'), held.get('trial.service')]).toEqual(['new', 'new']);
  (s.value as unknown as {forget: (n: string) => void}).forget = (n: string) => void s.kept.delete(n);
  held.forget('trial.service');
  expect(held.get('trial.service')).toBeNull();
});
