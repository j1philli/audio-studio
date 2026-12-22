/**
 * A stand-in service on 127.0.0.1:4318 (inside the app's test grant) for studio/long-open.test.contract:
 * one cloud show with one ready episode ("Jace Beleren, Part 2") whose open takes a long time: many
 * speech lines, then music beds downloaded in 4 MiB parts. No real service, provider or credit is used.
 *
 *   bun studio/tools/long-open-fixture.ts            (from the repository root; SIGINT/SIGTERM stops it)
 *
 * Knobs (environment): LINES (68), MUSIC (beds, 3), MUSIC_SECONDS (each bed, 120 = 5.8 MB, 2 parts),
 * PART_DELAY_MS (real time each part waits, 0), LINE_DELAY_MS (each line, 0), HOLD_PART (the Nth part
 * request, from 1, is held until GET /control/release or HOLD_MS passes; 0 = none), HOLD_MS (600000),
 * MANIFEST (a real `GET /v1/episodes/{id}` reply to serve instead of the generated one), MUSIC_RATE and
 * MUSIC_CHANNELS (a MANIFEST's beds: 8000 Hz mono by default; 48000 and 2 serve them at their real size),
 * STREAM_MBPS (each reply's body is paced to this many MB/s per connection, 0 = unpaced).
 * ARCHIVE=1 serves a service that archives (DEV-43): the library says so and carries archive fields, and
 * `POST /v1/episodes/{id}/archive` and `/unarchive` answer as the service does (nothing held). It also deletes
 * (`POST /v1/episodes/{id}/delete`; the library then lists the id in `deleted`), and answers the archive prune's
 * `POST /v1/sync/audio/{hash}/repair` for any audio it served (ready, with its bytes).
 * `GET /control/counts` and the log's last line say when the first and the last audio request were
 * answered (`spanMs`): the open's download time as the service saw it.
 *
 * SYNC=1 adds episode sync with agent edits (docs/implementation-reviews/agent-edits/resolution.md): the
 * service's own CloudVersions and AgentEdits over an in-memory database, so history, pending, apply, revert
 * and dismiss answer exactly as the service would. Audio uploads are taken as already there. Agent work is
 * made on cue (no credential needed, 127.0.0.1 only):
 *   GET /control/agent?kind=auto      Grokbot (applies automatically) names retakes and sets master −6 dB
 *   GET /control/agent?kind=wait      Claude (its edits wait) lowers the music beds 3 dB
 *   GET /control/agent?kind=overlap   the owner's iPhone changes a line's level, then Grokbot changes the
 *                                     same line from the version before: it waits as an overlap
 *   GET /control/sync                 the head, the versions and what waits (for the log)
 * LIVE=1 serves the live feed (`GET /v1/events`, docs/LIVE-SYNC.md), so the app is on its live path instead of the
 * fallback polls. GET /control/poke?topic=library (or episode:{id}/notes, …; more than one `topic` is one change)
 * sends a change to every open stream.
 * AGENT_SCRIPT (e.g. "auto,wait|overlap") does those kinds, in order, as soon as a device first shares the
 * episode; each later stage (after a "|") runs STAGE_DELAY_MS (15000) after the owner's next Apply lands something. A contract test
 * or an agent drive (studio/tools/versions.repro.contract) has no way to call /control itself.
 */
import {createHash} from 'node:crypto';
import {Database} from 'bun:sqlite';
import {CloudVersions} from '../../service/sync';
import {AgentEdits} from '../../service/sync-edits';
import {commit, currentProject, openDocument, type Project} from '../model';
import {packDocument} from '../document-codec';
import type {CloudSnapshot} from '../sync-format';

const SHOW = '40000000-0000-4000-8000-000000000002',
  EPISODE = '40000000-0000-4000-8000-000000000001',
  TOKEN = 'long-open-only',
  CHUNK = 4 * 1024 * 1024;
