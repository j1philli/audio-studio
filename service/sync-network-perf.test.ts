/**
 * Focused tests for sync audio batching, publish fast-path, agent inbox dedup, and HTTP gzip compression.
 */
import {expect, test} from 'bun:test';
import {createHash} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createService} from './server';
import {fallbackTopic} from './http/routes';
import {testSqlite} from './testing/test-sqlite';
import {makeProject, openDocument, commit, editGain, peakBins, type Project} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {downloadAudioFiles, prepareSync, publishSync, type SyncHttp} from '../studio/sync-client';
import {syncHttp} from '../studio/app-service';
import {openPublishedEpisode} from '../studio/app-activation';
import {refreshAgentInbox} from '../studio/app-agent';
import {contextProject} from '../studio/proposals';
import {retryTiming} from '../studio/net-retry';
import type {NativeModule, Storage, Store} from '../studio/app.contract.d.ts';

const TOKEN = 'sync-net-perf-owner';
const store = {get: () => TOKEN, set: () => {}} as unknown as Store;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function makeWav(samples: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples * 2),
    view = new DataView(bytes.buffer),
    ascii = (off: number, s: string) => {
      for (let i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
    };
  ascii(0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 24000, true);
  view.setUint32(28, 48000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++) view.setInt16(44 + i * 2, Math.round(Math.sin((i + seed * 19) / 11) * 4000), true);
  return bytes;
}

function memoryStorage() {
  const files = new Map<string, Uint8Array>();
  const storage = {
    sqlite: testSqlite(files),
    fs: {
      readFile: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing ' + p), {code: 'ENOENT'});
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
      atomicWriteFile: async (p: string, b: Uint8Array) => void files.set(p, b.slice()),
      flock: async () => ({unlock: async () => {}}),
      rm: async (p: string) => void files.delete(p),
      stat: async (p: string) => {
        const b = files.get(p);
        if (!b) throw Object.assign(new Error('Missing'), {code: 'ENOENT'});
        return {size: b.length, modifiedMs: Date.now()};
      },
    },
  } as unknown as Storage;
  return {files, storage};
}

