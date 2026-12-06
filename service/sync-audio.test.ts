import {test, expect} from 'bun:test';
import {Database} from 'bun:sqlite';
import {mkdtemp, rm, readFile, writeFile, mkdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {DomainError} from './errors';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {AudioStore, CHUNK} from './sync-audio';
const chunks = (b: Uint8Array) =>
  Array.from({length: Math.ceil(b.length / CHUNK)}, (_, i) => hash(b.slice(i * CHUNK, (i + 1) * CHUNK)));
const hash = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
test('bounded immutable pieces survive restart and final bytes/duration must verify before publication', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-audio-')),
    db = new Database(join(dir, 'test.db'));
  let verifies = 0;
  const verify = async () => {
    verifies++;
    return {duration: 12};
  };
  try {
    const bytes = new Uint8Array(CHUNK + 73).map((_, i) => i % 251),
      id = hash(bytes),
      first = new AudioStore(db, dir, verify);
    await first.begin({hash: id, bytes: bytes.length, duration: 12, chunks: chunks(bytes)});
    await expect(first.finish(id)).rejects.toThrow('incomplete');
    await first.part(id, 1, hash(bytes.slice(CHUNK)), bytes.slice(CHUNK));
    const second = new AudioStore(db, dir, verify);
    expect(second.status(id).present).toEqual([1]);
    await expect(second.part(id, 0, hash(bytes.slice(0, CHUNK)), bytes.slice(0, 100))).rejects.toThrow('incomplete');
    await second.part(id, 0, hash(bytes.slice(0, CHUNK)), bytes.slice(0, CHUNK));
    expect((await second.finish(id)).ready).toBe(true);
    expect(hash(await readFile(second.path(id)))).toBe(id);
    expect((await second.finish(id)).ready).toBe(true);
    expect(verifies).toBe(1);
    await expect(second.begin({hash: id, bytes: bytes.length, duration: 13, chunks: chunks(bytes)})).rejects.toThrow(
      'metadata',
    );
    await expect(second.begin({hash: '../bad', bytes: 80, duration: 12, chunks: []})).rejects.toThrow();
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
test('a retained but corrupt part never becomes published audio and a failed decoder retains the upload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-corrupt-')),
    db = new Database(':memory:');
  try {
    const bytes = new Uint8Array(80).fill(7),
      id = hash(bytes),
      store = new AudioStore(db, dir, async () => {
        throw new Error('Not valid audio');
      });
    await store.begin({hash: id, bytes: 80, duration: 1, chunks: chunks(bytes)});
    await expect(store.part(id, 0, id, new Uint8Array(80))).rejects.toThrow('digest');
    await store.part(id, 0, id, bytes);
    await expect(store.part(id, 0, hash(new Uint8Array(80)), new Uint8Array(80))).rejects.toThrow('declared identity');
    await expect(store.finish(id)).rejects.toThrow('Not valid audio');
    expect(store.status(id).ready).toBe(false);
    await writeFile(join(dir, 'parts', id, '1', '0'), new Uint8Array(80));
    await expect(store.finish(id)).rejects.toThrow('digest');
    expect(store.status(id).ready).toBe(false);
    expect(store.status(id).present).toEqual([]);
    await store.part(id, 0, id, bytes);
    expect(store.status(id).present).toEqual([0]);
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
test('the actual metadata verifier accepts stereo imports without re-encoding and readiness preserves exact bytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-stereo-')),
    db = new Database(':memory:');
  try {
    const count = 4410,
      body = new Uint8Array(44 + count * 4),
      view = new DataView(body.buffer);
    const ascii = (at: number, text: string) => {
      for (let i = 0; i < text.length; i++) body[at + i] = text.charCodeAt(i);
    };
    ascii(0, 'RIFF');
    view.setUint32(4, body.length - 8, true);
    ascii(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 2, true);
    view.setUint32(24, 44100, true);
    view.setUint32(28, 176400, true);
    view.setUint16(32, 4, true);
    view.setUint16(34, 16, true);
    ascii(36, 'data');
    view.setUint32(40, body.length - 44, true);
    for (let i = 0; i < count; i++) {
      view.setInt16(44 + i * 4, Math.round(Math.sin(i / 10) * 4000), true);
      view.setInt16(46 + i * 4, Math.round(Math.cos(i / 10) * 2000), true);
    }
    const verify = async (path: string) => {
        const p = Bun.spawn(['python3', 'tools/audio_metadata.py', path], {stdout: 'pipe', stderr: 'pipe'});
        const [exit, text] = await Promise.all([p.exited, new Response(p.stdout).text()]);
        if (exit) throw new Error('Invalid WAV');
        return JSON.parse(text);
      },
      store = new AudioStore(db, dir, verify),
      id = hash(body);
    await store.begin({hash: id, bytes: body.length, duration: 0.1, chunks: chunks(body)});
    await store.part(id, 0, id, body);
    expect((await store.finish(id)).ready).toBe(true);
    expect(hash(await readFile(store.path(id)))).toBe(id);
    const metadata = await verify(store.path(id));
    expect(metadata.duration).toBe(0.1);
    expect(metadata.peaks.length).toBe(480);
    expect(metadata.peaks.some((p: number) => p > 0.1)).toBe(true);
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
test('existing server recordings register by pinned bytes with no generation or upload and survive their original path disappearing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-existing-')),
    db = new Database(':memory:');
  try {
    const source = join(dir, 'original.wav'),
      bytes = new Uint8Array(CHUNK + 45).fill(5);
    await writeFile(source, bytes);
    const store = new AudioStore(db, dir, async () => ({duration: 10})),
      info = await store.registerFile(source, 10);
    expect(info.ready).toBe(true);
    expect(info.hash).toBe(hash(bytes));
    expect(info.chunks).toEqual(chunks(bytes));
    store.assertReady(info.hash, bytes.length, 10);
    await rm(source);
    expect(hash(await readFile(store.path(info.hash)))).toBe(info.hash);
    expect(() => store.assertReady(info.hash, bytes.length, 11)).toThrow();
    await expect(store.registerFile(store.path(info.hash), 12)).rejects.toThrow('episode');
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('an owner can repair a poisoned unverified claim and old generation writes cannot publish into the replacement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-owner-repair-')),
    db = new Database(':memory:');
  try {
    const bytes = new Uint8Array(80).fill(7),
      id = hash(bytes),
      store = new AudioStore(db, dir, async () => ({duration: 1})),
      wrong = {hash: id, bytes: 80, duration: 1, chunks: [hash(new Uint8Array(80))]},
      old = await store.begin(wrong);
    await store.part(id, 0, wrong.chunks[0], new Uint8Array(80), old.generation);
    await expect(store.begin({hash: id, bytes: 80, duration: 1, chunks: [id]})).rejects.toThrow('different metadata');
    const repaired = await store.begin({hash: id, bytes: 80, duration: 1, chunks: [id]}, true);
    expect(repaired.generation).toBeGreaterThan(old.generation);
    expect(repaired.present).toEqual([]);
    await expect(store.part(id, 0, wrong.chunks[0], new Uint8Array(80), old.generation)).rejects.toThrow('restarted');
    await expect(store.finish(id, old.generation)).rejects.toThrow('restarted');
    await store.part(id, 0, id, bytes, repaired.generation);
    expect((await store.finish(id, repaired.generation)).ready).toBe(true);
    await expect(store.begin(wrong, true)).rejects.toThrow('different metadata');
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
test('an explicit integrity repair restores a corrupt published copy from retained pieces without generation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-repair-')),
    db = new Database(':memory:'),
    bytes = new Uint8Array(200).fill(7),
    id = hash(bytes),
    store = new AudioStore(db, dir, async () => ({duration: 1}));
  try {
    const upload = await store.begin({hash: id, bytes: bytes.length, duration: 1, chunks: [id]}, true);
    await store.part(id, 0, id, bytes, upload.generation);
    await store.finish(id, upload.generation);
    await writeFile(store.path(id), new Uint8Array(bytes.length).fill(8));
    expect((await store.repair(id)).ready).toBe(true);
    expect(new Uint8Array(await Bun.file(store.path(id)).arrayBuffer())).toEqual(bytes);
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

const quotaBody = (seed: number, length = 80) => new Uint8Array(length).fill(seed);
const quotaManifest = (b: Uint8Array) => ({hash: hash(b), bytes: b.length, duration: 1, chunks: chunks(b)});
const quotaError = async (promise: Promise<unknown>, status: number) => {
  let caught: any;
  try {
    await promise;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught.code).toBe('quota_exceeded');
  expect(caught.status).toBe(status);
  return caught as DomainError;
};
test('agent uploads are capped by unready manifests and unverified bytes per principal and in total; owners are unmetered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-quota-')),
    db = new Database(':memory:');
  try {
    const store = new AudioStore(db, dir, async () => ({duration: 1}), {
      principalUnreadyManifests: 2,
      principalUnverifiedBytes: 250,
      totalUnreadyManifests: 3,
      totalUnverifiedBytes: 1000,
    });
    const [a, b, c, d, e] = [1, 2, 3, 4, 5].map(n => quotaBody(n));
    await store.begin(quotaManifest(a), false, 'agent-1');
    await store.begin(quotaManifest(a), false, 'agent-1');
    await store.begin(quotaManifest(b), false, 'agent-1');
    await quotaError(store.begin(quotaManifest(c), false, 'agent-1'), 429);
    expect(store.usage()).toEqual([{principal: 'agent-1', manifests: 2, bytes: 160}]);
    await store.begin(quotaManifest(c), false, 'agent-2');
    await quotaError(store.begin(quotaManifest(d), false, 'agent-3'), 429);
    for (const owner of [d, e]) expect((await store.begin(quotaManifest(owner), true)).ready).toBe(false);
    await store.begin(quotaManifest(d), false, 'agent-1').catch(() => {
      throw new Error('a manifest already begun by the owner is not charged again');
    });
    await store.part(hash(a), 0, hash(a), a);
    expect((await store.finish(hash(a))).ready).toBe(true);
    await store.begin(quotaManifest(quotaBody(6)), false, 'agent-1');
    await store.part(hash(b), 0, hash(b), b);
    await store.finish(hash(b));
    const big = quotaBody(7, 200),
      error = await quotaError(store.begin(quotaManifest(big), false, 'agent-2'), 413);
    expect(error.details).toMatchObject({quota: 'bytes', scope: 'principal'});
    expect((await store.begin(quotaManifest(big), true)).ready).toBe(false);
    await store.begin(quotaManifest(quotaBody(8)), false);
    expect(store.usage().map(u => u.principal)).toEqual([null, 'agent', 'agent-1', 'agent-2']);
    const total = await quotaError(store.begin(quotaManifest(quotaBody(9)), false), 429);
    expect(total.details).toMatchObject({scope: 'service'});
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
test('the stale sweep frees idle unready parts, idle parts of verified audio and orphaned staging, releases quota and leaves ready audio and active uploads alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-sweep-')),
    db = new Database(':memory:');
  try {
    const day = 86400000,
      store = new AudioStore(db, dir, async () => ({duration: 1}), {principalUnreadyManifests: 1, staleAfterMs: day});
    const ready = quotaBody(1),
      idle = quotaBody(2),
      active = quotaBody(3);
    await store.begin(quotaManifest(ready), true);
    await store.part(hash(ready), 0, hash(ready), ready);
    await store.finish(hash(ready));
    const started = await store.begin(quotaManifest(idle), false, 'agent-1');
    await store.part(hash(idle), 0, hash(idle), idle, started.generation);
    await quotaError(store.begin(quotaManifest(active), false, 'agent-1'), 429);
    await mkdir(join(dir, 'parts', 'f'.repeat(64)), {recursive: true});
    await writeFile(join(dir, 'parts', 'f'.repeat(64), '0'), new Uint8Array(10));
    await writeFile(join(dir, 'blobs', 'incoming-' + crypto.randomUUID() + '.wav'), new Uint8Array(20));
    expect((await store.sweepStale(Date.now() + day / 2)).removed).toEqual([]);
    const swept = await store.sweepStale(Date.now() + 2 * day);
    expect(swept.removed).toContain(hash(idle));
    expect(swept.removed).toContain(hash(ready));
    expect(swept.removed).toContain('f'.repeat(64));
    expect(swept.removed.some(n => n.startsWith('incoming-'))).toBe(true);
    expect(swept.bytes).toBe(80 + 80 + 10 + 20);
    expect(existsSync(join(dir, 'parts', hash(idle)))).toBe(false);
    expect(existsSync(join(dir, 'parts', hash(ready)))).toBe(false);
    expect(store.status(hash(ready)).ready).toBe(true);
    expect(hash(await readFile(store.path(hash(ready))))).toBe(hash(ready));
    expect(store.usage()).toEqual([]);
    const expired: any = await store.part(hash(idle), 0, hash(idle), idle, started.generation).catch(e => e);
    expect(expired.code).toBe('upload_expired');
    expect(expired.status).toBe(409);
    const resumed = await store.begin(quotaManifest(idle), false, 'agent-1');
    expect(resumed.present).toEqual([]);
    await store.part(hash(idle), 0, hash(idle), idle, resumed.generation);
    expect((await store.finish(hash(idle))).ready).toBe(true);
    await store.begin(quotaManifest(active), false, 'agent-1');
    expect((await store.sweepStale(Date.now() + day / 2)).removed).toEqual([]);
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
test('W11: durations within ±1 ms verify and store the measured value; corrected re-begins replace pending manifests; finished files re-register idempotently', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-tolerance-')),
    db = new Database(':memory:'),
    measured = 234.0037;
  try {
    const store = new AudioStore(db, dir, async () => ({duration: measured})),
      bytes = quotaBody(11),
      id = hash(bytes);
    // The run report's case: 234.004 declared (rounded to 3 decimals) for 234.0037 s of frames.
    const rounded = await store.begin({...quotaManifest(bytes), duration: 234.004}, false, 'agent-1');
    await store.part(id, 0, id, bytes, rounded.generation);
    const finished = await store.finish(id, rounded.generation);
    expect(finished.ready).toBe(true);
    expect(finished.duration).toBe(measured);
    // Registering the identical finished file again (any principal) returns its status.
    const again = await store.begin({...quotaManifest(bytes), duration: 234.004}, false, 'agent-2');
    expect([again.ready, again.duration, again.generation]).toEqual([true, measured, rounded.generation]);
    // Finished audio is immutable: other metadata is refused and names the measured duration.
    await expect(store.begin({...quotaManifest(bytes), duration: 234.1}, false, 'agent-1')).rejects.toThrow(
      `measuring ${measured} s`,
    );
    expect(store.status(id).duration).toBe(measured);

    // A wrong duration (beyond tolerance) fails at finish; the same credential's corrected re-begin
    // replaces the pending manifest and keeps its parts (same bytes), so finish then succeeds.
    const other = quotaBody(12),
      otherId = hash(other),
      wrong = await store.begin({...quotaManifest(other), duration: 230}, false, 'agent-1');
    await store.part(otherId, 0, otherId, other, wrong.generation);
    await expect(store.finish(otherId, wrong.generation)).rejects.toThrow(`measured ${measured} s`);
    await expect(store.begin({...quotaManifest(other), duration: measured}, false, 'agent-2')).rejects.toThrow(
      'another credential',
    );
    const corrected = await store.begin({...quotaManifest(other), duration: measured}, false, 'agent-1');
    expect([corrected.generation, corrected.present]).toEqual([wrong.generation, [0]]);
    expect((await store.finish(otherId, corrected.generation)).duration).toBe(measured);

    // Different parts restart the upload in a new generation (old parts can no longer publish).
    const third = quotaBody(13),
      thirdId = hash(third),
      poisoned = await store.begin(
        {hash: thirdId, bytes: third.length, duration: measured, chunks: [hash(new Uint8Array(80))]},
        false,
        'agent-3',
      );
    const fixed = await store.begin({...quotaManifest(third), duration: measured}, false, 'agent-3');
    expect(fixed.generation).toBe(poisoned.generation + 1);
    expect(store.usage()).toEqual([{principal: 'agent-3', manifests: 1, bytes: 80}]);
    await store.part(thirdId, 0, thirdId, third, fixed.generation);
    expect((await store.finish(thirdId, fixed.generation)).ready).toBe(true);
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('parts of verified audio stay while a damaged blob needs them; once swept, repair asks for the original and a re-upload restores it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-ready-sweep-')),
    db = new Database(':memory:');
  try {
    const day = 86400000,
      // Verified parts have their own, shorter wait than unfinished uploads.
      store = new AudioStore(db, dir, async () => ({duration: 1}), {staleAfterMs: 30 * day, verifiedPartsAfterMs: day}),
      bytes = quotaBody(4),
      id = hash(bytes),
      later = () => Date.now() + 2 * day;
    await store.begin(quotaManifest(bytes), true);
    await store.part(id, 0, id, bytes);
    await store.finish(id);
    // A blob that no longer matches keeps its parts, and repair rebuilds from them.
    await writeFile(store.path(id), new Uint8Array(bytes.length).fill(9));
    expect((await store.sweepStale(later())).removed).toEqual([]);
    expect(existsSync(join(dir, 'parts', id))).toBe(true);
    expect((await store.repair(id)).ready).toBe(true);
    expect(hash(await readFile(store.path(id)))).toBe(id);
    // An intact blob lets them go once idle for verifiedPartsAfterMs. Re-registering or re-sending a part then stores nothing.
    expect((await store.sweepStale(Date.now() + day / 2)).removed).toEqual([]);
    expect((await store.sweepStale(later())).removed).toEqual([id]);
    expect(existsSync(join(dir, 'parts', id))).toBe(false);
    expect((await store.begin(quotaManifest(bytes), true)).ready).toBe(true);
    expect((await store.part(id, 0, id, bytes)).ready).toBe(true);
    expect(existsSync(join(dir, 'parts', id))).toBe(false);
    expect((await store.repair(id)).ready).toBe(true);
    // Damage after the sweep: repair cannot rebuild, marks it unverified and asks for the original.
    await writeFile(store.path(id), new Uint8Array(bytes.length).fill(9));
    await expect(store.repair(id)).rejects.toThrow('uploaded again');
    expect(store.status(id).ready).toBe(false);
    const again = await store.begin(quotaManifest(bytes), true);
    expect(again.present).toEqual([]);
    await store.part(id, 0, id, bytes, again.generation);
    expect((await store.finish(id, again.generation)).ready).toBe(true);
    expect(hash(await readFile(store.path(id)))).toBe(id);
  } finally {
    db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
