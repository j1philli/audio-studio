/** SEC-7: agent credentials restricted to specific shows (and optionally episodes). */
import {test, expect} from 'bun:test';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Database} from 'bun:sqlite';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createService} from './server';
import {contextProject} from './agents';
import {makeProject} from '../studio/model';
import {migrate, migrations, schemaVersion} from './migrations';
import {Store} from './store';
import {AgentTokens, type AgentPrincipal} from './agent-tokens';
import {ToolRegistry, defineTool, z} from './mcp/registry';

const owner = 'scope-owner-test',
  offline = async () => {
    throw new Error('Network is disabled in this test.');
  };
const fish = {
  tools: async () => [
    {
      name: 'text_to_speech',
      inputSchema: {
        type: 'object',
        properties: {text: {type: 'string'}},
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      name: 'search_voices',
      inputSchema: {type: 'object', properties: {query: {type: 'string'}}, additionalProperties: false},
    },
  ],
  call: offline,
  begin: offline,
  finish: offline,
};
const hashOf = (n: number) => n.toString(16).padStart(64, '0');

/** Two shows (A in scope, B not), each with episodes, a context, a proposal, a version, a task, a transcription and a job. */
async function fixture() {
  const dir = mkdtempSync(tmpdir() + '/studio-scope-'),
    app = createService({
      dir,
      token: owner,
      fish: fish as any,
      providerKeys: {},
      providerTransport: offline,
      musicTransport: async () => Response.json({page: 1, page_count: 0, result_count: 0, results: []}),
      musicDownload: offline,
      voiceUpload: offline,
    });
  app.worker.tick = async () => {};
  app.provider.worker.tick = async () => {};
  const db = app.store.db,
    show = (name: string) =>
      app.production.saveShow({
        name,
        cast: [
          {name: 'Maya', voiceId: 'maya', personality: 'Warm'},
          {name: 'Eli', voiceId: 'eli', personality: 'Curious'},
        ],
      });
  const [showA, showB] = [show('A'), show('B')];
  const episode = (key: string, showId: string) =>
    app.production.prepare({requestKey: key, showId, title: 'Episode ' + key, script: 'Maya: Welcome.\nEli: Hello.'});
  let n = 0;
  const world = async (showId: string, key: string) => {
    const ep = episode(key + '-1', showId),
      sibling = episode(key + '-2', showId);
    const context = app.agents.saveContext({
      episode: ep.id,
      client: 'scope-fixture',
      requestKey: key,
      project: contextProject({...makeProject(), src: 'episode:' + ep.id}),
    });
    const proposal = (await app.registry.call(
      'create_edit_proposal',
      {
        contextId: context.id,
        requestKey: key,
        label: 'Quieter',
        explanation: 'Lower it.',
        operations: [{kind: 'gain', clip: '1', gain: 0.5}],
      },
      {owner: true, principal: null, requestId: 'fixture'},
    )) as any;
    // Raw rows: only the id → episode mapping matters to scope resolution, which runs before any handler.
    const version = hashOf(++n),
      audio = hashOf(1000 + n),
      task = crypto.randomUUID(),
      transcription = crypto.randomUUID(),
      job = crypto.randomUUID();
    db.query('INSERT INTO cloud_versions VALUES(?,?,?,NULL,?,?,?,?)').run(
      version,
      ep.id,
      'device',
      '[]',
      JSON.stringify({media: [{src: 'a.wav', hash: audio}]}),
      Date.now(),
      'fixture',
    );
    db.query(
      "INSERT INTO provider_tasks(id,provider,request_key,payload,digest,status,reserved,created,updated) VALUES(?,?,?,?,?,'cancelled',0,0,0)",
    ).run(
      task,
      'openai',
      key,
      JSON.stringify({operation: 'assistant', source: {episode: ep.id, revision: 1, clips: []}}),
      'd',
    );
    db.query('INSERT INTO transcription_groups VALUES(?,?,?,?,?,NULL)').run(transcription, ep.id, key, '{}', '[]');
    db.query("INSERT INTO episode_takes VALUES(?,?,?,'text','',0)").run(job, ep.id, ep.lines[0].id);
    const render = crypto.randomUUID(),
      renderPayload = {
        plan: {duration: 1, clips: []},
        sources: {},
        tags: {title: 'T', show: 'S', episodeId: ep.id, provenance: '', attribution: ''},
        chapters: [],
        options: {format: 'mp3', normalize: false, sampleRate: 44100, bitrate: 192},
      };
    db.query(
      "INSERT INTO renders VALUES(?,?,?,NULL,'generated-audio','mp3',?,'failed',NULL,'fixture',NULL,0,0,0,0)",
    ).run(render, 'key-' + render, ep.id, JSON.stringify(renderPayload));
    return {
      show: showId,
      episode: ep.id,
      sibling: sibling.id,
      line: ep.lines[0].id,
      context: context.id,
      proposal: proposal.structuredContent.id as string,
      version,
      audio,
      task,
      transcription,
      job,
      render,
    };
  };
  const a = await world(showA.id, 'a'),
    b = await world(showB.id, 'b');
  const issue = (resources: unknown, scopes = ['read', 'propose', 'generate']) =>
    app.agentTokens.issue({label: 'Scoped', scopes, days: 1, resources});
  const principal = (token: string) => app.agentTokens.verify(token)!;
  const call = (p: AgentPrincipal, name: string, args: Record<string, unknown>) =>
    app.registry.call(name, args, {owner: false, principal: p, requestId: 'scope'}) as Promise<any>;
  return {
    app,
    a,
    b,
    issue,
    principal,
    call,
    dir,
    close: async () => {
      await app.closeMcp();
      app.store.db.close();
      rmSync(dir, {recursive: true, force: true});
    },
  };
}
type World = Awaited<ReturnType<typeof fixture>>['a'];

/**
 * Every agent-callable tool, with arguments targeting `w`. Adding a tool without an entry here fails
 * the first test; `global`/`filtered` entries must match the tool's declared scope.
 */
const table: Record<string, 'global' | 'filtered' | ((w: World) => Record<string, unknown>)> = {
  get_provider_capabilities: 'global',
  get_fish_voice_capabilities: 'global',
  prepare_fish_voice_reference: 'global',
  propose_fish_voice_operation: 'global',
  get_fish_voice_operation: 'global',
  list_fish_voice_operations: 'global',
  search_fish_voices: 'global',
  begin_sync_audio_upload: 'global',
  find_music_sources: 'global',
  import_music_source: 'global',
  get_music_import: 'global',
  import_owner_music: 'global',
  list_music_library: 'global',
  hide_music_track: 'global',
  list_shows: 'filtered',
  list_episodes: 'filtered',
  list_music_usage: w => ({showId: w.show}),
  queue_recording_transcription: w => ({
    contextId: w.context,
    provider: 'openai',
    version: w.version,
    src: 'a.wav',
    hash: w.audio,
    requestKey: 't',
  }),
  get_recording_transcription: w => ({taskId: w.transcription}),
  queue_provider_task: w => ({
    contextId: w.context,
    provider: 'openai',
    operation: 'assistant',
    requestKey: 'q',
    input: {},
  }),
  request_provider_task_again: w => ({taskId: w.task, attempt: crypto.randomUUID()}),
  list_provider_tasks: w => ({episodeId: w.episode}),
  get_provider_task: w => ({taskId: w.task}),
  cancel_provider_task: w => ({taskId: w.task}),
  repair_job_audio: w => ({jobId: w.job}),
  list_episode_contexts: w => ({episodeId: w.episode}),
  get_episode_context: w => ({contextId: w.context}),
  create_edit_proposal: w => ({
    contextId: w.context,
    requestKey: 'p2',
    label: 'L',
    explanation: 'E',
    operations: [{kind: 'gain', clip: '1', gain: 0.4}],
  }),
  swap_music_clip: w => ({episodeId: w.episode, clip: '1', track: w.episode, requestKey: 'swap'}),
  match_music_levels: w => ({versionId: w.version, requestKey: 's'}),
  list_edit_proposals: w => ({episodeId: w.episode}),
  get_edit_proposal: w => ({proposalId: w.proposal}),
  get_agent_activity: w => ({episodeId: w.episode}),
  resume_episode: w => ({episodeId: w.episode}),
  list_line_takes: w => ({episodeId: w.episode, lineId: w.line}),
  request_line_retake: w => ({episodeId: w.episode, lineId: w.line, requestKey: 'r', text: 'Welcome.'}),
  adopt_line_take: w => ({episodeId: w.episode, lineId: w.line, takeId: w.job, expectedAudioRevision: 0}),
  archive_episode: w => ({episodeId: w.episode}),
  unarchive_episode: w => ({episodeId: w.episode}),
  get_take_response: w => ({episodeId: w.episode, takeId: w.job}),
  save_show: w => ({
    showId: w.show,
    expectedRevision: 1,
    name: 'Renamed',
    cast: [{name: 'Maya', voiceId: 'maya', personality: 'Warm'}],
  }),
  prepare_episode: w => ({requestKey: 'new-' + w.show, showId: w.show, title: 'New', script: 'Maya: Hi.'}),
  get_episode: w => ({episodeId: w.episode}),
  quote_episode: w => ({episodeId: w.episode}),
  get_fish_credits: w => ({showId: w.show}),
  generate_episode: w => ({episodeId: w.episode, revision: 1}),
  delete_episode: w => ({episodeId: w.sibling}),
  add_review_note: w => ({episodeId: w.episode, at: 1, kind: 'note', comment: 'Scoped note.'}),
  promote_review_notes: w => ({episodeId: w.episode, noteIds: ['df1ad14f']}),
  list_review_notes: w => ({episodeId: w.episode}),
  link_review_note: w => ({
    episodeId: w.episode,
    entityId: 'scoped-note',
    links: [{kind: 'take', takeId: '00000000-0000-4000-8000-000000000000'}],
    requestKey: 'scoped',
  }),
  address_review_note: w => ({episodeId: w.episode, entityIds: ['scoped-note'], summary: 'x', requestKey: 'scoped'}),
  list_sync_versions: w => ({episodeId: w.episode}),
  get_sync_version: w => ({version: w.version}),
  render_episode_mix: w => ({episodeId: w.episode, format: 'mp3'}),
  get_render: w => ({renderId: w.render}),
  check_episode_lines: w => ({episodeId: w.episode}),
  list_name_occurrences: w => ({episodeId: w.episode}),
  list_stale_pronunciations: w => ({showId: w.show, episodeId: w.episode}),
  analyze_mix: w => ({episodeId: w.episode}),
  analyze_speech_delivery: w => ({versionId: w.version}),
  audit_audio_range: w => ({episodeId: w.episode, start: 0, end: 1}),
  compare_mix_versions: w => ({beforeVersionId: w.version, afterVersionId: w.version}),
  audit_episode_audio: w => ({episodeId: w.episode}),
  get_sync_review_note: w => ({version: w.version, entity: 'n'}),
  create_episode_context: w => ({episodeId: w.episode, version: w.version}),
  prepare_sync_episode: w => ({episodeId: w.episode}),
  get_episode_history: w => ({episodeId: w.episode}),
  restore_episode_version: w => ({
    episodeId: w.episode,
    version: w.version,
    requestKey: 'restore-' + w.episode,
    expectedLiveVersion: null,
  }),
  revert_sync_change: w => ({
    episodeId: w.episode,
    version: w.version,
    requestKey: 'revert-' + w.episode,
    expectedHead: null,
  }),
  propose_sync_edits: w => ({
    baseVersion: w.version,
    requestKey: 's',
    label: 'L',
    operations: [{kind: 'gain', clip: '1', gain: 0.4}],
  }),
  retain_pronunciation_audio: w => ({
    showId: w.show,
    entry: crypto.randomUUID(),
    alternative: crypto.randomUUID(),
    source: 0,
    requestKey: 'pa',
  }),
  get_show_pronunciations: w => ({showId: w.show}),
  lint_script_markup: w => ({showId: w.show, script: 'Narrator: Hello.'}),
  set_episode_markup_overrides: w => ({episodeId: w.episode, acceptMarkup: {terms: ['Hello']}}),
  save_pronunciation_evidence: w => ({
    showId: w.show,
    expectedRevision: 0,
    requestKey: 'pe',
    entry: {
      id: crypto.randomUUID(),
      term: 'Maya',
      locale: 'en',
      meaning: 'name',
      alternatives: [],
      chosen: null,
      revision: 0,
    },
  }),
  select_show_pronunciation: w => ({
    showId: w.show,
    expectedRevision: 0,
    requestKey: 'sel',
    entry: {
      id: crypto.randomUUID(),
      term: 'Maya',
      locale: 'en',
      meaning: 'name',
      alternatives: [],
      chosen: null,
      revision: 0,
    },
  }),
  save_pronunciation_evidence_bulk: w => ({
    showId: w.show,
    expectedRevision: 0,
    requestKey: 'peb',
    entries: [
      {
        id: crypto.randomUUID(),
        term: 'Eli',
        locale: 'en',
        meaning: 'name',
        alternatives: [],
        chosen: null,
        revision: 0,
      },
    ],
  }),
};

test('every agent tool declares scope; out-of-scope targets are refused before the handler, in-scope ones pass', async () => {
  const {app, a, b, issue, principal, call, close} = await fixture();
  try {
    const agentTools = app.registry.names.filter(name => app.registry.scopeKind(name) !== 'owner');
    expect(Object.keys(table).sort()).toEqual(agentTools.sort());
    const scoped = principal(issue({shows: [a.show]}).token),
      open = principal(issue(null).token);
    expect(scoped.resources).toEqual({shows: [a.show], episodes: []});
    expect(open.resources).toBeNull();
    for (const [name, entry] of Object.entries(table)) {
      if (typeof entry === 'string') {
        expect([name, app.registry.scopeKind(name)]).toEqual([name, entry]);
        continue;
      }
      expect([name, app.registry.scopeKind(name)]).toEqual([name, 'resolver']);
      const denied = await call(scoped, name, entry(b));
      expect([name, denied.isError, denied.structuredContent?.code]).toEqual([name, true, 'out_of_scope']);
      expect(denied.structuredContent.scope).toEqual({shows: [a.show], episodes: []});
      // In scope (or unrestricted) the handler runs; it may still fail for its own reasons.
      for (const [p, w] of [
        [scoped, a],
        [open, b],
      ] as const) {
        const result = await call(p, name, entry(w));
        expect([name, result.structuredContent?.code]).not.toEqual([name, 'out_of_scope']);
      }
    }
    // Unknown ids are refused the same way, so a scoped credential cannot probe other shows.
    expect((await call(scoped, 'get_episode', {episodeId: crypto.randomUUID()})).structuredContent.code).toBe(
      'out_of_scope',
    );
    // Verb scopes still apply first.
    const reader = principal(issue({shows: [a.show]}, ['read']).token);
    expect((await call(reader, 'generate_episode', {episodeId: a.episode, revision: 1})).structuredContent.code).toBe(
      'forbidden',
    );
  } finally {
    await close();
  }
});

test('DEV-43: every tool classed archived "refused" refuses an agent on an archived episode, whatever its target', async () => {
  const {app, a, issue, principal, call, close} = await fixture();
  try {
    const open = principal(issue(null).token),
      refused = app.registry.names.filter(name => app.registry.archivedRule(name) === 'refused');
    // The gate is tested through each tool's own target (episode, version, context or task), not a list of ids.
    app.store.db.query("INSERT INTO episode_archives VALUES (?,?,'owner','Owner')").run(a.episode, Date.now());
    const args: Record<string, (w: World) => Record<string, unknown>> = {
      // Its create form targets the show (a new episode); the update form targets the archived episode.
      prepare_episode: w => ({episodeId: w.episode, expectedRevision: 1, title: 'Renamed'}),
    };
    expect(refused.length).toBeGreaterThanOrEqual(13);
    for (const name of refused) {
      const entry = args[name] ?? table[name];
      if (typeof entry !== 'function') throw new Error(`${name} has no arguments in the table`);
      const result = await call(open, name, entry(a));
      expect([name, result.structuredContent?.code]).toEqual([name, 'episode_archived']);
    }
    // Tools classed "allowed" are not refused for being archived.
    for (const name of app.registry.names.filter(name => app.registry.archivedRule(name) === 'allowed')) {
      const entry = table[name];
      if (typeof entry !== 'function') continue;
      const result = await call(open, name, entry(a));
      expect([name, result.structuredContent?.code]).not.toEqual([name, 'episode_archived']);
    }
  } finally {
    await close();
  }
});

/**
 * DEV-43: every owner POST route, pinned with its archive class. "spend" routes start paid or provider work and
 * must refuse an archived episode; the others are owner edits, settings, settlements or releases, which archive
 * never blocks (the plan's rule: archive freezes spending and agents, not the owner's own edits).
 */
const ownerPostRoutes: Record<string, 'spend' | 'archive' | 'allowed'> = {
  '/v1/pairing/codes': 'allowed',
  '/connect': 'allowed',
  '/v1/fish/disconnect': 'allowed',
  '/v1/providers/settings': 'allowed',
  '/v1/agent-connections': 'allowed',
  '/v1/agent-connections/:id/settings': 'allowed',
  '/v1/agent-connections/:id/revoke': 'allowed',
  '/v1/shows': 'allowed',
  '/v1/shows/:id/settings': 'allowed',
  '/v1/shows/:id/fish-limit': 'allowed',
  '/v1/episodes': 'allowed',
  '/v1/episodes/:id/draft': 'allowed',
  '/v1/episodes/:id/feedback/resolve': 'allowed',
  '/v1/episodes/:id/listening': 'allowed',
  '/v1/episodes/:id/note-reviews/verdict': 'allowed',
  '/v1/episodes/:id/delete': 'allowed',
  '/v1/episodes/:id/archive': 'archive',
  '/v1/episodes/:id/unarchive': 'archive',
  '/v1/shows/:id/delete': 'allowed',
  '/v1/episodes/:id/agent-notes/:id/dismiss': 'allowed',
  '/v1/episodes/:id/generate': 'spend',
  '/v1/episodes/:id/resume': 'spend',
  '/v1/episodes/:id/feedback': 'allowed',
  '/v1/episodes/:id/retake/resolve': 'allowed',
  '/v1/episodes/:id/retake': 'spend',
  '/v1/episodes/:id/adopt': 'allowed',
  '/v1/provider-tasks': 'spend',
  '/v1/fish/voice-references': 'allowed',
  '/v1/fish/voice-operations': 'allowed',
  '/v1/fish/voice-operations/:id/approve': 'allowed',
  '/v1/fish/voice-operations/:id/cancel': 'allowed',
  '/v1/transcriptions': 'spend',
  '/v1/transcriptions/:id/retry': 'spend',
  '/v1/provider-tasks/:id/retain-pronunciation': 'allowed',
  '/v1/provider-tasks/:id/settle': 'allowed',
  '/v1/provider-tasks/:id/again': 'spend',
  '/v1/provider-tasks/:id/recover': 'allowed',
  '/v1/provider-tasks/:id/cancel': 'allowed',
  '/v1/episodes/:id/approval': 'allowed',
  '/v1/agent/proposals/:id/auto-grant': 'allowed',
  '/v1/agent/contexts': 'allowed',
  '/v1/agent/proposals': 'allowed',
  '/v1/agent/proposals/:id/decision': 'allowed',
  '/v1/jobs': 'allowed',
  '/v1/jobs/:id/refetch': 'allowed',
};

test('DEV-43: every owner POST route has an archive class, and each spending route refuses an archived episode', async () => {
  const {app, a, close} = await fixture();
  try {
    const routes = app.router
      .inventory()
      .filter(r => r.startsWith('owner POST '))
      .map(r =>
        r
          .slice('owner POST '.length)
          .replace(/^\^/, '')
          .replace(/\$$/, '')
          .replaceAll('\\/', '/')
          .replaceAll('([a-f0-9-]{36})', ':id'),
      );
    // A new owner POST route must be classed here (and, if it spends, gated and tested below).
    expect(routes.sort()).toEqual(Object.keys(ownerPostRoutes).sort());
    app.store.db.query("INSERT INTO episode_archives VALUES (?,?,'owner','Owner')").run(a.episode, Date.now());
    const post = async (path: string, body: unknown) => {
      const r = await app.fetch(
        new Request('http://127.0.0.1:4318' + path, {
          method: 'POST',
          headers: {Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json'},
          body: JSON.stringify(body),
        }),
      );
      return [path, r.status, ((await r.json()) as {code?: string}).code];
    };
    // The fixture's task, as a released (cancelled, uncharged) assistant task, so "again" may ask for it.
    app.store.db.query('UPDATE provider_tasks SET payload=?,charged=0 WHERE id=?').run(
      JSON.stringify({
        provider: 'openai',
        operation: 'assistant',
        requestKey: 'fixture-task',
        source: {episode: a.episode, revision: 1, clips: []},
        input: {},
      }),
      a.task,
    );
    const tasks = app.store.db.query('SELECT COUNT(*) AS n FROM provider_tasks').get();
    const spend: [string, unknown][] = [
      [`/v1/episodes/${a.episode}/generate`, {revision: 1}],
      [`/v1/episodes/${a.episode}/resume`, {}],
      [`/v1/episodes/${a.episode}/retake`, {lineId: a.line, requestKey: 'r-archived', text: 'Welcome.'}],
      [
        '/v1/provider-tasks',
        {context: a.context, provider: 'openai', operation: 'assistant', requestKey: 'q-archived', input: {}},
      ],
      [
        '/v1/transcriptions',
        {
          context: a.context,
          provider: 'openai',
          version: a.version,
          src: app.agents.project(a.context).assets[0]!.src,
          hash: a.audio,
          requestKey: 't-archived',
        },
      ],
      [`/v1/provider-tasks/${a.task}/again`, {attempt: crypto.randomUUID()}],
    ];
    expect(spend.map(([path]) => path.replace(/[a-f0-9-]{36}/g, ':id')).sort()).toEqual(
      Object.entries(ownerPostRoutes)
        .filter(([, kind]) => kind === 'spend')
        .map(([path]) => path)
        // A retry asks the coordinator again (`requestAgain` → its quote), which `/again` covers here.
        .filter(path => path !== '/v1/transcriptions/:id/retry')
        .sort(),
    );
    for (const [path, body] of spend) expect(await post(path, body)).toEqual([path, 409, 'episode_archived']);
    expect(app.store.db.query('SELECT COUNT(*) AS n FROM provider_tasks').get()).toEqual(tasks);
  } finally {
    await close();
  }
});

test('R3a duck edit operations (clip or lane) and generate_episode reuseTakes are scope-checked like their tools', async () => {
  const {a, b, issue, principal, call, close} = await fixture();
  try {
    const scoped = principal(issue({shows: [a.show]}).token);
    for (const op of [
      {kind: 'duck', clip: '1', hold: 2},
      {kind: 'duck', lane: 'Music', hold: 2, attack: 0.3, release: 1},
    ]) {
      const branch = (w: World) => ({baseVersion: w.version, requestKey: 'duck', label: 'Duck', operations: [op]}),
        proposal = (w: World) => ({
          contextId: w.context,
          requestKey: 'duck',
          label: 'Duck',
          explanation: 'Hold through pauses.',
          operations: [op],
        });
      for (const [name, args] of [
        ['propose_sync_edits', branch],
        ['create_edit_proposal', proposal],
      ] as const) {
        expect([name, (await call(scoped, name, args(b))).structuredContent.code]).toEqual([name, 'out_of_scope']);
        // In scope the handler runs; the fixture's clips are speech, so the duck is refused on its merits.
        const own = await call(scoped, name, args(a));
        expect([name, own.isError, own.structuredContent.code]).not.toEqual([name, true, 'out_of_scope']);
      }
    }
    expect(
      (await call(scoped, 'generate_episode', {episodeId: b.episode, revision: 1, reuseTakes: false})).structuredContent
        .code,
    ).toBe('out_of_scope');
  } finally {
    await close();
  }
});

test('a tool without a scope declaration cannot be registered', () => {
  const tool = (scope?: 'global') =>
    defineTool({
      name: 'probe',
      access: 'read',
      ...(scope ? {scope} : {}),
      description: 'Probe.',
      input: z.object({}).strict(),
      handler: () => ({}),
    });
  expect(() => new ToolRegistry([tool()])).toThrow('must declare scope');
  expect(() => new ToolRegistry([tool('global')])).not.toThrow();
  expect(
    () =>
      new ToolRegistry([
        defineTool({
          name: 'owner_probe',
          access: 'owner',
          description: 'Owner.',
          input: z.object({}).strict(),
          handler: () => ({}),
        }),
      ]),
  ).not.toThrow();
});

test('deprecated argument aliases are resolved before the scope check', async () => {
  const {a, b, issue, principal, call, close} = await fixture();
  try {
    const scoped = principal(issue({shows: [a.show]}).token);
    for (const [name, args] of [
      ['list_sync_versions', {episode: b.episode}],
      ['get_show_pronunciations', {show: b.show}],
      ['get_recording_transcription', {id: b.transcription}],
      ['prepare_sync_episode', {episode: b.episode}],
      [
        'save_show',
        {id: b.show, expectedRevision: 1, name: 'X', cast: [{name: 'Maya', voiceId: 'maya', personality: 'Warm'}]},
      ],
    ] as const)
      expect([name, (await call(scoped, name, args)).structuredContent.code]).toEqual([name, 'out_of_scope']);
    expect((await call(scoped, 'list_sync_versions', {episode: a.episode})).isError).toBeUndefined();
    expect((await call(scoped, 'get_show_pronunciations', {show: a.show})).isError).toBeUndefined();
  } finally {
    await close();
  }
});

test('list tools show only in-scope shows and episodes; new shows and episodes in narrowed shows are refused', async () => {
  const {app, a, b, issue, principal, call, close} = await fixture();
  try {
    const scoped = principal(issue({shows: [a.show]}).token),
      narrow = principal(issue({shows: [a.show], episodes: [a.sibling]}).token),
      open = principal(issue(null).token);
    const ids = async (p: AgentPrincipal, name: string, args: Record<string, unknown> = {}) =>
      ((await call(p, name, args)).structuredContent.items as {id: string}[]).map(i => i.id);
    expect(await ids(scoped, 'list_shows')).toEqual([a.show]);
    expect((await ids(open, 'list_shows')).sort()).toEqual([a.show, b.show].sort());
    expect((await ids(scoped, 'list_episodes')).sort()).toEqual([a.episode, a.sibling].sort());
    expect(await ids(narrow, 'list_episodes')).toEqual([a.sibling]);
    expect(await ids(open, 'list_episodes')).toHaveLength(4);
    // Cursor paging stays within scope.
    const first = await call(scoped, 'list_episodes', {limit: 1}),
      second = await call(scoped, 'list_episodes', {limit: 1, cursor: first.structuredContent.nextCursor});
    expect(
      [...first.structuredContent.items, ...second.structuredContent.items].map((e: {id: string}) => e.id).sort(),
    ).toEqual([a.episode, a.sibling].sort());
    expect(second.structuredContent.nextCursor).toBeNull();
    // Creating shows is refused for any show-limited credential; whole-show actions for episode-narrowed shows.
    const cast = [{name: 'Maya', voiceId: 'maya', personality: 'Warm'}];
    expect((await call(scoped, 'save_show', {name: 'New', cast})).structuredContent.code).toBe('out_of_scope');
    expect((await call(open, 'save_show', {name: 'New', cast})).isError).toBeUndefined();
    expect(
      (await call(narrow, 'prepare_episode', {requestKey: 'n1', showId: a.show, title: 'T', script: 'Maya: Hi.'}))
        .structuredContent.code,
    ).toBe('out_of_scope');
    expect(
      (await call(scoped, 'prepare_episode', {requestKey: 'n1', showId: a.show, title: 'T', script: 'Maya: Hi.'}))
        .isError,
    ).toBeUndefined();
    expect((await call(narrow, 'get_episode', {episodeId: a.episode})).structuredContent.code).toBe('out_of_scope');
    expect((await call(narrow, 'get_episode', {episodeId: a.sibling})).isError).toBeUndefined();
    expect((await call(narrow, 'get_show_pronunciations', {showId: a.show})).isError).toBeUndefined();
    // Episodes created later in a fully granted show are in scope.
    const later = app.production.prepare({requestKey: 'later', showId: a.show, title: 'Later', script: 'Maya: Hi.'});
    expect(await ids(scoped, 'list_episodes')).toContain(later.id);
    expect(await ids(narrow, 'list_episodes')).not.toContain(later.id);
  } finally {
    await close();
  }
});

test('agent connection endpoints validate, store and return the resource scope; MCP and sync audio enforce it', async () => {
  const {app, a, b, close} = await fixture(),
    server = Bun.serve({port: 0, fetch: app.fetch});
  const http = (method: string, path: string, body?: unknown, token = owner) =>
    app.fetch(
      new Request('http://127.0.0.1:4318' + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + token,
          ...(body === undefined ? {} : {'Content-Type': 'application/json'}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
  try {
    const bad = await http('POST', '/v1/agent-connections', {
      label: 'Bad',
      scopes: ['read'],
      resources: {shows: [crypto.randomUUID()]},
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).code).toBe('invalid_resources');
    const stray = await http('POST', '/v1/agent-connections', {
      label: 'Bad',
      scopes: ['read'],
      resources: {shows: [a.show], episodes: [b.episode]},
    });
    expect(stray.status).toBe(400);
    expect((((await stray.json()) as any).issues as {code: string}[])[0].code).toBe('episode_outside_shows');
    expect(
      (await http('POST', '/v1/agent-connections', {label: 'Bad', scopes: ['read'], resources: {shows: []}})).status,
    ).toBe(400);
    const created = await http('POST', '/v1/agent-connections', {
        label: 'Show A agent',
        scopes: ['read', 'propose'],
        resources: {shows: [a.show, a.show], episodes: [a.episode]},
      }),
      issued = (await created.json()) as any;
    expect(created.status).toBe(201);
    expect(issued.connection.resources).toEqual({shows: [a.show], episodes: [a.episode]});
    const legacy = (await (
      await http('POST', '/v1/agent-connections', {label: 'Everything', scopes: ['read']})
    ).json()) as any;
    expect(legacy.connection.resources).toBeNull();
    const listed = ((await (await http('GET', '/v1/agent-connections')).json()) as any).connections as {
      id: string;
      resources: unknown;
    }[];
    expect(listed.find(c => c.id === issued.connection.id)!.resources).toEqual({
      shows: [a.show],
      episodes: [a.episode],
    });
    expect(JSON.stringify(listed)).not.toContain(issued.token);

    // MCP over HTTP: the endpoint carries the credential's scope into every call.
    const client = new Client({name: 'scope-test', version: '1'}, {versionNegotiation: {mode: {pin: '2026-07-28'}}});
    await client.connect(
      new StreamableHTTPClientTransport(new URL('/mcp', server.url), {
        requestInit: {headers: {Authorization: 'Bearer ' + issued.token}},
      }),
    );
    try {
      const denied = (await client.callTool({name: 'get_episode', arguments: {episodeId: b.episode}})) as any;
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent.code).toBe('out_of_scope');
      const allowed = (await client.callTool({name: 'get_episode', arguments: {episodeId: a.episode}})) as any;
      expect(allowed.isError).toBeFalsy();
      const suggestion = {
        kind: 'fix',
        comment: 'Shorten this gap?',
        at: 2,
        requestReview: true,
        requestKey: 'check-gap',
      };
      const add = (versionId: string) =>
        client.callTool({name: 'add_review_note', arguments: {...suggestion, versionId}});
      expect(await add(b.version)).toMatchObject({isError: true, structuredContent: {code: 'out_of_scope'}});
      const result = await add(a.version);
      expect(result).toMatchObject({structuredContent: {episodeId: a.episode, entityId: expect.any(String)}});
      const queued = await client.callTool({
        name: 'list_review_notes',
        arguments: {episodeId: a.episode, author: 'agent'},
      });
      expect(queued).toMatchObject({
        structuredContent: {
          notes: [
            {
              entityId: (result.structuredContent as {entityId: string}).entityId,
              author: 'agent',
              authorLabel: 'Show A agent',
              state: 'addressed',
            },
          ],
        },
      });
      const shows = (await client.callTool({name: 'list_shows', arguments: {}})) as any;
      expect(shows.structuredContent.items.map((s: {id: string}) => s.id)).toEqual([a.show]);
    } finally {
      await client.close();
    }

    // Sync audio: in-scope references (and the owner, and unrestricted credentials) reach the audio store; others are refused.
    const audio = async (hash: string, token: string) => {
      const r = await http('GET', '/v1/sync/audio/' + hash + '/file', undefined, token);
      return {status: r.status, code: ((await r.json()) as any).code};
    };
    expect(await audio(b.audio, issued.token)).toEqual({status: 403, code: 'out_of_scope'});
    expect((await audio(a.audio, issued.token)).code).not.toBe('out_of_scope');
    expect((await audio(b.audio, legacy.token)).code).not.toBe('out_of_scope');
    expect((await audio(b.audio, owner)).code).not.toBe('out_of_scope');
    // Imported music is a shared library; uploads are the uploader's own.
    const music = hashOf(9001),
      mine = hashOf(9002),
      theirs = hashOf(9003);
    app.store.db
      .query("INSERT INTO music_imports VALUES('k','openverse','x','ready',?,'')")
      .run(JSON.stringify({audio: {hash: music}}));
    app.store.db
      .query('INSERT INTO settings VALUES(?,?)')
      .run('sync.audio.claim:' + mine, JSON.stringify({principal: issued.connection.id, touched: 0}));
    app.store.db
      .query('INSERT INTO settings VALUES(?,?)')
      .run('sync.audio.claim:' + theirs, JSON.stringify({principal: legacy.connection.id, touched: 0}));
    expect((await audio(music, issued.token)).code).not.toBe('out_of_scope');
    expect((await audio(mine, issued.token)).code).not.toBe('out_of_scope');
    expect((await audio(theirs, issued.token)).code).toBe('out_of_scope');
    // Uploads are content-addressed and not show-bound.
    expect(((await (await http('POST', '/v1/sync/uploads', {}, issued.token)).json()) as any).code).not.toBe(
      'out_of_scope',
    );
  } finally {
    server.stop(true);
    await close();
  }
});

test('migration v2 adds the resource column; credentials issued before it keep unrestricted access', () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-scope-migrate-'));
  try {
    const v1 = new Database(join(dir, 'studio.sqlite'), {create: true});
    migrate(v1, migrations.slice(0, 1));
    expect(schemaVersion(v1)).toBe(1);
    expect((v1.query('PRAGMA table_info(agent_connections)').all() as {name: string}[]).map(c => c.name)).not.toContain(
      'resources',
    );
    const token = 'mcp_' + 'A'.repeat(43),
      digest = new Bun.CryptoHasher('sha256').update(token).digest('hex');
    v1.query('INSERT INTO agent_connections VALUES(?,?,?,?,?,?,0)').run(
      crypto.randomUUID(),
      'Old agent',
      digest,
      JSON.stringify(['propose', 'read']),
      Date.now(),
      Date.now() + 86400000,
    );
    v1.close();
    const store = new Store(dir);
    try {
      expect(schemaVersion(store.db)).toBe(migrations.length);
      expect(
        (store.db.query('PRAGMA table_info(agent_connections)').all() as {name: string; type: string}[]).find(
          c => c.name === 'resources',
        ),
      ).toMatchObject({type: 'TEXT'});
      const tokens = new AgentTokens(store.db);
      expect(tokens.verify(token)).toMatchObject({label: 'Old agent', scopes: ['propose', 'read'], resources: null});
      expect(tokens.list()[0].resources).toBeNull();
      expect(migrate(store.db)).toBe(migrations.length);
    } finally {
      store.db.close();
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
