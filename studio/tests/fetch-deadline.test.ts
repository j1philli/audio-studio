import {expect, test} from 'bun:test';
import {readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

// On a physical iPhone, Exact refuses a fetch whose deadline comes from AbortSignal.timeout
// ("fetch: a request timeout must be 1 to 3600000 ms"), while simulator and Mac drives under the
// agent's clock accept it. Every deadline therefore uses the host's own `exactTimeout`.
test('app fetches use exactTimeout, never AbortSignal.timeout', () => {
  const studio = join(import.meta.dir, '..');
  const offenders = readdirSync(studio)
    .filter(name => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .filter(name => /AbortSignal\s*\.\s*timeout/.test(readFileSync(join(studio, name), 'utf8')));
  expect(offenders).toEqual([]);
});
