/** Composition root: builds the domain services, the MCP tool registry and the HTTP route table. */
import {randomBytes} from 'node:crypto';
import {sweepStorage} from './quotas';
import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {FishVoices} from './fish-voice';
import {TranscriptionGroups} from './transcription-groups';
import {CreativeApi, creativeTools} from './creative-api';
import {SyncApi, syncTools} from './sync-api';
import {Renders, renderPublicRoutes, renderRoutes, renderTools} from './renders';
import {LineChecks, lineCheckTools, recognizerFrom, type Recognizer} from './line-checks';
import {MixQC} from './mix-qc-tools';
import {AudioAudits, auditTools} from './audio-audit';
import {qaRoutes} from './qa-routes';
import {NameClips, nameClipRoutes, nameClipTools} from './name-clips';
import {StaleAudit, staleTools} from './stale-pronunciations';
import {Approval} from './approval';
import {providerRuntime} from './providers/runtime';
import {BackgroundEngine, fishJobLane, providerLane, voiceLane} from './providers/engine';
import {Agents} from './agents';
import {AgentTokens} from './agent-tokens';
import {TaskJournal} from './providers/journal';
import {ProviderConfig} from './providers/config';
import {Store} from './store';
import {Fish} from './fish';
import {FishAccount} from './fish-account';
import {Worker} from './worker';
import {FishApi} from './fish-api';
import {Production} from './production';
import {ProviderTasks, TrialJobs, type Kick} from './provider-tasks';
import {loadEnv, type Env} from './env';
import {REQUEST_BODY_BYTES} from './limits';
import {log, logFailure} from './log';
import {ToolRegistry} from './mcp/registry';
import {ResourceIndex} from './resource-scope';
import {serviceTools} from './mcp/tools';
import {ReviewNotes} from './review-notes';
import {NoteReviews} from './note-reviews';
import {createMcpEndpoint} from './mcp/endpoint';
import {OwnerAuth, identifier} from './http/auth';
import {eventRoutes} from './http/event-routes';
import {liveHooks} from './live-hooks';
import {Pairing} from './pairing';
import {createHttpHandler} from './http/routes';
import {ownerRoutes, principalRoutes, publicRoutes} from './http/owner-routes';

type Transport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type ServiceOptions = {
  dir?: string;
  origin?: string;
  /** Owner pairing token supplied by the caller; like STUDIO_TOKEN it is never written to disk. */
  token?: string;
  fish?: Fish;
  providerTransport?: Transport;
  /** `fishApi` (DEV-42): Fish's HTTP API key fallback, as AUDIO_STUDIO_FISH_API_KEY. */
  providerKeys?: Partial<Record<'openai' | 'xai' | 'fishApi', string>>;
  /** DEV-42: the HTTP client for Fish's API (tests pass a fake; nothing else is ever called). */
  fishApiHttp?: (input: string, init: RequestInit) => Promise<Response>;
  musicTransport?: Transport;
  musicDownload?: (url: string) => Promise<Response>;
  voiceUpload?: (url: string, path: string, hash: string) => Promise<void>;
  /** Parsed environment; defaults to `loadEnv()`. */
  env?: Env;
  /** Line-check speech recognizer; defaults to the image's whisper.cpp (ASR_WHISPER_*), else none. */
  recognizer?: Recognizer | null;
  /** Render video artwork downloads; defaults to the DNS-pinned public HTTPS downloader. */
  artworkDownload?: (url: string, maxBytes: number) => Promise<Response>;
};
export type TokenSource = 'option' | 'environment' | 'file' | 'generated';

/**
 * The owner token: an explicit option, then STUDIO_TOKEN, then the persisted pairing token, else a new
 * one. Only a generated token is persisted (SEC-4); a copy of the environment token left by an older
 * version is removed.
 */
