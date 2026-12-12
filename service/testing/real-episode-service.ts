/**
 * A stand-in service process seeded with a real episode document, for timing the app's turns on real-size data
 * (autosync-turns.perf.test.ts). Run apart from the test so its own work never counts in the app's turns.
 *
 *   bun service/testing/real-episode-service.ts <studio.db copy>
 *
 * Reads the document a device keeps in app:/data/studio.db and that episode's notes, points them at a new episode,
 * registers silent audio of each recording's length, publishes them as the head, and prints one JSON line:
 * {endpoint, episode, source, media, chunks} (`chunks`: each recording's part hashes). SIGTERM stops it.
 */
import {Database} from 'bun:sqlite';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {currentProject} from '../../studio/model';
import {createService} from '../server';
import {packDocument, unpackDocument} from '../../studio/document-codec';
import {emptyReview, type Review} from '../../studio/review';
import {snapshotRecordings} from '../../studio/sync-format';
import {withoutHeardBreaks} from '../../studio/review-audio';
import type {PackedDocument} from '../../studio/document-codec';

const POOLS = ['clips', 'layouts', 'assetLists', 'assets', 'bins'] as const;
export async function realEpisode(path: string) {
  const db = new Database(path, {readonly: true}),
    header = db.query("SELECT body FROM doc_meta WHERE k = 'document'").get() as {body: string},
    packed = {...JSON.parse(header.body), states: []} as unknown as PackedDocument;
  for (const kind of POOLS) (packed as Record<string, unknown>)[kind] = {};
  for (const row of db.query('SELECT body FROM doc_states ORDER BY seq').all() as {body: string}[])
    packed.states.push(JSON.parse(row.body));
  for (const row of db.query('SELECT kind, ref, body FROM doc_pool').all() as {
    kind: string;
    ref: string;
    body: string;
  }[])
    (packed[row.kind as (typeof POOLS)[number]] as Record<string, unknown>)[row.ref] = JSON.parse(row.body);

  // The episode's notes and receipts, as review-store.ts loads them.
  const episodeSource = unpackDocument(packed).states.at(-1)!.project.src,
    meta = db.query('SELECT body FROM review_meta WHERE source = ?').get(episodeSource) as {body: string} | null,
    review: Review = {...emptyReview(), ...(meta ? JSON.parse(meta.body) : {}), markers: [], receipts: []};
  for (const row of db.query('SELECT body FROM review_notes WHERE source = ? ORDER BY seq').all(episodeSource) as {
    body: string;
  }[])
    review.markers.push(JSON.parse(row.body));
  for (const row of db.query('SELECT body FROM review_receipts WHERE source = ? ORDER BY seq').all(episodeSource) as {
    body: string;
  }[])
    review.receipts!.push(JSON.parse(row.body));
  db.close();
  withoutHeardBreaks(review);
  for (const r of review.receipts ?? []) if (typeof r.created === 'number') r.created = Math.floor(r.created);

  const TOKEN = 'autosync-owner',
    dir = await mkdtemp(join(tmpdir(), 'real-episode-')),
    app = createService({dir, token: TOKEN, providerKeys: {}}),
    show = app.production.saveShow({name: 'Real', cast: [{name: 'Maya', voiceId: 'synthetic', personality: ''}]}),
    ep = app.production.prepare({requestKey: 'real', showId: show.id, title: 'Real', script: 'Maya: Hello.'}),
    source = 'episode:' + ep.id,
    document = unpackDocument(packed);
  for (const state of document.states) state.project = {...state.project, src: source};

  function silence(seconds: number) {
    const rate = 24000,
      bytes = Math.ceil(seconds * rate) * 2,
      out = Buffer.alloc(44 + bytes);
    out.write('RIFF');
    out.writeUInt32LE(bytes + 36, 4);
    out.write('WAVEfmt ', 8);
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);
    out.writeUInt16LE(1, 22);
    out.writeUInt32LE(rate, 24);
    out.writeUInt32LE(rate * 2, 28);
    out.writeUInt16LE(2, 32);
    out.writeUInt16LE(16, 34);
    out.write('data', 36);
    out.writeUInt32LE(bytes, 40);
    // One marked sample, so no two recordings share a hash.
    out.writeUInt32LE(Math.round(seconds * 1000), 44);
    return out;
  }
  const durations = new Map(snapshotRecordings(document, review).map(r => [r.src, r.duration]));
  const media = [],
    chunks: Record<string, string[]> = {};
  for (const [src, duration] of durations) {
    const file = join(dir, 'in-' + media.length + '.wav');
    await Bun.write(file, silence(duration));
    const audio = await app.sync.audio.registerFile(file, duration);
    media.push({src, hash: audio.hash, bytes: audio.bytes, duration});
    chunks[src] = audio.chunks;
  }
  const seed = app.sync.publish(
    {
      episode: ep.id,
      device: crypto.randomUUID(),
      requestKey: 'seed',
      base: null,
      snapshot: {format: 1, document: packDocument(document), review, media},
    },
    true,
  );
  return {
    app,
    token: TOKEN,
    episode: ep.id,
    show: show.id,
    source,
    media,
    chunks,
    seed: seed.version,
    clips: currentProject(document).segments.map(c => c.id),
    close: async () => {
      app.store.db.close();
      await rm(dir, {recursive: true, force: true});
    },
  };
}

if (import.meta.main) {
  const {app, episode, source, media, chunks, close} = await realEpisode(process.argv[2]);
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)});
  process.on('SIGTERM', async () => {
    server.stop(true);
    await close();
    process.exit(0);
  });
  console.log(JSON.stringify({endpoint: server.url.origin, episode, source, media, chunks}));
}
