/**
 * A note taken from another device never stops this device sharing its edits (2026-11-23: the Mac took a note
 * made on the phone, anchored to a recording only the phone had and stamped with a fractional time, and every
 * automatic share from the Mac then failed before it started).
 */
import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {makeProject, openDocument, currentProject} from '../studio/model';
import {packDocument, unpackDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {capturedMix} from '../studio/review-audio';
import {mergedSpeech} from '../studio/mix-controls';
import {answer} from '../studio/app';
import type {Storage} from '../studio/app.contract.d.ts';
import {wroteBehind} from './testing/external-write';
import {reviewDocument} from '../studio/app-review';
import {storedDocument} from './testing/stored-reviews';

const TOKEN = 'notes-share-owner',
  PHONE_ONLY = 'app:/data/0c1d2e3f-0000-4000-8000-00000000beef.wav';

function device(audio: {hash: string; bytes: number; duration: number; chunks: string[]}) {
  const files = new Map<string, Uint8Array>();
  const storage = {
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => {
        files.set(p, b.slice());
      },
      flock: async () => ({unlock: async () => {}}),
      rm: async (p: string) => files.delete(p),
      stat: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return {size: b.length};
      },
    },
  } as unknown as Storage;
  const store = {get: async () => TOKEN, set: async () => {}} as any,
    native = {
      available: true,
      // This device has every recording but the phone's own.
      later: async (request: {op: string; src?: string}) =>
        request.op === 'syncHash' && request.src === PHONE_ONLY
          ? {ok: false, error: 'No such recording on this device.'}
          : {ok: true, error: '', ...audio},
    } as any;
  const call = async (name: string, args: unknown[]) => answer(name as any, args as any, store, storage, native) as any;
  const json = (p: string) => JSON.parse(new TextDecoder().decode(files.get(p)));
  return {
    call,
    files,
    storage,
    json,
    /** Every episode's notes as the app holds them, as a plain copy a test may change. */
    reviews: async () => JSON.parse(JSON.stringify(await reviewDocument(storage))),
    project: async () => currentProject(await storedDocument(storage)),
  };
}

test('a note from another device, heard on a recording this device lacks, still lets this device share', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'notes-share-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({
        name: 'Share',
        cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}],
      }),
      ep = app.production.prepare({requestKey: 'share', showId: show.id, title: 'Review', script: 'Maya: Hello.'}),
      source = 'episode:' + ep.id,
      p = {...makeProject(), src: source},
      file = join(dir, 'input.wav');
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await app.sync.audio.registerFile(file, p.assets[0].duration);
    app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'seed',
        base: null,
        snapshot: {
          format: 1,
          document: packDocument(openDocument(p)),
          review: emptyReview(),
          media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
        },
      },
      true,
    );
    const phone = device(audio),
      mac = device(audio);
    for (const d of [phone, mac])
      expect((await d.call('openProduction', [endpoint, '', ep.id, '', 0, 1])).ok).toBe(true);

    // The phone notes a line, heard on a recording only the phone has, and sends the note.
    await phone.call('captureNote', [source, (await phone.project()).revision, 1, 1, 1, 'fix', false, false, '', '']);
    await phone.call('setMarkerComment', [source, '1', 'Jor-ee-en is wrong', 1]);
    const review = await phone.reviews(),
      note = review.projects[source].markers[0];
    note.anchor = {
      ...(note.anchor ?? {}),
      references: [
        {
          clipId: '9',
          assetId: '9',
          src: PHONE_ONLY,
          jobId: '0c1d2e3f-0000-4000-8000-00000000beef',
          sourceStart: 1,
          sourceEnd: 2,
          speaker: 'Maya',
          text: 'Hello.',
        },
      ],
    };
    phone.files.set('app:/data/review.json', new TextEncoder().encode(JSON.stringify(review)));
    wroteBehind(phone.storage, 'app:/data/review.json');
    const delivered = await phone.call('deliverNotes', [source, endpoint, TOKEN, 'phone']);
    expect(delivered.error).toBe('');

    // The Mac takes it, at a fractional time as the app's clock gives one.
    expect(await mac.call('pullNotes', [source, endpoint, TOKEN, 1_800_000_000_000.5])).toMatchObject({changed: 1});

    // The Mac's own edit is still shared, and the note's words travel with it.
    expect((await mac.call('setGain', [source, '1', 0.5])).ok).toBe(true);
    expect(await mac.call('autoSync', [source, endpoint, '', false])).toMatchObject({ok: true, action: 'shared'});
    const head = app.sync.versions.get(app.sync.versions.head(ep.id)!);
    expect(head.snapshot.review.markers.map(m => m.comment)).toEqual(['Jor-ee-en is wrong']);
    expect(head.snapshot.media.some(m => m.src === PHONE_ONLY)).toBe(false);
    // The Mac's own copy of the note keeps its anchor; only the shared archive leaves it out.
    expect((await mac.reviews()).projects[source].markers[0].anchor.references[0].src).toBe(PHONE_ONLY);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 30000);

