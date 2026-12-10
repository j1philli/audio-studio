import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store';
import {AudioStore, CHUNK} from './sync-audio';
import {MusicLibrary} from './music-library';
import {runMedia} from './media';
import {createService} from './server';
import {episodeProject} from '../studio/episode-project';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const noNetwork = async () => {
  throw new Error('Openverse must not be called in this test.');
};
async function fixtureUpload() {
  const bytes = new Uint8Array(await Bun.file('studio/assets/trial.wav').arrayBuffer()),
    parts: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += CHUNK) parts.push(bytes.subarray(at, Math.min(bytes.length, at + CHUNK)));
  const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex'),
    {duration} = JSON.parse(await runMedia(['python3', 'tools/audio_metadata.py', 'studio/assets/trial.wav']));
  return {
    manifest: {hash: sha(bytes), bytes: bytes.length, duration, chunks: parts.map(sha)},
    parts,
  };
}
const license = {
  licensor: 'Northern Lights Music Library',
  name: 'Podcast blanket license',
  type: 'library',
  excerpt: 'Licensed for use in the Signal and Sound podcast, worldwide, including ads.',
  territory: 'Worldwide',
  expires: '2027-12-31',
};
const documentText = 'Licence #4411: Signal and Sound may use catalogue tracks in podcast episodes.';

test('an owner track imports from a finished sync upload with its license record and document', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'owner-music-')),
    store = new Store(dir);
  try {
    const audio = new AudioStore(store.db, join(dir, 'audio'), async path =>
        JSON.parse(await runMedia(['python3', 'tools/audio_metadata.py', path])),
      ),
      library = new MusicLibrary(store, audio, noNetwork, noNetwork),
      upload = await fixtureUpload();
    const input = {
      requestKey: 'owner-theme',
      audioHash: upload.manifest.hash,
      title: 'Signal Theme',
      creator: 'The House Band',
      attribution: 'Theme by The House Band, courtesy of Northern Lights Music Library.',
      license,
      document: {
        name: 'licence.txt',
        contentType: 'text/plain',
        data: Buffer.from(documentText).toString('base64'),
      },
    };
    // Not uploaded yet: a clear error, and the request can be retried with the same key.
    await expect(library.importOwner(input)).rejects.toThrow('Finish the audio upload first');
    expect(library.status('owner-theme')?.status).toBe('failed');
    await audio.begin(upload.manifest, true);
    for (const [i, part] of upload.parts.entries())
      await audio.part(upload.manifest.hash, i, upload.manifest.chunks[i], part);
    await audio.finish(upload.manifest.hash);
    const result = await library.importOwner(input);
    expect(result.src).toBe(`app:/data/recordings/${result.id}.wav`);
    expect(result.credit).toMatchObject({
      id: result.id,
      catalog: 'owner',
      title: 'Signal Theme',
      creator: 'The House Band',
      source: '',
      license: 'Podcast blanket license',
      licenseURL: '',
      attribution: input.attribution,
    });
    const hash = createHash('sha256').update(documentText).digest('hex');
    expect(result.credit.ownerLicense).toEqual({
      ...license,
      document: {hash, bytes: documentText.length, name: 'licence.txt', contentType: 'text/plain'},
    });
    expect(await Bun.file(library.licensePath(hash)).text()).toBe(documentText);
    // Normalized like Openverse imports: stereo 44.1 kHz PCM retained as verified sync audio.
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
    expect([probe.streams[0].channels, probe.streams[0].sample_rate]).toEqual([2, '44100']);
    // Idempotent by requestKey; the same key with a different license is refused.
    expect(await library.importOwner(input)).toEqual(result);
    await expect(library.importOwner({...input, license: {...license, territory: 'Canada'}})).rejects.toThrow(
      'different track or license',
    );
    // In the library with source "owner", searchable, resolvable by cues and previewable by id.
    expect(library.library()).toEqual([
      expect.objectContaining({id: result.id, source: 'owner', title: 'Signal Theme', catalog: result.id}),
    ]);
    expect(library.searchOwner('northern lights').map(i => i.id)).toEqual([result.id]);
    expect(library.searchOwner('jazz')).toEqual([]);
    expect(library.references()).toEqual([
      {id: result.id, title: 'Signal Theme', catalog: result.id, source: 'owner', duration: result.duration},
    ]);
    expect(await library.import({id: result.id, requestKey: 'app-preview'})).toEqual(result);
    // A license record needs a URL or the terms' text, and a document must be what it claims.
    await expect(
      library.importOwner({...input, requestKey: 'k2', license: {...license, excerpt: undefined}, document: undefined}),
    ).rejects.toThrow('license URL or a text excerpt');
    await expect(
      library.importOwner({
        ...input,
        requestKey: 'k3',
        document: {name: 'l.pdf', contentType: 'application/pdf', data: Buffer.from('not a pdf').toString('base64')},
      }),
    ).rejects.toThrow('not a valid application/pdf');
  } finally {
    store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 30000);

