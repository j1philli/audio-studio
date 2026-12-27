/** Production, agent-proposal, provider-task and Fish MCP tools. Sync and creative tools live with their APIs. */
import type {Production} from '../production';
import type {Agents} from '../agents';
import type {Worker} from '../worker';
import type {FishVoices} from '../fish-voice';
import type {TranscriptionGroups} from '../transcription-groups';
import type {Kick, ProviderTasks, TrialJobs} from '../provider-tasks';
import type {FishAccount} from '../fish-account';
import type {ReviewNotes} from '../review-notes';
import type {NoteReviewActor, NoteReviews} from '../note-reviews';
import {fishCreditView} from '../fish-credits';
import {READ_MEASURE_WAIT_MS} from '../loudness';
import {quoteEpisode} from '../credit-plan';
import {acceptMarkupInput, assertMarkup, lintEpisode, lintLines, mergeAccept, withMarkup} from '../markup-gate';
import {parseScript} from '../../studio/script';
import {GAIN_LIMIT} from '../../studio/mix-controls';
import {resolveLaneOperations} from '../../studio/proposals';
import {Forbidden, Invalid, NotFound} from '../errors';
import type {Adopter} from '../takes';
import {allowsEpisode, allowsShow, callerScope} from '../resource-scope';
import {
  anyObject,
  cursorArg,
  decodeCursor,
  defineTool,
  editOperations,
  encodeCursor,
  nextCursor,
  out,
  outPage,
  pagePosition,
  sha256,
  uuid,
  withNextCursor,
  z,
  type ToolContext,
  type ToolDefinition,
} from './registry';

export type ServiceToolDeps = {
  production: Production;
  agents: Agents;
  worker: Worker;
  voices: FishVoices;
  transcriptions: TranscriptionGroups;
  tasks: ProviderTasks;
  trial: TrialJobs;
  kick: Kick;
  /** Materializes the first shared context of an episode before agents list contexts. */
  initialAgentContext: (episode: string) => unknown;
  /** The owner's Fish account balance (`get_credit_balance`, cached 60 s). */
  fishAccount: Pick<FishAccount, 'read'>;
  /** W11: review notes written by agent connections. */
  reviewNotes: ReviewNotes;
  /** The review queue: the owner's notes' review state, links and verdicts. */
  noteReviews: NoteReviews;
  /** DEV-44: the live version of an episode and its last change, for get_episode and list_episodes. */
  live?: (episode: string) => {
    liveVersion: string | null;
    liveUpdatedAt: number | null;
    liveUpdatedBy: {kind: string; name: string | null} | null;
    asideVersions: number;
  };
};
const empty = () => z.object({}).strict();
const before = () => z.number().int().min(1).optional();
const sequence = () => z.number().int().min(1);
const pageSize = (fallback: number, max: number) =>
  z.number().int().min(1).max(max).default(fallback).describe(`Maximum items per page (default ${fallback}).`);
const readOnly = {readOnlyHint: true},
  idempotent = {idempotentHint: true};
const beforeNote = '`before` → use `cursor`';
/** Round 4: inclusive 1-based line numbers, as get_episode numbers its lines. */
const lineRange = z
  .object({
    from: z.number().int().min(1).describe('First line number (1-based, inclusive).'),
    to: z.number().int().min(1).describe('Last line number (inclusive).'),
  })
  .strict();

/** Output schemas (MCP-3). Loose objects: the listed members are guaranteed, others may be added. */
const id = () => z.string();
const timestamp = () => z.number();
const taskSource = out({episode: id(), revision: z.number(), clips: z.array(z.string())});
const providerError = out({
  status: z.number().optional(),
  code: z.string().optional(),
  message: z.string(),
}).describe('The provider’s own reason, sanitized and bounded to about 2 KB.');
const taskSummary = out({
  id: id(),
  provider: z.string(),
  operation: z.string(),
  source: taskSource,
  status: z.string(),
  reserved: z.number(),
  charged: z.number().nullable(),
  created: timestamp(),
  updated: timestamp(),
  result: z.unknown(),
});
/** A succeeded take's audio, served by the studio for every provider and Fish path (MCP or HTTP API). */
const takeAudio = {
  audioPath: z.string().nullable().describe('GET path of the take’s audio (WAV); null until the take succeeds.'),
  audioUrl: z
    .string()
    .nullable()
    .describe(
      'The same, absolute: GET it with this connection’s bearer credential (read scope, within its shows). Null until the take succeeds.',
    ),
};
const taskView = out({
  id: id(),
  provider: z.string(),
  operation: z.string(),
  source: taskSource,
  status: z.string(),
  reserved: z.number(),
  charged: z.number().nullable(),
  created: timestamp(),
  updated: timestamp(),
  result: z.unknown().describe('Null until completed; audio results carry a protected url.'),
  receipt: z.record(z.string(), z.unknown()).nullable(),
  billing: z.unknown(),
  reason: z.string(),
  canRecover: z.boolean(),
});
const contextSummary = out({id: id(), client: z.string(), identity: z.string(), created: timestamp()});
const proposalSummary = out({
  id: id(),
  context: id(),
  status: z.string(),
  created: timestamp(),
  label: z.string(),
  explanation: z.string(),
  revision: z.number(),
  range: z.unknown(),
  operationCount: z.number().int(),
});
const voiceOperation = out({
  id: id(),
  kind: z.string(),
  tool: z.string(),
  status: z.string(),
  error: z.string().nullable(),
  created: timestamp(),
});
const show = out({
  id: id(),
  revision: z.number().int(),
  name: z.string(),
  cast: z.array(
    out({
      name: z.string(),
      voiceId: z.string(),
      personality: z.string(),
      model: z.string().optional().describe('Fish speech model; absent means s2.1-pro.'),
    }),
  ),
  renderWrapper: out({wrap: z.string(), exemptTerms: z.array(z.string()), directionOutside: z.boolean()})
    .optional()
    .describe('Render-time wrapper applied to the text sent to Fish (see save_show).'),
  checkLines: z.boolean().optional().describe('Automatic line checks after each Fish line succeeds.'),
  adPolicy: out({
    maxSegmentMinutes: z.number(),
    minSegmentMinutes: z.number(),
    minTailMinutes: z.number(),
    targetSegmentMinutes: z.number().optional(),
  })
    .optional()
    .describe('Ad-break spacing policy; absent means the defaults (12, 4, 3 minutes).'),
  agentsMaySelectPronunciations: z
    .boolean()
    .optional()
    .describe('Whether agents may choose show pronunciations; absent means true.'),
  musicReuseWindow: z
    .number()
    .int()
    .optional()
    .describe('Previous episodes the recently used music guard checks (musicReuse); absent means 1, 0 is off.'),
  fishDictionary: z
    .object({id: z.string(), version: z.string(), covered: z.array(z.string()), label: z.string().optional()})
    .optional()
    .describe(
      'DEV-41: the Fish pronunciation dictionary every Fish quote, line and retake sends ({id, version}), and the keys it covers; absent means none.',
    ),
  fishLatency: z
    .enum(['low', 'normal', 'balanced'])
    .optional()
    .describe('DEV-41: Fish latency sent with every Fish line; absent means not sent (Fish’s default).'),
  fishProvider: z
    .enum(['mcp', 'api'])
    .optional()
    .describe('DEV-42: this show’s own Fish path override; absent means the owner’s global setting.'),
  fishProviderEffective: z
    .enum(['mcp', 'api'])
    .optional()
    .describe(
      'DEV-42: the Fish path this show’s quotes, lines and retakes use now: fishProvider, else the owner’s global setting (get_provider_capabilities fish fishProvider).',
    ),
});
/** DEV-43: every episode read and list says whether it is archived. */
const archiveOut = () => ({
  archived: z
    .boolean()
    .describe(
      'True when the episode is archived: still readable (audio, takes, renders, quotes), but agents cannot change it or start work on it.',
    ),
  archivedAt: timestamp().nullable(),
  archivedBy: z.string().nullable().describe('Who archived it: "Owner" or an agent connection’s label.'),
});
/** DEV-44: the episode's live version and its last change (absent when the service runs without sync). */
const liveOut = () => ({
  liveVersion: z
    .string()
    .nullable()
    .optional()
    .describe(
      'The episode’s live version: what every app plays and every edit lands on (null before the first generation finishes). History: get_episode_history.',
    ),
  liveUpdatedAt: timestamp().nullable().optional().describe('When live last changed.'),
  liveUpdatedBy: out({kind: z.string(), name: z.string().nullable()})
    .nullable()
    .optional()
    .describe('Who made the last live change: kind owner, device, agent or service, and its name.'),
  asideVersions: z
    .number()
    .int()
    .optional()
    .describe('Versions kept aside, not in live (device copies kept for comparison, legacy waiting edits).'),
});
const archiveResult = out({
  episodeId: id(),
  ...archiveOut(),
  changed: z.boolean().describe('False when the episode was already in this state (the call is idempotent).'),
  heldCredits: z
    .number()
    .describe('Fish credits still reserved by lines awaiting the owner’s review (or held alternate takes).'),
  heldProviderMicroUSD: z
    .number()
    .describe('Micro-dollars (1,000,000 = $1) still reserved by unsettled OpenAI or xAI provider tasks.'),
});
const heldOut = () => ({
  heldCredits: z
    .number()
    .nullable()
    .describe(
      'Archived episodes only (null otherwise): Fish credits still reserved by lines awaiting the owner’s review.',
    ),
  heldProviderMicroUSD: z
    .number()
    .nullable()
    .describe(
      'Archived episodes only (null otherwise): micro-dollars still reserved by unsettled OpenAI or xAI provider tasks.',
    ),
});
const episodeSummary = out({
  id: id(),
  title: z.string(),
  showId: id(),
  showName: z.string(),
  status: z.string(),
  lineCount: z.number().int(),
  completed: z.number().int(),
  reserved: z.number(),
  created: timestamp(),
  ...archiveOut(),
  ...heldOut(),
  ...liveOut(),
});

const markupSummary = out({
  lines: z.number().int(),
  tagged: z.number().int(),
  withLifts: z.number().int(),
  liftTokens: z.number().int(),
  leading: z.number().int(),
  handRespellings: z.number().int(),
  unpicked: z.number().int(),
  blocking: z.number().int(),
  accepted: z.number().int(),
  warnings: z.number().int(),
}).describe(
  'Markup lint counts (R6): spoken lines, tagged lines, lines with lifts, mid-line lifts, leading lifts, hand respellings, distinct unpicked names, blocking findings not accepted, blocking findings accepted by acceptMarkup, warnings.',
);
const markupFindings = z
  .array(
    out({
      lineId: z.string(),
      rule: z.string(),
      level: z.enum(['block', 'warn']),
      start: z.number().int(),
      end: z.number().int(),
      text: z.string(),
      term: z.string(),
      source: z.enum(['authored', 'sent']),
      fixable: z.boolean(),
      message: z.string(),
      fix: z.string(),
      accepted: z
        .literal(true)
        .optional()
        .describe('A blocking finding the acceptMarkup applied lets through: reported, never blocks.'),
    }),
  )
  .describe('Markup lint findings (R6), offsets into the authored line text; see lint_script_markup.');
const storedAcceptMarkup = out({lines: z.array(z.string()), terms: z.array(z.string())}).describe(
  'The episode’s stored acceptMarkup (empty lists when none): blocking findings on these line ids, or with these terms (case-insensitive), are accepted.',
);
/** R6 #1: how the markup lint is described on every tool that reports it. */
const MARKUP_NOTE =
  'Markup lint (non-blocking here): markupFindings, markupSummary and each line’s suggestedText, as lint_script_markup returns them; blocking findings make generate_episode and request_line_retake refuse with markup_lint for agents. acceptMarkup is the episode’s stored set (prepare_episode acceptMarkup, set_episode_markup_overrides); the findings it accepts are marked accepted: true and never block.';

const musicRole = z.enum(['bed', 'sting', 'intro', 'outro']);
const musicReuse = out({
  window: z.number().int().describe('The show’s musicReuseWindow: previous episodes checked (0 = off).'),
  warnings: z.array(
    out({
      trackId: z.string().nullable().describe('The music library id; null when the cue does not resolve.'),
      title: z.string().describe('The library title, else the cue’s raw name.'),
      resolved: z.boolean(),
      role: musicRole.describe('This script’s use: bed (a bed start), sting, intro or outro.'),
      afterLine: z.number().int().describe('Spoken lines before the cue, as in cues.'),
      cueIndex: z.number().int().describe('0-based index among this script’s music uses.'),
      origin: z.string().describe('Where the cue is: "line 12" (script line) or "cues[3]".'),
      usedIn: z.array(out({episodeId: id(), title: z.string(), created: timestamp(), role: musicRole})),
      message: z.string(),
    }),
  ),
  previous: z
    .array(out({episodeId: id(), title: z.string(), created: timestamp()}))
    .describe('The previous episodes checked, oldest first (each re-prepared title once, as its latest record).'),
  unavailable: z
    .string()
    .optional()
    .describe('Set when the guard could not be computed this time; the call itself still succeeds.'),
}).describe(
  'Recently used music (R6), never blocking: tracks in this script used in the show’s last musicReuseWindow other episodes.',
);
/** DEV-42: the path a line's or take's Fish job was submitted on. */
const fishProviderSent = z
  .enum(['mcp', 'api'])
  .nullable()
  .optional()
  .describe(
    'DEV-42: the Fish path this job was submitted on (jobs.args.fish_path): "api" for Fish’s HTTP API, "mcp" for the subscription connection; null when there is no Fish job.',
  );
/** DEV-41: the dictionary a line's or take's Fish job was sent with. */
const fishDictionarySent = out({id: z.string(), version: z.string(), verified: z.boolean()})
  .nullable()
  .optional()
  .describe(
    'DEV-41: the pronunciation dictionary {id, version} this job sent Fish (jobs.args.pronunciation_dictionary); null when none was sent or there is no job. verified is always false: Fish skips an id or version it cannot resolve and still returns audio.',
  );
/** DEV-41: how a show's Fish pronunciation dictionary and latency work, on save_show. */
const FISH_DICTIONARY_NOTE =
  'fishDictionary {id, version, covered, label?} attaches a Fish pronunciation dictionary to the show: every Fish quote, line and retake of every episode of the show then sends pronunciation_dictionary: [{id, version}] (read when each call is made, like the picks; episodes keep no copy). version must be the version ID Fish shows when you copy a version, never its display number (V1) or "latest": Fish has no implicit latest, and it silently skips an id or version it cannot resolve while still returning audio, so a take that succeeds does not prove the dictionary was applied. covered lists the keys the version defines (the service cannot read a version’s rules back from Fish; send the list you published, and replace it when you pin a new version). On Fish lines a show pick whose term equals a covered key (ignoring case) is not applied: the name is sent as written so the dictionary’s key matches (Teferi, not Tehfairee); picks for other names still respell as before, and OpenAI and xAI lines keep every pick. The markup lint does not ask for a pick for a covered name on a Fish line. Each line (get_episode lines[].fishDictionary) and take (list_line_takes takes[].fishDictionary) reports the {id, version, verified: false} it was sent with (jobs.args.pronunciation_dictionary), else null; list_stale_pronunciations lists audio sent with another version, or with a respelling of a now-covered name. Attaching or changing the dictionary changes every Fish line’s arguments, so earlier takes are no longer reused and cached quotes no longer match. fishLatency (low, normal or balanced) is sent as latency with every Fish line (a voice’s own latency option wins). Omit either to keep it; null removes it, and with neither set Fish requests are exactly as before. If Fish’s live text_to_speech schema (get_provider_capabilities, provider fish) has no pronunciation_dictionary (or latency) field, saving one is refused when the schema is known, and quote_episode, generate_episode and request_line_retake refuse with code fish_dictionary_unsupported (or fish_latency_unsupported) before anything is quoted, reserved or queued. Inline dictionaries are not supported: pronunciation_dictionary is never a voice or take option. DEV-42: fishProvider "api" (this show) or the owner’s global setting "api" sends the show’s Fish lines through Fish’s HTTP API (POST /v1/tts), which takes pronunciation_dictionary and latency, so a dictionary is accepted there and refused only on the MCP path; quotes on the API path are byte estimates (it has no free dry run), and an API show with no Fish API key configured is refused with code fish_api_key_missing before anything is quoted, reserved or queued (never sent over MCP instead). Each line and take reports fishProvider, the path its job used. The MTG Lore rules are IPA, which Fish applies on drama-3 only: give the show’s Fish voices model "drama-3" (the API path’s default when a voice names none).';