test('notes whose package id the service already holds for other notes go again under a new id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'notes-rekey-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({
        name: 'Rekey',
        cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}],
      }),
      ep = app.production.prepare({requestKey: 'rekey', showId: show.id, title: 'Review', script: 'Maya: Hello.'}),
      source = 'episode:' + ep.id,
      p = {...makeProject(), src: source},
      file = join(dir, 'input.wav');
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await app.sync.audio.registerFile(file, p.assets[0].duration);
    app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'seed',
        base: null,
        snapshot: {
          format: 1,
          document: packDocument(openDocument(p)),
          review: emptyReview(),
          media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
        },
      },
      true,
    );
    const mac = device(audio);
    expect((await mac.call('openProduction', [endpoint, '', ep.id, '', 0, 1])).ok).toBe(true);
    const note = async (text: string) => {
      const before = (await mac.reviews()).projects[source]?.markers.length ?? 0;
      await mac.call('captureNote', [
        source,
        (await mac.project()).revision,
        1 + before,
        1,
        1,
        'fix',
        false,
        false,
        '',
        '',
      ]);
      await mac.call('setMarkerComment', [source, String(before + 1), text, 1]);
    };
    await note('First');
    expect(await mac.call('deliverNotes', [source, endpoint, TOKEN, 'mac'])).toMatchObject({ok: true, error: ''});

    // The device's delivery record is replaced (as adopting a cloud branch replaces it): the next package
    // reuses the first one's id, which the service holds for other notes.
    const review = await mac.reviews();
    review.projects[source].receipts = [];
    review.projects[source].nextDelivery = 1;
    mac.files.set('app:/data/review.json', new TextEncoder().encode(JSON.stringify(review)));
    wroteBehind(mac.storage, 'app:/data/review.json');
    await note('Second');
    expect(await mac.call('deliverNotes', [source, endpoint, TOKEN, 'mac'])).toMatchObject({ok: true, error: ''});
    const after = (await mac.reviews()).projects[source];
    expect(after.pending).toBeUndefined();
    expect(
      app.production
        .episodeNotes(ep.id)
        .notes.map((n: {comment: string}) => n.comment)
        .sort(),
    ).toEqual(['First', 'Second']);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 30000);

