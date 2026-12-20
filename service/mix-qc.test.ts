import {test, expect} from 'bun:test';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {openDocument, type Project, type Segment} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
import {RATE, wavHeader} from './render-mix';
import {createService} from './server';
import {loadEnv} from './env';

async function demo(configured = true) {
  const dir = mkdtempSync(join(tmpdir(), 'studio-qc-demo-'));
  const offline = async () => {
    throw new Error('The demo cannot call a provider.');
  };
  const app = createService({
    env: configured ? loadEnv() : loadEnv({}),
    dir,
    token: crypto.randomUUID(),
    origin: 'http://127.0.0.1:4318',
    providerKeys: {},
    providerTransport: offline,
    musicTransport: offline,
    musicDownload: offline,
    voiceUpload: offline,
  });
  const show = app.production.saveShow({
    name: 'Studio demo',
    cast: ['Maya', 'Eli'].map(name => ({name, voiceId: name.toLowerCase(), personality: ''})),
  });
  const ep = app.production.prepare({
    requestKey: 'demo',
    showId: show.id,
    title: 'Sound check',
    script: 'Maya: Welcome to the studio.\nEli: Hello.',
  });
  const server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: app.fetch});
  const client = new Client({name: 'studio-qc', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
  const {token} = app.agentTokens.issue({label: 'QC demo', scopes: ['read', 'propose'], days: 1});
  async function close() {
    await client.close();
    await server.stop(true);
    await app.stopBackground();
    await app.closeMcp();
    app.store.db.close();
    rmSync(dir, {recursive: true, force: true});
  }
  async function call(name: string, args: Record<string, unknown>) {
    for (let i = 0; i < 40; i++) {
      const result = await client.callTool({name, arguments: args});
      if (result.isError) throw new Error(name + ' ' + JSON.stringify(result.content));
      const value = result.structuredContent as any;
      if (value.status !== 'running' || value.renderId) return value;
      await Bun.sleep(100);
    }
    throw new Error('Analysis did not finish.');
  }
  function tone(id: string, duration: number, sample: (t: number) => number) {
    const path = join(dir, id + '.wav'),
      data = new Int16Array(duration * RATE);
    for (let i = 0; i < data.length; i++) data[i] = Math.round(32767 * sample(i / RATE));
    writeFileSync(
      path,
      Buffer.concat([new Uint8Array(wavHeader(data.length, RATE, 1).buffer), new Uint8Array(data.buffer)]),
    );
    return {id, path, duration};
  }
  const voiceJob = crypto.randomUUID();
  async function publish(duration: number, files: {id: string; path: string; duration: number}[], segments: Segment[]) {
    const media = [],
      assets = [];
    for (const file of files) {
      const {hash, bytes} = await app.sync.audio.registerFile(file.path, file.duration);
      const src = 'app:/data/' + (file.id === 'voice' ? voiceJob : crypto.randomUUID()) + '.wav';
      media.push({src, hash, bytes, duration: file.duration});
      assets.push({id: file.id, src, duration: file.duration, bins: []});
    }
    const project: Project = {
      showId: show.id,
      title: show.name,
      episode: ep.title,
      provenance: 'Local demo',
      duration,
      src: 'episode:' + ep.id,
      revision: 0,
      bins: [],
      muted: [],
      assets,
      segments,
    };
    const result = app.sync.publish(
      {
        episode: ep.id,
        device: crypto.randomUUID(),
        requestKey: 'demo-v1',
        base: null,
        snapshot: {format: 1, document: packDocument(openDocument(project)), review: emptyReview(), media},
      },
      true,
    );
    expect(result.published).toBe(true);
    return result.version;
  }
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + token}},
      }),
    );
    const names = (await client.listTools()).tools.map(t => t.name);
    for (const name of ['analyze_mix', 'audit_audio_range', 'analyze_speech_delivery', 'compare_mix_versions'])
      expect(names).toContain(name);
  } catch (error) {
    await close();
    throw error;
  }
  return {app, call, client, close, tone, publish, episodeId: ep.id, token, voiceJob};
}
const sine = (hz: number, t: number) => Math.sin(2 * Math.PI * hz * t);
const fingerprint = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const kinds = (findings: {kind: string}[]) => findings.map(f => f.kind);

