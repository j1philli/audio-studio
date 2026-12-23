/** Provider task and legacy Fish job use cases shared by the HTTP routes and MCP tools (ARCH-1). */
import {resolve} from 'node:path';
import Ajv from 'ajv';
import {z} from 'zod';
import {capabilities} from './providers/capabilities';
import {taskIntent, type TaskJournal} from './providers/journal';
import {recoverProviderArtifact} from './providers/recovery';
import type {providerRuntime} from './providers/runtime';
import type {ProviderConfig} from './providers/config';
import type {Store} from './store';
import type {Fish} from './fish';
import {fishBilledFields} from './fish-credits';
import type {Production} from './production';
import type {Agents} from './agents';
import type {CreativeApi} from './creative-api';
import {Conflict, DomainError, Invalid, NotFound} from './errors';
import {directionSupport} from '../studio/model-capabilities';
import {fishModelChoices} from '../studio/script';
import {
  FISH_API_DEFAULT_MODEL,
  FISH_API_MODELS,
  FISH_API_TTS_SCHEMA,
  FISH_PATH_KEY,
  FISH_TTS_URL,
  globalFishPath,
} from './fish-api';

/** Nudges background work after a mutation: `jobs` = Fish jobs and provider tasks (default), `provider`, or `voices`. Failures are logged. */
export type Kick = (target?: 'jobs' | 'provider' | 'voices') => void;
type ProviderRuntime = ReturnType<typeof providerRuntime>;

const taskRequest = z
  .object({
    context: z.string().uuid(),
    provider: z.enum(['openai', 'xai']),
    operation: z.enum(['assistant', 'synthesis', 'transcription', 'research']),
    requestKey: z.string().min(1).max(160),
    clips: z.array(z.string().min(1).max(128)).max(2000).optional(),
    input: z.record(z.unknown()),
  })
  .strict();
const receiptFields = [
  'provider',
  'status',
  'requestId',
  'responseId',
  'session',
  'submitted',
  'bytes',
  'artifact',
  'stage',
  'classification',
];
/** The app tool that drives each Fish tool. Speech goes through episodes; the legacy generate_trial is owner-only. */
const fishEditorTools: Record<string, string> = {
  text_to_speech: 'generate_episode',
  search_voices: 'search_fish_voices',
  get_speech: 'resume_episode',
};