test('a receipt stored at a fractional time never stops this device taking the newer version', async () => {
  // 2026-11-24: the Mac's review kept a receipt from before pulls stamped whole milliseconds; every update
  // from the cloud then failed its own save check, and Versions said "Getting the newer version…" for hours.
  const dir = await mkdtemp(join(tmpdir(), 'notes-take-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({name: 'Take', cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}]}),
      ep = app.production.prepare({requestKey: 'take', showId: show.id, title: 'Review', script: 'Maya: Hello.'}),
      source = 'episode:' + ep.id,
      p = {...makeProject(), src: source},
      file = join(dir, 'input.wav');
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await app.sync.audio.registerFile(file, p.assets[0].duration);
    app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'seed',
        base: null,
        snapshot: {
          format: 1,
          document: packDocument(openDocument(p)),
          review: emptyReview(),
          media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
        },
      },
      true,
    );
    const phone = device(audio),
      mac = device(audio);
    for (const d of [phone, mac])
      expect((await d.call('openProduction', [endpoint, '', ep.id, '', 0, 1])).ok).toBe(true);

    // The phone sends a note; the Mac takes it, and its receipt is left at a fractional time as older builds did.
    await phone.call('captureNote', [source, (await phone.project()).revision, 1, 1, 1, 'fix', false, false, '', '']);
    await phone.call('setMarkerComment', [source, '1', 'Too quiet', 1]);
    expect((await phone.call('deliverNotes', [source, endpoint, TOKEN, 'phone'])).error).toBe('');
    expect(await mac.call('pullNotes', [source, endpoint, TOKEN, 1_800_000_000_000])).toMatchObject({changed: 1});
    const stored = await mac.reviews();
    stored.projects[source].receipts[0].created = 1_800_000_000_000.5;
    mac.files.set('app:/data/review.json', new TextEncoder().encode(JSON.stringify(stored)));
    wroteBehind(mac.storage, 'app:/data/review.json');

    // The phone shares an edit; the Mac takes it, and the stored time is repaired.
    expect((await phone.call('setGain', [source, '1', 0.5])).ok).toBe(true);
    expect(await phone.call('autoSync', [source, endpoint, '', false])).toMatchObject({ok: true, action: 'shared'});
    expect(await mac.call('autoSync', [source, endpoint, '', false])).toMatchObject({ok: true, action: 'updated'});
    const {showId: _m, revision: _mr, ...macNow} = await mac.project(),
      {showId: _p, revision: _pr, ...phoneNow} = await phone.project();
    expect(macNow).toEqual(phoneNow);
    expect((await mac.reviews()).projects[source].receipts[0].created).toBe(1_800_000_000_000);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 30000);

test('a note that recorded a scene break where it was heard never stops this device taking or sending', async () => {
  // 2026-11-26: after scene breaks came into Jace 3, the phone's notes recorded `open` on the voice regions they heard;
  // the sync format refuses it, so v4 never arrived ("Couldn’t load the newer version · unrecognized_keys open").
  const dir = await mkdtemp(join(tmpdir(), 'notes-break-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({
        name: 'Break',
        cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}],
      }),
      ep = app.production.prepare({requestKey: 'break', showId: show.id, title: 'Review', script: 'Maya: Hello.'}),
      source = 'episode:' + ep.id,
      p = {...makeProject(), src: source},
      file = join(dir, 'input.wav');
    await Bun.write(file, Bun.file('studio/assets/trial.wav'));
    const audio = await app.sync.audio.registerFile(file, p.assets[0].duration);
    app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'seed',
        base: null,
        snapshot: {
          format: 1,
          document: packDocument(openDocument(p)),
          review: emptyReview(),
          media: [{src: 'assets/trial.wav', hash: audio.hash, bytes: audio.bytes, duration: audio.duration}],
        },
      },
      true,
    );
    const phone = device(audio),
      mac = device(audio);
    for (const d of [phone, mac])
      expect((await d.call('openProduction', [endpoint, '', ep.id, '', 0, 1])).ok).toBe(true);

    // The phone flags a spot, and its stored note carries a scene-break flag as older builds wrote it.
    await phone.call('captureNote', [source, (await phone.project()).revision, 1, 1, 1, 'fix', false, false, '', '']);
    await phone.call('setMarkerComment', [source, '1', 'Too quiet', 1]);
    const stored = await phone.reviews(),
      heard = stored.projects[source].markers[0].anchor.heard;
    heard.speech = [{start: 0, end: 0.5, open: true}];
    phone.files.set('app:/data/review.json', new TextEncoder().encode(JSON.stringify(stored)));
    wroteBehind(phone.storage, 'app:/data/review.json');

    // The Mac shares an edit; the phone takes it, and still sends its note to the service.
    expect((await mac.call('setGain', [source, '1', 0.5])).ok).toBe(true);
    expect(await mac.call('autoSync', [source, endpoint, '', false])).toMatchObject({ok: true, action: 'shared'});
    expect(await phone.call('autoSync', [source, endpoint, '', false])).toMatchObject({ok: true, action: 'updated'});
    expect((await phone.reviews()).projects[source].markers[0].anchor.heard.speech).toEqual([{start: 0, end: 0.5}]);
    expect((await phone.call('deliverNotes', [source, endpoint, TOKEN, 'phone'])).error).toBe('');
    expect(await mac.call('pullNotes', [source, endpoint, TOKEN, 1_800_000_000_000])).toMatchObject({changed: 1});
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 30000);

test('a note heard across a scene break records its voice timing without the break flag', () => {
  const base = makeProject(),
    bed = {fadeIn: 0, fadeOut: 0, duck: {floor: 0.3, attack: 0.1, release: 0.5}},
    p = {
      ...base,
      // The last clip plays as a ducked bed, so the mix schedules voice regions; a scene break follows the first line.
      segments: base.segments.map((s, i, all) => (i === all.length - 1 ? {...s, role: 'music' as const, mix: bed} : s)),
      markers: [{id: 'g', kind: 'gap' as const, at: 5.2, label: '', gap: 0.5}],
    };
  expect(mergedSpeech(p)[0].open).toBe(true);
  const heard = capturedMix(p, 4.5, 6, '');
  expect(heard.speech?.length).toBeGreaterThan(0);
  expect(heard.speech?.some(s => 'open' in s)).toBe(false);
});
