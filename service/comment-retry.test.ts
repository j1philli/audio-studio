/**
 * A comment save that fails before the note is read (2026-11-29: a busy review lock while a long episode's notes
 * synced; now any storage failure before the read) changed nothing and says so (`retry`), so the composer sends the same save again instead of claiming
 * a version this device never stored; a real conflict does not ask for a retry.
 */
import {test, expect} from 'bun:test';
import {client} from './testing/review-client';
import {wroteBehind} from './testing/external-write';

test('a save that fails before reading the note asks to go again; a conflict does not', async () => {
  const c = client(),
    readFile = c.storage.fs.readFile.bind(c.storage.fs);
  await c.call('captureNote', [c.source, 0, 1, 0, 0, 'fix', false, false, '', '']);
  expect(await c.call('setMarkerComment', [c.source, '1', 'Vraska', 1])).toMatchObject({ok: true, version: 2});

  // The notes are read from disk again (as after a relaunch), and that read fails.
  wroteBehind(c.storage, 'app:/data/review.json');
  let busy = true;
  (c.storage.fs as {readFile: unknown}).readFile = async (p: string) => {
    if (busy && p.endsWith('review.json')) throw Object.assign(new Error('EIO: the read failed'), {code: 'EIO'});
    return readFile(p);
  };
  expect(await c.call('setMarkerComment', [c.source, '1', 'Vraska doesn’t', 2])).toMatchObject({
    ok: false,
    retry: true,
  });
  busy = false;
  // Nothing changed, so the same expected version still saves.
  expect(await c.call('setMarkerComment', [c.source, '1', 'Vraska doesn’t', 2])).toMatchObject({ok: true, version: 3});

  const conflict = await c.call('setMarkerComment', [c.source, '1', 'stale', 2]);
  expect(conflict).toMatchObject({ok: false, retry: false, version: 3});
  expect(conflict.error).toContain('changed elsewhere');
});