function ownerToken(
  path: string,
  supplied: string | undefined,
  environment: string | undefined,
): {token: string; source: TokenSource} {
  if (supplied) return {token: supplied, source: 'option'};
  if (environment) {
    try {
      if (existsSync(path) && readFileSync(path, 'utf8').trim() === environment) {
        unlinkSync(path);
        log.info('Removed a persisted copy of STUDIO_TOKEN from the data directory.');
      }
    } catch (err) {
      log.warn('Could not remove a persisted copy of STUDIO_TOKEN.', {err});
    }
    return {token: environment, source: 'environment'};
  }
  const saved = existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
  if (saved) return {token: saved, source: 'file'};
  const token = randomBytes(32).toString('base64url');
  writeFileSync(path, token, {mode: 0o600});
  return {token, source: 'generated'};
}

export function createService(options: ServiceOptions = {}) {
  const env = options.env ?? loadEnv();
  const store = new Store(options.dir);
  const origin = options.origin || env.origin;
  const tokenPath = resolve(store.dir, 'pairing-token'),
    {token, source: tokenSource} = ownerToken(tokenPath, options.token, env.studioToken);
  const fish = options.fish || new Fish(store, origin),
    worker = new Worker(store, fish, fetch, Date.now, false);
  const production = new Production(store, fish);
  production.origin = origin;
  const agents = new Agents(store.db, id => {
    production.assertEpisode(id);
  });
  // A deleted episode's activity log stays readable (its tombstone keeps it auditable).
  agents.assertAuditable = id => {
    if (!production.tombstone(id)) production.assertEpisode(id);
  };
  const sync = new SyncApi(store, production, agents, origin);
  // DEV-44: adoptions over MCP land on the live episode.
  production.takes.liveAdopt = (episode, adoptions, requestKey, by) =>
    sync.adoptOnLive(episode, adoptions, requestKey, by);
  // W5: service-side mix renders (ffmpeg only; never a provider call).
  const renders = new Renders({store, production, sync, origin, download: options.artworkDownload});
  // W12: local line checks (free speech recognizer) and mix audits (duplicates, clicks, clipping, silence).
  const lineChecks = new LineChecks({
      store,
      production,
      recognizer: options.recognizer !== undefined ? options.recognizer : recognizerFrom(env.asr),
      parallel: env.asr.parallel,
    }),
    audits = new AudioAudits({store, renders});
  worker.onSucceeded = id => {
    lineChecks.onJobSucceeded(id);
    // Round 3 level matching: measure each generated line's loudness as it arrives (never throws).
    void production.loudness.ensure('job:' + id, resolve(store.dir, id + '.wav'));
  };
  const voices = new FishVoices(store, fish, sync.audio, options.voiceUpload);
  const creative = new CreativeApi(store, production, sync.audio, options.musicTransport, options.musicDownload);
  // Setter injection breaks the Production ↔ Creative/Providers and Agents ↔ Approval cycles.
  production.music = creative.music;
  // R3: show terms prompt the line checks' name pass and drive the name clips.
  lineChecks.terms = show => creative.resources.read(show).pronunciations.map(e => e.term);
  // R4: scripts that carry an entry's respelling ("Bell-er-in") instead of the term still get name checks.
  lineChecks.aliases = show =>
    new Map(
      creative.resources
        .read(show)
        .pronunciations.map(e => [
          e.term,
          e.alternatives.filter(a => a.notation === 'respelling').map(a => a.rendering),
        ]),
    );
  const nameClips = new NameClips({store, production, checks: lineChecks, origin});
  nameClips.terms = show =>
    creative.resources.read(show).pronunciations.map(e => ({
      id: e.id,
      term: e.term,
      rendering: e.alternatives.find(a => a.id === e.chosen)?.rendering ?? '',
      chosenBy: e.chosen ? (e.chosenBy?.kind === 'agent' ? e.chosenBy.label : 'owner') : '',
    }));
  production.showPronunciations = show => creative.resources.read(show).pronunciations;
  production.pronunciationSnapshot = show =>
    creative.resources.read(show).pronunciations.flatMap(e => {
      const a = e.alternatives.find(a => a.id === e.chosen);
      return a
        ? [
            {
              id: e.id,
              revision: e.revision,
              term: e.term,
              locale: e.locale,
              rendering: a.rendering,
              notation: a.notation,
            },
          ]
        : [];
    });
  // Round 6: stale renderings after a pick change, and the `affected` count select_show_pronunciation returns.
  const staleAudit = new StaleAudit(production, creative.resources);
  creative.affected = (show, entries) => staleAudit.affected(show, entries);
  const approval = new Approval(store, agents, id => production.showOf(id));
  agents.verifyAutomatic = (id, meta) => approval.authorize(id, meta);
  agents.readAuthorization = id => approval.authorization(id);
  agents.declineAuthorization = id => approval.revoke(id);
  const resources = new ResourceIndex(store.db),
    agentTokens = new AgentTokens(store.db, Date.now, resources),
    providerJournal = new TaskJournal(store.db);
  const providerConfig = new ProviderConfig(store, providerJournal, options.providerKeys ?? env.providerKeys);
  // Read-only balance source: only `get_credit_balance` is ever called through it.
  const fishAccount = new FishAccount({
    connected: () => store.get('oauth.tokens') !== undefined,
    tools: () => fish.tools(),
    call: (name, args, callOptions) => fish.call(name, args, callOptions),
  });
  providerConfig.fishAccount = fishAccount;
  // DEV-42: Fish's HTTP API. The key is read per call (a key saved in settings wins over the environment).
  const fishApi = new FishApi(() => providerConfig.fishApiKey(), options.fishApiHttp);
  production.fishApi = fishApi;
  worker.fishApi = fishApi;
  // R3a: prepare_episode and request_line_retake check sent text against the account's per-call limit.
  production.perCallTextLimit = () => fishAccount.snapshot().account?.perCallTextLimit;
  const provider = providerRuntime(
    store,
    agents,
    providerConfig,
    providerJournal,
    options.providerTransport,
    sync.audio,
    sync.versions,
  );
  const transcriptions = new TranscriptionGroups(
    store,
    agents,
    sync.versions,
    sync.audio,
    providerJournal,
    provider.coordinator,
  );
  production.providers = provider.jobs;
  // W11 span retakes: word timings from provider transcriptions, and the splice before publishing.
  production.takes.words = (episode, job) => transcriptions.recordingWords(episode, job);
  worker.finishAudio = (job, wav, metadata) => production.takes.finishAudio(job, wav, metadata);
  const noteReviews = new NoteReviews(store.db, production);
  const reviewNotes = new ReviewNotes(store.db, production, noteReviews, renders);
  // ARCH-5: one background engine. The provider journal's lease fences every lane, recovers all of them
  // on adoption, and is the only tick entry point (interval and post-mutation kicks alike).
  let lastSweep = Date.now();
  const background = new BackgroundEngine(
    provider.worker,
    [fishJobLane(worker), providerLane(provider.worker), voiceLane(voices)],
    {
      housekeeping: () => {
        if (Date.now() - lastSweep < 3600_000) return;
        lastSweep = Date.now();
        void sweepStorage({
          audio: sync.audio,
          music: creative.music,
          reference: creative.reference,
          renders,
        }).catch(logFailure('Storage sweep failed.', {task: 'sweep'}));
      },
    },
  );
  const kick: Kick = background.kick;
  const tasks = new ProviderTasks({
    store,
    journal: providerJournal,
    production,
    agents,
    config: providerConfig,
    runtime: provider,
    fish,
    creative,
    kick,
  });
  const trial = new TrialJobs({store, fish, kick});
  const initialAgentContext = (id: string) => sync.initialAgentContext(id);

  const mixQC = new MixQC(renders, lineChecks, env.aadd);
  const startBackground = (start: {standby?: boolean} = {}) => {
    renders.resume();
    lineChecks.resume();
    audits.resume();
    return background.start(start);
  };
  const stopBackground = async () => {
    await renders.stop();
    await mixQC.stop();
    await lineChecks.stop();
    await audits.stop();
    return background.stop();
  };

  const registry = new ToolRegistry(
    [
      ...syncTools(sync),
      ...renderTools(renders),
      ...lineCheckTools(lineChecks),
      ...nameClipTools(nameClips),
      ...staleTools(staleAudit),
      ...auditTools(audits),
      ...mixQC.tools(),
      ...creativeTools(creative),
      ...serviceTools({
        live: episode => sync.liveSummary(episode),
        production,
        agents,
        worker,
        voices,
        transcriptions,
        tasks,
        trial,
        kick,
        initialAgentContext,
        fishAccount,
        reviewNotes,
        noteReviews,
      }),
    ],
    resources,
  );
  // Live changes: the writes the apps show announce their topics (live-hooks.ts).
  const pairing = new Pairing(store.db);
  liveHooks({store, production, agents, sync, journal: providerJournal, fish, pairing, noteReviews, reviewNotes});
  const auth = new OwnerAuth(token, origin.startsWith('https:'), pairing),
    identify = identifier(auth, agentTokens);
  const mcp = createMcpEndpoint({registry, origin, identify});
  const routes = [
    ...publicRoutes({auth, pairing, fish, origin, consolePath: env.assets.console}),
    ...renderPublicRoutes(renders),
    ...nameClipRoutes(nameClips),
    ...principalRoutes({sync, mcp, resources, store}),
    ...renderRoutes(renders, resources),
    ...qaRoutes(lineChecks, audits),
    ...eventRoutes(store.live, auth),
    ...ownerRoutes({
      store,
      renders,
      pairing,
      fish,
      production,
      agents,
      approval,
      agentTokens,
      providerConfig,
      fishAccount,
      worker,
      voices,
      transcriptions,
      sync,
      creative,
      tasks,
      trial,
      kick,
      initialAgentContext,
      reviewNotes,
      noteReviews,
    }),
  ];
  const http = createHttpHandler({origin, routes, identify, trustedProxies: env.trustProxy, live: store.live});
  return {
    fetch: http.fetch,
    router: http.router,
    registry,
    worker,
    fish,
    background,
    startBackground,
    stopBackground,
    provider,
    store,
    pairing,
    tokenPath,
    tokenSource,
    production,
    agents,
    approval,
    agentTokens,
    providerConfig,
    fishAccount,
    providerJournal,
    providerTasks: tasks,
    sync,
    renders,
    lineChecks,
    nameClips,
    staleAudit,
    audits,
    creative,
    transcriptions,
    voices,
    reviewNotes,
    noteReviews,
    closeMcp: mcp.close,
    live: store.live,
  };
}