const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== '' && process.env[name] !== undefined ? v : fallback;
};
const LINES = num('LINES', 68),
  MUSIC = num('MUSIC', 3),
  MUSIC_SECONDS = num('MUSIC_SECONDS', 120),
  PART_DELAY_MS = num('PART_DELAY_MS', 0),
  LINE_DELAY_MS = num('LINE_DELAY_MS', 0),
  HOLD_PART = num('HOLD_PART', 0),
  HOLD_MS = num('HOLD_MS', 600000),
  MUSIC_RATE = num('MUSIC_RATE', 8000),
  MUSIC_CHANNELS = num('MUSIC_CHANNELS', 1),
  STREAM_MBPS = num('STREAM_MBPS', 0),
  ARCHIVE = num('ARCHIVE', 0) === 1,
  LIVE = num('LIVE', 0) === 1,
  LINE_SECONDS = 1;

/** Mono PCM16 silence with one marked sample, so no two beds share a hash. */
function wav(seconds: number, seed: number, rate = 24000, channels = 1) {
  const samples = Math.round(seconds * rate),
    bytes = samples * 2 * channels,
    out = Buffer.alloc(44 + bytes);
  out.write('RIFF');
  out.writeUInt32LE(bytes + 36, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(rate, 24);
  out.writeUInt32LE(rate * 2 * channels, 28);
  out.writeUInt16LE(2 * channels, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(bytes, 40);
  out.writeInt16LE(seed + 1, 44);
  return out;
}
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const uuid = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;

const credit = (id: string) => ({
  id,
  catalog: 'owner' as const,
  title: 'Bed',
  creator: 'House band',
  source: '',
  license: 'Library blanket',
  licenseVersion: '',
  licenseURL: '',
  attribution: 'Music by the House band',
  retrieved: 1,
  ownerLicense: {licensor: 'Label', name: 'Library blanket', type: 'library' as const, excerpt: 'Podcast use.'},
});
const MANIFEST = process.env.MANIFEST || '';
type Bed = {id: string; body: Buffer; hash: string; chunks: string[]; duration: number};
const bedOf = (id: string, body: Buffer, rate: number, channels = 1): Bed => {
  const chunks: string[] = [];
  for (let at = 0; at < body.length; at += CHUNK) chunks.push(sha(body.subarray(at, at + CHUNK)));
  return {id, body, hash: sha(body), chunks, duration: (body.length - 44) / (rate * 2 * channels)};
};
/** Each line's recording by job id: the manifest's duration (verifyDownload allows 0.05 s). */
const lineAudio = new Map<string, number>();
const lineCache = new Map<string, Buffer>();
let beds: Bed[], manifest: any;
if (MANIFEST) {
  // A real `GET /v1/episodes/{id}` reply, served as it is except: its episode and show ids become this
  // fixture's (so the test's row ids hold), and each music item's audio is a generated WAV of the item's
  // duration (MUSIC_RATE, MUSIC_CHANNELS), with its hash, bytes, parts and duration set to match.
  manifest = JSON.parse(await Bun.file(MANIFEST).text());
  manifest.id = EPISODE;
  manifest.show = {...manifest.show, id: SHOW};
  for (const l of manifest.lines) lineAudio.set(l.jobId, l.project.duration);
  beds = manifest.music.map((m: any, i: number) =>
    bedOf(m.id, wav(m.duration, i + 1, MUSIC_RATE, MUSIC_CHANNELS), MUSIC_RATE, MUSIC_CHANNELS),
  );
  manifest.music = manifest.music.map((m: any, i: number) => ({
    ...m,
    duration: beds[i].duration,
    audio: {...m.audio, hash: beds[i].hash, bytes: beds[i].body.length, duration: beds[i].duration, chunks: beds[i].chunks},
  }));
} else {
  beds = Array.from({length: MUSIC}, (_, i) => bedOf(uuid('41000000', i + 1), wav(MUSIC_SECONDS, i + 1), 24000));
  const jobs = Array.from({length: LINES}, (_, i) => uuid('42000000', i + 1));
  for (const j of jobs) lineAudio.set(j, LINE_SECONDS);
  manifest = {
    id: EPISODE,
    title: 'Jace Beleren, Part 2',
    show: {id: SHOW, name: 'Long Open Show'},
    status: 'ready_for_review',
    pause: 0,
    audioRevision: 0,
    lines: jobs.map((job, i) => ({
      id: String(i + 1),
      speaker: i % 2 ? 'Eli' : 'Maya',
      text: `Line ${i + 1}`,
      jobId: job,
      originalJobId: job,
      project: {duration: LINE_SECONDS, peaks: [0.5]},
    })),
    music: beds.map(b => ({
      id: b.id,
      src: `app:/data/recordings/${b.id}.wav`,
      duration: b.duration,
      peaks: [0.1, 0.2],
      credit: credit(b.id),
      audio: {hash: b.hash, bytes: b.body.length, duration: b.duration, chunks: b.chunks},
    })),
  };
}
const manifestText = JSON.stringify(manifest);
const library = {
  shows: [{id: SHOW, revision: 1, name: manifest.show.name, cast: []}],
  episodes: [
    {
      id: EPISODE,
      title: manifest.title,
      showId: SHOW,
      showName: manifest.show.name,
      status: 'ready_for_review',
      lineCount: manifest.lines.length,
      completed: manifest.lines.length,
      reserved: 0,
      created: 1,
      ...(ARCHIVE ? {archived: false, archivedAt: null as number | null, archivedBy: null as string | null} : {}),
    },
  ],
  ...(ARCHIVE ? {archiving: true, deleted: [] as string[]} : {}),
};

const counts = {lines: 0, meta: 0, parts: 0, manifest: 0, feedback: 0, other: 0, firstAudio: 0, lastAudio: 0, spanMs: 0};
/** An audio reply (a line or a part) is about to be sent. */
const answered = () => {
  const now = Date.now();
  counts.firstAudio ||= now;
  counts.lastAudio = now;
  counts.spanMs = now - counts.firstAudio;
};
let parts = 0,
  release: (() => void) | undefined;
const wait = (ms: number) => (ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve());
/** A reply body, paced to STREAM_MBPS in 256 KiB pieces when it is set. */
function paced(body: Uint8Array, type: string) {
  if (STREAM_MBPS <= 0) return new Response(body, {headers: {'Content-Type': type}});
  const piece = 256 * 1024,
    stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let at = 0; at < body.length; at += piece) {
          const slice = body.subarray(at, at + piece);
          await wait((slice.length / (STREAM_MBPS * 1e6)) * 1000);
          controller.enqueue(slice);
        }
        controller.close();
      },
    });
  return new Response(stream, {headers: {'Content-Type': type, 'Content-Length': String(body.length)}});
}
const HANDOFF_AT = num('HANDOFF_AT', 600);
const otherNotes = [
  {
    entityId: 'aaaaaaaa-0000-4000-8000-000000000001',
    at: 125,
    end: 125,
    kind: 'fix',
    comment: 'Made on the phone',
    version: 2,
    deleted: false,
    anchor: null,
    seq: 1,
    updatedBy: 'other-device',
  },
];
let spot: object | null = HANDOFF_AT
  ? {
      clientId: 'other-device',
      at: HANDOFF_AT,
      playing: false,
      selected: '',
      mode: 'listen',
      rangeStart: 0,
      rangeEnd: 0,
      reviewRange: false,
      updated: Date.now(),
    }
  : null;
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);