export class ProviderTasks {
  constructor(
    private readonly deps: {
      store: Store;
      journal: TaskJournal;
      production: Production;
      agents: Agents;
      config: ProviderConfig;
      runtime: ProviderRuntime;
      fish: Fish;
      creative: CreativeApi;
      kick: Kick;
    },
  ) {}
  /** The owner/agent view of one task; throws NotFound for unknown ids and checks the episode still exists. */
  view(id: string) {
    const {journal, production, store} = this.deps,
      task = journal.get(z.string().uuid().parse(id));
    if (!task) throw new NotFound('Provider task was not found.');
    const intent = taskIntent.parse(JSON.parse(task.payload));
    production.assertEpisode(intent.source.episode);
    const result = task.result ? JSON.parse(task.result) : null,
      retained = task.receipt ? JSON.parse(task.receipt) : null;
    const receipt = retained
      ? Object.fromEntries(
          receiptFields
            .filter(k => ['string', 'number', 'boolean'].includes(typeof retained[k]) && retained[k] !== '')
            .map(k => [k, retained[k]]),
        )
      : null;
    const latest = store.db
      .query(
        "SELECT data FROM provider_activity WHERE task=? AND kind='uncertain_submission' ORDER BY sequence DESC LIMIT 1",
      )
      .get(task.id) as {data: string} | null;
    return {
      receipt,
      billing: journal.billing(task.id),
      reason: task.status === 'needs_review' && latest ? JSON.parse(latest.data).reason : '',
      canRecover: task.status === 'needs_review' && intent.operation === 'synthesis',
      id: task.id,
      provider: task.provider,
      operation: intent.operation,
      source: intent.source,
      status: task.status,
      reserved: task.reserved,
      charged: task.charged,
      created: task.created,
      updated: task.updated,
      result:
        result && typeof result.path === 'string'
          ? {
              type: 'audio' as const,
              bytes: result.bytes,
              url: '/v1/provider-audio/' + task.id,
              project: result.project ?? null,
            }
          : result,
    };
  }
  queue(value: unknown) {
    const {agents, runtime, kick} = this.deps,
      v = taskRequest.parse(value),
      context = agents.context(v.context),
      project = agents.project(v.context),
      clips = v.clips ?? project.segments.map(c => c.id);
    if (clips.some(id => !project.segments.some(c => c.id === id)))
      throw new Invalid('A requested passage is absent from this shared state.', {status: 422});
    if (v.input.context !== undefined && v.input.context !== v.context)
      throw new Invalid('Task input names a different context.');
    const task = runtime.coordinator.queue({
      provider: v.provider,
      operation: v.operation,
      requestKey: v.requestKey,
      source: {episode: context.episode, revision: project.revision, clips},
      input: v.operation === 'synthesis' ? v.input : {...v.input, context: v.context},
    });
    kick('provider');
    return this.view(task.id);
  }
  again(id: string, value: unknown) {
    const v = z.object({attempt: z.string().uuid()}).strict().parse(value);
    this.view(id);
    const next = this.deps.runtime.jobs.requestAgain(id, v.attempt);
    this.deps.kick('provider');
    return this.view(next.id);
  }
  list(episode: string, before?: number) {
    this.deps.production.assertEpisode(episode);
    return this.deps.journal.list(episode, before, true);
  }
  listOwner(before?: number) {
    return this.deps.journal.listOwner(before);
  }
  cancel(id: string) {
    this.view(id);
    this.deps.journal.cancel(id);
    this.deps.runtime.jobs.sync(id);
    return this.view(id);
  }
  settle(id: string, value: unknown) {
    this.view(id);
    const v = z
      .object({charged: z.number().int().min(0).max(1000000000), reference: z.string().trim().min(1).max(1000)})
      .strict()
      .parse(value);
    this.deps.journal.settleOwner(id, v.charged, v.reference);
    return this.view(id);
  }
  async recover(id: string) {
    this.view(id);
    const {journal, store, runtime} = this.deps;
    await recoverProviderArtifact(journal, store.dir, id, action => runtime.worker.owned(action));
    runtime.jobs.sync(id);
    return this.view(id);
  }
  /** Retained audio for a completed synthesis task, or a typed refusal. */
  async audio(id: string) {
    const task = this.view(id);
    if (task.status !== 'completed' || task.result?.type !== 'audio')
      throw new Conflict('Audio is not ready.', {code: 'not_ready'});
    const file = Bun.file(resolve(this.deps.store.dir, task.id + '.wav'));
    if (!(await file.exists()))
      throw new NotFound(
        'The retained audio is missing. Restore its server backup; do not generate it again automatically.',
        {code: 'audio_missing'},
      );
    return file;
  }
  /**
   * DEV-42: the Fish path settings and Fish's HTTP API, reported whether or not the MCP connection answers.
   * Never the key: only whether one is configured, and where it comes from.
   */
  private fishApiCapabilities() {
    const fish = this.deps.config.status().providers.find(p => p.provider === 'fish') as
      | {apiKeyConfigured?: boolean; apiKeySource?: string | null; apiKeyError?: string}
      | undefined;
    return {
      fishProvider: globalFishPath(this.deps.production.store),
      apiKeyConfigured: fish?.apiKeyConfigured ?? false,
      apiKeySource: fish?.apiKeySource ?? null,
      ...(fish?.apiKeyError ? {apiKeyError: fish.apiKeyError} : {}),
      api: {
        url: FISH_TTS_URL,
        modelHeader: 'model',
        models: [...FISH_API_MODELS],
        defaultModel: FISH_API_DEFAULT_MODEL,
        schema: FISH_API_TTS_SCHEMA,
        internalFields: [FISH_PATH_KEY],
        billing:
          'credits = UTF-8 bytes of the text sent (tags included). Fish bills its HTTP API in USD per million UTF-8 bytes; it has no free quote, so API quotes are estimates.',
        note: 'A show uses the API when its save_show fishProvider is "api", else when the owner’s global setting is "api". The API path sends the show’s fishDictionary and fishLatency; it needs no MCP connection.',
      },
    };
  }
  async capabilities(name: string) {
    if (name === 'fish') {
      const pathInfo = this.fishApiCapabilities();
      try {
        const tools = await this.deps.fish.tools(),
          speech = tools.find(t => t.name === 'text_to_speech')?.inputSchema ?? null;
        return {
          provider: 'fish',
          ...pathInfo,
          billingUnit: 'subscription credits',
          operations: tools.map(tool => ({
            ...tool,
            editorTool: fishEditorTools[tool.name] ?? null,
          })),
          // Round 6 #3: how each live model takes a retake direction (instructions, else inline [tags]).
          directions: speech
            ? fishModelChoices(speech).map(model => ({model, ...directionSupport('fish', model, speech)}))
            : [],
        };
      } catch {
        return {
          provider: 'fish',
          ...pathInfo,
          billingUnit: 'subscription credits',
          operations: [],
          error: 'Connect the Fish subscription to discover its live tools and model controls.',
        };
      }
    }
    const provider = z.enum(['openai', 'xai']).parse(name);
    return {
      ...capabilities(provider),
      connection: this.deps.config.status().providers.find(p => p.provider === provider),
    };
  }
  /** Copies a completed research task's cited alternatives into show pronunciation memory (never selects one). */
  retainPronunciation(id: string) {
    const {journal, production, creative} = this.deps,
      task = journal.get(z.string().uuid().parse(id));
    if (!task) throw new NotFound('Provider task was not found.');
    if (task.status !== 'completed' || !task.result)
      throw new Conflict('Wait for complete retained pronunciation evidence.', {code: 'not_ready'});
    const intent = taskIntent.parse(JSON.parse(task.payload)),
      result = JSON.parse(task.result);
    if (
      intent.operation !== 'research' ||
      result.type !== 'pronunciation' ||
      !Array.isArray(result.alternatives) ||
      !result.alternatives.length
    )
      throw new Invalid('This task has no usable cited pronunciation alternatives.', {status: 422});
    const episode = production.episode(intent.source.episode),
      memory = creative.resources.read(episode.show.id);
    if (memory.pronunciations.some(e => e.id === task.id)) return memory;
    return creative.resources.remember(
      {
        show: episode.show.id,
        expectedRevision: memory.revision,
        requestKey: 'research:' + task.id,
        entry: {
          id: task.id,
          term: result.term,
          locale: result.locale,
          meaning: result.meaning,
          alternatives: result.alternatives,
          chosen: null,
          revision: 0,
        },
      },
      false,
    );
  }
}