const cast = [
  {name: 'Maya', voiceId: 'voice-maya', personality: 'Warm'},
  {name: 'Eli', voiceId: 'voice-eli', personality: 'Dry'},
];
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        required: ['text', 'voice_id'],
        properties: {text: {type: 'string'}, voice_id: {type: 'string'}},
        additionalProperties: false,
      },
    },
  ],
  call: async () => ({structuredContent: {audio_url: 'https://audio.test/take.wav'}}),
} as any;

test('an agent uploads a licensed track, cues it in a script and gets a cued episode project', async () => {
  const dir = mkdtempSync(`${tmpdir()}/owner-music-mcp-`),
    fixture = await Bun.file('studio/assets/trial.wav').arrayBuffer(),
    token = 'owner-music-test';
  const app = createService({dir, token, fish, musicTransport: noNetwork as any, musicDownload: noNetwork});
  app.worker.download = async () => new Response(fixture);
  const server = Bun.serve({port: 0, fetch: app.fetch}),
    client = new Client({name: 'cue-agent-test', version: '1'}),
    auth = {Authorization: `Bearer ${token}`};
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {requestInit: {headers: auth}}),
    );
    const call = async (name: string, args: any) => {
      const result = await client.callTool({name, arguments: args}),
        text = (result.content as any)[0].text;
      if (result.isError) throw new Error(text);
      return JSON.parse(text);
    };
    const upload = await fixtureUpload(),
      begun = await call('begin_sync_audio_upload', upload.manifest);
    for (const [i, part] of upload.parts.entries()) {
      const put = await fetch(
        new URL(`/v1/sync/uploads/${upload.manifest.hash}/${begun.generation}/parts/${i}`, server.url),
        {
          method: 'PUT',
          headers: {...auth, 'X-Part-SHA256': upload.manifest.chunks[i]},
          body: part as Uint8Array<ArrayBuffer>,
        },
      );
      expect(put.status).toBe(200);
    }
    const finished = await fetch(
      new URL(`/v1/sync/uploads/${upload.manifest.hash}/${begun.generation}/finish`, server.url),
      {
        method: 'POST',
        headers: auth,
      },
    );
    expect(finished.status).toBe(200);
    const track = await call('import_owner_music', {
      requestKey: 'theme-1',
      audioHash: upload.manifest.hash,
      title: 'Signal Theme',
      attribution: 'Theme courtesy of Northern Lights.',
      license: {...license, url: 'https://library.example/licenses/4411'},
      document: {name: 'licence.txt', contentType: 'text/plain', data: Buffer.from(documentText).toString('base64')},
    });
    expect(track.credit.catalog).toBe('owner');
    expect(track.audio.url).toBe(`/v1/sync/audio/${track.audio.hash}/file`);
    const listed = await call('list_music_library', {source: 'owner'});
    expect(listed.items.map((i: any) => [i.id, i.source, i.ownerLicense.licensor])).toEqual([
      [track.id, 'owner', license.licensor],
    ]);
    const found = await call('find_music_sources', {query: 'signal', source: 'owner'});
    expect(found.items.map((i: any) => [i.id, i.source])).toEqual([[track.id, 'owner']]);
    expect(found.nextCursor).toBeNull();
    // HTTP: the library and the license document.
    const http = await (await fetch(new URL('/v1/music/library?source=owner', server.url), {headers: auth})).json();
    expect(http.items[0].ownerLicense.url).toBe('https://library.example/licenses/4411');
    const doc = await fetch(new URL(`/v1/music/licenses/${http.items[0].ownerLicense.document.hash}`, server.url), {
      headers: auth,
    });
    expect([doc.status, doc.headers.get('content-type'), await doc.text()]).toEqual([
      200,
      'text/plain; charset=utf-8',
      documentText,
    ]);

    const show = await call('save_show', {name: 'Cued show', cast});
    // An unknown music reference is a script issue; generation is refused.
    const missing = await call('prepare_episode', {
      requestKey: 'missing-music',
      showId: show.id,
      title: 'Missing',
      script: 'Maya: Hi.\n[MUSIC: Unknown Track | sting]\nEli: Bye.',
    });
    expect(missing.issues).toEqual([
      'Line 2: music cue names "Unknown Track", which is not in the music library. Import it first (import_owner_music for your own licensed track, or find_music_sources then import_music_source), then cite its id or title (list_music_library).',
    ]);
    await expect(call('generate_episode', {episodeId: missing.id, revision: 1})).rejects.toThrow('Unknown Track');

    const ep = await call('prepare_episode', {
      requestKey: 'cued',
      showId: show.id,
      title: 'Cued episode',
      script:
        '[MUSIC: signal theme | bed start | gain 0.2]\nMaya: Welcome.\n[AD BREAK: Sponsor]\nEli: Glad to be here.',
      pause: 0.5,
      adBreakGap: 1.5,
      cues: [{afterLine: 1, kind: 'chapter', label: 'Part two'}],
    });
    expect(ep.issues).toEqual([]);
    expect(ep.lines).toHaveLength(2);
    expect(ep.cues.map((c: any) => [c.kind, c.afterLine, c.label, c.music?.id ?? ''])).toEqual([
      ['music', 0, '', track.id],
      ['ad_break', 1, 'Sponsor', ''],
      ['chapter', 1, 'Part two', ''],
    ]);
    expect(ep.music.map((m: any) => [m.id, m.credit.ownerLicense.licensor])).toEqual([[track.id, license.licensor]]);
    await call('generate_episode', {episodeId: ep.id, revision: 1});
    for (let i = 0; i < 4; i++) await app.worker.tick();
    const agentView = await call('get_episode', {episodeId: ep.id});
    // Round 3: the track's integrated loudness at unity (LUFS), measured at import.
    expect(agentView.music).toEqual([
      {id: track.id, title: 'Signal Theme', source: 'owner', duration: track.duration, loudness: expect.any(Number)},
    ]);
    const manifest = app.production.episode(ep.id);
    expect(manifest.status).toBe('ready_for_review');
    expect(manifest.musicRefs).toEqual({'signal theme': track.id});
    const project = episodeProject(manifest),
      [first, second] = project.segments.filter(s => s.role === undefined);
    // Marker times are kept to the microsecond (a 44.1 kHz line's end is not, DEV-48).
    expect(project.markers).toEqual([
      {id: 'ad-1', kind: 'ad_break', at: expect.closeTo(first.end + 0.75, 6), label: 'Sponsor', gap: 1.5},
      {id: 'chapter-2', kind: 'chapter', at: expect.closeTo(first.end + 1.5, 6), label: 'Part two'},
    ]);
    expect(second.start).toBeCloseTo(first.end + 1.5, 6);
    const bed = project.segments.filter(s => s.role === 'music');
    expect(bed[0]).toMatchObject({assetId: track.id, start: 0, gain: 0.2, speaker: 'Music'});
    expect(bed.at(-1)?.end).toBeCloseTo(project.duration, 6);
    expect(bed.every(s => s.mix?.duck?.floor === 0.25)).toBe(true);
    expect(project.assets.find(a => a.id === track.id)?.credit?.ownerLicense?.licensor).toBe(license.licensor);
    // The cloud seed registers the cued music as verified media beside the generated lines.
    const seeded = await call('prepare_sync_episode', {episodeId: ep.id});
    expect(seeded.ready).toBe(true);
    // Later imports with the same title never re-point the generated episode's cue.
    expect(app.production.episode(ep.id).issues).toEqual([]);
  } finally {
    await client.close();
    server.stop(true);
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
}, 60000);
