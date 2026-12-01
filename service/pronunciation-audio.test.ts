import {test, expect} from 'bun:test';
import {mkdtemp, rm, writeFile, utimes} from 'node:fs/promises';
import {Store} from './store';
import {ShowResources} from './show-resources';
import {AudioStore} from './sync-audio';
import {PronunciationAudio} from './pronunciation-audio';
import {DomainError} from './errors';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
test('sourced pronunciation recordings retain exact evidence and verified bytes without generation or owner selection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-audio-'));
  let downloads = 0;
  const app = createService({
    dir,
    token: 'reference-test',
    musicDownload: async () => {
      downloads++;
      return new Response(Bun.file('studio/assets/trial.wav'));
    },
  });
  try {
    const show = app.production.saveShow({
        name: 'Reference show',
        cast: [{name: 'Maya', voiceId: 'not-called', personality: 'Warm'}],
      }),
      entry = {
        id: crypto.randomUUID(),
        term: 'Maya',
        locale: 'en-US',
        meaning: 'A name',
        alternatives: [
          {
            id: crypto.randomUUID(),
            rendering: 'MY-ah',
            notation: 'respelling',
            note: 'Owner-supplied recording reference',
            sources: [
              {
                url: 'https://reference.example/maya',
                title: 'Maya’s recording',
                excerpt: 'Reference supplied for listening.',
                retrieved: 1,
                kind: 'speaker',
                audio: 'https://reference.example/maya.wav',
              },
            ],
          },
        ],
        chosen: null,
        revision: 0,
      };
    app.creative.resources.remember({show: show.id, expectedRevision: 0, requestKey: 'evidence', entry}, true);
    const request = {
        show: show.id,
        entry: entry.id,
        alternative: entry.alternatives[0].id,
        source: 0,
        requestKey: 'reference-once',
      },
      retained = await app.creative.reference.retain(request);
    expect(retained.source).toEqual(entry.alternatives[0].sources[0]);
    expect(retained.duration).toBeGreaterThan(20);
    expect(app.sync.audio.status(retained.audio.hash).ready).toBe(true);
    expect((await app.creative.reference.retain(request)).id).toBe(retained.id);
    expect(downloads).toBe(1);
    await expect(app.creative.reference.retain({...request, source: 1})).rejects.toThrow('different evidence');
    expect(app.creative.resources.read(show.id).pronunciations[0].chosen).toBeNull();
    expect(app.store.used()).toBe(0);
    expect(app.store.list()).toHaveLength(0);
  } finally {
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 20000);
test('reference audio refuses new requests beyond its retained-byte allowance and hourly rate, and sweeps stale staging', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reference-quota-')),
    store = new Store(dir);
  try {
    const resources = new ShowResources(store.db, () => {}),
      audio = new AudioStore(store.db, join(dir, 'audio'), async () => ({duration: 1})),
      show = crypto.randomUUID(),
      entry = {
        id: crypto.randomUUID(),
        term: 'Maya',
        locale: 'en-US',
        meaning: 'A name',
        alternatives: [
          {
            id: crypto.randomUUID(),
            rendering: 'MY-ah',
            notation: 'respelling',
            note: 'Reference',
            sources: [0, 1].map(i => ({
              url: 'https://reference.example/maya' + i,
              title: 'Recording ' + i,
              excerpt: 'Reference supplied for listening.',
              retrieved: 1,
              kind: 'speaker',
              audio: 'https://reference.example/maya' + i + '.wav',
            })),
          },
        ],
        chosen: null,
        revision: 0,
      };
    resources.remember({show, expectedRevision: 0, requestKey: 'evidence', entry}, true);
    const request = (source: number, requestKey: string) => ({
        show,
        entry: entry.id,
        alternative: entry.alternatives[0].id,
        source,
        requestKey,
      }),
      unavailable = async () => new Response('gone', {status: 404});
    store.db
      .query('INSERT INTO pronunciation_audio VALUES(?,?,?,?)')
      .run('kept', '{}', crypto.randomUUID(), JSON.stringify({audio: {bytes: 300}}));
    const full = new PronunciationAudio(store, resources, audio, unavailable, {retainedBytes: 300});
    expect(full.retainedBytes()).toBe(300);
    const refused: any = await full.retain(request(0, 'one')).catch(e => e);
    expect(refused).toBeInstanceOf(DomainError);
    expect(refused.code).toBe('quota_exceeded');
    expect(refused.status).toBe(413);
    expect(store.db.query('SELECT 1 FROM pronunciation_audio WHERE key=?').get('one')).toBeNull();
    const limited = new PronunciationAudio(store, resources, audio, unavailable, {requestsPerHour: 1});
    await expect(limited.retain(request(0, 'one'))).rejects.toThrow('unavailable');
    const rate: any = await limited.retain(request(1, 'two')).catch(e => e);
    expect(rate.code).toBe('quota_exceeded');
    expect(rate.status).toBe(429);
    await expect(limited.retain(request(0, 'one'))).rejects.toThrow('unavailable');
    const folder = join(dir, 'pronunciation-audio');
    await writeFile(join(folder, 'stale.wav'), new Uint8Array(12));
    const old = new Date(Date.now() - 2 * 86400000);
    await utimes(join(folder, 'stale.wav'), old, old);
    expect(await limited.sweepStale()).toEqual({removed: ['stale.wav'], bytes: 12});
  } finally {
    store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