/** The original Fish speech jobs: limited by the owner's Fish credit limit and validated against Fish's live schema. */
export class TrialJobs {
  constructor(private readonly deps: {store: Store; fish: Fish; kick: Kick}) {}
  private async liveTool(name: string, unavailable: string) {
    const tool = (await this.deps.fish.tools()).find(t => t.name === name);
    if (!tool) throw new DomainError('provider_unavailable', 503, unavailable);
    return tool;
  }
  async queue(args: Record<string, unknown>, key: string) {
    if (!key || key.length > 128) throw new Invalid('A request key is required.');
    if (/^(episode|retake):/.test(key))
      throw new Invalid('This request key prefix is reserved for episode production.');
    // DEV-42: this owner-only legacy entry point always speaks over MCP; it never queues an API job.
    if (Object.hasOwn(args, FISH_PATH_KEY))
      throw new Invalid(`${FISH_PATH_KEY} is internal; this legacy tool always uses the Fish MCP connection.`);
    const schema = (await this.liveTool('text_to_speech', 'Fish text_to_speech tool unavailable.')).inputSchema;
    const validate = new Ajv({strict: false}).compile(schema);
    if (!validate(args))
      throw new Invalid(`Arguments do not match Fish: ${JSON.stringify(validate.errors)}`, {status: 422});
    const job = this.deps.store.enqueue(args, key, undefined, {billedFields: fishBilledFields(schema)});
    this.deps.kick();
    return job;
  }
  status() {
    return {budget: this.deps.store.fishLimit(), jobs: this.deps.store.list()};
  }
  /** The console needs job history. Native refreshes only use the connection and credit totals. */
  overview({jobs = true} = {}) {
    const {store} = this.deps;
    const {used, reserved, charged} = store.fishUsage(),
      budget = store.fishLimit();
    return {
      connected: !!store.get('oauth.tokens'),
      budget,
      /** Every credit counted against the limit (reconciled charges, else reservations); kept for older consoles. */
      reserved: used + reserved,
      /** The same split as `GET /v1/providers`: `reserved` is in flight or uncertain; `used` is settled. */
      fish: {
        limit: budget,
        showAvailable: store.showFishAvailable(),
        used,
        reserved,
        charged,
        available: budget === null ? null : Math.max(0, budget - used - reserved),
      },
      ...(jobs ? {jobs: store.list()} : {}),
    };
  }
  latest() {
    const row = this.deps.store.db
      .query("SELECT id,result FROM jobs WHERE status='succeeded' ORDER BY created DESC LIMIT 1")
      .get() as {id: string; result: string} | null;
    if (!row) throw new NotFound('No completed Fish take');
    return {id: row.id, ...JSON.parse(row.result)};
  }
  async searchVoices(args: Record<string, unknown>) {
    const tool = await this.liveTool('search_voices', 'Fish voice search is unavailable.');
    if (!new Ajv({strict: false}).compile(tool.inputSchema)(args))
      throw new Invalid('Voice search arguments do not match the live schema.', {status: 422});
    return this.deps.fish.call('search_voices', args);
  }
  async schema(name: 'text_to_speech' | 'search_voices') {
    return (await this.deps.fish.tools()).find(t => t.name === name);
  }
}
