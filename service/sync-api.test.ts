import {test, expect} from 'bun:test';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createService} from './server';
import {makeProject, openDocument} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {emptyReview} from '../studio/review';
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
test('real HTTP audio upload; a connection without automatic apply is refused; with it, edits land on live', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-api-')),
    app = createService({dir, token: 'sync-owner-only'}),
    server = Bun.serve({port: 0, fetch: app.fetch}),
    origin = server.url.origin,
    headers = {Authorization: 'Bearer sync-owner-only', 'Content-Type': 'application/json'};
  const client = new Client(
    {name: 'sync-scope-fixture', version: '1'},
    {versionNegotiation: {mode: {pin: '2026-07-28'}}},
  );
  try {
    const show = app.production.saveShow({name: 'Show', cast: [{name: 'Maya', voiceId: 'fixture', personality: ''}]}),
      ep = app.production.prepare({
        requestKey: 'provided',
        showId: show.id,
        title: 'Offline branches',
        script: 'Maya: Welcome.',
      }),
      recording = new Uint8Array(await Bun.file('studio/assets/trial.wav').arrayBuffer()),
      hash = sha(recording),
      duration = makeProject().duration;
    const begin = await fetch(origin + '/v1/sync/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({hash, bytes: recording.length, duration, chunks: [hash]}),
    });
    expect(begin.status).toBe(200);
    const upload = await begin.json();
    expect(upload.ready).toBe(false);
    const part = await fetch(origin + `/v1/sync/uploads/${hash}/${upload.generation}/parts/0`, {
      method: 'PUT',
      headers: {...headers, 'Content-Type': 'application/octet-stream', 'X-Part-SHA256': hash},
      body: recording,
    });
    expect(part.status).toBe(200);
    const finished = await fetch(origin + `/v1/sync/uploads/${hash}/${upload.generation}/finish`, {
      method: 'POST',
      headers,
    });
    expect(finished.status).toBe(200);
    expect((await finished.json()).ready).toBe(true);
    const project = {...makeProject(), src: 'episode:' + ep.id},
      snapshot = {
        format: 1,
        document: packDocument(openDocument(project)),
        review: emptyReview(),
        media: [{src: 'assets/trial.wav', hash, bytes: recording.length, duration}],
      },
      request = {device: crypto.randomUUID(), requestKey: 'initial', base: null, snapshot};
    const published = await fetch(origin + `/v1/sync/episodes/${ep.id}/publish`, {
      method: 'POST',
      headers,
      body: JSON.stringify(request),
    });
    expect(published.status).toBe(200);
    const base = await published.json();
    expect(base.published).toBe(true);
    // Automatic apply is on by default (agent-edits.test.ts); this connection has it off, so it may not edit live.
    const agent = app.agentTokens.issue({
      label: 'Cloud editor',
      scopes: ['read', 'propose'],
      days: 1,
      autoApply: false,
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', origin), {
        requestInit: {headers: {Authorization: 'Bearer ' + agent.token}},
      }),
    );
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain('propose_sync_edits');
    expect(names).not.toContain('publish_sync_archive');
    expect(names).not.toContain('choose_sync_branch');
    expect(names).not.toContain('begin_sync_audio_upload');
    const quieter = {
      name: 'propose_sync_edits',
      arguments: {
        baseVersion: base.version,
        requestKey: 'quieter',
        label: 'Give Maya room',
        device: crypto.randomUUID(),
        operations: [{kind: 'gain', clip: '1', gain: 0.6}],
      },
    };
    const refused = (await client.callTool(quieter)) as any;
    expect([refused.isError, refused.structuredContent.code]).toEqual([true, 'connection_not_live_writer']);
    expect(app.sync.versions.head(ep.id)).toBe(base.version);
    app.agentTokens.setAutoApply(agent.connection.id, true);
    const tool = await client.callTool(quieter);
    expect(tool.isError).not.toBe(true);
    const proposed = tool.structuredContent as any;
    expect(proposed.published).toBe(true);
    expect(proposed.state).toBe('applied');
    expect(app.sync.versions.head(ep.id)).toBe(proposed.version);
    expect(app.sync.versions.get(proposed.version).device).toBe(agent.connection.id);
    const replay = await client.callTool({
      name: 'propose_sync_edits',
      arguments: {
        baseVersion: base.version,
        requestKey: 'quieter',
        label: 'Give Maya room',
        operations: [{kind: 'gain', clip: '1', gain: 0.6}],
      },
    });
    expect((replay.structuredContent as any).version).toBe(proposed.version);
    // W11: cut a sentence inside a clip: split at both edges, remove the middle, close the gap.
    const cut = (await client.callTool({
      name: 'propose_sync_edits',
      arguments: {
        baseVersion: base.version,
        requestKey: 'cut-sentence',
        label: 'Cut 1–2 s',
        operations: [
          {kind: 'split', clip: '1', at: 1},
          {kind: 'split', clip: '5', at: 2},
          {kind: 'remove', clip: '5'},
          {kind: 'timing', clip: '6', start: 1, sourceStart: 2, sourceEnd: 4.936208333333333},
        ],
      },
    })) as any;
    expect(cut.isError).not.toBe(true);
    const cutClips = (
      (await client.callTool({name: 'get_sync_version', arguments: {version: cut.structuredContent.version}})) as any
    ).structuredContent.clips;
    // Later operations in the call name the new piece by its in-call id; the saved branch may renumber it.
    expect(cutClips.map((c: any) => [c.start, c.sourceStart]).slice(0, 2)).toEqual([
      [0, 0],
      [1, 2],
    ]);
    expect(cutClips.map((c: any) => c.end).slice(0, 2)).toEqual([1, expect.closeTo(3.936, 2)]);
    // Built on the base, replayed on live: Maya's quieter gain stays.
    const live = cut.structuredContent.version;
    expect(app.sync.versions.head(ep.id)).toBe(live);
    expect(cutClips[0].gain).toBe(0.6);
    const readable = await client.callTool({
      name: 'get_sync_version',
      arguments: {version: proposed.version, limit: 1},
    });
    expect((readable.structuredContent as any).clips[0].gain).toBe(0.6);
    expect((readable.structuredContent as any).hasMore).toBe(true);
    const nextPage = (await client.callTool({
        name: 'get_sync_version',
        arguments: {version: proposed.version, limit: 1, cursor: (readable.structuredContent as any).nextCursor},
      })) as any,
      legacyPage = (await client.callTool({
        name: 'get_sync_version',
        arguments: {version: proposed.version, limit: 1, clipOffset: 1},
      })) as any;
    expect(nextPage.isError).not.toBe(true);
    expect(nextPage.structuredContent.clips[0].id).toBe(legacyPage.structuredContent.clips[0].id);
    expect(nextPage.structuredContent.clipOffset).toBe(1);
    const foreign = (await client.callTool({
      name: 'get_sync_version',
      arguments: {version: base.version, cursor: (readable.structuredContent as any).nextCursor},
    })) as any;
    expect(foreign.structuredContent.code).toBe('invalid_cursor');
    const versions = (await client.callTool({name: 'list_sync_versions', arguments: {episode: ep.id}})) as any;
    expect(versions.structuredContent).toMatchObject({head: live, liveVersion: live});
    expect(versions.structuredContent.items.map((v: any) => v.version)).toContain(proposed.version);
    expect(versions.structuredContent.nextCursor).toBeNull();
    const shared = (await client.callTool({
      name: 'create_episode_context',
      arguments: {episodeId: ep.id, version: proposed.version},
    })) as any;
    expect(shared.structuredContent).toMatchObject({
      episodeId: ep.id,
      source: 'cloud-version',
      version: proposed.version,
      contextId: (readable.structuredContent as any).context,
    });
    const head = (await client.callTool({name: 'create_episode_context', arguments: {episodeId: ep.id}})) as any;
    expect(head.structuredContent).toMatchObject({source: 'published-head', version: live});
    const url = origin + '/v1/sync/audio/' + hash;
    expect(await (await fetch(url, {headers})).json()).toMatchObject({present: [0], ready: true});
    // The assembled blob serves downloads even after its temporary upload parts have been swept.
    const status = app.sync.audio.status;
    app.sync.audio.status = () => {
      throw new Error('Unexpected upload part inventory');
    };
    const range = await fetch(url + '/file', {headers: {...headers, Range: 'bytes=0-43'}});
    expect(range.status).toBe(206);
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(recording.slice(0, 44));
    const download = await fetch(origin + `/v1/sync/audio/${hash}/parts/0`, {
      headers: {Authorization: 'Bearer ' + agent.token},
    });
    app.sync.audio.status = status;
    expect(download.status).toBe(200);
    expect(download.headers.get('x-part-sha256')).toBe(hash);
    expect(sha(new Uint8Array(await download.arrayBuffer()))).toBe(hash);
    const denied = await fetch(origin + `/v1/sync/episodes/${ep.id}/choose`, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + agent.token, 'Content-Type': 'application/json'},
      body: JSON.stringify({}),
    });
    expect(denied.status).toBe(403);
    const selected = await fetch(origin + `/v1/sync/episodes/${ep.id}/choose`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        device: request.device,
        requestKey: 'choose',
        wanted: proposed.version,
        expectedHead: live,
      }),
    });
    expect(selected.status).toBe(200);
    // DEV-44: choose restores the chosen timeline on top of live (the cut undone), never a jump back.
    const chosen = await selected.json();
    expect(chosen).toMatchObject({published: true, changed: true});
    expect(app.sync.versions.get(app.sync.versions.head(ep.id)!).base).toBe(live);
    expect(app.store.used()).toBe(0);
    expect(app.providerJournal.used('openai')).toBe(0);
  } finally {
    await client.close();
    await app.closeMcp();
    server.stop(true);
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
}, 30000);
test('local recordings can acquire a cloud session and saved drafts can be reopened without generation or overwriting a newer cast', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-draft-')),
    app = createService({dir, token: 'draft-owner'}),
    server = Bun.serve({hostname: '127.0.0.1', port: 0, fetch: r => app.fetch(r)}),
    origin = server.url.origin,
    headers = {Authorization: 'Bearer draft-owner', 'Content-Type': 'application/json'};
  try {
    const input = {
        requestKey: 'persistent-local-session',
        show: {name: 'Imported audio show', cast: [{name: 'Maya', voiceId: '', personality: 'Warm'}]},
        title: 'Existing recordings',
        script: 'Maya: Imported speech.',
      },
      send = () => fetch(origin + '/v1/sync/sessions', {method: 'POST', headers, body: JSON.stringify(input)}),
      first = await (await send()).json(),
      again = await (await send()).json();
    expect(again.episode).toBe(first.episode);
    expect(first.generated).toBe(false);
    const draft = await (await fetch(origin + '/v1/sync/drafts/' + first.episode, {headers})).json();
    expect(draft.script).toBe(input.script);
    expect(draft.show.cast).toEqual(input.show.cast);
    expect(app.store.db.query('SELECT count(*) AS n FROM jobs').get()).toEqual({n: 0});
    const changed = app.production.saveShow({
      id: first.show,
      expectedRevision: first.revision,
      name: input.show.name,
      cast: [{...input.show.cast[0], personality: 'Curious'}],
    });
    expect((await (await send()).json()).episode).toBe(first.episode);
    expect(app.production.show(first.show).revision).toBe(changed.revision);
    expect(app.production.show(first.show).cast[0].personality).toBe('Curious');
    expect(
      (await (await fetch(origin + '/v1/sync/drafts/' + first.episode, {headers})).json()).show.cast[0].personality,
    ).toBe('Warm');
    expect(app.store.used()).toBe(0);
  } finally {
    server.stop(true);
    await app.closeMcp();
    app.store.db.close();
    await rm(dir, {recursive: true, force: true});
  }
});