/** R6: how the recently used music guard is described on every tool that reports it. */
const MUSIC_REUSE_NOTE =
  ' Recently used music (non-blocking, never refuses generate or retake): musicReuse {window, warnings, previous} lists each [MUSIC: …] bed start, sting, intro or outro (warnings[].role) whose track was used in the show’s last window other episodes (save_show musicReuseWindow, default 1, 0 = off), with usedIn {episodeId, title, created, role}. Only live episodes of the same show count, in created order; versions of one episode (the same title, case-insensitive, ignoring a trailing version marker such as " v5", "(v5)" or " - v4") count once, as their latest record, and never warn each other. Tracks resolve as prepare resolves them (library id, catalog id, then title); a cue that does not resolve is compared by its raw name (resolved: false). list_music_usage has each track’s history.';

export function serviceTools(d: ServiceToolDeps): ToolDefinition[] {
  const {production, agents, worker, voices, transcriptions, tasks, trial, kick} = d;
  const markup = {
    entries: (show: string) => production.showPronunciations(show),
    overrides: (episode: string) => production.markupOverrides(episode),
    covered: (show: string) => production.fishSendSnapshot(show).dictionary?.covered ?? [],
  };
  /** Agents are gated by the markup lint; the owner never is. */
  const gated = (c: {owner: boolean}) => !c.owner;
  const creditLimit = () =>
    z.number().int().nullable().describe('The owner’s global Fish credit limit, or null for no limit.');
  const remainingCredits = () =>
    z
      .number()
      .nullable()
      .describe('Credits still available under all applicable Fish limits, or null if neither limit applies.');
  const credits = out({
    limit: creditLimit(),
    used: z.number().describe('Credits spent: reconciled charges plus older finished work at its reservation.'),
    reserved: z.number().describe('Credits held by lines in flight or awaiting review of an uncertain submission.'),
    charged: z.number().describe('The reconciled part of used: actual Fish charges.'),
    available: z.number().nullable().describe('max(0, limit − used − reserved), or null without a global limit.'),
    limitChangedAt: timestamp()
      .nullable()
      .describe('When the owner’s limit last changed value (epoch ms); null if it was never changed.'),
    limitChangedBy: z
      .string()
      .nullable()
      .describe('Who changed it: the owner’s paired device name when known, else "Owner"; null if never changed.'),
    show: out({
      showId: id(),
      limit: z.number().int().nullable().describe('The show’s own Fish credit limit, or null if unset.'),
      used: z.number(),
      reserved: z.number(),
      charged: z.number(),
      available: z.number().nullable().describe('Under the show limit; null without one.'),
      remaining: remainingCredits(),
      limitChangedAt: timestamp().nullable().describe('When the show’s limit last changed (epoch ms); null if never.'),
      limitChangedBy: z.string().nullable().describe('Who changed it: the owner’s device name, else "Owner".'),
    }).nullable(),
    account: out({plan: z.string(), remaining: z.number(), checkedAt: timestamp()})
      .nullable()
      .describe('The Fish account balance from Fish (cached 60 s); null when unknown.'),
    accountError: z.string(),
    reservationRule: z.string(),
  });
  return [
    defineTool({
      name: 'get_fish_credits',
      access: 'read',
      scope: v => (v.showId === undefined ? [] : {show: v.showId}),
      description:
        'Read Fish credits: the owner’s credit limit with used, reserved and available credits, when the limit last changed and who changed it (limitChangedAt, limitChangedBy: tells an unsaved change from a delay), a show’s own limit and usage when showId is given, and the Fish account balance (plan, remaining). Free; generates no audio. Only the owner can change limits. A null limit or available means no cap at that level. show.remaining is null only if neither limit applies. reservationRule explains how lines reserve and settle credits.',
      annotations: readOnly,
      input: z.object({showId: uuid().optional()}).strict(),
      output: credits,
      handler: async v => {
        if (v.showId !== undefined && !production.shows().some(s => s.id === v.showId))
          throw new NotFound('Show not found.');
        return fishCreditView(production.store, await d.fishAccount.read(), v.showId);
      },
    }),
    defineTool({
      name: 'get_provider_capabilities',
      access: 'read',
      scope: 'global',
      description:
        'List a provider’s models, operations and the exact input schema for each. Call this before queue_provider_task (openai/xai) or search_fish_voices (fish). Fish schemas come live from the connected Fish service; an `error` explains a missing connection. For fish it also reports fishProvider (the owner’s global path, "mcp" or "api"; a show’s save_show fishProvider overrides it), apiKeyConfigured (whether a Fish HTTP API key is set; the key itself is never shown), apiKeySource ("ui" for a key the owner saved in Settings, "env" for the server’s AUDIO_STUDIO_FISH_API_KEY, or null) and apiKeyError (why a set key can’t be used, e.g. bad format; checked locally, never with Fish) and api {url, modelHeader, models, defaultModel, schema, billing}: Fish’s HTTP API, which needs no MCP connection. For fish, directions lists each live model’s retake direction support {model, mode, inlineTags, pairedTags, example}: mode instructions takes a freeform direction, inline only [tags] (computed from the live schema’s instructions field, so a model that gains one upgrades by itself). A connected key never overrides the owner’s spending limits.',
      annotations: readOnly,
      input: z.object({provider: z.enum(['fish', 'openai', 'xai'])}).strict(),
      output: out({provider: z.string(), billingUnit: z.string(), operations: z.array(out({}))}),
      handler: v => tasks.capabilities(v.provider),
    }),
    defineTool({
      name: 'get_fish_voice_capabilities',
      access: 'read',
      scope: 'global',
      description:
        'List the connected Fish voice tools (create, design, verify, upload) with their live schemas. Call before propose_fish_voice_operation or prepare_fish_voice_reference. Voice operations never synthesize speech; speech generation is billed separately.',
      annotations: readOnly,
      input: empty(),
      output: out({tools: z.array(out({name: z.string()})), note: z.string()}),
      handler: () => voices.capabilities(),
    }),
    defineTool({
      name: 'prepare_fish_voice_reference',
      access: 'generate',
      archived: 'none',
      scope: 'global',
      description:
        'Draft sending a verified, already uploaded reference recording (by SHA-256) to Fish, for owner approval. Nothing is uploaded to Fish until the owner records speaker and rights consent. Supply arguments matching Fish’s live get_upload_url schema; reuse requestKey after a lost reply. Next: bind the returned reference in propose_fish_voice_operation.',
      annotations: idempotent,
      input: z
        .object({
          hash: sha256(),
          label: z.string().max(200).optional(),
          args: anyObject(),
          requestKey: z.string().max(128),
        })
        .strict(),
      handler: async v => {
        const result = await voices.prepareReference(v);
        kick('voices');
        return result;
      },
    }),
    defineTool({
      name: 'propose_fish_voice_operation',
      access: 'propose',
      archived: 'none',
      scope: 'global',
      description:
        'Draft a Fish voice creation, design or verification for owner approval; this never dispatches it. args must match the live Fish schema (get_fish_voice_capabilities). bindings replace JSON-pointer fields with verified reference URLs. Verification requires the actual speaker reading the exact returned prompt. Next: the owner approves; poll get_fish_voice_operation.',
      annotations: idempotent,
      input: z
        .object({
          tool: z.enum(['create_voice_clone', 'verify_voice_clone', 'design_voice', 'save_designed_voice']),
          args: anyObject(),
          requestKey: z.string().max(128),
          bindings: z
            .array(z.object({pointer: z.string(), reference: uuid()}).strict())
            .max(10)
            .optional(),
          parent: uuid().optional(),
        })
        .strict(),
      handler: v => voices.propose(v),
    }),
    defineTool({
      name: 'approve_fish_voice_operation',
      access: 'owner',
      description:
        'Owner-only approval of a drafted voice operation’s immutable settings and reference identities, recording speaker and rights consent. Actual-speaker verification cannot be delegated to a generated substitute.',
      annotations: idempotent,
      input: z
        .object({
          taskId: uuid().describe('The voice operation id.'),
          speaker: z.string().max(160),
          rights: z.literal(true),
          actualSpeaker: z.boolean().optional(),
          prompt: z.string().max(2000).optional(),
        })
        .strict(),
      deprecated: {aliases: {id: 'taskId'}},
      handler: ({taskId, ...consent}) => {
        const result = voices.approve(taskId, consent);
        kick('voices');
        return result;
      },
    }),
    defineTool({
      name: 'get_fish_voice_operation',
      access: 'read',
      scope: 'global',
      description:
        'Read one voice operation: status, returned voice id, verification state and redacted receipt. Poll this after proposing or after owner approval. An unknown outcome is never automatically resubmitted.',
      annotations: readOnly,
      input: z.object({taskId: uuid().describe('The voice operation id.')}).strict(),
      deprecated: {aliases: {id: 'taskId'}},
      output: voiceOperation,
      handler: v => voices.view(v.taskId),
    }),
    defineTool({
      name: 'list_fish_voice_operations',
      access: 'read',
      scope: 'global',
      description:
        'List the 100 most recent voice operations, newest first, with their current state. Use get_fish_voice_operation for one operation.',
      annotations: readOnly,
      input: empty(),
      output: out({items: z.array(voiceOperation), nextCursor: nextCursor()}),
      handler: () => ({...voices.list(), nextCursor: null}),
    }),
    defineTool({
      name: 'queue_recording_transcription',
      access: 'generate',
      archived: 'refused',
      scope: v => [{context: v.contextId}, {version: v.version}],
      description:
        'Transcribe a verified recording from an episode context in independently journaled windows of at most five minutes (paid provider work within owner budgets). Optional reference text is compared lexically once every chunk completes. Unknown chunks are never retried automatically; the script and cloud head are not changed. Next: poll get_recording_transcription with the returned id.',
      annotations: idempotent,
      input: z
        .object({
          contextId: uuid(),
          provider: z.enum(['openai', 'xai']),
          version: sha256(),
          src: z.string(),
          hash: sha256(),
          requestKey: z.string().max(160),
          reference: z.string().max(250000).optional(),
        })
        .strict(),
      deprecated: {aliases: {context: 'contextId'}},
      handler: ({contextId, ...rest}) => {
        const result = transcriptions.queue({...rest, context: contextId});
        kick('provider');
        return result;
      },
    }),
    defineTool({
      name: 'get_recording_transcription',
      access: 'read',
      scope: v => ({transcription: v.taskId}),
      description:
        'Read a recording transcription: chunk progress, source hashes, one 4,000-character text page and lexical differences from the reference. Follow nextCursor for further text pages. Word timing appears only when the provider returned actual word intervals.',
      annotations: readOnly,
      input: z
        .object({
          taskId: uuid().describe('The id returned by queue_recording_transcription.'),
          cursor: cursorArg().optional(),
        })
        .strict(),
      deprecated: {
        aliases: {id: 'taskId'},
        params: {page: z.number().int().min(0).optional()},
        notes: ['`page` → use `cursor`'],
      },
      output: out({
        id: id(),
        episode: id(),
        provider: z.string(),
        complete: z.boolean(),
        chunks: z.array(out({id: id(), index: z.number().int(), status: z.string()})),
        completed: z.number().int(),
        pages: z.number().int(),
        page: z.number().int(),
        text: z.string(),
        alignment: z.string(),
        comparison: z.unknown(),
        comparisonError: z.string(),
        nextCursor: nextCursor(),
      }),
      handler: async v => {
        const page =
            pagePosition('get_recording_transcription', v.cursor, z.number().int().min(0), {
              name: 'page',
              value: v.page,
            }) ?? 0,
          result = await transcriptions.read(v.taskId, page);
        return {
          ...result,
          nextCursor:
            result.page + 1 < result.pages ? encodeCursor('get_recording_transcription', result.page + 1) : null,
        };
      },
    }),
    defineTool({
      name: 'queue_provider_task',
      access: 'generate',
      archived: 'refused',
      scope: v => ({context: v.contextId}),
      description:
        'Queue a durable OpenAI/xAI operation (assistant, synthesis, transcription or research) against one immutable episode context. Read get_provider_capabilities for the operation’s input schema first; get a contextId from list_episode_contexts or create_episode_context. Spends only within owner budgets (default zero). Unknown outcomes are never resubmitted; assistant output is a pending proposal. Next: poll get_provider_task.',
      annotations: idempotent,
      input: z
        .object({
          contextId: uuid(),
          provider: z.enum(['openai', 'xai']),
          operation: z.enum(['assistant', 'synthesis', 'transcription', 'research']),
          requestKey: z.string().min(1).max(160),
          clips: z.array(z.string().min(1).max(128)).max(2000).optional(),
          input: anyObject(),
        })
        .strict(),
      deprecated: {aliases: {context: 'contextId'}},
      handler: ({contextId, ...rest}) => tasks.queue({...rest, context: contextId}),
    }),
    defineTool({
      name: 'request_provider_task_again',
      access: 'generate',
      archived: 'refused',
      scope: v => ({task: v.taskId}),
      description:
        'Explicitly retry cancelled or definitely rejected provider work, or repeat a completed text request, under current credentials and budget. Persist a new attempt UUID before calling and reuse it after a lost reply. Never accepts uncertain work; old receipts are retained. Returns the new task.',
      input: z.object({taskId: uuid(), attempt: uuid()}).strict(),
      handler: v => tasks.again(v.taskId, {attempt: v.attempt}),
    }),
    defineTool({
      name: 'list_provider_tasks',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'List an episode’s provider tasks, newest first (200 per page), including work completed while native apps were closed. Follow nextCursor for older tasks; use get_provider_task for receipts and full results.',
      annotations: readOnly,
      input: z.object({episodeId: uuid(), cursor: cursorArg().optional()}).strict(),
      deprecated: {params: {before: before()}, notes: [beforeNote]},
      output: outPage(taskSummary),
      handler: v =>
        withNextCursor(
          'list_provider_tasks',
          tasks.list(
            v.episodeId,
            pagePosition('list_provider_tasks', v.cursor, sequence(), {name: 'before', value: v.before}),
          ),
        ),
    }),
    defineTool({
      name: 'get_provider_task',
      access: 'read',
      scope: v => ({task: v.taskId}),
      description:
        'Read one provider task: status, result, redacted receipt and billing. A completed task may still hold a reserved, unreconciled amount. needs_review means the outcome is uncertain; do not queue the same work again.',
      annotations: readOnly,
      input: z.object({taskId: uuid()}).strict(),
      output: taskView,
      handler: v => tasks.view(v.taskId),
    }),
    defineTool({
      name: 'cancel_provider_task',
      access: 'generate',
      archived: 'allowed',
      scope: v => ({task: v.taskId}),
      description:
        'Cancel a provider task that is still queued. Submitted or uncertain work cannot be cancelled into a refund. Returns the task.',
      input: z.object({taskId: uuid()}).strict(),
      handler: v => tasks.cancel(v.taskId),
    }),
    defineTool({
      name: 'repair_job_audio',
      access: 'propose',
      archived: 'allowed',
      scope: v => ({job: v.jobId}),
      description:
        'Download a retained Fish result again without generating (or paying for) another take. Known valid recordings are reused; uncertain submissions without a retained result need owner inspection.',
      input: z.object({jobId: uuid()}).strict(),
      handler: v => {
        const job = worker.repairDownload(v.jobId);
        kick();
        return job;
      },
    }),

    defineTool({
      name: 'list_episode_contexts',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'List the immutable episode states (contexts) shared by native clients and the cloud, newest first (50 per page). Pick one contextId before create_edit_proposal, queue_provider_task or queue_recording_transcription; read it with get_episode_context. Deprecated side effect: the first page also records the episode’s initial context when none exists; call create_episode_context explicitly instead.',
      annotations: readOnly,
      input: z.object({episodeId: uuid(), cursor: cursorArg().optional()}).strict(),
      deprecated: {params: {before: before()}, notes: [beforeNote]},
      output: outPage(contextSummary),
      handler: v => {
        const position = pagePosition('list_episode_contexts', v.cursor, sequence(), {name: 'before', value: v.before});
        if (position === undefined) d.initialAgentContext(v.episodeId);
        return withNextCursor('list_episode_contexts', agents.contexts(v.episodeId, position));
      },
    }),
    defineTool({
      name: 'get_episode_context',
      access: 'read',
      scope: v => ({context: v.contextId}),
      description:
        'Read one shared state exactly: script, clips (ids, gains, source ranges) and its identity. Use the clip ids in create_edit_proposal operations.',
      annotations: readOnly,
      input: z.object({contextId: uuid()}).strict(),
      output: out({
        id: id(),
        episode: id(),
        client: z.string(),
        identity: z.string(),
        created: timestamp(),
        project: out({}),
      }),
      handler: v => agents.context(v.contextId),
    }),
    defineTool({
      name: 'create_edit_proposal',
      access: 'propose',
      archived: 'refused',
      scope: v => ({context: v.contextId}),
      description:
        'Propose a complete, reversible gain (up to +12 dB)/timing/remove/automation/duck/master/crossfade edit against one context for the owner to review. duck {clip or lane, floor?, attack?, release?, hold?} changes placed music’s ducking without regenerating anything (lane: every ducked music clip on that lane, e.g. "Music"; fields left out keep each clip’s values). automation times are seconds from the clip’s start. master {gainDb} sets the whole mix’s master gain (−24 to +12 dB, before the soft-clip guard). crossfade {from, to, seconds} joins two touching or overlapping music clips with an equal-power crossfade, as the script’s crossfade N. It does not change audio, authorize spending or approve itself; reuse requestKey after a lost reply. Next: watch get_edit_proposal or get_agent_activity for the decision.',
      annotations: idempotent,
      input: z
        .object({
          contextId: uuid(),
          requestKey: z.string().max(160),
          label: z.string().max(160),
          explanation: z.string().max(4000),
          operations: editOperations(),
        })
        .strict(),
      handler: ({contextId, ...rest}) =>
        agents.propose({
          ...rest,
          context: contextId,
          operations: resolveLaneOperations(agents.project(contextId), rest.operations),
        }),
    }),
    defineTool({
      name: 'list_edit_proposals',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'List an episode’s edit proposal summaries, newest first (100 per page). Pending proposals have not changed any audio. Follow nextCursor for older proposals.',
      annotations: readOnly,
      input: z.object({episodeId: uuid(), cursor: cursorArg().optional()}).strict(),
      deprecated: {params: {before: before()}, notes: [beforeNote]},
      output: outPage(proposalSummary),
      handler: v =>
        withNextCursor(
          'list_edit_proposals',
          agents.proposals(
            v.episodeId,
            pagePosition('list_edit_proposals', v.cursor, sequence(), {name: 'before', value: v.before}),
          ),
        ),
    }),
    defineTool({
      name: 'get_edit_proposal',
      access: 'read',
      scope: v => ({proposal: v.proposalId}),
      description:
        'Read one proposal: its operations, affected listening interval, status and the owner’s decision receipt. After acceptance, acceptedContext is the new state to build on.',
      annotations: readOnly,
      input: z.object({proposalId: uuid()}).strict(),
      output: out({
        id: id(),
        episode: id(),
        context: id(),
        status: z.string(),
        created: timestamp(),
        proposal: out({}),
        authorization: z.unknown(),
        range: z.unknown(),
        decision: z.unknown(),
        acceptedContext: z.string().nullable(),
      }),
      handler: v => agents.proposal(v.proposalId),
    }),
    defineTool({
      name: 'get_agent_activity',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'Read an episode’s activity log oldest first: contexts saved, proposals created and owner decisions. Follow nextCursor while it is non-null; to poll for newer events later, pass pollCursor as cursor.',
      annotations: readOnly,
      input: z.object({episodeId: uuid(), cursor: cursorArg().optional(), limit: pageSize(100, 200)}).strict(),
      deprecated: {params: {after: z.number().int().min(0).optional()}, notes: ['`after` → use `cursor`']},
      output: out({
        events: z.array(
          out({
            sequence: z.number().int(),
            kind: z.string(),
            target: z.string(),
            data: z.unknown(),
            created: timestamp(),
          }),
        ),
        hasMore: z.boolean(),
        next: z.number().int(),
        nextCursor: nextCursor(),
        pollCursor: z
          .string()
          .describe('Always present: pass as cursor later to receive only events newer than this page.'),
      }),
      handler: v => {
        const page = agents.activity(
          v.episodeId,
          pagePosition('get_agent_activity', v.cursor, z.number().int().min(0), {name: 'after', value: v.after}),
          v.limit,
        );
        return {
          ...withNextCursor('get_agent_activity', page),
          pollCursor: encodeCursor('get_agent_activity', page.next),
        };
      },
    }),

    defineTool({
      name: 'resume_episode',
      access: 'generate',
      archived: 'refused',
      scope: v => ({episode: v.episodeId}),
      description:
        'Resume held episode lines and retry retained polling or downloads. Never repeats an uncertain paid submission; for failed lines without a recoverable result, read why (providerError in list_line_takes, or get_take_response), request a take (request_line_retake), adopt it once it succeeds (adopt_line_take, generate scope), then resume. Returns the episode.',
      annotations: idempotent,
      input: z.object({episodeId: uuid()}).strict(),
      handler: v => {
        const episode = production.resume(v.episodeId);
        kick();
        return episode;
      },
    }),
    defineTool({
      name: 'list_line_takes',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'List candidate and adopted takes for one episode line, newest first; limit defaults to the last 3 and 0 means all. Each take has its status and credits (reserved, quoted, charged); a failed take also has providerError {status?, code?, message}, the provider’s own reason (sanitized, about 2 KB; get_take_response has the full retained response). Includes audioRevision, which adopt_line_take (generate scope) requires for conflict-safe adoption of a succeeded take. model is the Fish model a retake of this line sends (the pinned cast model), and directions {mode, inlineTags, pairedTags, example} says how it takes request_line_retake’s direction: instructions (freeform text) or inline ([tags] only). A succeeded take has audioUrl (and audioPath): its audio as a WAV from the studio, the same for MCP and HTTP API takes; GET it with this connection’s bearer credential (read scope, within its shows) to listen, QC or A/B takes.',
      annotations: readOnly,
      input: z
        .object({episodeId: uuid(), lineId: z.string(), limit: z.number().int().min(0).max(5000).default(3)})
        .strict(),
      output: out({
        episodeId: id(),
        lineId: z.string(),
        provider: z.string(),
        model: z.string().nullable().describe('Fish: the model a retake sends (the pinned cast model); else null.'),
        directions: out({
          mode: z
            .enum(['instructions', 'inline'])
            .describe('instructions: any freeform direction; inline: only [tags], prefixed to the text.'),
          inlineTags: z.array(z.string()).describe('Example [tags]; free text inside the brackets works.'),
          pairedTags: z.array(z.string()).describe('Paired tags the model speaks, e.g. soft for <soft>…</soft>.'),
          example: z.string(),
        }),
        audioRevision: z.number().int(),
        creditLimit: creditLimit(),
        showCreditLimit: z
          .number()
          .int()
          .nullable()
          .describe('The show’s own Fish credit limit, if the owner set one.'),
        remaining: remainingCredits(),
        total: z.number().int(),
        takes: z.array(
          out({
            id: id(),
            status: z.string(),
            adopted: z.boolean(),
            fishDictionary: fishDictionarySent,
            fishProvider: fishProviderSent,
            ...takeAudio,
            original: z.boolean(),
            created: timestamp(),
            providerError: providerError
              .nullable()
              .optional()
              .describe('Failed takes only: why the provider refused or failed it.'),
          }),
        ),
      }),
      handler: v => production.takes.list(v.episodeId, v.lineId, v.limit),
    }),
    defineTool({
      name: 'get_take_response',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'Read the provider response the studio retained for one take (takeId from list_line_takes, or a line’s jobId from get_episode), to learn why Fish refused or failed it. Never calls the provider and costs nothing. The response is sanitized (credentials, paths and signed URL queries redacted) and bounded to about 32 KB; past that, response is null, truncated is true and responseText holds the first 32 KB. A Fish HTTP API take’s response is a receipt (status, headers, bytes) with no provider URL, because the API answers with the audio itself; a succeeded take of either path has audioUrl, the studio’s copy (GET with this connection’s bearer credential). Next: adjust the text or direction and request_line_retake.',
      annotations: readOnly,
      input: z
        .object({
          episodeId: uuid(),
          takeId: uuid().optional().describe('A take id from list_line_takes.'),
          jobId: uuid().optional().describe('A line jobId from get_episode (the same id space as takeId).'),
        })
        .strict()
        .refine(v => (v.takeId === undefined) !== (v.jobId === undefined), {
          message: 'Pass exactly one of takeId or jobId.',
          path: ['takeId'],
        }),
      output: out({
        episodeId: id(),
        takeId: id(),
        lineId: z.string(),
        status: z.string(),
        error: z.string(),
        providerError: providerError.nullable(),
        ...takeAudio,
        retained: z.boolean().describe('False when no provider response was retained for this take.'),
        response: z.unknown().describe('The sanitized retained response, or null when absent or truncated.'),
        truncated: z.boolean(),
        responseText: z.string().optional().describe('When truncated: the first 32 KB of the sanitized JSON.'),
      }),
      handler: v => production.takes.response(v.episodeId, (v.takeId ?? v.jobId)!),
    }),
    defineTool({
      name: 'request_line_retake',
      access: 'generate',
      archived: 'refused',
      scope: v => ({episode: v.episodeId}),
      description: `Queue one directed Fish retake of an episode line within any global and show limits (list_line_takes returns null remaining if neither applies). The text as sent (show wrapper, respellings and any inline direction) is checked first: a paired tag span (<slow>…</slow> and the like) over 800 UTF-8 bytes, or text over the Fish account’s per-call limit, is refused (code text_too_long) with nothing queued. direction follows the model’s direction mode (list_line_takes directions.mode, get_episode lines[].directionMode, get_provider_capabilities fish directions): instructions takes any freeform direction; inline (every Fish model without a live instructions field, drama-3 included) takes only [tags] such as [conversational] or [tender] [quiet], prefixed to the text, with paired tags such as <soft>…</soft> written in text. A freeform direction for an inline model is refused with code direction_needs_inline_tags and details {provider, model, mode, suggestedDirection} (the [tag] form of a 1–3-word cue, else null), with nothing queued or reserved. A retake always calls Fish; it never reuses an earlier take. It sends the show’s current pronunciation picks (list_stale_pronunciations lists lines whose audio predates a pick change), and the show’s fishDictionary and fishLatency when set (save_show; takes[].fishDictionary records the dictionary sent, unverified). The current take stays adopted until you (or the owner) call adopt_line_take once the retake succeeds. Repeat the same requestKey and content to recover an uncertain HTTP response without another charge. Markup lint (R6): for agents, the take's full text (a span retake's whole line) is linted against the show's current pronunciation memory first; a blocking finding (a lift out of a tag span, <slow> around a name mid-line, a hand respelling of a show name, a name with no chosen pick) refuses with code markup_lint, listing each finding with its fix, before anything is queued. acceptMarkup {lines, terms} lets a deliberate exception through, together with the episode's stored set (set_episode_markup_overrides). Next: poll list_line_takes. It does not update the owner’s review notes: when the change answers one, call address_review_note with this take id (or the liveVersion an adoption returns).`,
      annotations: idempotent,
      input: z
        .object({
          episodeId: uuid(),
          lineId: z.string(),
          requestKey: z.string().max(80),
          text: z.string(),
          direction: z
            .string()
            .default('')
            .describe(
              'Delivery direction. Inline models (directions.mode inline): only [tags], e.g. [conversational]; instructions models: any text.',
            ),
          options: anyObject()
            .describe(
              'Per-passage overrides for actual provider controls; the recurring show cast stays unchanged. For Fish, options.model picks the model for this take only; otherwise the pinned cast model is sent.',
            )
            .default({}),
          confirmUncertain: z
            .boolean()
            .describe(
              'Explicit authorization for a separate paid take when any earlier take submission outcome is unknown. Owner-only: inspect provider history first.',
            )
            .default(false),
          range: z
            .object({startChar: z.number().int().min(0), endChar: z.number().int().min(1)})
            .strict()
            .optional()
            .describe(
              'Span retake (Fish): replace only characters [startChar, endChar) of the adopted take’s text; `text` is then just the new span. Fish generates and bills only the span, which is spliced into a copy of the adopted take at the same onset; leftover time is silence. The result is an ordinary take to audition and adopt.',
            ),
          sentence: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe('Span retake by 0-based sentence of the adopted take’s text, instead of range.'),
          acceptMarkup: acceptMarkupInput.optional(),
          sourceStart: z
            .number()
            .min(0)
            .optional()
            .describe(
              'Span retake: seconds in the adopted take where the replaced span starts. Required with sourceEnd unless word timings from a provider transcription of that take exist.',
            ),
          sourceEnd: z.number().min(0).optional().describe('Span retake: seconds where the replaced span ends.'),
        })
        .strict(),
      handler: async ({episodeId, acceptMarkup, ...retake}, c) => {
        if (retake.confirmUncertain && !c.owner)
          throw new Forbidden('Only the owner can authorize separate paid work after an uncertain submission.');
        const result = await production.takes.request(
          episodeId,
          retake,
          gated(c)
            ? (episode, lineId, text) =>
                assertMarkup(lintEpisode(markup, episode, {lineId, text}, acceptMarkup), [lineId])
            : undefined,
        );
        kick();
        return result;
      },
    }),
    defineTool({
      name: 'adopt_line_take',
      access: 'generate',
      archived: 'refused',
      scope: v => ({episode: v.episodeId}),
      description:
        'Put a succeeded take on its line in the live episode (DEV-44: what every device plays, at once), without generating or spending anything. The take replaces the line’s clip in the live timeline and what follows moves with it, exactly as adopting a take in the app does; ad breaks and chapters follow their lines. Pass lineId and takeId for one line, or adoptions [{lineId, takeId, expectedTakeId?}] (up to 100) to adopt a batch as one live version and one history entry. The owner and agent credentials with the generate scope (within their shows) may call it; it is reversible: adopt the original or any other succeeded take, or revert it (revert_sync_change). Each adoption is recorded in get_agent_activity (kind take_adopted). Refusals change nothing: line_not_in_live (the line was removed from live), line_split (undo the split first), take_changed (expectedTakeId is not the take the line plays now). An episode with no live version yet (failed or held lines) adopts in production only (liveVersion null); then call resume_episode to continue held lines. Persist requestKey before calling and reuse it after a lost reply (the first reply is returned). expectedAudioRevision is deprecated and ignored. It does not update the owner’s review notes: when the adoption answers one, call address_review_note with the take id or the returned liveVersion.',
      annotations: idempotent,
      input: z
        .object({
          episodeId: uuid(),
          lineId: z.string().optional(),
          takeId: uuid().optional(),
          expectedTakeId: uuid().optional().describe('Refuse if the line no longer plays this take.'),
          adoptions: z
            .array(z.object({lineId: z.string(), takeId: uuid(), expectedTakeId: uuid().optional()}).strict())
            .min(1)
            .max(100)
            .optional(),
          requestKey: z.string().min(1).max(160).optional(),
          expectedAudioRevision: z.number().int().min(0).optional().describe('Deprecated (DEV-44): ignored.'),
        })
        .strict(),
      handler: async ({episodeId, lineId, takeId, expectedTakeId, adoptions, requestKey, expectedAudioRevision}, c) => {
        const by: Adopter =
          c.owner || !c.principal ? {kind: 'owner'} : {kind: 'agent', id: c.principal.id, label: c.principal.label};
        const list =
          adoptions ??
          (lineId !== undefined && takeId !== undefined
            ? [{lineId, takeId, ...(expectedTakeId ? {expectedTakeId} : {})}]
            : null);
        if (!list || (adoptions && (lineId !== undefined || takeId !== undefined)))
          throw new Invalid('Pass lineId and takeId, or adoptions (not both).', {code: 'invalid_arguments'});
        if (!production.takes.liveAdopt)
          return production.takes.adopt(
            episodeId,
            {lineId: list[0].lineId, takeId: list[0].takeId, expectedAudioRevision: expectedAudioRevision ?? 0},
            by,
          );
        if (c.principal && c.principal.autoApply === false)
          throw new Forbidden(
            'This connection may not change the live episode: the owner turned off “Apply edits automatically” for it. Ask the owner to turn it on.',
            {code: 'connection_not_live_writer'},
          );
        const landed = await production.takes.liveAdopt(episodeId, list, requestKey, by);
        return adoptions ? landed : {...production.takes.list(episodeId, list[0].lineId, 0), ...landed};
      },
    }),
    defineTool({
      name: 'list_shows',
      access: 'read',
      scope: 'filtered',
      description:
        'List reusable shows (recurring cast, voices and personalities), newest first. Start here: pass a show id as showId to prepare_episode. A credential limited to specific shows lists only those. Follow nextCursor for more.',
      annotations: readOnly,
      input: z.object({cursor: cursorArg().optional(), limit: pageSize(50, 200)}).strict(),
      output: out({items: z.array(show), nextCursor: nextCursor()}),
      legacyText: page => page.items,
      handler: (v, c) => {
        const scope = callerScope(c),
          all = scope ? production.shows().filter(s => allowsShow(scope, s.id)) : production.shows(),
          after = v.cursor === undefined ? undefined : decodeCursor('list_shows', v.cursor, z.string());
        const start = after === undefined ? 0 : all.findIndex(s => s.id === after) + 1;
        if (start === 0 && after !== undefined)
          throw new Invalid('This cursor no longer matches a show. Omit cursor to start from the first page.', {
            code: 'invalid_cursor',
          });
        const items = all
          .slice(start, start + v.limit)
          .map(s => ({...s, fishProviderEffective: production.fishProviderOf(s.id)}));
        return {
          items,
          nextCursor: start + items.length < all.length ? encodeCursor('list_shows', items.at(-1)!.id) : null,
        };
      },
    }),
    defineTool({
      name: 'save_show',
      access: 'generate',
      archived: 'none',
      scope: v => (v.showId === undefined ? {newShow: true} : {show: v.showId, whole: true}),
      description:
        'Create a recurring show cast, or update one by passing showId with its current expectedRevision (from list_shows). duck sets the show’s default music-bed ducking (floor, attack, release, hold). Each Fish member may set model: "s2.1-pro" (standard, the default) or "drama-3" (the acting model: free-text [directions] in square brackets plus paired tags such as <whisper>…</whisper> and <slow>…</slow>); same credit price. The model is validated against the live Fish schema and sent with every line and retake. Existing episodes keep their cast snapshots, model included. renderWrapper {wrap: "slow", exemptTerms, directionOutside} wraps the text sent to Fish at generation (the stored script and editor stay clean): a leading [direction] stays outside, sentences naming an exempt term (as written or respelled) stay unwrapped, explicit tags are kept and never double-wrapped; estimates and dry-run quotes price the wrapped text; prepare_episode shows each line’s sentText. checkLines: true checks each Fish line with the service’s local speech recognizer after it succeeds (see check_episode_lines). musicLevel {belowSpeechLU} matches music beds to the voices automatically (see prepare_episode "level"). adPolicy {maxSegmentMinutes (default 12), minSegmentMinutes (4), minTailMinutes (3), targetSegmentMinutes (10: what a suggested move or planned set aims at)} sets the ad-break spacing that prepare_episode, get_episode and get_render warn about (non-blocking); send any subset. agentsMaySelectPronunciations (default true) lets agent connections with the generate scope choose show pronunciations (select_show_pronunciation); the owner can turn it off. Omit renderWrapper, checkLines, duck, musicLevel, adPolicy or agentsMaySelectPronunciations to keep the saved value; renderWrapper, duck or musicLevel null removes it, adPolicy null restores the defaults. musicReuseWindow (0–20, default 1; 0 turns it off) is how many previous episodes of the show the recently used music guard checks (musicReuse in lint_script_markup, prepare_episode, get_episode and quote_episode); omit to keep, null restores the default. ' +
        FISH_DICTIONARY_NOTE +
        ' Returns the saved show.',
      input: z
        .object({
          showId: z.string().optional(),
          expectedRevision: z.number().int().min(0).optional(),
          name: z.string(),
          cast: z.array(
            z
              .object({
                name: z.string(),
                voiceId: z.string(),
                personality: z.string(),
                provider: z.enum(['fish', 'openai', 'xai']).optional(),
                language: z.string().optional(),
                speed: z.number().min(0.7).max(1.5).optional(),
                model: z
                  .string()
                  .optional()
                  .describe(
                    'Fish members only. The Fish text_to_speech model: "s2.1-pro" (default) or "drama-3" (acting: [directions], <whisper>, <slow>…). Validated against the live Fish schema; unknown values are refused.',
                  ),
                options: anyObject()
                  .optional()
                  .describe(
                    'Other live Fish text_to_speech controls. options.model is a deprecated alias for model; it must not conflict with model.',
                  ),
              })
              .strict(),
          ),
          renderWrapper: z
            .object({
              wrap: z.enum(['slow']).describe('The drama-3 paired tag each line is wrapped in.'),
              exemptTerms: z
                .array(z.string())
                .max(500)
                .optional()
                .describe('Sentences naming one of these (case-insensitive, whole words) stay unwrapped.'),
              directionOutside: z
                .boolean()
                .optional()
                .describe('Keep a leading [direction] outside the wrapper (default true).'),
            })
            .strict()
            .nullable()
            .optional()
            .describe('Render-time wrapper for Fish lines. Omit to keep the saved one; null removes it.'),
          checkLines: z
            .boolean()
            .optional()
            .describe('Check each Fish line with the local speech recognizer after it succeeds. Omit to keep.'),
          duck: z
            .object({
              floor: z.number().min(0).max(1).optional().describe('Ducked level, 0–1 (default 0.25 ≈ −12 dB).'),
              attack: z.number().min(0).max(5).optional().describe('Seconds to duck before speech (default 0.2).'),
              release: z.number().min(0).max(10).optional().describe('Seconds to recover after speech (default 0.6).'),
              hold: z
                .number()
                .min(0)
                .max(30)
                .optional()
                .describe('Speech gaps shorter than this stay ducked (phrase-level, no pumping). Default 0.'),
            })
            .strict()
            .nullable()
            .optional()
            .describe(
              'The show’s default duck for cued music beds; episodes prepared later use it unless prepare_episode sets duck. Omit to keep the saved one; null clears it.',
            ),
          musicLevel: z
            .object({
              belowSpeechLU: z
                .number()
                .min(0)
                .max(60)
                .optional()
                .describe('How far beds sit under the speech average, in LU (default 18).'),
              musicUpLU: z
                .number()
                .min(-60)
                .max(12)
                .optional()
                .describe(
                  'Where automatic beds sit in un-ducked [GAP] music-ups, LU against the speech average (e.g. -2), measured on the part heard in each gap.',
                ),
            })
            .strict()
            .nullable()
            .optional()
            .describe(
              'The show’s default music level: beds without their own gain or level sit belowSpeechLU under the measured speech average (as heard under speech, duck included), and "level auto" uses it; with musicUpLU, each un-ducked [GAP] an automatic bed plays through gets a volume move to that level. Episodes prepared later use it unless prepare_episode sets musicLevel. Omit to keep; null clears it.',
            ),
          adPolicy: z
            .object({
              maxSegmentMinutes: z
                .number()
                .min(1)
                .max(120)
                .optional()
                .describe('Longest program segment between ad breaks (default 12).'),
              minSegmentMinutes: z
                .number()
                .min(0)
                .max(60)
                .optional()
                .describe('Shortest segment before an ad break (default 4).'),
              minTailMinutes: z
                .number()
                .min(0)
                .max(60)
                .optional()
                .describe('Shortest final segment after the last break (default 3).'),
              targetSegmentMinutes: z
                .number()
                .min(1)
                .max(120)
                .optional()
                .describe(
                  'The segment length suggested moves and planned breaks aim at (default 10, kept within min and max).',
                ),
            })
            .strict()
            .nullable()
            .optional()
            .describe('Ad-break spacing warnings. Omit to keep; null restores the defaults; a subset keeps the rest.'),
          agentsMaySelectPronunciations: z
            .boolean()
            .optional()
            .describe('Let agents with the generate scope choose show pronunciations (default true). Omit to keep.'),
          musicReuseWindow: z
            .number()
            .int()
            .min(0)
            .max(20)
            .nullable()
            .optional()
            .describe(
              'Previous episodes the recently used music guard checks (default 1; 0 turns the warnings off). Omit to keep; null restores the default.',
            ),
          fishDictionary: z
            .object({
              id: z.string().describe('The dictionary ID Fish shows (letters, digits, _ and -; up to 128).'),
              version: z
                .string()
                .describe(
                  'The pinned version’s ID, as Fish shows it when you copy a version. Never the display number (V1) or "latest".',
                ),
              covered: z
                .array(z.string())
                .describe(
                  'Every key the version defines (the names it pronounces), as published: at most 5,000, each 1–256 characters, each once ignoring case. Replace the whole list when you pin a new version.',
                ),
              label: z.string().optional().describe('A name for people, such as "MTG Lore".'),
            })
            .strict()
            .nullable()
            .optional()
            .describe('The show’s Fish pronunciation dictionary. Omit to keep; null removes it.'),
          fishLatency: z
            .enum(['low', 'normal', 'balanced'])
            .nullable()
            .optional()
            .describe(
              'Fish latency for every Fish line (normal: best quality; balanced: less latency; low: least). Omit to keep; null removes it (not sent).',
            ),
          fishProvider: z
            .enum(['mcp', 'api'])
            .nullable()
            .optional()
            .describe(
              'DEV-42: this show’s Fish path: "mcp" (the Fish subscription connection) or "api" (Fish’s HTTP API, which sends fishDictionary). Omit to keep; null removes the override so the owner’s global setting applies.',
            ),
        })
        .strict(),
      deprecated: {aliases: {id: 'showId'}},
      handler: ({showId, ...rest}) => {
        const saved = production.saveShow(showId === undefined ? rest : {...rest, id: showId});
        return {...saved, fishProviderEffective: production.fishProviderOf(saved.id)};
      },
    }),
    defineTool({
      name: 'prepare_episode',
      access: 'propose',
      archived: 'refused',
      scope: v =>
        v.episodeId !== undefined
          ? {episode: v.episodeId}
          : v.showId !== undefined
            ? {show: v.showId, whole: true}
            : [],
      description:
        'Create a draft episode from a supplied "Speaker: line" script and a saved show (showId from list_shows). Whole-line cues are production markers, never spoken or charged: [AD BREAK] or [AD BREAK: label] (a mid-roll point marker whose gap is adBreakGap, else pause; listed as adBreaks, not chapters), [CHAPTER: title], [GAP 12] (12 s of true silence; a playing bed continues un-ducked), [PAUSE 0.8] (the pause after the previous line; also at the end of a spoken line), and [MUSIC: <id or title from list_music_library> | bed start|bed stop|sting|intro|outro] with optional settings such as "| gain 0.4 | gain +4dB | duck 0.12 | attack 0.3 | release 1 | hold 2 | fade 2 | length 8 | overlap 1 | in 0:13 | out 2:18" (gain up to +12 dB; beds duck under speech by default with the episode/show duck; hold keeps the duck down through speech gaps shorter than hold seconds; in/out pick the source region, which a bed loops with an equal-power splice at each loop seam, 0.25 s unless "loop xfade 0.5" (0 butts the loops); episodes prepared since round 6 (loopLayout 2; earlier episodes keep their layout) crossfade a loop region of 16 s or more over min(4, region/3) s instead, and move each seam up to min(15 s, 15% of the region) earlier so the crossfade’s middle falls in a gap of at least 0.4 s between lines ([GAP]s first; with none, the seam stays and keeps the longer crossfade), reported in get_episode musicLevels[].loop.joins; "no duck" turns ducking off; "level auto" or "level -18LU" sets the gain from measured loudness so the music sits that many LU under the episode’s speech average as heard under speech (auto: musicLevel.belowSpeechLU, else 18), clamped to +12 dB, instead of gain ("level off" keeps the fixed gain even under a show/episode musicLevel; one-shots are only automatic with their own level); "music up -2LU" (or musicLevel.musicUpLU for automatic beds) puts the part of the track heard in each un-ducked [GAP] the bed plays through that many LU from the speech average with a volume move, and level auto matches the part of the track that is heard (a bed’s loop region, a one-shot’s played span); a bed without "out" loops before a measured tail of near-silence (over 1 s, 30 LU under the track) and loop seams snap to the quietest point within 0.5 s, unless "loop end file" (alias "loop tail keep"); "crossfade 3" on a bed start crossfades from a bed stopped at the same point: the old bed plays on 3 s fading out while the new one fades in, both equal-power (overlapping bed fades are always equal-power)). get_episode musicLevels lists the gain each music cue got and why, each bed’s loop region, its music-up moves and the placed peak. Volume moves on a playing bed: [MUSIC: Bed | swell +6dB over 2 | hold 4 | back over 2] or [MUSIC: Bed | dip -8dB over 1]; "hold line" holds until the next spoken line has ended (a paragraph), "hold 3 lines" until the next three have, "hold cue" until the next cue after a spoken line, all resolved from the generated audio. Bracketed delivery tags inside a spoken line, or lowercase ones like [pause], stay text. duck sets this episode’s default bed duck {floor, attack, release, hold}; musicLevel {belowSpeechLU, musicUpLU} this episode’s default music level (else the show’s; it also makes beds without gain or level automatic). cues is the structured equivalent; script issues include unknown cues and unresolved music. Returns the episode with script issues and its offline Fish credit estimate (`reserved`: each Fish line’s UTF-8 text bytes, ×2 for a voice known to be another account’s professional clone, +16 credits; instructions are not billed); does not generate audio, contact Fish or spend credits. Pronunciations: the show’s chosen renderings are captured now (pronunciations) and applied automatically at generation, so write the script with normal spellings; every later quote, generation and retake uses the show’s current picks and refreshes this copy. appliedPronunciations lists each term, its rendering, the lines it occurs in (whole-word, case-insensitive) and how it is applied: Fish gets respellings substituted into the text it is sent (method text; IPA/provider notations need a Fish instructions field), OpenAI gets delivery instructions, xAI its phrase map. The stored script never changes. Choices made later apply only to episodes prepared later. The episode pins a snapshot of the cast, including each Fish member’s model (drama-3 needed for [directions] and tags such as <whisper>), and the show’s renderWrapper; a later save_show does not change it. Each line’s sentText previews the exact text Fish will receive (wrapper and respellings applied; the estimate prices it). Ad-break spacing: adSegments [{start, end, minutes}] are the program segments between [AD BREAK]s and warnings lists non-blocking ad_segment_too_long / ad_segment_too_short / ad_tail_too_short findings under the show’s adPolicy (default: segments 4–12 minutes, at least 3 after the last break), each with a suggestion {action add|move, afterLine, at, minutes} saying where a break would balance the segments. Before audio exists the times are estimates (adSegmentsEstimated: true): each voice’s words per minute from its generated history (speechRates), else 150 wpm, plus the real pauses, gaps, ad-break gaps and music cues. Sent-text limits are blocking issues: no paired tag span (<slow>…</slow>, <whisper>…</whisper> or any <tag>…</tag>, tags included) may exceed 800 UTF-8 bytes, because Fish speaks each pair in one piece and stops after about 95 s; each issue names the line, tag and byte count. A line over the Fish account’s per-call text limit (perCallTextLimit in get_fish_credits, when Fish states one) is an issue too. The renderWrapper never creates an over-long span: a run of sentences that would exceed 800 bytes is wrapped in sentence-boundary pieces (a single sentence over the limit is still an issue). Take reuse: reuse.lines counts Fish lines whose exact arguments match a succeeded take of this show (per line: reusable, the job to reuse); generate_episode reuses that audio for 0 credits, and reserved already excludes them (reuse.savedCredits). Credits: reserved is the cap-safe amount generate_episode reserves (a fresh cached dry-run quote from quote_episode replaces a line’s offline estimate); estimate is the expected charge (cached quotes, else bytes × the credits per byte Fish actually charged recently, estimateBasis), usually below reserved. quote_episode gets Fish’s exact, free total. Update a draft in place: pass episodeId and expectedRevision (its current revision) with only the fields to change (null clears adBreakGap, cues, duck or musicLevel); the cast, wrapper and pronunciations are snapshotted again, the revision goes up by one, and repeating the same update returns the episode. Refused with episode_not_draft once generation has started. requestKey and showId are then optional and must match the draft. ' +
        MARKUP_NOTE +
        MUSIC_REUSE_NOTE +
        ' Next: fix issues, then generate_episode with the returned id and revision.',
      input: z
        .object({
          requestKey: z
            .string()
            .optional()
            .describe('Required to create; when updating, omit it or send the draft’s own.'),
          showId: z.string().optional().describe('Required to create; a draft cannot change show.'),
          title: z.string().optional().describe('Required to create.'),
          script: z.string().optional().describe('Required to create.'),
          episodeId: uuid().optional().describe('Update this draft in place instead of creating one.'),
          expectedRevision: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe('With episodeId: the draft revision you read; required to update.'),
          pause: z.number().min(0).max(10).optional(),
          adBreakGap: z
            .number()
            .min(0)
            .max(30)
            .nullable()
            .optional()
            .describe('Seconds of silence at each ad-break seam (default: pause). null clears it when updating.'),
          cues: z
            .array(
              z
                .object({
                  afterLine: z
                    .number()
                    .int()
                    .min(0)
                    .describe('Spoken lines before the cue: 0 is before the first line.'),
                  kind: z.enum(['ad_break', 'chapter', 'music', 'gap', 'pause']),
                  label: z.string().optional().describe('Ad-break label or chapter title.'),
                  gap: z.number().min(0).max(30).optional().describe('Ad-break gap override in seconds.'),
                  seconds: z
                    .number()
                    .min(0)
                    .max(600)
                    .optional()
                    .describe('gap: seconds of true silence to insert; pause: the pause at this seam (at most 30).'),
                  music: z
                    .object({
                      ref: z.string().describe('Music library item id or title.'),
                      action: z.enum(['bed_start', 'bed_stop', 'sting', 'intro', 'outro', 'swell', 'dip']),
                      gain: z.number().min(0).max(GAIN_LIMIT).optional().describe('Linear gain, up to 3.981 (+12 dB).'),
                      duck: z
                        .union([
                          z.boolean(),
                          z.number().min(0).max(1),
                          z
                            .object({
                              floor: z.number().min(0).max(1),
                              attack: z.number().min(0).max(5).optional(),
                              release: z.number().min(0).max(10).optional(),
                              hold: z.number().min(0).max(30).optional(),
                            })
                            .strict(),
                        ])
                        .optional()
                        .describe('true, false, the ducked level (floor) 0–1, or {floor, attack?, release?, hold?}.'),
                      fadeIn: z.number().min(0).max(30).optional(),
                      fadeOut: z.number().min(0).max(30).optional(),
                      length: z.number().positive().max(7200).optional(),
                      overlap: z.number().min(0).max(60).optional(),
                      inPoint: z.number().min(0).max(7200).optional().describe('Source second the track starts from.'),
                      outPoint: z.number().min(0).max(7200).optional().describe('Source second the track ends at.'),
                      automation: z
                        .array(
                          z
                            .object({
                              at: z.number().min(0).max(7200),
                              gainDb: z.number().min(-60).max(12),
                              ramp: z.number().min(0).max(60),
                            })
                            .strict(),
                        )
                        .max(256)
                        .optional()
                        .describe(
                          'Volume moves, at seconds from where this cue’s music starts (a looping bed’s pieces share that clock): from at, ramp (linear in dB) to gainDb.',
                        ),
                      gainDb: z
                        .number()
                        .min(-60)
                        .max(12)
                        .optional()
                        .describe('swell/dip: the bed level to reach, in dB.'),
                      ramp: z
                        .number()
                        .min(0)
                        .max(60)
                        .optional()
                        .describe('swell/dip: seconds to get there (default 1).'),
                      hold: z
                        .union([z.number().min(0).max(600), z.literal('line'), z.literal('cue')])
                        .optional()
                        .describe(
                          'swell/dip: seconds to stay before going back, "line" (until the next holdLines spoken lines have ended) or "cue" (until the next cue after a spoken line), resolved from the generated audio.',
                        ),
                      holdLines: z
                        .number()
                        .int()
                        .min(1)
                        .max(50)
                        .optional()
                        .describe('swell/dip with hold "line": how many spoken lines to span (default 1).'),
                      back: z.number().min(0).max(60).optional().describe('swell/dip: seconds to ramp back to 0 dB.'),
                      level: z
                        .union([z.literal('auto'), z.literal('off'), z.number().min(-60).max(12)])
                        .optional()
                        .describe(
                          'Instead of gain: "auto" or LU relative to the speech average (−18 is 18 LU under), computed from measured loudness. "off" keeps the fixed gain (gain, else the default) even under a show/episode musicLevel.',
                        ),
                      crossfade: z
                        .number()
                        .gt(0)
                        .max(10)
                        .optional()
                        .describe('bed_start: equal-power crossfade seconds from a bed stopped at the same afterLine.'),
                      loopCrossfade: z
                        .number()
                        .min(0)
                        .max(10)
                        .optional()
                        .describe(
                          'bed_start: equal-power splice seconds at each loop seam (default 0.25; on loopLayout 2 episodes min(4, region/3) for a loop region of 16 s or more; 0 butts them).',
                        ),
                      loopEnd: z
                        .enum(['auto', 'file'])
                        .optional()
                        .describe(
                          'bed_start: "auto" (default) loops before a measured tail of near-silence when there is no outPoint and snaps the seam to the quietest point within 0.5 s; "file" loops exactly at outPoint, else the file’s end.',
                        ),
                      musicUp: z
                        .union([z.literal('off'), z.number().min(-60).max(12)])
                        .optional()
                        .describe(
                          'bed_start: LU against the speech average the bed sits at in each un-ducked [GAP] (else musicLevel.musicUpLU for an automatic bed), or "off".',
                        ),
                    })
                    .strict()
                    .optional(),
                })
                .strict(),
            )
            .max(2000)
            .nullable()
            .optional()
            .describe(
              'Structured cues, equivalent to inline cue lines; they follow inline cues at the same afterLine. null clears them when updating.',
            ),
          duck: z
            .object({
              floor: z.number().min(0).max(1).optional().describe('Ducked level, 0–1 (default 0.25 ≈ −12 dB).'),
              attack: z.number().min(0).max(5).optional().describe('Seconds to duck before speech (default 0.2).'),
              release: z.number().min(0).max(10).optional().describe('Seconds to recover after speech (default 0.6).'),
              hold: z
                .number()
                .min(0)
                .max(30)
                .optional()
                .describe('Speech gaps shorter than this stay ducked (phrase-level, no pumping). Default 0.'),
            })
            .strict()
            .nullable()
            .optional()
            .describe(
              'This episode’s default duck for music beds (else the show’s, else floor 0.25, attack 0.3, release 1.5, hold 2: the bed stays down through pauses under 2 s between lines and always comes up in a [GAP]). null clears it when updating.',
            ),
          musicLevel: z
            .object({
              belowSpeechLU: z
                .number()
                .min(0)
                .max(60)
                .optional()
                .describe('How far beds sit under the speech average, in LU (default 18).'),
              musicUpLU: z
                .number()
                .min(-60)
                .max(12)
                .optional()
                .describe('Where automatic beds sit in un-ducked [GAP] music-ups, LU against the speech average.'),
            })
            .strict()
            .nullable()
            .optional()
            .describe(
              'This episode’s default music level (else the show’s): beds without gain or level, and "level auto", sit belowSpeechLU under the speech average; musicUpLU sets automatic beds in un-ducked [GAP]s. null clears it when updating.',
            ),
          acceptMarkup: acceptMarkupInput
            .nullable()
            .optional()
            .describe(
              'Store a markup-lint acceptMarkup {lines, terms} on the episode (R6): generate_episode and request_line_retake let the findings it accepts through, with any per-call acceptMarkup. On an update it replaces the stored set without changing the revision; omit it to keep, null clears it. A repeated create keeps the stored set; change it later with set_episode_markup_overrides.',
            ),
        })
        .strict(),
      handler: ({acceptMarkup, ...v}, c) => {
        if (v.episodeId !== undefined) {
          if (v.expectedRevision === undefined)
            throw new Invalid(
              'expectedRevision is required to update a draft (its current revision from get_episode).',
            );
          const updated = production.updateDraft(v);
          if (acceptMarkup !== undefined) production.setMarkupOverrides(updated.id, mergeAccept(acceptMarkup));
          return {...withMarkup(updated, lintEpisode(markup, updated)), musicReuse: production.musicReuse(updated.id)};
        }
        const missing = (['requestKey', 'showId', 'title', 'script'] as const).filter(k => v[k] === undefined);
        if (missing.length)
          throw new Invalid(
            `${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} required to prepare a new episode.`,
          );
        if (v.expectedRevision !== undefined) throw new Invalid('expectedRevision applies only with episodeId.');
        const nulls = [
          ...(['adBreakGap', 'cues', 'duck', 'musicLevel'] as const).filter(k => v[k] === null),
          ...(acceptMarkup === null ? ['acceptMarkup'] : []),
        ];
        if (nulls.length) throw new Invalid(`null clears ${nulls.join(', ')} only when updating a draft (episodeId).`);
        // delete_episode lets an agent delete only episodes its own connection created: the creator is recorded
        // with the insert, never on a replay (DEV-43 review: a replay of an owner's draft claimed it).
        const episode = production.prepare(
          v,
          acceptMarkup ? mergeAccept(acceptMarkup) : undefined,
          !c.owner && c.principal ? c.principal : undefined,
        );
        return {...withMarkup(episode, lintEpisode(markup, episode)), musicReuse: production.musicReuse(episode.id)};
      },
    }),
    defineTool({
      name: 'list_episodes',
      access: 'read',
      scope: 'filtered',
      description:
        'List episode summaries with generation progress, newest first. Jobs keep running while native apps are closed. A credential limited to specific shows or episodes lists only those. Archived episodes are included by default and marked archived: true (pass archived: "exclude" to leave them out, or "only" to list just them). Follow nextCursor for more; use get_episode for lines and feedback.',
      annotations: readOnly,
      input: z
        .object({
          cursor: cursorArg().optional(),
          limit: pageSize(50, 200),
          archived: z
            .enum(['include', 'exclude', 'only'])
            .default('include')
            .describe(
              'Archived episodes: "include" (default, every episode, each marked), "exclude" or "only". Use the same value on every page.',
            ),
        })
        .strict(),
      output: out({items: z.array(episodeSummary), nextCursor: nextCursor()}),
      legacyText: page => page.items,
      handler: (v, c) => {
        const before = v.cursor === undefined ? undefined : decodeCursor('list_episodes', v.cursor, z.string()),
          scope = callerScope(c);
        if (scope) {
          // Resource-scoped credentials page over their own episodes only (SEC-7).
          // The cursor is found among every episode, so one archived or unarchived between pages still pages
          // on (DEV-43); the archive filter applies to what follows it.
          const all = production.list().filter(e => allowsEpisode(scope, e.showId, e.id)),
            start = before === undefined ? 0 : all.findIndex(e => e.id === before) + 1;
          if (start === 0 && before !== undefined)
            throw new Invalid('This cursor no longer matches an episode. Omit cursor to start from the first page.', {
              code: 'invalid_cursor',
            });
          const rest = all.slice(start).filter(e => v.archived === 'include' || (v.archived === 'only') === e.archived),
            items = rest.slice(0, v.limit).map(e => ({...e, ...d.live?.(e.id)}));
          return {
            items,
            nextCursor: rest.length > v.limit ? encodeCursor('list_episodes', items.at(-1)!.id) : null,
          };
        }
        const rows = production.list({limit: v.limit + 1, before, archived: v.archived}),
          items = rows.slice(0, v.limit).map(e => ({...e, ...d.live?.(e.id)}));
        return {items, nextCursor: rows.length > v.limit ? encodeCursor('list_episodes', items.at(-1)!.id) : null};
      },
    }),
    defineTool({
      name: 'list_music_usage',
      access: 'read',
      scope: v => (v.showId === undefined ? [] : {show: v.showId}),
      description:
        'Recently used music history (R6): for each music library track, the episodes whose scripts cite it ([MUSIC: …] bed start, sting, intro or outro, plus structured cues), with the show, the episode’s created time and the cue role, oldest first. Derived from the stored scripts on every read, so every episode is covered. Tracks resolve as prepare resolves them (library id, catalog id, then a unique title; an episode that started generating uses its frozen references); a cue that does not resolve is listed under its raw name with trackId null and resolved false. Only live episodes count (deleted episodes and deleted shows are left out, as in list_episodes); superseded marks an older version of an episode re-prepared under the same title. Filters: trackId (library id), query (title, case-insensitive), showId (that show only; default every show you can read). Items are ordered most recently used first; follow nextCursor. summary {episodes, tracks} counts the episodes scanned and the tracks they use (before trackId/query). A credential limited to specific shows sees only their episodes. See save_show musicReuseWindow and musicReuse in prepare_episode. Spends nothing.',
      annotations: readOnly,
      input: z
        .object({
          trackId: z.string().max(200).optional().describe('A music library id (list_music_library).'),
          query: z.string().max(160).optional().describe('Filter by track title (case-insensitive substring).'),
          showId: uuid().optional().describe('Only this show’s episodes.'),
          cursor: cursorArg().optional(),
          limit: pageSize(50, 200),
        })
        .strict(),
      output: out({
        items: z.array(
          out({
            trackId: z.string().nullable(),
            title: z.string(),
            resolved: z.boolean(),
            uses: z.array(
              out({
                showId: id(),
                showTitle: z.string(),
                episodeId: id(),
                episodeTitle: z.string(),
                created: timestamp(),
                role: musicRole,
                superseded: z.boolean(),
              }),
            ),
          }),
        ),
        summary: out({episodes: z.number().int(), tracks: z.number().int()}),
        nextCursor: nextCursor(),
      }),
      handler: (v, c) => {
        const scope = callerScope(c),
          {items: all, summary} = production.musicUsage.history({
            showId: v.showId,
            trackId: v.trackId,
            query: v.query,
            ...(scope ? {allow: (e: {showId: string; id: string}) => allowsEpisode(scope, e.showId, e.id)} : {}),
          }),
          key = (i: {trackId: string | null; title: string}) => i.trackId ?? 'ref:' + i.title.toLocaleLowerCase(),
          after = v.cursor === undefined ? undefined : decodeCursor('list_music_usage', v.cursor, z.string());
        const start = after === undefined ? 0 : all.findIndex(i => key(i) === after) + 1;
        if (start === 0 && after !== undefined)
          throw new Invalid('This cursor no longer matches a track. Omit cursor to start from the first page.', {
            code: 'invalid_cursor',
          });
        const items = all.slice(start, start + v.limit);
        return {
          items,
          summary,
          nextCursor: start + items.length < all.length ? encodeCursor('list_music_usage', key(items.at(-1)!)) : null,
        };
      },
    }),
    defineTool({
      name: 'get_episode',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'Read one episode: pinned cast, each line’s job and status, ready-for-review status, its Fish credit estimate (`reserved`, as in prepare_episode), the owner’s Fish credit limit, any show limit (showCreditLimit), the credits remaining under both, credits per line (reserved, quoted, charged for the adopted take; takesCharged across all its takes) and charged for the whole episode, providerError on failed lines, the show pronunciations (captured at prepare and refreshed to the show’s current picks at each quote_episode, generate_episode and retake) with appliedPronunciations (which terms are applied to which lines, and how; see prepare_episode), timestamped listener feedback (all fix and keep notes with review state, including withdrawn notes by default; see list_review_notes for history and links; each note’s lineId and empty, for a bare tap with no comment; feedbackCounts and feedbackEmptyClusters summarize them; commentedOnly lists only the notes with a comment), speechLoudness (the measured speech average, LUFS), musicLevels (each music cue’s applied gain: fixed, auto from measured loudness, or unmeasured; a bed’s loop region; music-up moves in un-ducked gaps; the placed true peak), musicWarnings (music_peak_over_ceiling: a cue whose placed peak would pass the −1 dBFS master ceiling, with the cue and time) and ad-break spacing (adSegments, adSegmentsEstimated and warnings under the show’s adPolicy, as in prepare_episode: estimated until every line has audio, then exact from the generated layout). While generating, each line holds Fish’s free dry-run quote (or the estimate); finished lines count at their actual charge, failed calls are refunded, and uncertain submissions stay reserved until reviewed. get_fish_credits has the totals. Round 4 credits: estimate is the expected charge (estimateBasis says how), separate from the cap-safe reserved. status partial means generation queued only some lines (generate_episode with lines or maxCredits) and they have finished; ungenerated lists the rest with what they would reserve, and generate_episode again continues them. A line Fish quoted above its reservation when the limit could not cover the difference has status held with heldReason credits, heldForCredits {lines, needed, available, message} says what it takes, and get_agent_activity records line_held_for_credits; after the owner raises the limit, call resume_episode. A partial episode is not rendered (episode_incomplete) until every line has audio.' +
        MARKUP_NOTE +
        MUSIC_REUSE_NOTE,
      annotations: readOnly,
      input: z
        .object({
          episodeId: uuid(),
          commentedOnly: z
            .boolean()
            .optional()
            .describe(
              'List only feedback with a comment (default false). feedbackCounts and feedbackEmptyClusters still cover every note.',
            ),
        })
        .strict(),
      output: out({
        id: id(),
        title: z.string(),
        status: z.string(),
        revision: z.number().int(),
        audioRevision: z.number().int(),
        ...archiveOut(),
        ...heldOut(),
        ...liveOut(),
        markupFindings,
        markupSummary,
        acceptMarkup: storedAcceptMarkup,
        musicReuse,
        creditLimit: creditLimit(),
        showCreditLimit: z
          .number()
          .int()
          .nullable()
          .describe('The show’s own Fish credit limit, if the owner set one.'),
        remaining: remainingCredits(),
        reserved: z
          .number()
          .describe(
            'Cap-safe Fish credits for the episode: offline estimates (bytes ×1, ×2 known foreign PVC, +16/line), a fresh cached quote instead for lines not queued yet.',
          ),
        estimate: z
          .number()
          .describe(
            'Expected Fish charge for the episode: settled charges, else quotes, else bytes × creditsPerByte (estimateBasis). Not used for reservation.',
          ),
        estimateBasis: out({
          creditsPerByte: z.number(),
          source: z
            .enum(['history', 'default', 'api_bytes'])
            .describe('history uses recently settled lines. api_bytes counts one credit per UTF-8 byte.'),
          settledJobs: z.number().int(),
          quotedLines: z.number().int().describe('Lines not yet queued that use a cached Fish quote.'),
        }),
        ungenerated: out({
          lines: z.array(z.string()),
          reserved: z.number(),
          estimate: z.number(),
        })
          .nullable()
          .describe('After a partial generation: lines not queued yet and what they would reserve and cost.'),
        heldForCredits: out({
          lines: z.array(z.string()),
          needed: z.number().describe('Extra credits the held lines’ quotes need beyond what they already reserve.'),
          available: remainingCredits(),
          message: z.string(),
        })
          .nullable()
          .describe('Lines held unsubmitted because Fish’s quote no longer fit a limit; null when none.'),
        show: out({id: id(), name: z.string()}),
        charged: z.number().describe('Fish credits charged so far across every take of every line.'),
        lines: z.array(
          out({
            id: z.string(),
            speaker: z.string(),
            text: z.string(),
            sentText: z
              .string()
              .describe('The text Fish receives (show wrapper and respellings applied); empty for other providers.'),
            model: z.string().nullable().describe('Fish: the model this line’s retakes send; else null.'),
            directionMode: z
              .enum(['instructions', 'inline'])
              .describe(
                'How request_line_retake’s direction is taken: instructions (freeform) or inline ([tags] only).',
              ),
            status: z.string(),
            heldReason: z
              .enum(['credits', 'line_review'])
              .nullable()
              .optional()
              .describe('Held lines only: credits (quote over the limit) or line_review (another line needs review).'),
            jobId: z.string(),
            reserved: z.number().describe('Credits reserved for the adopted take.'),
            quoted: z.number().nullable().describe('Fish’s dry-run quote for the adopted take, when taken.'),
            charged: z.number().nullable().describe('Credits charged for the adopted take; null until settled.'),
            takeCount: z.number().int(),
            takesCharged: z.number().describe('Credits charged across every take of this line.'),
            reusedFrom: z
              .string()
              .nullable()
              .optional()
              .describe('The earlier job whose audio this line reuses at 0 credits (take reuse); null when generated.'),
            fishDictionary: fishDictionarySent,
            fishProvider: fishProviderSent,
            providerError: providerError
              .nullable()
              .optional()
              .describe('Failed lines only: why the provider refused or failed the adopted take.'),
          }),
        ),
        appliedPronunciations: z
          .array(
            out({
              term: z.string(),
              rendering: z.string(),
              provider: z.string(),
              method: z
                .string()
                .describe(
                  'text (respelled in the text sent to Fish), instructions, replace (xAI), or dictionary (sent to Fish as written for the show’s pronunciation dictionary).',
                ),
              lines: z.array(z.string()),
            }),
          )
          .describe('Captured owner-chosen pronunciations that will be applied at generation.'),
        feedback: z
          .array(z.unknown())
          .describe(
            'Review notes include author (owner or agent), authorLabel, kind (fix or keep), state (open, addressed, fixed or reopened), lineId and empty (a bare tap). Withdrawn notes have deleted true.',
          ),
        feedbackCounts: out({total: z.number().int(), commented: z.number().int(), empty: z.number().int()}).describe(
          'Feedback notes not deleted: all, with a comment, and without one.',
        ),
        feedbackEmptyClusters: z
          .array(
            out({
              lineId: z.string(),
              at: z.number(),
              end: z.number(),
              count: z.number().int(),
              ids: z.array(z.string()),
            }),
          )
          .describe(
            'Runs of two or more empty notes on one line, each within 3 s of the one before: a burst of taps, often “something’s off here”.',
          ),
        reuse: out({lines: z.number().int(), savedCredits: z.number()})
          .optional()
          .describe(
            'Take reuse: Fish lines whose audio is (or, for a draft, will be) reused from an identical earlier take, and the credits that saves.',
          ),
        adBreaks: z
          .array(out({at: z.number().nullable(), label: z.string(), afterLine: z.number().int()}))
          .describe(
            'Ad breaks as point markers (seconds), for mid-roll timestamps; at is null until every line has audio. They are not chapters.',
          ),
        speechLoudness: z
          .number()
          .nullable()
          .describe('The speech average (LUFS, duration-weighted over every line); null until every line is measured.'),
        loudnessPending: z
          .number()
          .int()
          .describe(
            'Lines and tracks whose loudness is still being measured in the background; speechLoudness and auto musicLevels settle once it is 0 (read again).',
          ),
        musicLevels: z
          .array(
            out({
              afterLine: z.number().int(),
              ref: z.string(),
              action: z.string(),
              status: z.enum(['fixed', 'auto', 'unmeasured']),
              gain: z.number().describe('The linear clip gain the cue is placed at.'),
              gainDb: z.number().nullable(),
              relativeLU: z.number().describe('The level asked for: LU relative to the speech average.'),
              target: z.number().nullable().describe('auto: the loudness (LUFS) the music sits at under speech.'),
              clamped: z.boolean().describe('The wanted gain was above +12 dB (held there) or below −60 dB (muted).'),
              trackLoudness: z.number().nullable(),
              heardLoudness: z
                .number()
                .nullable()
                .describe('Loudness of the part heard (a bed’s loop region, a one-shot’s span), which auto matches.'),
              speechLoudness: z.number().nullable(),
              loop: out({
                inPoint: z.number(),
                end: z.number().describe('The source second the bed loops at.'),
                endSource: z.enum(['out', 'audible', 'file']),
                requested: z.number().describe('The end before snapping (out point, audible end or file end).'),
                snapped: z.number().describe('Seconds the seam moved to a quiet point.'),
                trailingQuiet: z.number().nullable().describe('Seconds of near-silence at the file’s end.'),
                mode: z.enum(['auto', 'file']),
                joins: z
                  .array(
                    out({
                      from: z.string().describe('The outgoing loop piece (clip id).'),
                      to: z.string().describe('The incoming loop piece (clip id).'),
                      at: z.number().describe('Episode seconds where the incoming piece starts (the crossfade start).'),
                      crossfade: z.number().describe('Equal-power crossfade seconds.'),
                      snapped: z
                        .boolean()
                        .describe('The layout put the crossfade’s middle in a line gap (loopLayout 2 episodes).'),
                      moved: z.number().describe('Seconds the seam moved earlier to reach that gap.'),
                      underLine: z.string().nullable().describe('The line playing at the crossfade’s middle, or null.'),
                    }),
                  )
                  .optional()
                  .describe(
                    'Each loop seam as placed, once every line has audio. A short crossfade under a line is the restart heard mid-line; audit_episode_audio suggests the fix for existing versions.',
                  ),
              })
                .nullable()
                .describe('Beds: the loop region chosen.'),
              musicUps: z
                .array(
                  out({
                    at: z.number(),
                    afterLine: z.number().int(),
                    seconds: z.number(),
                    heardLoudness: z.number().nullable(),
                    beforeLU: z.number().nullable(),
                    targetLU: z.number(),
                    gainDb: z.number(),
                    status: z.enum(['applied', 'within', 'unmeasured', 'ducked', 'automation']),
                  }),
                )
                .describe('Beds with a music-up level: each un-ducked [GAP] and the volume move it got.'),
              peak: out({
                truePeak: z.number(),
                at: z.number().nullable(),
                ceiling: z.number(),
                over: z.boolean(),
                estimated: z.boolean(),
              })
                .nullable()
                .describe('The placed music’s loudest true peak (gain and moves included); null until laid out.'),
            }),
          )
          .describe(
            'The gain each music cue got and why. auto: gain = speech average + relativeLU − track loudness − the duck floor’s dB (a ducking bed’s level is as heard under speech).',
          ),
        musicWarnings: z
          .array(
            out({
              kind: z.string(),
              afterLine: z.number().int(),
              ref: z.string(),
              at: z.number().nullable(),
              truePeak: z.number(),
              ceiling: z.number(),
              message: z.string(),
            }),
          )
          .describe('Non-blocking music warnings: music_peak_over_ceiling.'),
        adSegments: z
          .array(out({start: z.number(), end: z.number(), minutes: z.number()}))
          .describe('Program segments between ad breaks (empty without breaks); estimated until every line has audio.'),
        adSegmentsEstimated: z.boolean(),
        warnings: z
          .array(
            out({
              kind: z.string(),
              segment: z.number().int(),
              minutes: z.number(),
              limitMinutes: z.number(),
              message: z.string(),
              suggestion: z
                .unknown()
                .describe(
                  '{action add|move, breakIndex?, at, afterLine, minutes[], seam, seamLabel?} or null. seam says why that line end: chapter, music change, music-up ([GAP]) or scene break (a long [PAUSE]) when a natural seam lies near the balanced point, else none (the balanced line end).',
                ),
            }),
          )
          .describe('Non-blocking ad-break spacing warnings under the show’s adPolicy.'),
      }),
      handler: async v => {
        // R4 (gap 11): answer promptly; loudness still measuring finishes in the background (loudnessPending).
        const measured = await production
          .measureLoudness(v.episodeId, {waitMs: READ_MEASURE_WAIT_MS})
          .catch(() => ({pending: 0}));
        const episode = production.agentEpisode(v.episodeId, {commentedOnly: v.commentedOnly});
        return {
          ...withMarkup(episode, lintEpisode(markup, episode)),
          feedback: d.noteReviews.withStates(v.episodeId, episode.feedback),
          musicReuse: production.musicReuse(v.episodeId),
          loudnessPending: measured.pending,
          ...d.live?.(v.episodeId),
        };
      },
    }),
    defineTool({
      name: 'quote_episode',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'Check Fish credits for an episode before generating (no audio, no credits spent, nothing reserved). The HTTP API path uses UTF-8 byte estimates without calling Fish. The MCP path requests free dry-run quotes for every Fish line not generated yet (or lines {from, to}) with exactly the arguments generate_episode will send (the show’s fishDictionary and fishLatency included: a show whose dictionary or latency Fish’s live schema does not take is refused with fish_dictionary_unsupported or fish_latency_unsupported, and nothing is quoted); identical arguments reuse a quote cached for 24 hours (refresh: true asks again). Lines that will reuse an identical earlier take cost 0 and are not quoted (reuse.savedCredits, at the expected rate). A line whose quote fails falls back to its expected charge (source estimate, error). Returns total (the expected charge: quotes plus any fallbacks), reserved (what generate_episode would reserve now: the quotes, offline estimates for unquoted lines), each line’s credits and source (dry_run, cached, estimate, reused, not_fish), available under any global and show limits (null if neither applies), fits (true if available is null or covers reserved), shortBy and fitsThrough (the last line, in order, that the remaining credits reach: generate_episode {maxCredits} or {lines: {from: 1, to: fitsThrough}} queues up to it). generate_episode then reserves these quotes instead of the offline estimates. Already-generated lines are skipped (alreadyGenerated counts them; reuseTakes does not change that). To price regenerating them, pass includeGenerated: true: each line request_line_retake would accept (succeeded, failed or needs_review) is added with retake: true and source estimate, priced on the show’s current Fish path at the UTF-8 bytes of the text a retake of its current text would send now (1 credit per byte, tags included; Fish bills its HTTP API in USD per million bytes), with no Fish call; they count in total, reserved, fits, shortBy and pricedLines (quotedLines counts dry-run quotes only), retakes {lines, credits, reserved, notReady, note} sums them, and fitsThrough still covers only the lines generate_episode would queue. A retake reserves its billed bytes (×2 for a known foreign professional clone) +16 credits and settles at the actual charge; USD per million bytes is Fish’s API price unit, while these numbers are studio credits. needsOwnerConfirmation marks a line whose retake needs the owner (an earlier take awaits review). Retake them with request_line_retake. ' +
        MARKUP_NOTE +
        MUSIC_REUSE_NOTE,
      annotations: {...readOnly, ...idempotent},
      input: z
        .object({
          episodeId: uuid(),
          lines: lineRange.optional().describe('Quote only these lines (1-based, inclusive).'),
          reuseTakes: z.boolean().optional().describe('Default true, as generate_episode: reusable lines cost 0.'),
          refresh: z.boolean().optional().describe('Ask Fish again instead of using cached quotes.'),
          includeGenerated: z
            .boolean()
            .optional()
            .describe(
              'Default false. true also prices already-generated lines as a retake of each would cost now (byte estimates, retake: true; no Fish call).',
            ),
        })
        .strict(),
      output: out({
        episodeId: id(),
        revision: z.number().int(),
        status: z.string(),
        quoted: z
          .boolean()
          .describe(
            'Every priced Fish line has a Fish dry-run quote; false when any is an estimate (API lines, retakes, fallbacks).',
          ),
        quoteError: z.string().optional(),
        total: z.number().describe('Expected credits for the quoted lines.'),
        reserved: z
          .number()
          .describe(
            'What generate_episode would reserve for them now; with includeGenerated, plus what queuing those retakes would reserve.',
          ),
        lines: z.array(
          out({
            id: z.string(),
            speaker: z.string(),
            bytes: z.number().int(),
            credits: z.number(),
            source: z.enum(['dry_run', 'cached', 'estimate', 'reused', 'not_fish']),
            reserved: z.number(),
            reusedFrom: z.string().optional(),
            error: z.string().optional(),
            retake: z
              .literal(true)
              .optional()
              .describe('includeGenerated: an already-generated line, priced as a retake (estimate, no Fish call).'),
            needsOwnerConfirmation: z
              .literal(true)
              .optional()
              .describe(
                'A retake of this line needs the owner (confirmUncertain): an earlier take of it awaits review.',
              ),
          }),
        ),
        quotedLines: z.number().int().describe('Lines priced by a Fish dry-run quote (fresh or cached).'),
        pricedLines: z
          .number()
          .int()
          .describe(
            'Fish lines priced in total: dry-run quotes plus labelled estimates (API lines, retakes, fallbacks); not reused lines or other providers.',
          ),
        alreadyGenerated: z
          .number()
          .int()
          .describe('Lines already queued or generated (priced only with includeGenerated).'),
        includeGenerated: z.boolean(),
        retakes: out({
          lines: z.number().int().describe('Fish lines priced as retakes.'),
          credits: z.number().describe('Their expected credits (estimates).'),
          reserved: z.number().describe('What queuing those retakes would reserve.'),
          notReady: z
            .number()
            .int()
            .describe('Generated Fish lines in flight or held (not retakeable yet, so not priced).'),
          note: z.string(),
        })
          .optional()
          .describe('includeGenerated only: the retake estimates in this quote.'),
        reuse: out({lines: z.number().int(), savedCredits: z.number()}),
        creditLimit: creditLimit(),
        showCreditLimit: z.number().int().nullable(),
        available: remainingCredits(),
        fits: z.boolean(),
        shortBy: z.number(),
        fitsThrough: z.string().nullable(),
        estimateBasis: out({creditsPerByte: z.number(), source: z.string(), settledJobs: z.number().int()}),
        markupFindings,
        markupSummary,
        acceptMarkup: storedAcceptMarkup,
        musicReuse,
        archived: z
          .boolean()
          .describe('DEV-43: the episode is archived. Quoting still works; generating needs unarchive first.'),
        archivedNote: z.string().nullable(),
      }),
      handler: async v => {
        const archive = production.archives.state(v.episodeId);
        const quote = await quoteEpisode(production, v.episodeId, {
          lines: v.lines,
          reuseTakes: v.reuseTakes,
          refresh: v.refresh,
          includeGenerated: v.includeGenerated,
        });
        return {
          ...withMarkup(quote, lintEpisode(markup, production.episode(v.episodeId))),
          musicReuse: production.musicReuse(v.episodeId),
          archived: !!archive,
          archivedNote: archive
            ? 'This episode is archived: this quote is for reference. Generating or retaking needs it unarchived first.'
            : null,
        };
      },
    }),
    defineTool({
      name: 'lint_script_markup',
      access: 'read',
      scope: v =>
        v.episodeId !== undefined
          ? [{episode: v.episodeId}, ...(v.showId === undefined ? [] : [{show: v.showId}])]
          : v.showId !== undefined
            ? {show: v.showId}
            : [],
      description:
        'Lint a draft "Speaker: line" script’s speech markup against a show before prepare_episode (R6 markup lint; reads only, spends nothing). Context: the show’s current pronunciation memory (terms, alternatives, chosen picks) and its renderWrapper; each line is checked as written and as sent (wrapper and picks applied). Blocking rules (generate_episode and request_line_retake refuse with markup_lint for agents): lift_midline (</T>X<T> for the same paired tag, X 1–4 words without a sentence end: a span seam Fish hears as a pause), lift_leading (the line opens with 1–4 words directly followed by <T>), slow_partial (<slow> around 1–4 words while the line speaks others: <slow> wraps only a whole line or section, never a name), hand_respelling (a token spelled as any rendering of a show name, chosen or not, such as OO-gin for Ugin: scripts keep canonical spellings and the pick is applied when sent) and name_unpicked (a show term with no chosen pick, or a name-like capitalized word with no show entry: add it with save_pronunciation_evidence, then choose a pick with select_show_pronunciation; agents may do both). Warn only: dashed_unknown (an unknown hyphenated token with 2+ capitals in a row). Lifts list aggravators: possessive, punctuation (within 1 character of a seam), list (2+ lifts joined by a comma, and, or). Returns findings (lineId, rule, level block|warn, start/end offsets into the line text, text, term, source authored|sent, fixable, message, fix), summary (lines, tagged, withLifts, liftTokens, leading, handRespellings, unpicked, blocking, warnings) and lines [{id, speaker, text, suggestedText}]: suggestedText (null when none) applies the mechanical fixes (rejoin a lift, move a leading open tag to the start, remove a partial <slow>, write the term for a respelling) and is never applied for you. Words joined by a dash (em, en or hyphen: Creeds—so) are judged one by one for names; hand respellings and dashed_unknown keep hyphenated tokens whole. With episodeId, the episode’s show is used and its stored acceptMarkup (acceptMarkup in the reply) is applied: accepted findings are marked accepted: true, and summary.blocking counts only the rest.' +
        MUSIC_REUSE_NOTE +
        ' Here musicReuse checks the script sent: with episodeId, against the episodes before that one (its own versions excluded); otherwise against the show’s latest episodes, excluding versions of title when you pass it. musicReuse is never a finding and is not counted in summary.',
      annotations: readOnly,
      input: z
        .object({
          showId: uuid().optional().describe('The show to lint against; optional with episodeId (must match it).'),
          episodeId: uuid().optional().describe('Lint against this episode’s show and apply its stored acceptMarkup.'),
          script: z.string().min(1).max(1000000),
          title: z
            .string()
            .max(160)
            .optional()
            .describe(
              'The episode title this script is for: earlier versions of it (same title, any trailing version marker) are not counted as previous episodes by musicReuse.',
            ),
        })
        .strict(),
      output: out({
        findings: markupFindings,
        summary: markupSummary,
        acceptMarkup: storedAcceptMarkup,
        lines: z.array(
          out({id: z.string(), speaker: z.string(), text: z.string(), suggestedText: z.string().nullable()}),
        ),
        issues: z.array(z.string()).describe('Script parse issues (as prepare_episode reports them).'),
        musicReuse,
      }),
      handler: v => {
        if (v.episodeId === undefined && v.showId === undefined) throw new Invalid('Pass showId or episodeId.');
        const episode = v.episodeId === undefined ? undefined : production.episode(v.episodeId);
        if (episode && v.showId !== undefined && v.showId !== episode.show.id)
          throw new Invalid('showId does not match the episode’s show. Omit it to use the episode’s.', {
            code: 'show_mismatch',
          });
        const show = production.show(episode?.show.id ?? v.showId!),
          plan = parseScript(v.script),
          lines = plan.lines.map(l => ({
            ...l,
            provider: show.cast.find(c => c.name === l.speaker)?.provider ?? 'fish',
          })),
          lint = lintLines(
            lines,
            markup.entries(show.id),
            show.renderWrapper,
            episode ? markup.overrides(episode.id) : null,
            markup.covered(show.id),
          );
        return {
          findings: lint.findings,
          summary: lint.summary,
          acceptMarkup: lint.acceptMarkup,
          lines: plan.lines.map(l => ({...l, suggestedText: lint.suggestedText.get(l.id) ?? null})),
          issues: plan.issues,
          musicReuse: production.musicUsage.reuse({
            showId: show.id,
            script: v.script,
            ...(episode ? {episodeId: episode.id} : {}),
            ...(v.title === undefined ? {} : {title: v.title}),
          }),
        };
      },
    }),
    defineTool({
      name: 'set_episode_markup_overrides',
      access: 'generate',
      archived: 'refused',
      scope: v => ({episode: v.episodeId}),
      description:
        'Store an episode’s markup-lint acceptMarkup {lines, terms} (R6), replacing the stored set; repeating the call changes nothing. Works on drafts and generated episodes. generate_episode and request_line_retake then let the blocking findings it accepts (on those line ids, or whose term or text matches a term, case-insensitive) through for agents, together with any per-call acceptMarkup; lint_script_markup (with episodeId), prepare_episode, get_episode and quote_episode report them with accepted: true. An empty set clears it. Spends nothing. Returns the stored acceptMarkup and the episode’s markup lint with it applied.',
      annotations: idempotent,
      input: z.object({episodeId: uuid(), acceptMarkup: acceptMarkupInput}).strict(),
      output: out({
        episodeId: id(),
        acceptMarkup: storedAcceptMarkup,
        markupFindings,
        markupSummary,
      }),
      handler: v => {
        const acceptMarkup = production.setMarkupOverrides(v.episodeId, mergeAccept(v.acceptMarkup)),
          lint = lintEpisode(markup, production.episode(v.episodeId));
        return {episodeId: v.episodeId, acceptMarkup, markupFindings: lint.findings, markupSummary: lint.summary};
      },
    }),
    defineTool({
      name: 'generate_episode',
      access: 'generate',
      archived: 'refused',
      scope: v => ({episode: v.episodeId}),
      description: `Generate a prepared draft with each pinned speaker’s provider. Fish lines are sent with the pinned member’s model (over the Fish connection, s2.1-pro unless the cast sets drama-3; over Fish’s HTTP API, drama-3 unless the cast sets another API model). The show’s effective fishProvider (save_show; get_episode fishProvider) decides the path: an API show needs the owner’s Fish API key (fish_api_key_missing otherwise, nothing reserved) and takes no dry-run quote, so its lines stay reserved at their byte estimate and settle at the bytes sent. Fish enforces any global and show limits. In get_episode, null creditLimit or showCreditLimit means that limit is unset. Null remaining means neither applies. Usage is still tracked in get_fish_credits and maxCredits still applies. OpenAI/xAI use separately authorized dollar limits. Atomically reserves every line at its estimate (UTF-8 text bytes ×1, ×2 for a known foreign professional clone, +16 credits). Before submitting each MCP line the service takes Fish’s free dry-run quote and reserves exactly that; a quote that no longer fits a limit holds the line unsubmitted until the owner raises it and you resume_episode. Finished lines settle at their actual charge and release the rest; failed calls are refunded. Repeating the call reuses the existing jobs. Ambiguous submissions stay reserved and require review; they are never resubmitted automatically. The show’s current pronunciation picks (read when this call is made, not the copy taken at prepare) are applied to the text each provider receives (appliedPronunciations); the script is unchanged, and the estimate and quotes price the text actually sent. Fish lines also send the show’s fishDictionary and fishLatency when set (save_show; lines[].fishDictionary records the dictionary each job sent, unverified), and a name the dictionary covers is sent as written. Take reuse (on by default): a Fish line whose arguments are identical to an earlier succeeded take of the same show (the text as sent after the wrapper and respellings, voice, model, speed, language, instructions and every other field sent, billed fields included) reuses that take's audio instead of calling Fish. It is charged 0 credits, needs no reservation and records reusedFrom (the original job). Failed, uncertain, in-flight and span-retake jobs are never reused; an adopted take is preferred, then the newest. So re-preparing an episode (for example with a different duck default) bills only the lines whose sent text changed. Pass reuseTakes: false to generate every line fresh. Credits (round 4): a fresh quote from quote_episode is reserved instead of the offline estimate. If the lines to generate need more than remains, nothing is queued and the call fails with insufficient_credits {needed, available, shortBy}. To generate part of the episode, pass lines {from, to} (1-based, inclusive; must fit) and/or maxCredits (queues lines in order while their reservations fit maxCredits and what remains, stopping at the first that does not); the episode is then partial until you call generate_episode again for the rest (already queued lines are never queued twice). Markup lint (R6): for agents, the lines about to be queued are linted against the show's current pronunciation memory first; a blocking finding (a lift out of a tag span, <slow> around a name mid-line, a hand respelling of a show name, a name with no chosen pick) refuses with code markup_lint, listing each finding with its fix (details.findings), before anything is reserved or queued. Fix the script (suggestedText) and update the draft, or pass acceptMarkup {lines, terms} for a deliberate exception; the episode's stored set (prepare_episode acceptMarkup, set_episode_markup_overrides) applies too, unioned with the call's. Owner generation is not gated. Next: poll get_episode until ready_for_review (or partial).`,
      annotations: idempotent,
      input: z
        .object({
          episodeId: uuid(),
          revision: z.number().int().min(1),
          reuseTakes: z
            .boolean()
            .optional()
            .describe(
              'Default true: reuse the audio of an identical succeeded Fish take of this show for 0 credits. false generates every line with Fish.',
            ),
          lines: lineRange.optional().describe('Generate only these lines (1-based, inclusive).'),
          maxCredits: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe('Queue lines in order while their reservations fit this many credits (and what remains).'),
          acceptMarkup: acceptMarkupInput.optional(),
        })
        .strict(),
      handler: async (v, c) => {
        const episode = await production.generate(v.episodeId, v.revision, {
          reuseTakes: v.reuseTakes,
          lines: v.lines,
          maxCredits: v.maxCredits,
          gate: gated(c)
            ? (ep, lines) =>
                assertMarkup(
                  lintEpisode(markup, ep, undefined, v.acceptMarkup),
                  lines.map(l => l.id),
                )
            : undefined,
        });
        kick();
        return episode;
      },
    }),
    defineTool({
      name: 'delete_episode',
      access: 'generate',
      archived: 'allowed',
      scope: v => ({episode: v.episodeId}),
      description:
        'Delete an episode your own connection created (for example a test episode); the owner deletes others in the app. Refused while any line or provider task is running or uncertain: cancel queued provider tasks (cancel_provider_task) or wait, then try again. Lines reserved but never submitted are cancelled and their Fish reservations released. A soft delete: the episode leaves list_episodes and accepts no further work, while its receipts, takes and activity log are kept for audit (get_agent_activity still reads it). Repeating the call returns the same result.',
      annotations: {...idempotent, destructiveHint: true},
      input: z
        .object({
          episodeId: uuid(),
          expectedRevision: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe('The episode revision you read (get_episode); a different one refuses the delete.'),
        })
        .strict(),
      output: out({
        episodeId: id(),
        deleted: z.boolean(),
        deletedAt: timestamp(),
        released: z.array(z.string()).describe('Never-submitted jobs whose reservations were released.'),
        replayed: z.boolean(),
      }),
      handler: (v, c) =>
        production.deleteEpisode(v.episodeId, {
          expectedRevision: v.expectedRevision,
          actor: c.owner || !c.principal ? {owner: true} : {owner: false, principal: c.principal},
        }),
    }),
    defineTool({
      name: 'archive_episode',
      access: 'propose',
      archived: 'allowed',
      scope: v => ({episode: v.episodeId}),
      description:
        'Archive an episode: it moves from the apps’ main episode list to the show’s Archived list. Nothing is deleted: audio, takes, versions, renders, receipts and activity stay, and the episode stays readable (get_episode, audio, renders, quote_episode). While archived, agents cannot change it or start work on it, and nobody can generate, retake or queue provider work on it. Refused while lines are generating or queued (wait), or held for credits (the owner resumes or deletes first). The owner sees who archived it. Idempotent; unarchive_episode reverses it.',
      annotations: {...idempotent, destructiveHint: false},
      input: z.object({episodeId: uuid()}).strict(),
      output: archiveResult,
      handler: (v, c) =>
        production.archives.archive(
          v.episodeId,
          c.owner || !c.principal ? {owner: true} : {owner: false, principal: c.principal},
        ),
    }),
    defineTool({
      name: 'unarchive_episode',
      access: 'propose',
      archived: 'allowed',
      scope: v => ({episode: v.episodeId}),
      description:
        'Unarchive an episode: it returns to the apps’ main episode list and accepts work again. An agent may unarchive only an episode an agent archived; one the owner archived is refused (owner_archived): ask the owner. Idempotent.',
      annotations: {...idempotent, destructiveHint: false},
      input: z.object({episodeId: uuid()}).strict(),
      output: archiveResult,
      handler: (v, c) =>
        production.archives.unarchive(
          v.episodeId,
          c.owner || !c.principal ? {owner: true} : {owner: false, principal: c.principal},
        ),
    }),
    defineTool({
      name: 'add_review_note',
      access: 'propose',
      archived: 'allowed',
      scope: v => [
        ...(v.episodeId === undefined ? [] : [{episode: v.episodeId}]),
        ...(v.versionId === undefined ? [] : [{version: v.versionId}]),
      ],
      description:
        'Add a fix, keep or note comment. Supply episodeId (published head or completed generation) or versionId (that exact mix). For playable feedback pass lineId or both lineFrom and lineTo. Omit times to capture whole lines, including underlying music, like an owner tap. Returns lines, clipIds and heardText. A point also selects whole lines. An explicit range must overlap every selected line. With no line, supply at. Changes no audio. By default it is a labelled comment in Review. For a suggestion BEFORE making any change use kind fix and requestReview: true. This queues it To check (addressed). Wait for list_review_notes to show reopened (Needs work) before changing audio. Fixed means no change needed. Pass requestKey to make a retry safe.',
      annotations: idempotent,
      input: z
        .object({
          episodeId: uuid().optional(),
          versionId: sha256()
            .optional()
            .describe('A cloud version id (list_sync_versions); the note goes to its episode.'),
          at: z.number().min(0).max(7200).optional().describe('Start in seconds. Required without a line.'),
          end: z
            .number()
            .min(0)
            .max(7200)
            .optional()
            .describe('End in seconds with at. Without lines, defaults to at.'),
          kind: z.enum(['fix', 'keep', 'note']),
          requestReview: z.boolean().optional().describe('Queue a fix suggestion for an owner verdict. Default false.'),
          comment: z.string().min(1).max(4000),
          lineId: z.string().min(1).max(40).optional().describe('One script line ID, e.g. "6". Omit for a range.'),
          lineFrom: lineRange.shape.from.optional(),
          lineTo: lineRange.shape.to.optional(),
          requestKey: z.string().min(1).max(160).optional(),
        })
        .strict(),
      output: out({
        id: id(),
        entityId: id().optional(),
        episodeId: id(),
        versionId: z.string().nullable(),
        at: z.number(),
        end: z.number(),
        kind: z.string(),
        comment: z.string(),
        lineId: z.string(),
        lines: z.array(z.number()),
        lineAnchored: z.boolean().optional(),
        clipIds: z.array(z.string()),
        heardText: z.string(),
        from: out({connectionId: z.string(), label: z.string()}),
        created: timestamp(),
        replayed: z.boolean(),
      }),
      handler: (v, c) =>
        d.reviewNotes.add(v, c.owner || !c.principal ? {owner: true} : {owner: false, principal: c.principal}),
    }),
    defineTool({
      name: 'promote_review_notes',
      access: 'propose',
      archived: 'allowed',
      scope: v => ({episode: v.episodeId}),
      description:
        'Explicitly move selected undismissed agent fix or note comments into To check as fix suggestions. Requires read and propose. Pass 1–50 comment UUIDs or unique 8-hex prefixes. Preview by default. With dryRun: false promotes the entire selection atomically, preserving IDs and authors. Repeating never resets verdicts. Changes no audio.',
      annotations: idempotent,
      input: z
        .object({
          episodeId: z.string().uuid(),
          noteIds: z
            .array(z.string().regex(/^(?:[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i))
            .min(1)
            .max(50),
          dryRun: z.boolean().default(true),
        })
        .strict(),
      output: out({
        episodeId: id(),
        dryRun: z.boolean(),
        notes: z.array(
          out({
            entityId: id(),
            authorLabel: z.string(),
            at: z.number(),
            comment: z.string(),
            status: z.enum(['wouldPromote', 'promoted', 'alreadyQueued']),
          }),
        ),
      }),
      handler: (v, c) => {
        if (!c.owner && !c.principal?.scopes.includes('read'))
          throw new Forbidden('Previewing or promoting comments also requires read scope.');
        return d.reviewNotes.promote(v, reviewActor(c));
      },
    }),
    ...reviewQueueTools(d),
    defineTool({
      name: 'search_fish_voices',
      access: 'read',
      scope: 'global',
      description:
        'Search the Fish voice library (free; generates no audio). args must match the live search_voices input schema from get_provider_capabilities with provider "fish". Returns Fish’s own result, including voice ids for a show cast’s voiceId.',
      annotations: readOnly,
      input: z.object({args: anyObject()}).strict(),
      handler: v => trial.searchVoices(v.args),
    }),
    defineTool({
      name: 'fish_voice_schema',
      access: 'owner',
      description:
        'Owner-only legacy tool: the live Fish search_voices schema. Agents read it from get_provider_capabilities.',
      annotations: readOnly,
      input: empty(),
      handler: () => trial.schema('search_voices'),
    }),
    defineTool({
      name: 'trial_status',
      access: 'owner',
      description:
        'Owner-only legacy tool: direct Fish speech jobs and the owner’s Fish credit limit (budget is null for no limit).',
      annotations: readOnly,
      input: empty(),
      handler: () => trial.status(),
    }),
    defineTool({
      name: 'fish_generation_schema',
      access: 'owner',
      description:
        'Owner-only legacy tool: the live Fish text_to_speech schema. Agents read it from get_provider_capabilities.',
      annotations: readOnly,
      input: empty(),
      handler: () => trial.schema('text_to_speech'),
    }),
    defineTool({
      name: 'generate_trial',
      access: 'owner',
      description:
        'Owner-only legacy tool: queue Fish speech with validated live arguments and a stable request key. Repeating a key returns the same job. Agents produce speech through prepare_episode and generate_episode.',
      input: z.object({requestKey: z.string().min(1).max(128), args: anyObject()}).strict(),
      handler: v => trial.queue(v.args, v.requestKey),
    }),
  ];
}

/** Review queue (docs/podbot-feedback-2026-11-19/review-queue/PLAN.md): the owner's notes as the agent's to-do list. */
const reviewStates = z.enum(['open', 'addressed', 'fixed', 'reopened']);
const reviewLink = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('take'), takeId: uuid().describe('A take id (list_line_takes) or a line jobId.')}).strict(),
  z
    .object({
      kind: z.literal('edit'),
      versionId: sha256().describe(
        'The version your change landed: liveVersion from propose_sync_edits, adopt_line_take or restore_episode_version, or version from revert_sync_change.',
      ),
    })
    .strict(),
]);
const reviewLinkOut = out({
  kind: z.string(),
  takeId: z.string().optional(),
  versionId: z.string().optional(),
  line: z.number().nullable(),
  by: z.string(),
  created: timestamp(),
});
const reviewOutcome = out({
  entityId: z.string(),
  state: z.string(),
  rev: z.number().int(),
  seq: z.number().int().describe('The note’s last change, as list_review_notes gives it.'),
  changed: z.boolean().describe('False when the note already was in this state with this content.'),
});
const reviewActor = (c: ToolContext): NoteReviewActor =>
  c.owner || !c.principal ? {kind: 'owner'} : {kind: 'agent', id: c.principal.id, label: c.principal.label};