test('POST /v1/sync/audio/manifests batches ready/unready/absent states, enforces owner-only access, and is quiet', async () => {
  expect(fallbackTopic('/v1/sync/audio/manifests')).toBeNull();
  const dir = await mkdtemp(join(tmpdir(), 'sync-manifests-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    origin = server.url.origin;
  try {
    const wavA = makeWav(2400, 1),
      wavB = makeWav(2400, 2),
      pathA = join(dir, 'a.wav');
    await Bun.write(pathA, wavA);
    const readyA = await app.sync.audio.registerFile(pathA, 0.1),
      hashB = sha(wavB),
      missing = 'f'.repeat(64);
    await app.sync.audio.begin({hash: hashB, bytes: wavB.length, duration: 0.1, chunks: [hashB]}, true);

    const res = await fetch(`${origin}/v1/sync/audio/manifests`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({hashes: [readyA.hash, hashB, missing, readyA.hash]}),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {items: Record<string, {url?: string}>};
    expect(Object.keys(body.items).sort()).toEqual([readyA.hash, hashB].sort());
    expect(body.items[readyA.hash]).toMatchObject({
      hash: readyA.hash,
      bytes: wavA.length,
      ready: true,
      chunks: readyA.chunks,
    });
    expect(body.items[readyA.hash].url).toContain(`/v1/sync/audio/${readyA.hash}/file`);
    expect(body.items[hashB]).toMatchObject({hash: hashB, bytes: wavB.length, ready: false});
    expect(body.items[hashB].url).toBeUndefined();
    expect(body.items[missing]).toBeUndefined();

    // Scoped agent tokens cannot probe audio manifests (SEC-7).
    const agent = app.agentTokens.issue({label: 'Scoped', scopes: ['read', 'propose'], days: 1});
    const denied = await fetch(`${origin}/v1/sync/audio/manifests`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${agent.token}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({hashes: [readyA.hash]}),
    });
    expect(denied.status).toBe(403);

    // Invalid payloads are rejected.
    const empty = await fetch(`${origin}/v1/sync/audio/manifests`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({hashes: []}),
    });
    expect(empty.status).toBe(400);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('publishSync skips already-ready recordings via batch check, uploads unready ones, and falls back on 404', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-pub-batch-')),
    app = createService({dir, token: TOKEN, providerKeys: {}});
  let blockManifests = false;
  const requests: string[] = [];
  const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: req => {
        const path = new URL(req.url).pathname;
        requests.push(`${req.method} ${path}`);
        if (blockManifests && path === '/v1/sync/audio/manifests')
          return Response.json({error: 'Sync action not found.'}, {status: 404});
        return app.fetch(req);
      },
    }),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({
        name: 'Batch Publish',
        cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}],
      }),
      ep = app.production.prepare({
        requestKey: 'pub-batch',
        showId: show.id,
        title: 'Multi-rec',
        script: 'Maya: One.\nMaya: Two.\nMaya: Three.',
      }),
      source = 'episode:' + ep.id;

    // 3 recordings: first 2 already on server, 3rd is brand-new on device.
    const recs = await Promise.all(
      [1, 2, 3].map(async i => {
        const raw = makeWav(2400, i),
          hash = sha(raw),
          src = `app:/data/recordings/10000000-0000-4000-8000-${String(i).padStart(12, '0')}.wav`;
        if (i <= 2) {
          const p = join(dir, `r${i}.wav`);
          await Bun.write(p, raw);
          await app.sync.audio.registerFile(p, 0.1);
        }
        return {src, hash, bytes: raw.length, duration: 0.1, chunks: [hash], raw};
      }),
    );
    const bySrc = new Map(recs.map(r => [r.src, r]));
    const project: Project = {
      ...makeProject(),
      src: source,
      duration: 0.3,
      assets: recs.map((r, i) => ({id: String(i + 1), src: r.src, duration: 0.1, bins: peakBins([0.5], 0.1)})),
      segments: recs.map((_r, i) => ({
        id: String(i + 1),
        speaker: 'Maya',
        text: `Line ${i + 1}`,
        assetId: String(i + 1),
        start: i * 0.1,
        end: (i + 1) * 0.1,
        sourceStart: 0,
        sourceEnd: 0.1,
        gain: 1,
      })),
    };
    const m = memoryStorage();
    let syncHashCalls: string[] = [],
      changed = false;
    const native = {
      available: true,
      later: async (req: {op: string; src: string; expectedHash?: string}) => {
        if (req.op === 'syncHash') {
          if (changed && req.expectedHash === recs[0].hash)
            return {ok: false, error: 'Local audio changed since preparation.'};
          syncHashCalls.push(req.src);
          const r = bySrc.get(req.src)!;
          return {ok: true, src: r.src, hash: r.hash, bytes: r.bytes, duration: r.duration, chunks: r.chunks};
        }
        if (req.op === 'syncUploadPart') {
          const r = bySrc.get(req.src)!,
            partPath = `app:/data/sync-transfers/upload/${r.hash}-0.part`;
          m.files.set(partPath, r.raw);
          return {ok: true, path: partPath, bytes: r.bytes};
        }
        return {ok: true};
      },
    } as unknown as NativeModule;
    const conn = await syncHttp(endpoint, TOKEN, store);
    // Custom http wrapper that attaches file bytes for exactBodyFrom in Bun tests.
    const http = Object.assign(
      (path: string, init: Parameters<SyncHttp>[1] = {}) => {
        if (init.exactBodyFrom) {
          const body = m.files.get(init.exactBodyFrom)!.slice();
          const {exactBodyFrom: _, ...rest} = init;
          return conn.http(path, {...rest, body});
        }
        return conn.http(path, init);
      },
      {direct: conn.http.direct},
    );

    // 1. Publish with 2 ready + 1 new recording: only the third needs an upload.
    const doc1 = openDocument(project);
    await prepareSync(m.storage, conn.service, source, doc1, emptyReview(), 'Initial', http, native);
    syncHashCalls = [];
    requests.length = 0;
    const first = await publishSync(m.storage, conn.service, source, http, native);
    expect(first.published).toBe(true);
    expect(syncHashCalls).toHaveLength(3);
    expect(requests.filter(r => r === 'POST /v1/sync/audio/manifests')).toHaveLength(1);
    expect(requests.filter(r => r === 'POST /v1/sync/uploads')).toHaveLength(1);

    // 2. Subsequent edit publish with all 3 ready: one batch check, no upload requests.
    const doc2 = commit(doc1, editGain(project, '1', 0.5), 'Edit 1');
    await prepareSync(m.storage, conn.service, source, doc2, emptyReview(), 'Edit 1', http, native);
    // The local file can change after preparation, even if the cloud copy is intact.
    changed = true;
    requests.length = 0;
    await expect(publishSync(m.storage, conn.service, source, http, native)).rejects.toThrow('Local audio changed');
    expect(requests).toEqual(['POST /v1/sync/audio/manifests']);
    changed = false;
    syncHashCalls = [];
    requests.length = 0;
    const second = await publishSync(m.storage, conn.service, source, http, native);
    expect(second.published).toBe(true);
    expect(syncHashCalls).toHaveLength(3);
    expect(requests).toEqual(['POST /v1/sync/audio/manifests', `POST /v1/sync/episodes/${ep.id}/publish`]);

    // 3. Older server (404 on /manifests) falls back cleanly to per-recording POST /v1/sync/uploads.
    blockManifests = true;
    const doc3 = commit(doc2, editGain(project, '2', 0.6), 'Edit 2');
    await prepareSync(m.storage, conn.service, source, doc3, emptyReview(), 'Edit 2', http, native);
    syncHashCalls = [];
    requests.length = 0;
    const third = await publishSync(m.storage, conn.service, source, http, native);
    expect(third.published).toBe(true);
    expect(syncHashCalls).toHaveLength(3);
    expect(requests.filter(r => r === 'POST /v1/sync/uploads')).toHaveLength(3);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('downloadAudioFiles preserves server not_ready error when one batched recording is unready', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-dl-err-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin;
  try {
    const wavA = makeWav(2400, 1),
      wavB = makeWav(2400, 2),
      pathA = join(dir, 'a.wav');
    await Bun.write(pathA, wavA);
    const readyA = await app.sync.audio.registerFile(pathA, 0.1),
      hashB = sha(wavB);
    await app.sync.audio.begin({hash: hashB, bytes: wavB.length, duration: 0.1, chunks: [hashB]}, true);

    const m = memoryStorage(),
      conn = await syncHttp(endpoint, TOKEN, store),
      native = {available: true, later: async () => ({ok: false, error: 'absent'})} as unknown as NativeModule;
    await expect(
      downloadAudioFiles(
        m.storage,
        [
          {
            src: 'app:/data/recordings/10000000-0000-4000-8000-000000000001.wav',
            hash: readyA.hash,
            bytes: readyA.bytes,
            duration: 0.1,
          },
          {
            src: 'app:/data/recordings/10000000-0000-4000-8000-000000000002.wav',
            hash: hashB,
            bytes: wavB.length,
            duration: 0.1,
          },
        ],
        conn.http,
        native,
      ),
    ).rejects.toThrow('This cloud audio is not available yet.');
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('syncHttp retries transient network failures on read-only POST /v1/sync/audio/manifests', async () => {
  const savedDelays = retryTiming.delays;
  retryTiming.delays = [1, 1];
  const dir = await mkdtemp(join(tmpdir(), 'sync-retry-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    endpoint = server.url.origin;
  const origFetch = globalThis.fetch;
  let attempts = 0;
  try {
    globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/sync/audio/manifests') && ++attempts === 1)
        throw new TypeError('Failed to fetch — The network connection was lost.');
      return origFetch(input, init);
    }, origFetch) as typeof fetch;
    const conn = await syncHttp(endpoint, TOKEN, store);
    const res = await conn.http('/v1/sync/audio/manifests', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({hashes: ['a'.repeat(64)]}),
    });
    expect(res.status).toBe(200);
    expect(attempts).toBe(2);
  } finally {
    globalThis.fetch = origFetch;
    retryTiming.delays = savedDelays;
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('HTTP handler gzips large JSON responses when accepted and leaves audio/SSE/uncompressed clients untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-gzip-')),
    app = createService({dir, token: TOKEN, providerKeys: {}});
  try {
    const show = app.production.saveShow({
        name: 'Gzip Show',
        cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}],
      }),
      ep = app.production.prepare({requestKey: 'gz', showId: show.id, title: 'Big', script: 'Maya: Hello.'}),
      wav = makeWav(2400, 1),
      wavPath = join(dir, 'a.wav');
    await Bun.write(wavPath, wav);
    const reg = await app.sync.audio.registerFile(wavPath, 0.1),
      project: Project = {
        ...makeProject(),
        src: 'episode:' + ep.id,
        duration: 0.1,
        assets: [{id: '1', src: 'assets/trial.wav', duration: 0.1, bins: peakBins(Array(480).fill(0.5), 0.1)}],
        segments: [
          {
            id: '1',
            speaker: 'Maya',
            text: 'Hello '.repeat(200),
            assetId: '1',
            start: 0,
            end: 0.1,
            sourceStart: 0,
            sourceEnd: 0.1,
            gain: 1,
          },
        ],
      };
    const published = app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'gz-seed',
        base: null,
        snapshot: {
          format: 1,
          document: packDocument(openDocument(project)),
          review: emptyReview(),
          media: [{src: 'assets/trial.wav', hash: reg.hash, bytes: reg.bytes, duration: reg.duration}],
        },
      },
      true,
    );

    const versionUrl = `http://127.0.0.1:4318/v1/sync/versions/${published.version}`;
    const plain = await app.fetch(new Request(versionUrl, {headers: {Authorization: `Bearer ${TOKEN}`}}));
    expect(plain.headers.get('content-encoding')).toBeNull();
    expect(plain.headers.get('vary')).toContain('Accept-Encoding');
    const rawBytes = new Uint8Array(await plain.arrayBuffer());

    const zipped = await app.fetch(
      new Request(versionUrl, {headers: {Authorization: `Bearer ${TOKEN}`, 'Accept-Encoding': 'gzip, deflate'}}),
    );
    expect(zipped.headers.get('content-encoding')).toBe('gzip');
    expect(zipped.headers.get('vary')).toContain('Accept-Encoding');
    const gzBytes = new Uint8Array(await zipped.arrayBuffer());
    expect(gzBytes.byteLength).toBeLessThan(rawBytes.byteLength / 3);
    expect(new TextDecoder().decode(Bun.gunzipSync(gzBytes))).toBe(new TextDecoder().decode(rawBytes));

    // Explicit gzip;q=0 opts out.
    const optOut = await app.fetch(
      new Request(versionUrl, {headers: {Authorization: `Bearer ${TOKEN}`, 'Accept-Encoding': 'gzip;q=0'}}),
    );
    expect(optOut.headers.get('content-encoding')).toBeNull();

    // Binary audio parts are never compressed even when Accept-Encoding: gzip is sent.
    const audioPart = await app.fetch(
      new Request(`http://127.0.0.1:4318/v1/sync/audio/${reg.hash}/parts/0`, {
        headers: {Authorization: `Bearer ${TOKEN}`, 'Accept-Encoding': 'gzip'},
      }),
    );
    expect(audioPart.headers.get('content-encoding')).toBeNull();
    expect((await audioPart.arrayBuffer()).byteLength).toBe(wav.length);
    const events = await app.fetch(
      new Request('http://127.0.0.1:4318/v1/events', {
        headers: {Authorization: `Bearer ${TOKEN}`, 'Accept-Encoding': 'gzip'},
      }),
    );
    expect(events.headers.get('content-type')).toContain('text/event-stream');
    expect(events.headers.get('content-encoding')).toBeNull();
    await events.body?.cancel();
  } finally {
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});