if (import.meta.main) {
  const env = loadEnv();
  const app = createService({env});
  app.startBackground({standby: true});
  const server = Bun.serve({
    hostname: env.host,
    port: env.port,
    fetch: app.fetch,
    idleTimeout: 120,
    maxRequestBodySize: REQUEST_BODY_BYTES,
  });
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      // Open live streams never end on their own: close them so the graceful stop does not wait on them.
      app.store.live.close();
      await server.stop(false);
      await app.stopBackground();
      await app.closeMcp();
      app.store.db.close();
      process.exit(0);
    })().catch(err => {
      log.error('Shutdown failed.', {err});
      process.exit(1);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  log.info('Audio Studio service listening.', {
    url: String(server.url),
    pairingToken: app.tokenSource === 'environment' ? 'STUDIO_TOKEN' : 'pairing-token file in DATA_DIR',
  });
  console.log(
    `Audio Studio service listening on ${server.url}. Pair the app with a code: the setup code is in the "Pair your first device" log line while no device is paired; a paired device or the console creates one-time codes. Master token fallback: ${app.tokenSource === 'environment' ? 'STUDIO_TOKEN' : app.tokenPath}.`,
  );
  // Prints the setup code (only while no device is paired) and replaces it when it expires.
  app.pairing.start();
  setInterval(() => app.pairing.ensureSetupCode(), 60_000).unref();
}