function reviewQueueTools(d: ServiceToolDeps) {
  return [
    defineTool({
      name: 'list_review_notes',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'List all review notes in script order, including queued agent suggestions. Each has author (owner or agent) and authorLabel independent of the latest verdict. By default this includes both kinds (fix and keep/praise), every state and withdrawn notes (deleted true). Unqueued comments from add_review_note remain separate. Older notes without a shared ID are marked readOnly. Their listing IDs cannot be used for changes. Each note has entityId, kind, state, deleted, comment, empty (a bare tap), at/end seconds, speaker, heardText, lines, lineLabel, lineId (script line id, e.g. "6" for L6) and clipIds. States are open (no change yet), addressed (To check, including suggestions before changes), fixed (verified or no change needed) and reopened (Needs work, see ownerReply). rev counts addresses. Pass seq back in expectedSeqs to detect intervening changes. links lists takes and edits. history contains the last 20 changes. counts totals live notes by state before line and state filters. emptyClusters groups live, unfixed bare Fix taps within 3 seconds on one line. Use author, line or lineId and states to narrow the list. Each selected line in a range matches the line filter. To find fixes pass includePraise: false, includeDeleted: false and states: ["open","reopened"]. Only send live fix notes without readOnly to address_review_note.',
      annotations: readOnly,
      input: z
        .object({
          episodeId: uuid(),
          author: z.enum(['owner', 'agent']).optional().describe('Limit notes and counts to one author type.'),
          line: z.number().int().min(1).optional().describe('Only notes on this script line (L6 → 6).'),
          lineId: z.string().regex(/^\d+$/).optional().describe('The same as line, as a line id string ("6").'),
          states: z
            .array(reviewStates)
            .min(1)
            .max(4)
            .optional()
            .describe('Only these review states. Defaults to all states for both kinds.'),
          includeDeleted: z
            .boolean()
            .default(true)
            .describe('Default true: withdrawn notes are listed with deleted true. false leaves them out.'),
          includePraise: z
            .boolean()
            .default(true)
            .describe('Default true: keep (praise) notes are listed. false lists fix notes only, as a to-do.'),
        })
        .strict(),
      output: out({
        episodeId: id(),
        emptyClusters: z.array(
          out({line: z.number(), at: z.number(), end: z.number(), count: z.number(), entityIds: z.array(z.string())}),
        ),
        reviewSeq: z.number().int().describe('Grows with every review change on this episode.'),
        counts: out({open: z.number(), addressed: z.number(), fixed: z.number(), reopened: z.number()}),
        notes: z.array(
          out({
            entityId: z.string(),
            author: z.enum(['owner', 'agent']),
            authorLabel: z.string(),
            readOnly: z.boolean().optional(),
            kind: z.enum(['fix', 'keep']),
            comment: z.string(),
            empty: z.boolean(),
            at: z.number(),
            end: z.number(),
            lines: z.array(z.number()),
            lineLabel: z.string(),
            lineId: z.string(),
            lineAnchored: z.boolean().optional(),
            clipIds: z.array(z.string()),
            speaker: z.string(),
            heardText: z.string(),
            deleted: z.boolean(),
            state: reviewStates,
            rev: z.number().int(),
            seq: z.number().int(),
            summary: z.string(),
            ownerReply: z.string(),
            updated: timestamp().nullable(),
            links: z.array(reviewLinkOut),
            history: z.array(out({})),
          }),
        ),
      }),
      handler: v =>
        d.noteReviews.list(v.episodeId, {
          line: v.line,
          lineId: v.lineId,
          states: v.states,
          author: v.author,
          includeDeleted: v.includeDeleted,
          includePraise: v.includePraise,
        }),
    }),
    defineTool({
      name: 'link_review_note',
      access: 'propose',
      archived: 'allowed',
      scope: v => ({episode: v.episodeId}),
      description:
        'Link takes or edits you made to a review note (entityId from list_review_notes) without changing its state: work in progress, e.g. a retake still generating. A withdrawn note is refused (note_deleted). A take is checked to belong to the episode; an edit is a cloud version of it. Linking the same change again does nothing (linksAdded 0). When the change is ready for the owner to hear, call address_review_note. Changes no audio and spends nothing. Persist requestKey before calling and reuse it after a lost reply (the first reply is returned).',
      annotations: idempotent,
      input: z
        .object({
          episodeId: uuid(),
          entityId: z.string().min(1).max(160),
          links: z.array(reviewLink).min(1).max(20),
          requestKey: z.string().min(1).max(160),
        })
        .strict(),
      output: out({episodeId: id(), note: reviewOutcome, linksAdded: z.number().int(), replayed: z.boolean()}),
      handler: (v, c) => d.noteReviews.link(v, reviewActor(c)),
    }),
    defineTool({
      name: 'address_review_note',
      access: 'propose',
      archived: 'allowed',
      scope: v => ({episode: v.episodeId}),
      description:
        'Mark review notes addressed after making the requested changes, so each shows up in the owner’s review queue (To check) to listen and mark Fixed or Needs review again. Pass entityIds (from list_review_notes; one change may address several notes), a short summary the owner reads beside the note (what you did, e.g. “Retook L6 slower and adopted it”), and links to the takes (takeId) and edits (versionId: the liveVersion your change returned) that address it. For an initial suggestion, first wait for Needs work (reopened), otherwise suggestion_needs_verdict. For other notes, addressing a fixed or reopened note puts it back in the queue. All or nothing: if any note is unknown, withdrawn, praise (kind keep), or changed since its expectedSeqs, nothing changes (codes note_not_found, note_deleted, praise_note, note_review_changed with the current seq, state and ownerReply). Repeating the same summary with no new links answers changed false. Each note’s change is logged in get_agent_activity (review_note_addressed). Changes no audio and spends nothing. Persist requestKey before calling and reuse it after a lost reply (the first reply is returned; reusing it for different content is refused with request_key_reused).',
      annotations: idempotent,
      input: z
        .object({
          episodeId: uuid(),
          entityIds: z.array(z.string().min(1).max(160)).min(1).max(50),
          summary: z.string().min(1).max(1000),
          links: z.array(reviewLink).max(20).default([]),
          requestKey: z.string().min(1).max(160),
          expectedSeqs: z
            .record(z.string(), z.number().int().min(0))
            .optional()
            .describe(
              'Per entityId, the seq list_review_notes gave (0 for a note never reviewed); refused if the note changed since, including the owner’s verdict.',
            ),
        })
        .strict(),
      output: out({episodeId: id(), notes: z.array(reviewOutcome), replayed: z.boolean()}),
      handler: (v, c) => d.noteReviews.address(v, reviewActor(c)),
    }),
    defineTool({
      name: 'set_review_note_verdict',
      access: 'owner',
      description:
        'Owner-only. The owner’s verdict on a note: fixed (verified; from any state), reopened (needs review again; from addressed or fixed, with an optional comment for the agent), or addressed (Undo of a verdict: back to the queue). A withdrawn note is refused (note_deleted). expectedRev is the rev the owner listened to; a note the agent addressed again since is refused (note_review_changed). Persist requestKey before calling; a retry returns the first reply.',
      annotations: idempotent,
      input: z
        .object({
          episodeId: uuid(),
          entityId: z.string().min(1).max(160),
          verdict: z.enum(['fixed', 'reopened', 'addressed']),
          expectedRev: z.number().int().min(0).optional(),
          comment: z.string().max(1000).default(''),
          requestKey: z.string().min(1).max(160),
        })
        .strict(),
      output: out({episodeId: id(), note: reviewOutcome, replayed: z.boolean()}),
      handler: (v, c) => {
        if (!c.owner) throw new Forbidden('Only the owner can mark a note fixed or reopen it.');
        return d.noteReviews.verdict(v, {kind: 'owner'});
      },
    }),
  ];
}