// ---- episode sync with agent edits (SYNC=1) ----------------------------------------------------------------
const SYNC = process.env.SYNC === '1',
  SERVER_DEVICE = '43000000-0000-4000-8000-000000000001',
  GROKBOT = '43000000-0000-4000-8000-000000000002',
  CLAUDE = '43000000-0000-4000-8000-000000000003',
  IPHONE = '43000000-0000-4000-8000-000000000004';
const db = new Database(':memory:');
db.exec(
  'CREATE TABLE agent_connections(id TEXT PRIMARY KEY,label TEXT NOT NULL,auto_apply INTEGER NOT NULL DEFAULT 1,created INTEGER NOT NULL)',
);
db.query('INSERT INTO agent_connections VALUES (?,?,1,?),(?,?,0,?)').run(GROKBOT, 'Grokbot', Date.now() - 86400000, CLAUDE, 'Claude', Date.now() - 3600000);
const versions = new CloudVersions(
    db,
    episode => {
      if (episode !== EPISODE) throw new Error('Episode not found.');
    },
    () => {},
  ),
  edits = new AgentEdits(versions, db, SERVER_DEVICE, device => (device === IPHONE ? 'iPhone' : null));
let agentEdits = 0,
  stage = 0;
const stages = (process.env.AGENT_SCRIPT ?? '').split('|').filter(Boolean);
/** The next AGENT_SCRIPT stage, if any is left. */
function runStage() {
  const kinds = stages[stage];
  if (kinds === undefined) return;
  stage++;
  for (const kind of kinds.split(',')) log(`agent ${kind} ${JSON.stringify(agentWork(kind))}`);
}
/** A new version of `base` changed by `change`, published by `device` (an agent's stays as the service decides). */
function editVersion(base: string, device: string, label: string, change: (p: Project) => Project) {
  const branch = versions.get(base),
    doc = openDocument(branch.snapshot.document),
    after = commit(doc, change(currentProject(doc)), label),
    snapshot: CloudSnapshot = {...branch.snapshot, document: packDocument(after)};
  return versions.publish(
    {episode: EPISODE, device, requestKey: `fixture-${++agentEdits}`, base, label, snapshot},
    device === IPHONE,
  );
}
const speech = (p: Project) => p.segments.filter(c => (c.role ?? 'speech') === 'speech');
function agentWork(kind: string) {
  const head = versions.head(EPISODE);
  if (!head) return {error: 'Open the episode on a device first: nothing is shared yet.'};
  if (kind === 'auto') {
    const made = editVersion(head, GROKBOT, 'Name retakes and master −6 dB', project => {
      const lines = new Set(speech(project).slice(2, 5).map(c => c.id));
      return {
        ...project,
        master: {gainDb: -6},
        segments: project.segments.map(c => (lines.has(c.id) ? {...c, gain: c.gain * 0.8} : c)),
      };
    });
    return {made: made.version, ...edits.propose(made.version, true)};
  }
  if (kind === 'wait') {
    const made = editVersion(head, CLAUDE, 'Music beds 3 dB under speech', project => ({
      ...project,
      segments: project.segments.map(c => (c.role === 'music' ? {...c, gain: c.gain * 0.708} : c)),
    }));
    return {made: made.version, ...edits.propose(made.version, false)};
  }
  if (kind === 'overlap') {
    const line = speech(currentProject(openDocument(versions.get(head).snapshot.document)))[0];
    const phone = editVersion(head, IPHONE, 'Jace Beleren, Part 2', project => ({
      ...project,
      segments: project.segments.map(c => (c.id === line.id ? {...c, gain: 0.5} : c)),
    }));
    edits.recordPublication(phone.version, phone.published);
    const made = editVersion(head, GROKBOT, 'Louder opening line', project => ({
      ...project,
      segments: project.segments.map(c => (c.id === line.id ? {...c, gain: 1.4} : c)),
    }));
    return {phone: phone.version, made: made.version, ...edits.propose(made.version, true)};
  }
  return {error: 'kind is auto, wait or overlap'};
}
/** The episode sync routes the app calls, answered by the service's own classes. */
async function syncRoute(req: Request, path: string, url: URL): Promise<Response | null> {
  const body = async () => (await req.json()) as Record<string, unknown>;
  if (path === '/v1/sync/uploads' && req.method === 'POST') return Response.json({ready: true, present: [], generation: 0});
  const version = /^\/v1\/sync\/versions\/([a-f0-9]{64})$/.exec(path);
  if (version) return Response.json({...versions.get(version[1]), context: null});
  const m = /^\/v1\/sync\/episodes\/([a-f0-9-]{36})(?:\/([a-z]+))?$/.exec(path);
  if (!m || m[1] !== EPISODE) return null;
  const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined;
  switch (`${req.method} ${m[2] ?? ''}`) {
    case 'GET ':
      return Response.json(versions.list(EPISODE, before));
    case 'GET history': {
      const page = versions.list(EPISODE, before);
      return Response.json({...page, items: edits.decorate(EPISODE, page.head, page.items)});
    }
    case 'GET pending':
      return Response.json(edits.pending(EPISODE));
    case 'POST prepare':
      return Response.json({head: versions.head(EPISODE), seed: null, ready: false});
    case 'POST publish':
    case 'POST retain': {
      const result = versions.publish({...(await body()), episode: EPISODE}, m[2] === 'publish');
      edits.recordPublication(result.version, result.published);
      log(`${m[2]} ${result.version.slice(0, 8)} published=${result.published}`);
      if (result.published && stage === 0) runStage();
      return Response.json({...result, context: null});
    }
    case 'POST resolve':
      return Response.json(versions.resolve({...(await body()), episode: EPISODE}));
    case 'POST apply': {
      const result = edits.apply(EPISODE, await body());
      log(`apply ${result.applied.length} stopped=${!!result.stopped}`);
      // The next stage comes a little later, so the device first shows what this apply brought.
      if (result.applied.length && !result.replayed && stage > 0) setTimeout(runStage, num('STAGE_DELAY_MS', 15000));
      return Response.json(result);
    }
    case 'POST revert': {
      const result = edits.revert(EPISODE, await body(), 'Mac');
      log(`revert ${result.reverted}`);
      return Response.json(result);
    }
    case 'POST dismiss':
      return Response.json(edits.dismiss(EPISODE, await body()));
  }
  return null;
}
const connections = () =>
  (db.query('SELECT * FROM agent_connections').all() as {id: string; label: string; auto_apply: number; created: number}[]).map(
    c => ({
      id: c.id,
      label: c.label,
      scopes: ['read', 'propose', 'generate'],
      created: c.created,
      expires: c.created + 30 * 86400000,
      revoked: false,
      resources: null,
      autoApply: c.auto_apply !== 0,
    }),
  );