test('MCP demo: measure, locate, edit and verify against a single reference export', async () => {
  const {app, call, client, close, tone, publish, episodeId, token, voiceJob} = await demo(false);
  try {
    const voice = tone('voice', 26, t => (t === 17.25 ? 0.95 : t >= 14.5 && t < 15.3 ? 0 : 0.25 * sine(182 + t, t)));
    const bed = tone('music', 22, t => 0.55 * sine(88, t));
    const versionId = await publish(
      24,
      [voice, bed],
      [
        {
          id: 'a',
          speaker: 'Maya',
          text: 'Welcome back to the studio for another episode.',
          start: 0,
          end: 10,
          gain: 1,
          assetId: 'voice',
          sourceStart: 2,
          sourceEnd: 12,
        },
        {
          id: 'b',
          speaker: 'Eli',
          text: '<slow>We are here to check the sound.</slow>',
          start: 10.6,
          end: 22,
          gain: 0.3,
          assetId: 'voice',
          sourceStart: 12.6,
          sourceEnd: 24,
        },
        {
          id: 'bed',
          speaker: 'Music',
          text: 'Theme',
          start: 0,
          end: 22,
          gain: 1,
          assetId: 'music',
          sourceStart: 0,
          sourceEnd: 22,
          role: 'music',
          mix: {fadeIn: 0.3, fadeOut: 0.3, duck: {floor: 0.5, attack: 0.05, release: 0.05}},
        },
      ],
    );
    const mix = await call('analyze_mix', {episodeId});
    expect(mix.versionId).toBe(versionId);
    expect(mix.checks).not.toContain('neural');
    const unavailable = await client.callTool({name: 'analyze_mix', arguments: {versionId, neural: true}});
    expect(unavailable.isError).toBe(true);
    expect(unavailable.structuredContent).toMatchObject({code: 'neural_unavailable'});
    expect(mix.speakers).toHaveLength(2);
    expect(mix.metrics.speechOverMusicDb).toBeLessThan(0);
    expect(kinds(mix.findings)).toContain('music_hot');
    expect(kinds(mix.findings)).toContain('bed_swell');
    const bedIssue = mix.findings.find((f: {kind: string}) => f.kind === 'music_hot');
    expect(bedIssue.priority).toBe(1);
    expect(
      mix.findings.some((f: {kind: string; occurrences: number}) => f.kind === 'music_hot' && f.occurrences > 1),
    ).toBe(true);
    expect(bedIssue.recommendation.operation).toMatchObject({kind: 'gain', clip: 'bed'});
    expect(bedIssue.recommendation.operation.gain).toBeLessThan(1);
    expect(mix.findings.find((f: {kind: string}) => f.kind === 'bed_swell').recommendation.operation).toEqual({
      kind: 'duck',
      clip: 'bed',
      hold: 1.3,
    });
    const ranks = mix.findings.map((f: {priority: number}) => f.priority);
    expect(ranks).toEqual([...ranks].sort());
    const partial = await call('audit_audio_range', {versionId, start: 1, end: 7, checks: ['balance']});
    expect(partial.findings[0].recommendation.operation).toBeUndefined();
    expect(kinds(mix.findings)).toContain('edge_silence');
    app.store.db.query('INSERT INTO line_checks VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      episodeId,
      'b',
      voiceJob,
      'checked',
      'request',
      'fixture',
      JSON.stringify({
        names: [
          {term: 'Studio', flag: 'listen', start: 14, end: 14.45},
          {term: 'Elsewhere', flag: 'heard', start: 18, end: 19},
        ],
      }),
      null,
      1,
      1,
    );
    const delivery = await call('analyze_speech_delivery', {versionId});
    const pause = delivery.findings.find((f: {kind: string}) => f.kind === 'internal_pause');
    expect(pause).toMatchObject({start: 12.5, end: 13.3, clips: [{clipId: 'b', sourceSeconds: 14.5}]});
    expect(pause.slowMarkupInScript).toBe(true);
    expect(pause.nearbyTerms).toEqual([{term: 'Studio', flag: 'listen'}]);
    expect(kinds(delivery.findings)).toContain('quiet_line');
    expect(kinds(delivery.findings)).toContain('slow_line');
    const range = await call('audit_audio_range', {versionId, start: 15.123, end: 16.25, checks: ['clicks']});
    expect(kinds(range.findings)).toEqual(['click']);
    expect(range.findings[0].start).toBeCloseTo(15.25, 2);
    expect(range.findings[0].clips).toContainEqual(expect.objectContaining({clipId: 'b', sourceSeconds: 17.25}));
    for (const args of [
      {start: 2, end: 1},
      {start: 0, end: 25},
      {start: 0, end: 1, checks: ['unknown']},
      {start: 0, end: 301},
    ]) {
      expect((await client.callTool({name: 'audit_audio_range', arguments: {episodeId, ...args}})).isError).toBe(true);
    }
    const edit = await call('propose_sync_edits', {
      episodeId,
      baseVersion: versionId,
      requestKey: 'bed',
      label: 'Lower theme',
      operations: [bedIssue.recommendation.operation],
    });
    const versions = {beforeVersionId: versionId, afterVersionId: edit.liveVersion};
    const comparison = await call('compare_mix_versions', versions);
    expect(comparison.identicalPcm).toBe(false);
    expect(kinds(comparison.resolved)).toContain('music_hot');
    expect(kinds(comparison.resolved)).not.toContain('duplicate');
    expect(kinds(comparison.introduced)).not.toContain('duplicate');
    expect(comparison.after.speechOverMusicDb).toBeGreaterThan(8);
    expect((await call('compare_mix_versions', {...versions, start: 22, end: 24})).identicalPcm).toBe(true);
    expect((await call('analyze_mix', {episodeId})).versionId).toBe(edit.liveVersion);
    expect(app.store.db.query('SELECT count(*) AS n FROM renders').get()).toEqual({n: 0});

    // Independently verify both the full pass and the seeked, subsecond range on the old version.
    const render = await call('render_episode_mix', {versionId, format: 'wav'});
    await app.renders.drain();
    const done = await call('get_render', {renderId: render.renderId});
    expect(done.status).toBe('succeeded');
    const response = await app.fetch(new Request(done.fileURL, {headers: {Authorization: 'Bearer ' + token}}));
    expect(response.status).toBe(200);
    const wav = Buffer.from(await response.arrayBuffer()),
      data = wav.indexOf('data');
    expect(data).toBeGreaterThan(0);
    const pcm = wav.subarray(data + 8, data + 8 + wav.readUInt32LE(data + 4));
    expect(fingerprint(pcm)).toBe(mix.pcmSha256);
    expect(fingerprint(pcm.subarray(Math.round(range.start * RATE) * 4, Math.round(range.end * RATE) * 4))).toBe(
      range.pcmSha256,
    );
    if (process.env.QC_DEMO)
      console.log(JSON.stringify({pause, range: range.findings, comparison, exportMatches: true}));
  } finally {
    await close();
  }
}, 30000);

