import {test, expect} from 'bun:test';
import {mkdtemp, rm, mkdir, writeFile, utimes} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {DomainError} from './errors';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store';
import {AudioStore} from './sync-audio';
import {MusicLibrary} from './music-library';
import {runMedia} from './media';
test('music import preserves provenance, stereo PCM identity and one completed idempotent result', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'music-import-')),
    store = new Store(dir);
  let downloads = 0;
  try {
    const audio = new AudioStore(store.db, join(dir, 'audio'), async path =>
        JSON.parse(await runMedia(['python3', 'tools/audio_metadata.py', path])),
      ),
      id = crypto.randomUUID(),
      candidate = {
        id,
        title: 'A real retained source',
        creator: 'Musician',
        url: 'https://audio.example/source.wav',
        foreign_landing_url: 'https://catalog.example/source',
        license: 'by',
        license_version: '4.0',
        license_url: 'https://creativecommons.org/licenses/by/4.0/',
        attribution: 'Source attribution',
        duration: 15000,
      },
      library = new MusicLibrary(
        store,
        audio,
        async url =>
          Response.json(String(url).includes('?') ? {page: 1, page_count: 1, results: [candidate]} : candidate),
        async () => {
          downloads++;
          return new Response(Bun.file('studio/assets/trial.wav'));
        },
      ),
      result = await library.import({id, requestKey: 'bed-one'});
    expect(result.credit.creator).toBe('Musician');
    expect(result.audio.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(library.status('bed-one')?.status).toBe('ready');
    expect(await library.import({id, requestKey: 'bed-one'})).toEqual(result);
    expect(downloads).toBe(1);
    // Multiple imports of one Openverse source have a single library entry.
    const other = crypto.randomUUID();
    store.db
      .query('INSERT INTO music_imports VALUES(?,?,?,?,?,?)')
      .run('other', id, other, 'ready', JSON.stringify({...result, id: other}), '');
    expect((await library.search({query: 'real'})).items.map(i => i.id)).toEqual([id]);
    library.setHidden(result.id, true, {kind: 'owner', id: 'owner', label: 'Owner'});
    expect(await library.import({id, requestKey: 'bed-one'})).toEqual(result);
    expect(library.isHidden(other)).toBe(true);
    expect(library.references()).toEqual([]);
    await expect(library.import({id, requestKey: 'new-bed'})).rejects.toMatchObject({code: 'track_hidden'});
    expect(downloads).toBe(1);
    expect((await library.search({query: 'real'})).items).toEqual([]);
    // A retry of an older row must not become the new first ready import after a concurrent hide.
    const owner = {kind: 'owner' as const, id: 'owner', label: 'Owner'};
    library.setHidden(result.id, false, owner);
    store.db
      .query(
        "INSERT INTO music_imports(rowid,key,catalog,id,status,result,error) VALUES(0,?,?,?,'failed',NULL,'failed')",
      )
      .run('older-bed', id, crypto.randomUUID());
    const retry = library.import({id, requestKey: 'older-bed'});
    library.setHidden(result.id, true, owner);
    await expect(retry).rejects.toMatchObject({code: 'track_hidden'});
    expect(library.references()).toEqual([]);
    store.db
      .query("INSERT INTO music_imports VALUES(?,?,?,'failed',NULL,'failed')")
      .run('failed-bed', id, crypto.randomUUID());
    await expect(library.import({id, requestKey: 'failed-bed'})).rejects.toMatchObject({code: 'track_hidden'});
    expect(downloads).toBe(2);
    const probe = JSON.parse(
      await runMedia([
        'ffprobe',
        '-v',
        'error',
        '-show_entries',
        'stream=channels,sample_rate',
        '-of',
        'json',
        audio.path(result.audio.hash),
      ]),
    );
    expect(probe.streams[0].channels).toBe(2);
    expect(probe.streams[0].sample_rate).toBe('44100');
    await expect(library.import({id: crypto.randomUUID(), requestKey: 'bed-one'})).rejects.toThrow('different');
  } finally {
    store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 20000);
test('two service instances agree on one immutable import result without sharing staging paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'music-race-')),
    store = new Store(dir);
  try {
    const audio = new AudioStore(store.db, join(dir, 'audio'), async path =>
        JSON.parse(await runMedia(['python3', 'tools/audio_metadata.py', path])),
      ),
      id = crypto.randomUUID(),
      transport = async () =>
        Response.json({
          id,
          title: 'Concurrent source',
          creator: 'Musician',
          url: 'https://audio.example/source.wav',
          foreign_landing_url: 'https://catalog.example/source',
          license: 'by',
          license_version: '4.0',
          license_url: 'https://creativecommons.org/licenses/by/4.0/',
          attribution: 'Source attribution',
          duration: 15000,
        }),
      download = async () => new Response(Bun.file('studio/assets/trial.wav')),
      a = new MusicLibrary(store, audio, transport, download),
      b = new MusicLibrary(store, audio, transport, download),
      [left, right] = await Promise.all([
        a.import({id, requestKey: 'same-request'}),
        b.import({id, requestKey: 'same-request'}),
      ]);
    expect(left).toEqual(right);
    expect(a.status('same-request')?.status).toBe('ready');
    await expect(b.import({id: crypto.randomUUID(), requestKey: 'same-request'})).rejects.toThrow('different');
  } finally {
    store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 20000);
test('music imports refuse new requests beyond the retained-byte allowance and hourly rate, and sweep stale staging', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'music-quota-')),
    store = new Store(dir);
  try {
    const audio = new AudioStore(store.db, join(dir, 'audio'), async () => ({duration: 1})),
      failing = async () => new Response('unavailable', {status: 503}),
      noDownload = async () => {
        throw new Error('No download expected.');
      };
    const kept = crypto.randomUUID();
    store.db
      .query('INSERT INTO music_imports VALUES(?,?,?,?,?,?)')
      .run('kept', kept, crypto.randomUUID(), 'ready', JSON.stringify({id: 'kept', audio: {bytes: 500}}), '');
    const full = new MusicLibrary(store, audio, failing, noDownload, {retainedBytes: 500});
    expect(full.retainedBytes()).toBe(500);
    const refused: any = await full.import({id: crypto.randomUUID(), requestKey: 'new-bed'}).catch(e => e);
    expect(refused).toBeInstanceOf(DomainError);
    expect(refused.code).toBe('quota_exceeded');
    expect(refused.status).toBe(413);
    expect(full.status('new-bed')).toBeNull();
    expect((await full.import({id: kept, requestKey: 'kept'})).audio.bytes).toBe(500);
    const limited = new MusicLibrary(store, audio, failing, noDownload, {requestsPerHour: 1}),
      first = crypto.randomUUID();
    await expect(limited.import({id: first, requestKey: 'first'})).rejects.toThrow();
    expect(limited.status('first')?.status).toBe('failed');
    const rate: any = await limited.import({id: crypto.randomUUID(), requestKey: 'second'}).catch(e => e);
    expect(rate.code).toBe('quota_exceeded');
    expect(rate.status).toBe(429);
    expect(limited.status('second')).toBeNull();
    const retry: any = await limited.import({id: first, requestKey: 'first'}).catch(e => e);
    expect(retry.code).toBeUndefined();
    const folder = join(dir, 'music-imports');
    await mkdir(folder, {recursive: true});
    await writeFile(join(folder, 'old.raw'), new Uint8Array(30));
    await writeFile(join(folder, 'live.wav'), new Uint8Array(5));
    const old = new Date(Date.now() - 3 * 86400000);
    await utimes(join(folder, 'old.raw'), old, old);
    const swept = await limited.sweepStale();
    expect(swept).toEqual({removed: ['old.raw'], bytes: 30});
    expect(existsSync(join(folder, 'live.wav'))).toBe(true);
  } finally {
    store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