test('refreshAgentInbox skips unchanged proposals on repeat sync and refetches changed ones', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-inbox-perf-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    detailCalls: string[] = [];
  const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: req => {
        const path = new URL(req.url).pathname;
        if (path.startsWith('/v1/agent/proposals/')) detailCalls.push(path);
        return app.fetch(req);
      },
    }),
    endpoint = server.url.origin;
  try {
    const show = app.production.saveShow({
        name: 'Inbox Show',
        cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}],
      }),
      ep = app.production.prepare({requestKey: 'ib', showId: show.id, title: 'Ep', script: 'Maya: Hi.'}),
      source = 'episode:' + ep.id,
      wav = makeWav(2400, 1),
      wavPath = join(dir, 'a.wav');
    await Bun.write(wavPath, wav);
    const reg = await app.sync.audio.registerFile(wavPath, 0.1),
      project: Project = {
        ...makeProject(),
        src: source,
        duration: 0.1,
        assets: [{id: '1', src: 'assets/trial.wav', duration: 0.1, bins: peakBins([0.5], 0.1)}],
        segments: [
          {
            id: '1',
            speaker: 'Maya',
            text: 'Hi.',
            assetId: '1',
            start: 0,
            end: 0.1,
            sourceStart: 0,
            sourceEnd: 0.1,
            gain: 1,
          },
        ],
      };
    app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'ib-seed',
        base: null,
        snapshot: {
          format: 1,
          document: packDocument(openDocument(project)),
          review: emptyReview(),
          media: [{src: 'assets/trial.wav', hash: reg.hash, bytes: reg.bytes, duration: reg.duration}],
        },
      },
      true,
    );
    const ctx = app.agents.saveContext({
      episode: ep.id,
      client: 'test',
      requestKey: 'ctx-1',
      project: contextProject(project),
    });
    const proposals = [0.4, 0.5, 0.6, 0.7].map((gain, i) =>
      app.agents.propose({
        context: ctx.id,
        requestKey: `p-${i}`,
        label: `Gain ${i}`,
        explanation: 'Tweak gain.',
        operations: [{kind: 'gain', clip: '1', gain}],
      }),
    );

    const m = memoryStorage();
    m.files.set('assets/trial.wav', wav);
    const native = {
      available: true,
      later: async () => ({
        ok: true,
        hash: reg.hash,
        bytes: reg.bytes,
        duration: reg.duration,
        chunks: reg.chunks,
      }),
    } as unknown as NativeModule;
    await openPublishedEpisode(m.storage, source, endpoint, TOKEN, store, native);

    // First sync fetches all 4 proposals.
    detailCalls.length = 0;
    await refreshAgentInbox(m.storage, source, endpoint, TOKEN, store, 'stamp', true);
    expect(detailCalls).toHaveLength(4);

    // Repeat sync with no changes makes 0 per-proposal detail requests.
    detailCalls.length = 0;
    await refreshAgentInbox(m.storage, source, endpoint, TOKEN, store, 'stamp', true);
    expect(detailCalls).toHaveLength(0);

    // Changing one proposal's status on the service refetches only that proposal.
    app.agents.decide({
      proposal: proposals[0].id,
      requestKey: 'reject-0',
      choice: 'rejected',
      revision: null,
      result: null,
    });
    detailCalls.length = 0;
    await refreshAgentInbox(m.storage, source, endpoint, TOKEN, store, 'stamp', true);
    expect(detailCalls).toEqual([`/v1/agent/proposals/${proposals[0].id}`]);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