test('MCP distinguishes conversation gaps from long pauses and locates hum on the project clock', async () => {
  const {call, close, tone, publish} = await demo(false);
  try {
    const speech = tone(
      'interview',
      45,
      t =>
        ((t >= 3 && t < 3.9) || (t >= 9 && t < 10.8) ? 0 : 0.06 * sine(211, t)) +
        (t >= 23 && t < 31 ? 0.04 * sine(60, t) : 0),
    );
    const versionId = await publish(
      45,
      [speech],
      [
        {
          id: 'a',
          assetId: 'interview',
          start: 0,
          end: 45,
          sourceStart: 0,
          sourceEnd: 45,
          gain: 1,
          speaker: 'Host',
          text: 'Interview',
        },
      ],
    );
    const delivery = await call('analyze_speech_delivery', {versionId});
    const pauses = delivery.findings.filter((f: {kind: string}) => f.kind === 'internal_pause');
    expect(pauses).toHaveLength(1);
    expect(pauses[0].start).toBeCloseTo(9, 1);
    const range = await call('audit_audio_range', {
      versionId,
      start: 26.1,
      end: 27.6,
      checks: ['hum', 'pops', 'stereo'],
    });
    expect(kinds(range.findings)).toEqual(['hum']);
    expect(range.findings[0].start).toBeCloseTo(23, 0);
    expect(range.findings[0].end).toBeCloseTo(31, 0);
    expect(range.findings[0].clips[0].sourceSeconds).toBe(range.findings[0].start);
    expect(range.findings[0].recommendation.operation).toBeUndefined();
  } finally {
    await close();
  }
}, 30000);

