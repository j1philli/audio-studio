import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync, existsSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {Store} from '../store';
import {TaskJournal} from './journal';
import {ProviderConfig} from './config';
function setup(env: ConstructorParameters<typeof ProviderConfig>[2] = {}) {
  const dir = mkdtempSync(tmpdir() + '/studio-provider-config-'),
    store = new Store(dir),
    journal = new TaskJournal(store.db),
    config = new ProviderConfig(store, journal, env);
  return {
    dir,
    store,
    journal,
    config,
    close() {
      store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
test('provider keys stay server-encrypted and status exposes no secret; new budgets default disabled', () => {
  const t = setup();
  try {
    const dollars = t.config.status().providers.filter(p => p.provider !== 'fish');
    expect(dollars.map(p => p.provider)).toEqual(['openai', 'xai']);
    expect(dollars.every(p => !p.configured && p.cap === 0)).toBe(true);
    expect(existsSync(t.dir + '/provider-credential-key')).toBe(false);
    const status = t.config.update({
      expectedRevision: 0,
      provider: 'openai',
      key: {action: 'replace', value: 'dummy-config-secret'},
      cap: 1000,
    });
    expect(status.revision).toBe(1);
    expect(t.config.credential('openai')).toBe('dummy-config-secret');
    expect(JSON.stringify(status)).not.toContain('dummy-config-secret');
    expect(JSON.stringify(t.store.get('provider.credential:openai'))).not.toContain('dummy-config-secret');
    expect(statSync(t.dir + '/provider-credential-key').mode & 0o777).toBe(0o600);
    const reopened = new ProviderConfig(t.store, t.journal);
    expect(reopened.credential('openai')).toBe('dummy-config-secret');
    expect(reopened.status().providers[0].cap).toBe(1000);
  } finally {
    t.close();
  }
});
test('stale settings and managed-key replacement cannot overwrite an owner configuration', () => {
  const t = setup({xai: 'dummy-managed-secret'});
  try {
    t.config.update({
      expectedRevision: 0,
      provider: 'openai',
      key: {action: 'replace', value: 'dummy-first-secret'},
      cap: 100,
    });
    expect(() => t.config.update({expectedRevision: 0, provider: 'openai', key: {action: 'remove'}, cap: 0})).toThrow(
      'changed on another device',
    );
    expect(t.config.credential('openai')).toBe('dummy-first-secret');
    expect(() =>
      t.config.update({
        expectedRevision: 1,
        provider: 'xai',
        key: {action: 'replace', value: 'dummy-replacement'},
        cap: 100,
      }),
    ).toThrow('managed on the server');
    expect(t.config.revision()).toBe(1);
    expect(JSON.stringify(t.config.status())).not.toContain('dummy-managed-secret');
    expect(t.journal.limit('xai')).toBe(0);
  } finally {
    t.close();
  }
});
test('damaged ciphertext fails closed without leaking or silently replacing the stored key', () => {
  const t = setup();
  try {
    t.config.update({
      expectedRevision: 0,
      provider: 'xai',
      key: {action: 'replace', value: 'dummy-ciphertext-secret'},
      cap: 100,
    });
    const envelope = t.store.get<any>('provider.credential:xai');
    t.store.set('provider.credential:xai', {...envelope, data: 'broken'});
    expect(() => t.config.credential('xai')).toThrow('could not be opened');
    const status = t.config.status();
    expect(status.providers[1].configured).toBe(false);
    expect(JSON.stringify(status)).not.toContain('dummy-ciphertext-secret');
    t.config.update({expectedRevision: 1, provider: 'xai', key: {action: 'remove'}, cap: 0});
    expect(t.config.credential('xai')).toBeUndefined();
  } finally {
    t.close();
  }
});