/** A line recording this fixture served (`/v1/audio/{job}`), by hash, as the sync audio routes answer it: a device's
 * shared version names its line recordings by hash, and reopening an episode downloads them that way (ARCHIVE). */
function servedLine(hash: string): Bed | undefined {
  for (const body of lineCache.values()) if (sha(body) === hash) return bedOf(hash, body, 24000, 1);
  return undefined;
}
/** The live feed's open streams (LIVE=1). Its epoch is new each run and nothing is replayed: a resumed cursor resets. */
const streams = new Set<ReadableStreamDefaultController<Uint8Array>>(),
  epoch = Date.now().toString(16),
  sse = (event: string, data: unknown) =>
    new TextEncoder().encode(`id: ${epoch}:${liveSeq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
let liveSeq = 0;
const toStreams = (bytes: Uint8Array) => {
  for (const s of streams)
    try {
      s.enqueue(bytes);
    } catch {
      streams.delete(s);
    }
};
if (LIVE) setInterval(() => toStreams(new TextEncoder().encode(': keep-alive\n\n')), 20000);
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 4318,
  idleTimeout: 0,
  fetch: async (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path === '/control/release') {
      release?.();
      return Response.json({released: true});
    }
    if (path === '/control/counts') return Response.json(counts);
    if (LIVE && path === '/control/poke') {
      liveSeq++;
      const changes = new URL(req.url).searchParams.getAll('topic').map(topic => ({topic}));
      toStreams(sse('change', {seq: liveSeq, changes}));
      return Response.json({streams: streams.size, changes});
    }
    if (SYNC && path === '/control/agent') {
      const result = agentWork(new URL(req.url).searchParams.get('kind') ?? '');
      log(`agent ${JSON.stringify(result)}`);
      return Response.json(result);
    }
    if (SYNC && path === '/control/sync')
      return Response.json({
        head: versions.head(EPISODE),
        versions: versions.list(EPISODE).items.length,
        pending: edits.pending(EPISODE).count,
      });
    if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) {
      log(`401 ${req.method} ${path}`);
      return Response.json({error: 'Unauthorized'}, {status: 401});
    }
    if (LIVE && path === '/v1/events') {
      const resumed = new URL(req.url).searchParams.has('since');
      let own: ReadableStreamDefaultController<Uint8Array>;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            own = controller;
            streams.add(own);
            own.enqueue(sse('hello', {epoch, seq: liveSeq}));
            if (resumed) own.enqueue(sse('reset', {epoch, seq: liveSeq}));
            log(`events ${resumed ? 'resumed' : 'opened'}`);
          },
          cancel: () => void streams.delete(own),
        }),
        {headers: {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store'}},
      );
    }
    if (path === '/v1/library') {
      // Each test connects first: its hold counts from its own first part.
      parts = 0;
      return Response.json(library);
    }
    const removal = ARCHIVE && req.method === 'POST' ? /^\/v1\/episodes\/([a-f0-9-]{36})\/delete$/.exec(path) : null;
    if (removal) {
      const at = library.episodes.findIndex(e => e.id === removal[1]);
      if (at < 0) return Response.json({error: 'Episode not found', code: 'not_found'}, {status: 404});
      library.episodes.splice(at, 1);
      library.deleted!.unshift(removal[1]);
      log(`delete ${removal[1]}`);
      return Response.json({deleted: true, released: []});
    }
    const repair = ARCHIVE && req.method === 'POST' ? /^\/v1\/sync\/audio\/([a-f0-9]{64})\/repair$/.exec(path) : null;
    if (repair) {
      const body = [...beds.map(b => b.body), ...lineCache.values()].find(b => sha(b) === repair[1]);
      log(`repair ${repair[1].slice(0, 8)} ${body ? 'ready' : 'missing'}`);
      return Response.json(body ? {ready: true, bytes: body.length} : {ready: false, bytes: 0});
    }
    const archive = ARCHIVE && req.method === 'POST' ? /^\/v1\/episodes\/([a-f0-9-]{36})\/(archive|unarchive)$/.exec(path) : null;
    if (archive) {
      const episode = library.episodes.find(e => e.id === archive[1]);
      if (!episode) return Response.json({error: 'Episode not found', code: 'not_found'}, {status: 404});
      const archived = archive[2] === 'archive',
        changed = episode.archived !== archived;
      if (changed) Object.assign(episode, archived ? {archived, archivedAt: Date.now(), archivedBy: 'Owner'} : {archived, archivedAt: null, archivedBy: null});
      log(`${archive[2]} ${episode.id}${changed ? '' : ' (unchanged)'}`);
      const {archivedAt, archivedBy} = episode;
      return Response.json({episodeId: episode.id, archived, archivedAt, archivedBy, changed, heldCredits: 0, heldProviderMicroUSD: 0});
    }
    // The episode's draft (its script and show), which opening an episode that has a cloud version reads.
    if (path === `/v1/sync/drafts/${EPISODE}`)
      return Response.json({
        id: EPISODE,
        title: manifest.title,
        script: manifest.lines.map((l: {speaker: string; text: string}) => `${l.speaker}: ${l.text}`).join('\n'),
        pause: manifest.pause ?? 0,
        show: {id: SHOW, revision: 1, name: manifest.show.name, cast: []},
      });
    if (path === '/v1/status') return Response.json({connected: true, budget: 10000, reserved: 0});
    if (path === '/v1/providers') return Response.json({providers: []});
    if (SYNC && path.startsWith('/v1/sync/') && !/\/v1\/sync\/audio\//.test(path)) {
      try {
        const answer = await syncRoute(req, path, new URL(req.url));
        if (answer) return answer;
      } catch (error) {
        const e = error as {status?: number; code?: string; message: string};
        log(`sync error ${req.method} ${path}: ${e.message}`);
        return Response.json({error: e.message, code: e.code ?? 'sync_rejected'}, {status: e.status ?? 400});
      }
    }
    if (SYNC && path === '/v1/agent-connections') return Response.json({connections: connections()});
    const setting = /^\/v1\/agent-connections\/([a-f0-9-]{36})\/settings$/.exec(path);
    if (SYNC && setting && req.method === 'POST') {
      const {autoApply} = (await req.json()) as {autoApply: boolean};
      db.query('UPDATE agent_connections SET auto_apply=? WHERE id=?').run(autoApply ? 1 : 0, setting[1]);
      return Response.json({connection: connections().find(c => c.id === setting[1])});
    }
    if (path.startsWith('/v1/sync/episodes/')) return Response.json({error: 'No shared edit'}, {status: 404});
    // Review notes (the app syncs them on its own): accepted, and a resend resolves as delivered.
    if (req.method === 'POST' && path === `/v1/episodes/${EPISODE}/feedback`) {
      const body = (await req.json()) as {deliveryId: string; notes: unknown[]};
      counts.feedback++;
      log(`feedback ${body.deliveryId} (${body.notes.length} notes)`);
      return Response.json({accepted: true, deliveryId: body.deliveryId, created: Date.now()});
    }
    if (req.method === 'POST' && path === `/v1/episodes/${EPISODE}/feedback/resolve`) {
      const body = (await req.json()) as {deliveryId: string};
      return Response.json({deliveryId: body.deliveryId, status: 'delivered', created: Date.now()});
    }
    if (path === `/v1/episodes/${EPISODE}/agent-notes`) return Response.json({items: []});
    // The person's other device: one note it made, and the place it was listening (HANDOFF_AT seconds).
    if (path === `/v1/episodes/${EPISODE}/notes`) return Response.json({notes: otherNotes, seq: otherNotes.length});
    if (path === `/v1/episodes/${EPISODE}/listening`) {
      if (req.method === 'POST') {
        spot = {...((await req.json()) as object), updated: Date.now()};
        log(`listening ${JSON.stringify(spot)}`);
      }
      return Response.json({listening: spot});
    }
    if (path === `/v1/episodes/${EPISODE}`) {
      counts.manifest++;
      log('manifest');
      return new Response(manifestText, {headers: {'Content-Type': 'application/json'}});
    }
    if (path.startsWith('/v1/audio/')) {
      counts.lines++;
      await wait(LINE_DELAY_MS);
      if (counts.lines % 10 === 0) log(`line ${counts.lines}`);
      const job = path.slice('/v1/audio/'.length),
        seconds = lineAudio.get(job);
      if (seconds === undefined) return Response.json({error: 'No such recording'}, {status: 404});
      const body = lineCache.get(job) ?? wav(seconds, 0);
      lineCache.set(job, body);
      answered();
      return paced(body, 'audio/wav');
    }
    const part = /^\/v1\/sync\/audio\/([a-f0-9]{64})\/parts\/(\d+)$/.exec(path);
    if (part) {
      const bed = beds.find(b => b.hash === part[1]) ?? servedLine(part[1]);
      if (!bed) return Response.json({error: 'No such audio'}, {status: 404});
      const n = ++parts,
        index = Number(part[2]);
      counts.parts++;
      log(`part ${n} (bed ${beds.indexOf(bed) + 1} part ${index})`);
      if (n === HOLD_PART) {
        log(`holding part ${n} for up to ${HOLD_MS} ms`);
        await Promise.race([new Promise<void>(r => (release = r)), wait(HOLD_MS)]);
        log(`released part ${n}`);
      } else await wait(PART_DELAY_MS);
      answered();
      return paced(bed.body.subarray(index * CHUNK, (index + 1) * CHUNK), 'application/octet-stream');
    }
    const meta = /^\/v1\/sync\/audio\/([a-f0-9]{64})$/.exec(path);
    if (meta) {
      const bed = beds.find(b => b.hash === meta[1]) ?? servedLine(meta[1]);
      if (!bed) return Response.json({error: 'No such audio'}, {status: 404});
      counts.meta++;
      return Response.json({hash: bed.hash, bytes: bed.body.length, duration: bed.duration, chunks: bed.chunks});
    }
    counts.other++;
    log(`404 ${req.method} ${path}`);
    return Response.json({error: 'Not in this fixture'}, {status: 404});
  },
});
log(
  JSON.stringify({
    ready: true,
    port: server.port,
    manifest: MANIFEST || 'generated',
    manifestBytes: manifestText.length,
    lines: manifest.lines.length,
    beds: beds.length,
    bedMB: Math.round(beds.reduce((n, b) => n + b.body.length, 0) / 1e6),
    bedBytes: beds[0]?.body.length ?? 0,
    partsPerBed: beds[0]?.chunks.length ?? 0,
    parts: beds.reduce((n, b) => n + b.chunks.length, 0),
    partDelayMs: PART_DELAY_MS,
    holdPart: HOLD_PART,
    sync: SYNC,
  }),
);
const stop = () => {
  log('stopped ' + JSON.stringify(counts));
  server.stop(true);
  process.exit(0);
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