test('direct 44.1 kHz stereo WAV path, decode cache on hot recheck, and multi-clip overlap match reference export', async () => {
  const {app, call, close, publish, episodeId, token} = await demo(false);
  try {
    const work = mkdtempSync(join(tmpdir(), 'studio-qc-stereo-'));
    try {
      // 44.1 kHz stereo WAV (direct zero-copy read path) + 48 kHz stereo WAV (cached ffmpeg decode path).
      const stereoPath = join(work, 'stereo44.wav');
      const frames44 = 12 * RATE;
      const pcm44 = new Int16Array(frames44 * 2);
      for (let i = 0; i < frames44; i++) {
        const t = i / RATE;
        pcm44[2 * i] = Math.round(32767 * 0.3 * sine(220, t));
        pcm44[2 * i + 1] = Math.round(32767 * 0.28 * sine(223, t));
      }
      writeFileSync(stereoPath, Buffer.concat([wavHeader(frames44, RATE, 2), Buffer.from(pcm44.buffer)]));

      const rate48 = 48000;
      const bed48Path = join(work, 'bed48.wav');
      const frames48 = 12 * rate48;
      const pcm48 = new Int16Array(frames48 * 2);
      for (let i = 0; i < frames48; i++) {
        const t = i / rate48;
        const v = Math.round(32767 * 0.4 * sine(95, t));
        pcm48[2 * i] = pcm48[2 * i + 1] = v;
      }
      writeFileSync(bed48Path, Buffer.concat([wavHeader(frames48, rate48, 2), Buffer.from(pcm48.buffer)]));

      const v1 = await publish(
        12,
        [
          {id: 'voice', path: stereoPath, duration: 12},
          {id: 'bed', path: bed48Path, duration: 12},
        ],
        [
          {
            id: 'line1',
            speaker: 'Maya',
            text: 'Checking stereo direct read and overlapping ducked music.',
            start: 0,
            end: 6,
            gain: 0.9,
            assetId: 'voice',
            sourceStart: 0,
            sourceEnd: 6,
          },
          {
            id: 'line2',
            speaker: 'Eli',
            text: 'Second clip overlaps the first and the music bed.',
            start: 5,
            end: 12,
            gain: 1,
            assetId: 'voice',
            sourceStart: 5,
            sourceEnd: 12,
          },
          {
            id: 'music',
            speaker: 'Music',
            text: 'Bed',
            start: 0,
            end: 12,
            gain: 1,
            assetId: 'bed',
            sourceStart: 0,
            sourceEnd: 12,
            role: 'music',
            mix: {fadeIn: 0.25, fadeOut: 0.25, duck: {floor: 0.3, attack: 0.05, release: 0.2, hold: 0.4}},
          },
        ],
      );
      const first = await call('analyze_mix', {versionId: v1});
      const edit = await call('propose_sync_edits', {
        episodeId,
        baseVersion: v1,
        requestKey: 'lower-bed48',
        label: 'Lower bed',
        operations: [{kind: 'gain', clip: 'music', gain: 0.35}],
      });
      const cache = join(app.renders.dir, 'decode-cache');
      const entries = readdirSync(cache);
      expect(entries).toHaveLength(1);
      // Hot recheck + compare reuses cached 48 kHz decoded source and direct 44.1 kHz stereo read.
      const cmp = await call('compare_mix_versions', {beforeVersionId: v1, afterVersionId: edit.liveVersion});
      expect(cmp.identicalPcm).toBe(false);
      const second = await call('analyze_mix', {versionId: edit.liveVersion});

      expect(readdirSync(cache)).toEqual(entries);
      // Verify bit-exact PCM equality against independent WAV export for both versions.
      for (const [ver, res] of [
        [v1, first],
        [edit.liveVersion, second],
      ] as const) {
        const render = await call('render_episode_mix', {versionId: ver, format: 'wav'});
        await app.renders.drain();
        const done = await call('get_render', {renderId: render.renderId});
        expect(done.status).toBe('succeeded');
        const resp = await app.fetch(new Request(done.fileURL, {headers: {Authorization: 'Bearer ' + token}}));
        const wav = Buffer.from(await resp.arrayBuffer()),
          data = wav.indexOf('data');
        const pcm = wav.subarray(data + 8, data + 8 + wav.readUInt32LE(data + 4));
        expect(fingerprint(pcm)).toBe(res.pcmSha256);
        const sub = await call('audit_audio_range', {versionId: ver, start: 2.345, end: 7.678, checks: ['balance']});
        expect(sub.pcmSha256).toBe(
          fingerprint(pcm.subarray(Math.round(sub.start * RATE) * 4, Math.round(sub.end * RATE) * 4)),
        );
      }
      // Expiring a cache entry must not delete a file leased by an ongoing mix.
      const source = app.renders.analysisSource({versionId: v1});
      const src = source.project.assets.find(a => a.id === 'bed')!.src;
      const lease = (await source.decode([{key: 'bed', src, start: 0, duration: 12}], work, Date.now() + 30000)).get(
        'bed',
      )!;
      expect(lease.path).toBe(join(cache, entries[0]));
      await app.renders.sweepStale(Date.now() + 601000);
      expect(existsSync(lease.path)).toBe(true);
      lease.release?.();
      for (let i = 0; i < 50 && existsSync(lease.path); i++) await Bun.sleep(10);
      expect(existsSync(lease.path)).toBe(false);
    } finally {
      rmSync(work, {recursive: true, force: true});
    }
  } finally {
    await close();
  }
}, 30000);

