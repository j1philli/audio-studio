import {test, expect} from 'bun:test';
import {mkdtemp, rm, readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {makeProject, openDocument, peakBins} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {contextProject} from '../studio/proposals';
import {emptyReview} from '../studio/review';
test('a verified imported recording is chunked, budgeted once, compared without invented timing and retains partial uncertainty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'transcription-groups-'));
  let calls = 0,
    uncertain = false;
  const app = createService({
    dir,
    token: 'transcription-test',
    providerKeys: {xai: 'mock-only'},
    providerTransport: async () => {
      calls++;
      if (uncertain && calls % 2 === 0) throw new Error('Reply lost after submission');
      const first = calls % 2 === 1,
        text = first ? 'Welcome Maya' : 'Hello Eli';
      return Response.json(
        {
          text,
          words: [
            {text: first ? 'Welcome' : 'Hello', start: 0, end: 0.3},
            {text: first ? 'Maya' : 'Eli', start: 0.4, end: 0.8},
          ],
        },
        {headers: {'x-request-id': 'mock-' + calls}},
      );
    },
  });
  try {
    const seconds = 301,
      rate = 8000,
      samples = rate * seconds,
      body = Buffer.alloc(44 + samples * 2);
    body.write('RIFF');
    body.writeUInt32LE(body.length - 8, 4);
    body.write('WAVEfmt ', 8);
    body.writeUInt32LE(16, 16);
    body.writeUInt16LE(1, 20);
    body.writeUInt16LE(1, 22);
    body.writeUInt32LE(rate, 24);
    body.writeUInt32LE(rate * 2, 28);
    body.writeUInt16LE(2, 32);
    body.writeUInt16LE(16, 34);
    body.write('data', 36);
    body.writeUInt32LE(samples * 2, 40);
    const path = join(dir, 'imported.wav');
    await Bun.write(path, body);
    const blob = await app.sync.audio.registerFile(path, seconds),
      show = app.production.saveShow({name: 'Imported show', cast: [{name: 'Maya', voiceId: 'mock', personality: ''}]}),
      episode = app.production.prepare({
        requestKey: 'source',
        showId: show.id,
        title: 'Imported source',
        script: 'Maya: Welcome Maya. Hello Eli.',
      }),
      bins = peakBins([0], seconds),
      p = {
        ...makeProject(),
        src: 'episode:' + episode.id,
        duration: seconds,
        assets: [
          {id: 'imported', src: 'app:/data/recordings/' + crypto.randomUUID() + '.wav', duration: seconds, bins},
        ],
        bins,
        segments: [
          {
            id: '1',
            speaker: 'Maya',
            text: 'Welcome Maya. Hello Eli.',
            start: 0,
            end: seconds,
            sourceStart: 0,
            sourceEnd: seconds,
            gain: 1,
            assetId: 'imported',
          },
        ],
      },
      snapshot = {
        format: 1,
        document: packDocument(openDocument(p)),
        review: emptyReview(),
        media: [{src: p.assets[0].src, hash: blob.hash, bytes: blob.bytes, duration: blob.duration}],
      },
      version = app.sync.versions.publish(
        {
          episode: episode.id,
          device: crypto.randomUUID(),
          requestKey: 'retained',
          label: 'Source',
          base: null,
          snapshot,
        },
        false,
      ).version,
      context = app.agents.saveContext({
        episode: episode.id,
        client: 'native',
        requestKey: 'source',
        project: contextProject(p),
      }),
      request = {
        context: context.id,
        provider: 'xai',
        version,
        src: p.assets[0].src,
        hash: blob.hash,
        reference: 'Welcome Maya Hello Eli',
        requestKey: 'transcribe-once',
      };
    expect(() => app.transcriptions.queue(request)).toThrow('disabled');
    expect(app.providerJournal.list(episode.id).items).toHaveLength(0);
    app.providerJournal.setLimit('xai', 7000);
    expect(() => app.transcriptions.queue(request)).toThrow('exhausted');
    expect(app.providerJournal.list(episode.id).items).toHaveLength(0);
    app.providerJournal.setLimit('xai', 1000000);
    app.provider.worker.start('group-test');
    const group = app.transcriptions.queue(request);
    expect(group.chunks).toBe(2);
    expect(app.transcriptions.queue(request).id).toBe(group.id);
    expect(app.providerJournal.list(episode.id).items).toHaveLength(2);
    await app.provider.worker.tick();
    const partial = await app.transcriptions.read(group.id);
    expect(partial.complete).toBe(false);
    expect(partial.completed).toBe(1);
    await app.provider.worker.tick();
    const complete = await app.transcriptions.read(group.id);
    expect(complete.complete).toBe(true);
    expect(complete.text).toBe('Welcome Maya Hello Eli');
    expect(complete.comparison.agreement).toBe(1);
    expect(complete.alignment).toBe('provider-words');
    expect(calls).toBe(2);
    expect((await readdir(dir)).some(n => n.startsWith('transcription-'))).toBe(false);
    expect(() => app.transcriptions.queue({...request, requestKey: 'wrong-hash', hash: 'b'.repeat(64)})).toThrow(
      'verified',
    );
    uncertain = true;
    const another = app.transcriptions.queue({...request, requestKey: 'explicit-second'});
    await app.provider.worker.tick();
    await app.provider.worker.tick();
    await app.provider.worker.tick();
    const held = await app.transcriptions.read(another.id);
    expect(held.complete).toBe(false);
    expect(held.completed).toBe(1);
    expect(held.chunks[1].status).toBe('needs_review');
    expect(calls).toBe(4);
    expect(() => app.transcriptions.retry(another.id, held.chunks[1].id, crypto.randomUUID())).toThrow('Uncertain');
    expect((await app.transcriptions.read(group.id)).comparison.agreement).toBe(1);
    expect(app.sync.versions.head(episode.id)).toBe(null);
  } finally {
    await app.stopBackground();
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 30000);