// Optional long-form check. Supply a 30-minute spoken WAV, kept outside the repository.
if (process.env.QC_SPOKEN_WAV)
  test('MCP: 30-minute spoken demo with an intentionally loud intro bed', async () => {
    const {app, call, close, tone, publish, episodeId} = await demo();
    try {
      const bed = tone('music', 20, t => 0.25 * sine(130, t) + 0.2 * sine(196, t));
      const versionId = await publish(
        1800,
        [{id: 'interview', duration: 1800, path: process.env.QC_SPOKEN_WAV!}, bed],
        [
          {
            id: 'interview',
            speaker: 'Interview',
            text: 'Interview',
            start: 0,
            end: 1800,
            gain: 1,
            assetId: 'interview',
            sourceStart: 0,
            sourceEnd: 1800,
          },
          {
            id: 'theme',
            speaker: 'Music',
            text: 'Demo bed',
            start: 0,
            end: 20,
            gain: 1,
            assetId: 'music',
            sourceStart: 0,
            sourceEnd: 20,
            role: 'music',
            mix: {fadeIn: 0.2, fadeOut: 0.4},
          },
        ],
      );
      const neural = process.env.QC_NEURAL === '1';
      const begin = performance.now();
      const mix = await call('analyze_mix', {episodeId, neural});
      const fullMs = Math.round(performance.now() - begin);
      const delivery = await call('analyze_speech_delivery', {versionId});
      const rangeBegin = performance.now();
      const range = await call('audit_audio_range', {versionId, start: 380, end: 455, checks: ['clicks', 'silence']});
      const rangeMs = Math.round(performance.now() - rangeBegin);
      const edit = await call('propose_sync_edits', {
        episodeId,
        baseVersion: versionId,
        requestKey: 'theme',
        label: 'Lower theme',
        operations: [mix.findings.find((f: {kind: string}) => f.kind === 'music_hot').recommendation.operation],
      });
      const versions = {beforeVersionId: versionId, afterVersionId: edit.liveVersion};
      const editBegin = performance.now();
      const diff = await call('compare_mix_versions', {...versions, neural});
      const compareMs = Math.round(performance.now() - editBegin);
      if (neural) {
        const rerun = await call('analyze_mix', {versionId: edit.liveVersion, neural: true});
        const region = await call('audit_audio_range', {versionId, start: 60, end: 82, checks: ['neural']});
        console.log(
          JSON.stringify({
            fullMs,
            compareMs,
            neural: diff.neural,
            initial: mix.findings.filter((f: {check: string}) => f.check === 'neural'),
            edited: rerun.findings.filter((f: {check: string}) => f.check === 'neural'),
            region,
          }),
        );
        expect(mix.neural.device).toBe('cpu');
        expect(diff.neural.before).toEqual(mix.neural);
        expect(diff.neural.after.reusedBatches).toBeGreaterThan(0);
        expect(diff.neural.after.computedBatches).toBe(1);
        expect(rerun.neural).toEqual(diff.neural.after);
        expect(region.findings.every((f: {check: string}) => f.check === 'neural')).toBe(true);
        // Repeat the edited timeline on a fresh service with no cached scores.
        const cold = await demo();
        try {
          const {project} = app.renders.analysisSource({versionId: edit.liveVersion});
          const copy = await cold.publish(
            1800,
            [{id: 'interview', duration: 1800, path: process.env.QC_SPOKEN_WAV!}, bed],
            project.segments,
          );
          const start = performance.now();
          const fresh = await cold.call('analyze_mix', {versionId: copy, neural: true});
          console.log(JSON.stringify({coldEditedMs: Math.round(performance.now() - start), fresh: fresh.neural}));
          expect(fresh.neural.reusedBatches).toBe(0);
          expect(fresh.neural.scoresSha256).toBe(rerun.neural.scoresSha256);
          expect(fresh.pcmSha256).toBe(rerun.pcmSha256);
          expect(fresh.findings).toEqual(rerun.findings);
        } finally {
          await cold.close();
        }
      }
      const outside = await call('compare_mix_versions', {...versions, start: 380, end: 455});
      if (process.env.QC_DEMO) {
        const intro = {start: 0, end: 20};
        const before = await call('analyze_mix', {versionId, ...intro});
        const after = await call('analyze_mix', {versionId: edit.liveVersion, ...intro});
        console.log(JSON.stringify({mix, delivery, range, diff, outside, intro: {before, after}}));
      }
      console.log(
        JSON.stringify({
          fullMs,
          rangeMs,
          range: range.findings,
          before: diff.before,
          after: diff.after,
          introduced: kinds(diff.introduced),
          resolved: kinds(diff.resolved),
          unchangedOutside: outside.identicalPcm,
          truncated: mix.truncated,
          delivery: kinds(delivery.findings).length,
          deliveryTruncated: delivery.truncated,
        }),
      );
      expect(mix.duration).toBe(1800);
      expect(diff.identicalPcm).toBe(false);
      expect(kinds(diff.resolved)).toContain('music_hot');
      expect(outside.identicalPcm).toBe(true);
      expect(kinds(diff.resolved)).not.toContain('duplicate');
      expect(kinds(diff.introduced)).not.toContain('duplicate');
      expect(app.store.db.query('SELECT count(*) AS n FROM renders').get()).toEqual({n: 0});
    } finally {
      await close();
    }
  }, 420000);
