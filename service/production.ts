import {heardPlan, deliveryRole, deliveryMix} from '../studio/review-audio';
import {GAIN_LIMIT} from '../studio/mix-controls';
import {
  FISH_LATENCIES,
  coveredKey,
  fishPicks,
  pronunciationPlan,
  type FishDictionary,
  type FishLatency,
  type FishSend,
  type PronunciationRule,
} from '../studio/pronunciation-binding';
import type {ProviderJobs} from './providers/jobs';
import {z} from 'zod';
import {DeliveryRejection, retiredKey} from './delivery';
import {compiledValidator} from './schema-cache';
import {stableJSON} from '../studio/stable-json';
import {FISH_PVC_VOICES, type Store} from './store';
import {Takes, sentDictionary} from './takes';
import {type Fish, unpack} from './fish';
import {
  cueLevel,
  episodeProject,
  LOOP_LAYOUT,
  type CueLevel,
  type LoopJoin,
  type MusicCueReport,
  type MusicUpReport,
  type PeakReport,
} from '../studio/episode-project';
import {loopRegion, spansLoudness, type LoopChoice, type TrackEnvelope} from '../studio/music-loops';
import {musicLevelDefaults, speechAverage, type MusicLevelDefaults} from '../studio/music-levels';
import {LoudnessCache} from './loudness';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {
  assertFishModel,
  CUE_DUCK,
  defaultDuck,
  duckDefaults,
  MOVE_ACTIONS,
  type CueDuck,
  fishModelChoices,
  normalizeCastModel,
  fishCreditEstimate,
  planScript,
  renderWrapperInput,
  sentFishText,
  sentTextIssues,
  speechArguments,
  type RenderWrapper,
  type CastMember,
  type MusicReference,
  fishSendIssue,
} from '../studio/script';
import {directionSupport, effectiveFishModel} from '../studio/model-capabilities';
import {fishBilledFields, fishCallEstimate, fishVoiceOf} from './fish-credits';
import {cachedQuote, episodeCredits, insufficientCredits, selectLines, type LineRange} from './credit-plan';
import {Conflict, Forbidden, Invalid, NotFound} from './errors';
import {
  archiveFields,
  assertAgentMayChange,
  assertMayStart,
  EpisodeArchives,
  HELD_CREDITS_SQL,
  HELD_PROVIDER_SQL,
  heldCredits,
  heldProviderMicroUSD,
  type ArchiveFilter,
} from './episode-archive';
import {FISH_API_TTS_SCHEMA, FishApi, fishPath, globalFishPath, type FishPath, type FishSpeech} from './fish-api';
import type {MusicCredit} from '../studio/creative-resources';
import type {MarkupLintEntry} from '../studio/markup-lint';
import {
  adPolicy as effectiveAdPolicy,
  adPolicyInput,
  adSegments,
  adWarnings,
  mergeAdPolicy,
  naturalSeams,
  type AdPolicy,
  type Seam,
  type SeamCue,
} from './ad-segments';
import {speechWords} from './line-compare';
import {isEmptyNote, type NoteAnchor} from '../studio/review';
import {noteLine, noteSummary, type SummaryNote} from './note-summary';
import {MUSIC_REUSE_DEFAULT, MUSIC_REUSE_MAX, MusicUsage, type MusicReuse} from './music-usage';
/** Words per minute assumed for a voice with no generated history (R3 ad-break estimates). */
export const DEFAULT_WPM = 150;
const ESTIMATE_JOB = '00000000-0000-4000-8000-000000000000';
/** Retained music a script's [MUSIC: …] cues may cite (the creative music library). */
export type MusicCatalog = {
  isHidden(id: string): boolean;
  references(includeHidden?: boolean): (MusicReference & {hidden?: boolean})[];
  record(id: string): {
    id: string;
    src: string;
    duration: number;
    peaks: number[];
    credit: MusicCredit;
    audio: any;
    /** Integrated loudness and true peak at unity, measured at import (absent until measured). */
    loudness?: {integrated: number | null; truePeak: number | null} | null;
    /** Round 4: momentary loudness and true peak per 0.1 s (absent until measured). */
    envelope?: TrackEnvelope | null;
  } | null;
  /** Measures a retained item's loudness if it has none yet (lazy backfill). */
  ensureLoudness?(id: string): Promise<unknown>;
};
/** A stored cast with any legacy options.model alias read as model (stored rows predate the field). */
function readCast<T extends {cast: CastMember[]}>(value: T): T {
  return {
    ...value,
    cast: value.cast.map(member => {
      try {
        return normalizeCastModel(member);
      } catch {
        return member;
      }
    }),
  };
}
export const castSchema = z
  .array(
    z
      .object({
        name: z.string().trim().min(1).max(80),
        voiceId: z.string().trim().max(256),
        personality: z.string().max(4000),
        provider: z.enum(['fish', 'openai', 'xai']).optional(),
        language: z
          .string()
          .regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/)
          .optional(),
        speed: z.number().min(0.7).max(1.5).optional(),
        model: z.string().trim().min(1).max(64).optional(),
        options: z
          .record(z.unknown())
          .refine(v => JSON.stringify(v).length <= 8192, 'Custom controls are too large.')
          .optional(),
      })
      .strict()
      .transform((member, ctx) => {
        if ((member.provider ?? 'fish') !== 'fish') {
          if (member.model !== undefined)
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['model'],
              message: 'model applies to Fish cast members only.',
            });
          return member;
        }
        try {
          // The deprecated options.model alias becomes model; a conflict between the two is refused.
          return normalizeCastModel(member);
        } catch (error) {
          ctx.addIssue({code: z.ZodIssueCode.custom, path: ['options', 'model'], message: (error as Error).message});
          return z.NEVER;
        }
      }),
  )
  .min(1)
  .max(50);
/** Fish's ID form for dictionaries and their versions (its OpenAPI `PronunciationDictionaryRef`). */
const FISH_REF = /^[A-Za-z0-9_-]{1,128}$/;
/**
 * DEV-41. `version` is the version's ID as Fish shows it when copied, never its display number ("V1") or
 * "latest": Fish has no implicit latest, and an id or version it can't resolve is skipped silently. `covered`
 * lists the dictionary's keys (the names it pronounces), at most Fish's 5,000 rules of up to 256 characters.
 */
export const fishDictionaryInput = z
  .object({
    id: z.string().regex(FISH_REF, 'Use the dictionary ID Fish shows (letters, digits, _ and -; up to 128).'),
    version: z
      .string()
      .regex(FISH_REF, 'Use the version ID Fish shows when you copy a version (letters, digits, _ and -; up to 128).')
      .refine(v => !/^latest$/i.test(v), 'Pin a version ID: Fish has no implicit latest version.')
      .refine(v => !/^v\d+$/i.test(v), 'Use the version ID Fish shows when copied, not its display number (V1).'),
    covered: z
      .array(z.string().trim().min(1).max(256))
      .max(5000)
      .refine(
        keys => new Set(keys.map(coveredKey)).size === keys.length,
        'Each covered key appears once (keys match ignoring case).',
      ),
    label: z.string().trim().min(1).max(160).optional(),
  })
  .strict();
export const showInput = z
  .object({
    id: z.string().uuid().optional(),
    expectedRevision: z.number().int().nonnegative().default(0),
    name: z.string().trim().min(1).max(160),
    cast: castSchema,
    /** Render-time wrapper for Fish lines; omitted keeps the saved one, null removes it. */
    renderWrapper: renderWrapperInput.nullable().optional(),
    /** Check each Fish line with the local speech recognizer after it succeeds; omitted keeps the saved value. */
    checkLines: z.boolean().optional(),
    /** The show's default duck for cued music beds. Omitted keeps the saved one; null clears it. */
    duck: duckDefaults.nullable().optional(),
    /** The show's default music level ({belowSpeechLU}). Omitted keeps the saved one; null clears it. */
    musicLevel: musicLevelDefaults.nullable().optional(),
    /** Ad-break spacing policy (R3); any subset, omitted keeps the saved one, null restores the defaults. */
    adPolicy: adPolicyInput.nullable().optional(),
    /** Whether agent connections may choose show pronunciations (R3; default true). Omitted keeps it. */
    agentsMaySelectPronunciations: z.boolean().optional(),
    /** R6: how many previous episodes the recently used music guard checks (default 1; 0 = off); null resets. */
    musicReuseWindow: z.number().int().min(0).max(MUSIC_REUSE_MAX).nullable().optional(),
    /** DEV-41: the show's Fish pronunciation dictionary, pinned to one version. Omitted keeps it; null removes it. */
    fishDictionary: fishDictionaryInput.nullable().optional(),
    /** DEV-41: Fish `latency` sent with every Fish line. Omitted keeps it; null removes it (not sent). */
    fishLatency: z.enum(FISH_LATENCIES).nullable().optional(),
    /**
     * DEV-42: this show's Fish path, `mcp` (the subscription connection) or `api` (Fish's HTTP API), over the
     * owner's global setting. Omitted keeps it; null removes the override (the global setting applies).
     */
    fishProvider: fishPath.nullable().optional(),
  })
  .strict();
export const episodeInput = z
  .object({
    requestKey: z.string().min(1).max(128),
    showId: z.string().uuid(),
    title: z.string().trim().min(1).max(160),
    script: z.string().min(1).max(1000000),
    pause: z.number().min(0).max(10).default(0.35),
    /** Gap at an [AD BREAK] seam; defaults to the pause. */
    adBreakGap: z.number().min(0).max(30).optional(),
    /** Structured cues, equivalent to inline cue lines; checked by planCues, which reports problems as issues. */
    cues: z.array(z.record(z.unknown())).max(2000).optional(),
    /** This episode's default duck for cued music beds (else the show's, else the 25% floor). */
    duck: duckDefaults.optional(),
    /** This episode's default music level (else the show's): `level auto` distance; also makes plain beds auto. */
    musicLevel: musicLevelDefaults.optional(),
  })
  .strict();
/**
 * Round 4: prepare_episode {episodeId, expectedRevision, ...} updates a draft in place. Omitted fields
 * keep their value; null clears an optional one. requestKey and showId, when sent, must match the draft.
 */
export const draftUpdateInput = z
  .object({
    episodeId: z.string().uuid(),
    expectedRevision: z.number().int().min(1),
    requestKey: z.string().min(1).max(128).optional(),
    showId: z.string().uuid().optional(),
    title: z.string().trim().min(1).max(160).optional(),
    script: z.string().min(1).max(1000000).optional(),
    pause: z.number().min(0).max(10).optional(),
    adBreakGap: z.number().min(0).max(30).nullable().optional(),
    cues: z.array(z.record(z.unknown())).max(2000).nullable().optional(),
    duck: duckDefaults.nullable().optional(),
    musicLevel: musicLevelDefaults.nullable().optional(),
  })
  .strict();
export type Show = {
  id: string;
  revision: number;
  name: string;
  cast: CastMember[];
  /** Applied to the text sent to Fish at generation; the script stays clean (W12). */
  renderWrapper?: RenderWrapper;
  /** Opt-in automatic line checks after each Fish line succeeds (W12). */
  checkLines?: boolean;
  /** The show's default duck for cued music beds (W10). */
  duck?: CueDuck;
  /** The show's default music level (round 3): beds sit belowSpeechLU under the speech average. */
  musicLevel?: MusicLevelDefaults;
  /** Ad-break spacing policy (R3); absent means AD_POLICY_DEFAULTS. */
  adPolicy?: AdPolicy;
  /** Agent connections may choose pronunciations (R3); absent means true. */
  agentsMaySelectPronunciations?: boolean;
  /** R6: the recently used music guard's window (previous episodes checked); absent means 1, 0 turns it off. */
  musicReuseWindow?: number;
  /** DEV-41: sent with every Fish quote, line and retake as `pronunciation_dictionary: [{id, version}]`. */
  fishDictionary?: FishDictionary;
  /** DEV-41: sent with every Fish quote, line and retake as `latency`; absent means not sent. */
  fishLatency?: FishLatency;
  /** DEV-42: the show's Fish path override; absent means the owner's global setting. */
  fishProvider?: FishPath;
};
/**
 * The show as an episode keeps it: without the DEV-41/42 Fish settings, which are read live (`Episode.fishSend`,
 * `fishProviderOf`), so no stale copy of a dictionary pin or path is ever used.
 */
export function episodeShow(show: Show): Show {
  const {fishDictionary: _d, fishLatency: _l, fishProvider: _p, ...rest} = show;
  return rest;
}
export type Episode = {
  id: string;
  requestKey: string;
  show: Show;
  title: string;
  script: string;
  pause: number;
  revision: number;
  created: number;
  pronunciations?: PronunciationRule[];
  /** DEV-41: the show's live dictionary and latency, refreshed with the picks (absent: neither is sent). */
  fishSend?: FishSend;
  adBreakGap?: number;
  cues?: Record<string, unknown>[];
  /** The episode's default duck (resolved against CUE_DUCK), when prepare_episode set one. */
  duck?: CueDuck;
  /** Music references frozen when generation starts (cue ref → library id). */
  musicRefs?: Record<string, string>;
  /** This episode's default music level (else the show's). */
  musicLevel?: MusicLevelDefaults;
  /**
   * Round 6: the loop layout this episode was prepared with. 2 crossfades long loop seams in line gaps;
   * absent (every earlier episode) keeps the old layout, so retake carry-over never meets a re-laid bed.
   */
  loopLayout?: number;
};
const noteSeqKey = (episode: string) => `episode-notes-seq:${episode}`;
const listeningKey = (episode: string) => `episode-listening:${episode}`;
/**
 * R6 follow-up: an episode's stored acceptMarkup {lines, terms} for the markup lint. Kept beside the episode,
 * not in its JSON, so no payload the app reads ever carries it.
 */
const acceptMarkupKey = (episode: string) => `episode-accept-markup:${episode}`;
export type MarkupOverrides = {lines: string[]; terms: string[]};
export const listeningInput = z
  .object({
    clientId: z.string().min(1).max(160),
    at: z.number().nonnegative().max(7200),
    playing: z.boolean(),
    /** The selected clip (clip ids are the episode's own, the same on every device). */
    selected: z.string().max(128),
    mode: z.enum(['listen', 'arrange']),
    rangeStart: z.number().nonnegative().max(7200),
    rangeEnd: z.number().nonnegative().max(7200),
    reviewRange: z.boolean(),
  })
  .strict();
export type ListeningSpot = z.infer<typeof listeningInput> & {updated: number};
export const feedbackInput = z
  .object({
    clientId: z.string().min(1).max(160).default('legacy'),
    deliveryId: z.string().min(1).max(160).optional(),
    notes: z
      .array(
        z
          .object({
            id: z.string().min(1).max(128),
            entityId: z.string().min(1).max(160).optional(),
            at: z.number().nonnegative().max(7200),
            end: z.number().nonnegative().max(7200),
            kind: z.enum(['fix', 'keep']),
            comment: z.string().max(4000),
            version: z.number().int().nonnegative().default(0),
            deleted: z.boolean().default(false),
            anchor: z
              .object({
                heard: heardPlan.optional(),
                revision: z.number().int().nonnegative(),
                listening: z
                  .object({
                    playing: z.boolean(),
                    solo: z.string().max(160),
                    muted: z.array(z.string().max(160)).max(2000),
                    gains: z
                      .array(
                        z
                          .object({
                            clipId: z.string().max(128),
                            gain: z.number().min(0).max(GAIN_LIMIT),
                            role: deliveryRole.optional(),
                            mix: deliveryMix.optional(),
                          })
                          .strict(),
                      )
                      .max(2000),
                  })
                  .strict()
                  .optional(),
                references: z
                  .array(
                    z
                      .object({
                        clipId: z.string().max(128),
                        assetId: z.string().max(256),
                        src: z.string().max(1500),
                        sourceStart: z.number().nonnegative().max(7200),
                        sourceEnd: z.number().nonnegative().max(7200),
                        speaker: z.string().max(160),
                        text: z.string().max(100000),
                        jobId: z.string().max(36),
                      })
                      .strict(),
                  )
                  .max(2000),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(1000),
    revision: z.number().int().nonnegative(),
    timeline: z
      .object({
        duration: z.number().min(0).max(7200),
        muted: z.array(z.string()).max(2000),
        clips: z
          .array(
            z
              .object({
                id: z.string(),
                speaker: z.string(),
                text: z.string(),
                assetId: z.string(),
                start: z.number().min(0).max(7200),
                end: z.number().min(0).max(7200),
                sourceStart: z.number().min(0).max(7200),
                sourceEnd: z.number().min(0).max(7200),
                gain: z.number().min(0).max(GAIN_LIMIT),
                role: deliveryRole.optional(),
                mix: deliveryMix.optional(),
              })
              .strict(),
          )
          .max(2000),
      })
      .strict()
      .optional(),
  })
  .strict();
export type EpisodeSummary = {
  id: string;
  title: string;
  showId: string;
  showName: string;
  status: string;
  lineCount: number;
  completed: number;
  reserved: number;
  created: number;
  /** DEV-43. */
  archived: boolean;
  archivedAt: number | null;
  archivedBy: string | null;
  heldCredits: number | null;
  heldProviderMicroUSD: number | null;
};
export class Production {
  takes: Takes;
  /** DEV-43: archived episodes (organizational; see episode-archive.ts). */
  readonly archives: EpisodeArchives;
  /** The service's public origin (set by createService), for absolute links such as a take's audioUrl. */
  origin = '';
  providers?: ProviderJobs;
  pronunciationSnapshot: (show: string) => PronunciationRule[] = () => [];
  /** DEV-41: the show's live dictionary and latency ({} when neither is set, or the show is gone). */
  fishSendSnapshot(show: string): FishSend {
    const row = this.store.db
      .query(
        "SELECT json_extract(data,'$.fishDictionary') AS d,json_extract(data,'$.fishLatency') AS l FROM shows WHERE id=?",
      )
      .get(show) as {d: string | null; l: string | null} | null;
    return {
      ...(row?.d ? {dictionary: JSON.parse(row.d) as FishDictionary} : {}),
      ...(row?.l ? {latency: row.l as FishLatency} : {}),
    };
  }
  /** DEV-42: Fish's HTTP API client (the service wires the owner's key; none by default). */
  fishApi = new FishApi(() => undefined);
  /** DEV-42: the show's Fish path: its own `fishProvider`, else the owner's global setting (default `mcp`). */
  fishProviderOf(show: string): FishPath {
    const row = this.store.db
      .query("SELECT json_extract(data,'$.fishProvider') AS p FROM shows WHERE id=?")
      .get(show) as {
      p: string | null;
    } | null;
    return row?.p === 'api' || row?.p === 'mcp' ? row.p : globalFishPath(this.store);
  }
  /**
   * DEV-42: the schema a show's Fish lines are built against and the path they go out on. MCP: the live
   * `text_to_speech` schema (`live`), else the last discovered one, exactly as before; undefined when none.
   * API: the static schema of Fish's HTTP API, with no MCP connection needed.
   */
  fishSpeech(show: string): FishSpeech | undefined;
  fishSpeech(show: string, options: {live: true}): Promise<FishSpeech | undefined>;
  fishSpeech(show: string, options: {live?: boolean} = {}): FishSpeech | undefined | Promise<FishSpeech | undefined> {
    if (this.fishProviderOf(show) === 'api') {
      const api = {path: 'api' as const, schema: FISH_API_TTS_SCHEMA};
      return options.live ? Promise.resolve(api) : api;
    }
    const mcp = (tools: {name: string; inputSchema: unknown}[] | undefined) => {
      const schema = tools?.find(t => t.name === 'text_to_speech')?.inputSchema as Record<string, any> | undefined;
      return schema ? {path: 'mcp' as const, schema} : undefined;
    };
    return options.live ? this.fish.tools().then(mcp) : mcp(this.fish.knownTools?.());
  }
  /**
   * DEV-42: new Fish work on the API path needs a key; refused before anything is quoted, reserved or queued,
   * and never sent over MCP instead.
   */
  assertFishPathReady(path: FishPath) {
    if (path === 'api' && !this.fishApi.configured())
      throw new Invalid(
        'This show uses Fish’s HTTP API (fishProvider "api"), but no Fish API key is configured. The owner adds one in Settings (Fish Audio) or sets AUDIO_STUDIO_FISH_API_KEY on the server; or switch the show to fishProvider "mcp". Nothing was quoted, reserved or queued.',
        {code: 'fish_api_key_missing'},
      );
  }
  /** R6 #1: the show's current pronunciation memory (terms, alternatives, chosen pick) for the markup lint. */
  showPronunciations: (show: string) => MarkupLintEntry[] = () => [];
  music?: MusicCatalog;
  /** Measured loudness of generated lines (`job:<id>`) and verified audio (`blob:<sha256>`), round 3. */
  readonly loudness: LoudnessCache;
  /** The Fish account's per-call text limit in UTF-8 bytes, when Fish states one (`get_credit_balance`). */
  perCallTextLimit: () => number | undefined = () => undefined;
  /** R6: music usage derived from the stored scripts (list_music_usage, musicReuse warnings). */
  readonly musicUsage: MusicUsage;
  constructor(
    public store: Store,
    public fish: Fish,
  ) {
    this.loudness = new LoudnessCache(store.db);
    store.db.exec(`CREATE TABLE IF NOT EXISTS shows(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS episodes(id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,data TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS episode_lines(episode TEXT NOT NULL,line TEXT NOT NULL,job TEXT NOT NULL UNIQUE,PRIMARY KEY(episode,line));
   CREATE TABLE IF NOT EXISTS episode_feedback(episode TEXT NOT NULL,note TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(episode,note));
   CREATE TABLE IF NOT EXISTS episode_reviews(episode TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(episode,revision));`);
    store.db.exec(`CREATE TABLE IF NOT EXISTS episode_feedback_v2(episode TEXT NOT NULL,client TEXT NOT NULL,note TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(episode,client,note));
   CREATE TABLE IF NOT EXISTS episode_reviews_v2(episode TEXT NOT NULL,client TEXT NOT NULL,revision INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(episode,client,revision));
   INSERT OR IGNORE INTO episode_feedback_v2 SELECT episode,'legacy',note,data FROM episode_feedback;
   INSERT OR IGNORE INTO episode_reviews_v2 SELECT episode,'legacy',revision,data FROM episode_reviews;`);
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS episode_delivery_receipts(episode TEXT NOT NULL,client TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(episode,client,id));',
    );
    // W11 tables (episode_creators, episode_tombstones) come from migration v6. Deleting keeps every
    // row (script, takes, jobs, receipts, activity); the tombstone only hides and freezes the episode.
    this.takes = new Takes(this);
    this.archives = new EpisodeArchives(store.db);
    this.musicUsage = new MusicUsage(
      store.db,
      // Historical uses keep their titles even after a track leaves the selectable library.
      () => this.music?.references(true) ?? [],
      show => this.musicReuseWindow(show),
      show => this.liveShowName(show),
    );
  }
  /** The show's live musicReuseWindow (default 1); a missing show uses the default. */
  musicReuseWindow(show: string): number {
    const row = this.store.db
      .query("SELECT json_extract(data,'$.musicReuseWindow') AS w FROM shows WHERE id=?")
      .get(show) as {w: number | null} | null;
    return row?.w ?? MUSIC_REUSE_DEFAULT;
  }
  private liveShowName(show: string): string | undefined {
    const row = this.store.db.query("SELECT json_extract(data,'$.name') AS name FROM shows WHERE id=?").get(show) as {
      name: string;
    } | null;
    return row?.name;
  }
  /**
   * R6: recently used music warnings for an episode's stored script (or `script`, as lint sends it) against the
   * show's last musicReuseWindow other episodes. Reported, never blocking.
   */
  musicReuse(episodeId: string, script?: string): MusicReuse {
    let episode: Episode;
    try {
      episode = this.stored(episodeId);
    } catch (error) {
      return {window: 0, warnings: [], previous: [], unavailable: (error as Error).message};
    }
    return this.musicUsage.reuse({
      showId: episode.show.id,
      episodeId,
      ...(script === undefined ? {} : {script}),
    });
  }
  /** Records the agent principal that created an episode (owner-created episodes have no row). */
  recordCreator(episode: string, principal: {id: string; label: string}) {
    this.store.db
      .query('INSERT OR IGNORE INTO episode_creators VALUES (?,?,?,?)')
      .run(episode, principal.id, principal.label, Date.now());
  }
  creator(episode: string): {principal: string; label: string} | null {
    return this.store.db.query('SELECT principal,label FROM episode_creators WHERE episode=?').get(episode) as {
      principal: string;
      label: string;
    } | null;
  }
  tombstone(episode: string) {
    const row = this.store.db.query('SELECT * FROM episode_tombstones WHERE episode=?').get(episode) as {
      episode: string;
      deleted: number;
      actor: string;
      label: string;
      revision: number;
      released: string;
    } | null;
    return row ? {...row, released: JSON.parse(row.released) as string[]} : null;
  }
  /**
   * The ids of every deleted episode, newest first. `/v1/library` lists them so each device prunes its own copy
   * (docs/archive-prune/PLAN.md): a device never infers a delete from an episode missing from the list.
   */
  deletedIds(): string[] {
    return (
      this.store.db.query('SELECT episode FROM episode_tombstones ORDER BY deleted DESC,rowid DESC').all() as {
        episode: string;
      }[]
    ).map(r => r.episode);
  }
  /** Tombstones, newest first, for the owner's audit view. */
  deletedEpisodes() {
    return (
      this.store.db
        .query(
          'SELECT t.episode,t.deleted,t.actor,t.label,t.revision,t.released,e.data FROM episode_tombstones t JOIN episodes e ON e.id=t.episode ORDER BY t.deleted DESC,t.rowid DESC',
        )
        .all() as {
        episode: string;
        deleted: number;
        actor: string;
        label: string;
        revision: number;
        released: string;
        data: string;
      }[]
    ).map(r => {
      const e = JSON.parse(r.data) as Episode;
      return {
        id: r.episode,
        title: e.title,
        showId: e.show.id,
        showName: e.show.name,
        deleted: r.deleted,
        deletedBy: r.label,
        actor: r.actor,
        revision: r.revision,
        released: JSON.parse(r.released) as string[],
      };
    });
  }
  /**
   * Soft-deletes an episode: a tombstone hides it from lists and refuses further work, while its
   * script, takes, jobs, receipts and activity stay for audit. An agent may delete only episodes its
   * own principal created; the owner may delete any. Running or uncertain work refuses the delete;
   * lines reserved but never submitted are cancelled and their reservations released.
   */
  deleteEpisode(
    id: string,
    options: {expectedRevision?: number; actor: {owner: true} | {owner: false; principal: {id: string; label: string}}},
  ) {
    return this.store.db
      .transaction(() => {
        const prior = this.tombstone(id);
        if (prior)
          return {episodeId: id, deleted: true, deletedAt: prior.deleted, released: prior.released, replayed: true};
        const episode = this.stored(id);
        if (!options.actor.owner) {
          const creator = this.creator(id);
          if (!creator || creator.principal !== options.actor.principal.id)
            throw new Forbidden(
              'Agents can delete only episodes their own connection created. Ask the owner to delete this one in the app.',
              {code: 'not_creator'},
            );
        }
        if (options.expectedRevision !== undefined && options.expectedRevision !== episode.revision)
          throw new Conflict('Episode revision changed. Read it again before deleting.');
        const jobs = this.store.db
          .query(
            'SELECT j.id,j.status,(SELECT 1 FROM provider_jobs p WHERE p.job=j.id) AS external FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=?',
          )
          .all(id) as {id: string; status: string; external: number | null}[];
        const busy = jobs.filter(
          j =>
            ['submitting', 'waiting', 'downloading', 'needs_review'].includes(j.status) ||
            (j.external && ['queued', 'held'].includes(j.status)),
        );
        const tasks = this.store.db
          .query(
            "SELECT id,status FROM provider_tasks WHERE json_extract(payload,'$.source.episode')=? AND status NOT IN ('completed','cancelled','rejected')",
          )
          .all(id) as {id: string; status: string}[];
        if (busy.length || tasks.length)
          throw new Conflict(
            `This episode has ${busy.length + tasks.length} running or uncertain ${busy.length + tasks.length === 1 ? 'job' : 'jobs'}. Cancel queued provider tasks (cancel_provider_task) or wait for generation to finish, and have the owner review uncertain submissions, then delete again. Nothing was deleted.`,
            {code: 'episode_busy', details: {jobs: busy.map(j => j.id), tasks: tasks.map(t => t.id)}},
          );
        // Lines reserved but never submitted: cancel them and release their reservations.
        const released = jobs.filter(j => ['queued', 'held'].includes(j.status)).map(j => j.id);
        for (const job of released) {
          this.store.update(job, 'cancelled', {
            error: 'Cancelled because the episode was deleted. Nothing was submitted.',
          });
          this.store.settleFish(job, 0);
        }
        const now = Date.now(),
          actor = options.actor.owner ? 'owner' : options.actor.principal.id,
          label = options.actor.owner ? 'Owner' : options.actor.principal.label;
        this.store.db
          .query('INSERT INTO episode_tombstones VALUES (?,?,?,?,?,?)')
          .run(id, now, actor, label, episode.revision, JSON.stringify(released));
        this.store.event(id, 'episode_deleted');
        this.store.db
          .query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)')
          .run(id, 'episode_deleted', id, JSON.stringify({by: label, actor, released: released.length}), now);
        return {episodeId: id, deleted: true, deletedAt: now, released, replayed: false};
      })
      .immediate();
  }
  shows(): Show[] {
    return (
      this.store.db
        .query(
          'SELECT data FROM shows s WHERE NOT EXISTS (SELECT 1 FROM show_tombstones t WHERE t.show=s.id) ORDER BY rowid DESC',
        )
        .all() as {data: string}[]
    ).map(r => readCast(JSON.parse(r.data)));
  }
  showDeleted(id: string) {
    return !!this.store.db.query('SELECT 1 FROM show_tombstones WHERE show=?').get(id);
  }
  /** The stored show, or undefined when there is none (saveShow's pre-checks; the transaction re-reads it). */
  private storedShow(id: string): Show | undefined {
    const row = this.store.db.query('SELECT data FROM shows WHERE id=?').get(id) as {data: string} | null;
    return row ? readCast(JSON.parse(row.data)) : undefined;
  }
  private assertLiveShow(id: string) {
    if (this.showDeleted(id))
      throw new NotFound('This show was deleted. Create a new show to keep working.', {code: 'show_deleted'});
  }
  /**
   * Owner only. Soft-deletes a show and every episode in it (see `deleteEpisode`): all or nothing, so
   * an episode with running or uncertain work refuses the whole delete. Episode history, receipts and
   * activity are kept; reserved but unsubmitted lines are released.
   */
  deleteShow(id: string) {
    return this.store.db
      .transaction(() => {
        const prior = this.store.db.query('SELECT deleted,episodes FROM show_tombstones WHERE show=?').get(id) as {
          deleted: number;
          episodes: string;
        } | null;
        if (prior)
          return {
            showId: id,
            deleted: true,
            deletedAt: prior.deleted,
            episodes: JSON.parse(prior.episodes),
            replayed: true,
          };
        const show = this.show(id);
        const live = this.store.db
          .query(
            "SELECT e.id FROM episodes e WHERE json_extract(e.data,'$.show.id')=? AND NOT EXISTS (SELECT 1 FROM episode_tombstones t WHERE t.episode=e.id) ORDER BY e.rowid",
          )
          .all(id) as {id: string}[];
        const episodes: string[] = [];
        let released = 0;
        for (const {id: episode} of live) {
          try {
            released += this.deleteEpisode(episode, {actor: {owner: true}}).released.length;
            episodes.push(episode);
          } catch (error) {
            if ((error as {code?: string}).code !== 'episode_busy') throw error;
            const title = this.stored(episode).title;
            throw new Conflict(
              `“${title}” is still generating or has uncertain lines. Wait for it to finish (or cancel its queued tasks), then delete the show again. Nothing was deleted.`,
              {code: 'show_busy', details: {episode}},
            );
          }
        }
        const now = Date.now();
        this.store.db
          .query('INSERT INTO show_tombstones VALUES (?,?,?,?,?,?)')
          .run(id, now, 'owner', 'Owner', show.revision, JSON.stringify(episodes));
        this.store.event(id, 'show_deleted');
        return {showId: id, deleted: true, deletedAt: now, episodes, released, replayed: false};
      })
      .immediate();
  }
  show(id: string): Show {
    const row = this.store.db.query('SELECT data FROM shows WHERE id=?').get(id) as {data: string} | null;
    if (!row) throw new Error('Show not found.');
    return readCast(JSON.parse(row.data));
  }
  /**
   * Fish models allowed now: on MCP the live text_to_speech enum from the last tool discovery, else the known
   * list; on the API path (DEV-42) the HTTP API's documented models.
   */
  fishModels(path: FishPath = 'mcp'): string[] {
    if (path === 'api') return fishModelChoices(FISH_API_TTS_SCHEMA);
    const tool = this.fish.knownTools?.()?.find(t => t.name === 'text_to_speech');
    return fishModelChoices(tool?.inputSchema);
  }
  saveShow(raw: unknown): Show {
    const input = showInput.parse(raw);
    const names = input.cast.map(c => c.name.toLocaleLowerCase());
    if (new Set(names).size !== names.length) throw new Error('Cast names must be unique.');
    // DEV-42: models, dictionary and latency are checked against the path this save leaves the show on.
    const stored = input.id ? this.storedShow(input.id) : undefined,
      overridePath = input.fishProvider === undefined ? stored?.fishProvider : (input.fishProvider ?? undefined),
      path: FishPath = overridePath ?? globalFishPath(this.store);
    const models = input.cast.some(c => c.model !== undefined) ? this.fishModels(path) : [];
    for (const member of input.cast)
      if (member.model !== undefined) {
        try {
          assertFishModel(member.model, models);
        } catch (error) {
          throw new Error(`${member.name}: ${(error as Error).message}`);
        }
      }
    // A save that sets a dictionary or latency, or moves a show that keeps one to MCP, is checked against the
    // resulting path's schema: the API path takes both; MCP is checked against its last discovered schema.
    const pinned = {
      dictionary: input.fishDictionary === undefined ? stored?.fishDictionary : (input.fishDictionary ?? undefined),
      latency: input.fishLatency === undefined ? stored?.fishLatency : (input.fishLatency ?? undefined),
    };
    // The path the show was on before this save (its override, else the global path): a show that inherited the
    // API path and is now pinned (or left) on MCP is checked like one whose own override said API.
    const before: FishPath | undefined = stored ? (stored.fishProvider ?? globalFishPath(this.store)) : undefined,
      movesToMcp = input.fishProvider !== undefined && path === 'mcp' && before === 'api';
    if ((input.fishDictionary || input.fishLatency || movesToMcp) && (pinned.dictionary || pinned.latency)) {
      const mcpSchema = this.fish.knownTools?.()?.find(t => t.name === 'text_to_speech')?.inputSchema,
        schema = path === 'api' ? FISH_API_TTS_SCHEMA : (mcpSchema as Record<string, any> | undefined),
        issue = fishSendIssue(schema, {
          ...(pinned.dictionary ? {dictionary: pinned.dictionary} : {}),
          ...(pinned.latency ? {latency: pinned.latency} : {}),
        });
      // With no MCP schema discovered yet the setting is kept; each quote, generation and retake checks it again.
      if (issue && schema) throw new Invalid(issue.message, {code: issue.code});
    }
    return this.store.db.transaction(() => {
      if (input.id) this.assertLiveShow(input.id);
      const previous = input.id ? this.show(input.id) : undefined;
      const renderWrapper =
          input.renderWrapper === undefined ? previous?.renderWrapper : (input.renderWrapper ?? undefined),
        checkLines = input.checkLines ?? previous?.checkLines,
        duck = input.duck === undefined ? previous?.duck : input.duck === null ? undefined : defaultDuck(input.duck),
        musicLevel = input.musicLevel === undefined ? previous?.musicLevel : (input.musicLevel ?? undefined),
        adPolicy =
          input.adPolicy === undefined
            ? previous?.adPolicy
            : input.adPolicy === null
              ? undefined
              : mergeAdPolicy(previous?.adPolicy, input.adPolicy),
        agentsMaySelectPronunciations = input.agentsMaySelectPronunciations ?? previous?.agentsMaySelectPronunciations,
        musicReuseWindow =
          input.musicReuseWindow === undefined ? previous?.musicReuseWindow : (input.musicReuseWindow ?? undefined),
        fishDictionary =
          input.fishDictionary === undefined ? previous?.fishDictionary : (input.fishDictionary ?? undefined),
        fishLatency = input.fishLatency === undefined ? previous?.fishLatency : (input.fishLatency ?? undefined),
        fishProvider = input.fishProvider === undefined ? previous?.fishProvider : (input.fishProvider ?? undefined);
      if (
        previous &&
        previous.name === input.name &&
        JSON.stringify(previous.cast) === JSON.stringify(input.cast) &&
        JSON.stringify(previous.renderWrapper ?? null) === JSON.stringify(renderWrapper ?? null) &&
        (previous.checkLines ?? false) === (checkLines ?? false) &&
        JSON.stringify(previous.duck ?? null) === JSON.stringify(duck ?? null) &&
        JSON.stringify(previous.musicLevel ?? null) === JSON.stringify(musicLevel ?? null) &&
        JSON.stringify(previous.adPolicy ?? null) === JSON.stringify(adPolicy ?? null) &&
        (previous.agentsMaySelectPronunciations ?? true) === (agentsMaySelectPronunciations ?? true) &&
        (previous.musicReuseWindow ?? MUSIC_REUSE_DEFAULT) === (musicReuseWindow ?? MUSIC_REUSE_DEFAULT) &&
        JSON.stringify(previous.fishDictionary ?? null) === JSON.stringify(fishDictionary ?? null) &&
        (previous.fishLatency ?? null) === (fishLatency ?? null) &&
        (previous.fishProvider ?? null) === (fishProvider ?? null)
      )
        return previous;
      if (previous && previous.revision !== input.expectedRevision)
        throw new Error(
          'Show conflict: the cloud cast changed. Read it and reconcile before saving. Your existing episode snapshot is unchanged.',
        );
      const show: Show = {
        id: input.id || crypto.randomUUID(),
        revision: (previous?.revision || 0) + 1,
        name: input.name,
        cast: input.cast,
        ...(renderWrapper ? {renderWrapper} : {}),
        ...(checkLines === undefined ? {} : {checkLines}),
        ...(duck ? {duck} : {}),
        ...(musicLevel ? {musicLevel} : {}),
        ...(adPolicy ? {adPolicy} : {}),
        ...(agentsMaySelectPronunciations === undefined ? {} : {agentsMaySelectPronunciations}),
        ...(musicReuseWindow === undefined ? {} : {musicReuseWindow}),
        ...(fishDictionary ? {fishDictionary} : {}),
        ...(fishLatency ? {fishLatency} : {}),
        ...(fishProvider ? {fishProvider} : {}),
      };
      this.store.db
        .query('INSERT OR REPLACE INTO shows VALUES (?,?,?)')
        .run(show.id, show.revision, JSON.stringify(show));
      this.store.event(show.id, 'show_saved');
      return show;
    })();
  }
  /**
   * The owner's show settings without resending the cast (the app's settings controls): adPolicy and
   * agentsMaySelectPronunciations and musicReuseWindow, under the same omit-keeps / null-resets rules as save_show.
   */
  saveShowSettings(id: string, raw: unknown): Show {
    const input = z
      .object({
        expectedRevision: z.number().int().nonnegative().optional(),
        adPolicy: adPolicyInput.nullable().optional(),
        agentsMaySelectPronunciations: z.boolean().optional(),
        musicReuseWindow: showInput.shape.musicReuseWindow,
      })
      .strict()
      .parse(raw);
    const show = this.show(id);
    if (input.expectedRevision !== undefined && input.expectedRevision !== show.revision)
      throw new Conflict('The show changed. Refresh it and try again.', {details: {revision: show.revision}});
    return this.saveShow({
      id,
      expectedRevision: show.revision,
      name: show.name,
      cast: show.cast,
      ...(input.adPolicy === undefined ? {} : {adPolicy: input.adPolicy}),
      ...(input.agentsMaySelectPronunciations === undefined
        ? {}
        : {agentsMaySelectPronunciations: input.agentsMaySelectPronunciations}),
      ...(input.musicReuseWindow === undefined ? {} : {musicReuseWindow: input.musicReuseWindow}),
    });
  }
  submitDraft(raw: unknown) {
    const input = z
      .object({
        requestKey: z.string().min(1).max(128),
        show: showInput,
        title: z.string().trim().min(1).max(160),
        script: z.string().min(1).max(1000000),
        pause: z.number().min(0).max(10),
      })
      .strict()
      .parse(raw);
    return this.store.db.transaction(() => {
      const previous = this.store.db.query('SELECT id FROM episodes WHERE request_key=?').get(input.requestKey) as {
        id: string;
      } | null;
      if (previous) {
        const ep = this.episode(previous.id);
        if (
          ep.title !== input.title ||
          ep.script !== input.script ||
          ep.pause !== input.pause ||
          ep.show.name !== input.show.name ||
          JSON.stringify(ep.show.cast) !== JSON.stringify(input.show.cast)
        )
          throw new Error('Draft request key belongs to different content. Save a new draft revision.');
        return ep;
      }
      const show = this.saveShow(input.show);
      return this.prepare({
        requestKey: input.requestKey,
        showId: show.id,
        title: input.title,
        script: input.script,
        pause: input.pause,
      });
    })();
  }
  /**
   * `overrides` (MCP prepare_episode's acceptMarkup) is stored with a new episode only; a repeated prepare
   * returns the episode as it is.
   */
  prepare(
    raw: unknown,
    overrides?: MarkupOverrides,
    /** An agent creating the episode: recorded with the insert only, so a replay never claims an episode. */
    creator?: {id: string; label: string},
  ): ReturnType<Production['episode']> {
    const input = episodeInput.parse(raw);
    const previous = this.store.db.query('SELECT data FROM episodes WHERE request_key=?').get(input.requestKey) as {
      data: string;
    } | null;
    if (previous) {
      const ep = JSON.parse(previous.data) as Episode;
      if (
        ep.show.id !== input.showId ||
        ep.title !== input.title ||
        ep.script !== input.script ||
        ep.pause !== input.pause ||
        ep.adBreakGap !== input.adBreakGap ||
        JSON.stringify(ep.cues ?? null) !== JSON.stringify(input.cues ?? null) ||
        JSON.stringify(ep.duck ?? null) !== JSON.stringify(input.duck ? defaultDuck(input.duck) : null) ||
        JSON.stringify(ep.musicLevel ?? null) !== JSON.stringify(input.musicLevel ?? null)
      ) {
        if (ep.revision > 1)
          throw new Conflict(
            `This request key's draft was updated in place (now revision ${ep.revision}). Read it with get_episode, or use a new draft key.`,
            {code: 'draft_updated', details: {episodeId: ep.id, revision: ep.revision}},
          );
        throw new Error('This draft request key already belongs to different content. Use a new draft key.');
      }
      return this.episode(ep.id);
    }
    this.assertLiveShow(input.showId);
    const ep: Episode = {
      id: crypto.randomUUID(),
      requestKey: input.requestKey,
      show: episodeShow(this.show(input.showId)),
      title: input.title,
      script: input.script,
      pause: input.pause,
      revision: 1,
      created: Date.now(),
      pronunciations: this.pronunciationSnapshot(input.showId),
      fishSend: this.fishSendSnapshot(input.showId),
      ...(input.adBreakGap === undefined ? {} : {adBreakGap: input.adBreakGap}),
      ...(input.cues === undefined ? {} : {cues: input.cues}),
      ...(input.duck === undefined ? {} : {duck: defaultDuck(input.duck)}),
      ...(input.musicLevel === undefined ? {} : {musicLevel: input.musicLevel}),
      loopLayout: LOOP_LAYOUT,
    };
    this.store.db.transaction(() => {
      this.store.db.query('INSERT INTO episodes VALUES (?,?,?)').run(ep.id, ep.requestKey, JSON.stringify(ep));
      if (overrides) this.writeMarkupOverrides(ep.id, overrides);
      if (creator) this.recordCreator(ep.id, creator);
    })();
    this.store.event(ep.id, 'episode_prepared');
    return this.episode(ep.id);
  }
  /**
   * Round 4: updates a draft in place (nothing queued or reserved yet) and bumps its revision. The cast,
   * render wrapper and captured pronunciations are snapshotted again, as a new prepare would. Refused
   * with `episode_not_draft` once generation has started. Replaying an update that already applied
   * (same content, expectedRevision one behind) returns the episode unchanged.
   */
  updateDraft(raw: unknown): ReturnType<Production['episode']> {
    const input = draftUpdateInput.parse(raw);
    return this.store.db
      .transaction(() => {
        const stored = this.stored(input.episodeId);
        if (input.requestKey !== undefined && input.requestKey !== stored.requestKey)
          throw new Invalid(
            'requestKey must be the draft’s own prepare key when updating it by episodeId; omit it to update.',
            {code: 'request_key_mismatch'},
          );
        if (input.showId !== undefined && input.showId !== stored.show.id)
          throw new Invalid('A draft cannot move to another show. Prepare a new episode in that show.', {
            code: 'show_mismatch',
          });
        const queued = (
          this.store.db.query('SELECT COUNT(*) AS n FROM episode_lines WHERE episode=?').get(stored.id) as {n: number}
        ).n;
        if (queued)
          throw new Conflict(
            `Generation has started (${queued} ${queued === 1 ? 'line' : 'lines'} queued or generated), so this episode is no longer a draft. Change lines with request_line_retake, or prepare a new episode.`,
            {code: 'episode_not_draft', details: {queuedLines: queued}},
          );
        this.assertLiveShow(stored.show.id);
        const pick = <K extends 'adBreakGap' | 'cues' | 'duck' | 'musicLevel'>(
          key: K,
          value: Episode[K] | null | undefined,
        ) => (value === undefined ? stored[key] : (value ?? undefined));
        const content = {
          title: input.title ?? stored.title,
          script: input.script ?? stored.script,
          pause: input.pause ?? stored.pause,
          adBreakGap: pick('adBreakGap', input.adBreakGap),
          cues: pick('cues', input.cues),
          duck: input.duck === undefined ? stored.duck : input.duck === null ? undefined : defaultDuck(input.duck),
          musicLevel: pick('musicLevel', input.musicLevel),
        };
        const {
          revision: _r,
          created: _c,
          show: _s,
          pronunciations: _p,
          fishSend: _f,
          musicRefs: _m,
          id: _i,
          requestKey: _k,
          loopLayout: _l,
          ...was
        } = stored;
        const same = stableJSON(content) === stableJSON(was);
        if (stored.revision !== input.expectedRevision) {
          if (same && stored.revision === input.expectedRevision + 1) return this.episode(stored.id);
          throw new Conflict('The draft changed since you read it. Read it again (get_episode) and retry.', {
            details: {revision: stored.revision},
          });
        }
        const show = episodeShow(this.show(stored.show.id)),
          pronunciations = this.pronunciationSnapshot(show.id),
          fishSend = this.fishSendSnapshot(show.id);
        if (
          same &&
          JSON.stringify(show) === JSON.stringify(stored.show) &&
          JSON.stringify(pronunciations) === JSON.stringify(stored.pronunciations ?? []) &&
          JSON.stringify(fishSend) === JSON.stringify(stored.fishSend ?? {})
        )
          return this.episode(stored.id);
        const next: Episode = {
          id: stored.id,
          requestKey: stored.requestKey,
          show,
          title: content.title,
          script: content.script,
          pause: content.pause,
          revision: stored.revision + 1,
          created: stored.created,
          pronunciations,
          fishSend,
          ...(content.adBreakGap === undefined ? {} : {adBreakGap: content.adBreakGap}),
          ...(content.cues === undefined ? {} : {cues: content.cues}),
          ...(content.duck === undefined ? {} : {duck: content.duck}),
          ...(content.musicLevel === undefined ? {} : {musicLevel: content.musicLevel}),
          ...(stored.loopLayout === undefined ? {} : {loopLayout: stored.loopLayout}),
        };
        this.store.db.query('UPDATE episodes SET data=? WHERE id=?').run(JSON.stringify(next), next.id);
        this.store.event(next.id, 'episode_updated');
        return this.episode(next.id);
      })
      .immediate();
  }
  /**
   * Round 6: every quote, generation and retake uses the show's current picks (and, DEV-41, its current
   * dictionary and latency), never the copy taken at
   * prepare. This replaces the episode's stored copy with the live picks (when they differ) so get_episode
   * previews (sentText, appliedPronunciations) match what is sent. The revision is unchanged: it guards the
   * draft's content, and the picks belong to the show. Returns the live picks.
   */
  livePronunciations(id: string): PronunciationRule[] {
    return this.store.db
      .transaction(() => {
        const stored = this.stored(id),
          live = this.pronunciationSnapshot(stored.show.id),
          fishSend = this.fishSendSnapshot(stored.show.id);
        if (
          JSON.stringify(live) !== JSON.stringify(stored.pronunciations ?? []) ||
          JSON.stringify(fishSend) !== JSON.stringify(stored.fishSend ?? {})
        ) {
          const row = this.store.db.query('SELECT data FROM episodes WHERE id=?').get(id) as {data: string};
          this.store.db
            .query('UPDATE episodes SET data=? WHERE id=?')
            .run(JSON.stringify({...(JSON.parse(row.data) as Episode), pronunciations: live, fishSend}), id);
        }
        return live;
      })
      .immediate();
  }
  /** The episode's stored acceptMarkup (empty when none). */
  markupOverrides(id: string): MarkupOverrides {
    return this.store.get<MarkupOverrides>(acceptMarkupKey(id)) ?? {lines: [], terms: []};
  }
  /** Replaces the episode's stored acceptMarkup (draft or generated; a deleted episode is refused). */
  setMarkupOverrides(id: string, overrides: MarkupOverrides): MarkupOverrides {
    this.stored(id);
    this.writeMarkupOverrides(id, overrides);
    return this.markupOverrides(id);
  }
  private writeMarkupOverrides(id: string, overrides: MarkupOverrides) {
    if (overrides.lines.length || overrides.terms.length)
      this.store.set(acceptMarkupKey(id), {lines: overrides.lines, terms: overrides.terms});
    else this.store.remove(acceptMarkupKey(id));
  }
  /** DEV-41: the dictionary and latency this episode's Fish requests send (refreshed by livePronunciations). */
  fishSendOf(id: string): FishSend {
    return this.stored(id).fishSend ?? {};
  }
  /** Sync needs the same existence and deletion checks without planning the script and loading every take. */
  assertEpisode(id: string) {
    this.stored(id);
  }
  /** The show an episode belongs to, without assembling its lines. */
  showOf(id: string): string {
    return this.stored(id).show.id;
  }
  private stored(id: string): Episode {
    const row = this.store.db.query('SELECT data FROM episodes WHERE id=?').get(id) as {data: string} | null;
    if (!row) throw new Error('Episode not found.');
    if (this.store.db.query('SELECT 1 FROM episode_tombstones WHERE episode=?').get(id))
      throw new NotFound('This episode was deleted. Its receipts and activity are kept for audit.', {
        code: 'episode_deleted',
      });
    const episode = JSON.parse(row.data) as Episode;
    return {...episode, show: readCast(episode.show)};
  }
  /** The script plan with cues: music resolves against the live library until generation freezes it. */
  private plan(episode: Episode) {
    const library = episode.musicRefs
      ? Object.entries(episode.musicRefs).map(([ref, id]) => ({id, title: ref}))
      : (this.music?.references() ?? []);
    return planScript(episode.script, episode.show.cast, {
      cues: episode.cues,
      library,
      duck: episode.duck ?? episode.show.duck,
      pvcVoices: this.store.fishPvcVoices(),
      // Sizes Fish lines only: their picks without the ones the show's dictionary covers.
      pronunciations: fishPicks(episode.pronunciations || [], episode.fishSend),
      wrapper: episode.show.renderWrapper ?? null,
    });
  }
  /** Retained records for the music the plan's cues cite (src, peaks, credit and verified audio). */
  private cueMusic(plan: ReturnType<Production['plan']>) {
    const ids = [...new Set(plan.cues.flatMap(c => (c.music?.id ? [c.music.id] : [])))];
    return ids.flatMap(id => {
      const record = this.music?.record(id);
      return record ? [record] : [];
    });
  }
  episode(id: string) {
    const episode = this.stored(id),
      plan = this.plan(episode),
      music = this.cueMusic(plan),
      titles = new Map(music.map(m => [m.id, m.credit.title]));
    const rows = this.store.db.query('SELECT line,job FROM episode_lines WHERE episode=?').all(id) as {
      line: string;
      job: string;
    }[];
    const fishSchema = this.takes.fishSchema(episode.show.id);
    const lines = plan.lines.map(line => {
      const row = rows.find(r => r.line === line.id),
        job = row ? this.store.job(row.job) : undefined;
      const take = job ? this.takes.current(job.id) : undefined;
      const original = this.store.db
        .query(
          "SELECT j.id,t.text FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=? AND t.line=? AND j.status='succeeded' ORDER BY t.created,t.rowid LIMIT 1",
        )
        .get(id, line.id) as {id: string; text: string} | null;
      const firstAttempt =
        original ??
        (this.store.db.query('SELECT id FROM jobs WHERE request_key=?').get(`episode:${id}:${line.id}`) as {
          id: string;
          text?: string;
        } | null);
      const member = episode.show.cast.find(c => c.name === line.speaker),
        provider = member?.provider ?? 'fish',
        // Round 6 #3: the model this line's retakes send and how it takes a direction.
        model = provider === 'fish' ? effectiveFishModel(member && normalizeCastModel(member).model, fishSchema) : null;
      let sent: unknown, dictionary: unknown, path: unknown;
      try {
        const args = job ? JSON.parse(job.args) : undefined;
        sent = args?.text;
        dictionary = args?.pronunciation_dictionary;
        path = args?.fish_path;
      } catch {}
      return {
        ...line,
        provider,
        model,
        directionMode: directionSupport(provider, model ?? undefined, fishSchema).mode,
        /** The text Fish receives (wrapper and respellings applied): the job's, else a preview. */
        sentText:
          provider !== 'fish'
            ? ''
            : typeof sent === 'string'
              ? sent
              : sentFishText(
                  take?.text || line.text,
                  episode.show.renderWrapper,
                  fishPicks(episode.pronunciations || [], episode.fishSend),
                ),
        originalJobId: firstAttempt?.id || '',
        originalText: firstAttempt?.text ?? line.text,
        text: take?.text || line.text,
        direction: take?.direction || '',
        jobId: job?.id || '',
        status: job?.status || 'draft',
        error: job?.error || '',
        project: job?.status === 'succeeded' ? JSON.parse(job.result!).project : null,
        /** The earlier job whose audio this line reuses (R3a take reuse); null when Fish generated it. */
        reusedFrom: this.store.reusedFrom(job),
        /** DEV-41: the dictionary this line's job was sent with (unverified: Fish skips unresolved refs). */
        fishDictionary: sentDictionary(dictionary),
        /** DEV-42: the Fish path this line's job was submitted on; null before a job, or for other providers. */
        fishProvider: provider === 'fish' && job ? (path === 'api' ? ('api' as const) : ('mcp' as const)) : null,
      };
    });
    const reuse = this.reuseEstimate(episode, lines),
      // DEV-42: the MCP account's per-call text limit binds MCP lines only; the HTTP API has none of its own.
      textLimit = this.fishProviderOf(episode.show.id) === 'mcp' ? this.perCallTextLimit() : undefined,
      sentIssues = lines.flatMap(l =>
        l.provider === 'fish' && !l.jobId ? sentTextIssues(l.sentText, `Line ${l.id} (${l.speaker})`, textLimit) : [],
      );
    // `partial` (round 4): generation queued only some lines and every queued line has finished.
    const status =
      rows.length === 0
        ? 'draft'
        : lines.some(l => ['needs_review', 'held'].includes(l.status))
          ? 'needs_review'
          : lines.some(l => l.status === 'failed')
            ? 'failed'
            : lines.every(l => l.status === 'succeeded')
              ? 'ready_for_review'
              : lines.every(l => l.status === 'succeeded' || !rows.some(r => r.line === l.id))
                ? 'partial'
                : 'generating';
    const creditLimit = this.store.fishLimit(),
      showCreditLimit = this.store.showFishLimit(episode.show.id),
      remaining = this.store.fishRemaining(episode.show.id);
    const {holdReasons, reservedAdjustment, ...credits} = episodeCredits(
      this,
      {...episode, remaining, lines},
      reuse.byLine,
    );
    const {fishSend, ...rest} = episode;
    const result = {
      ...rest,
      /**
       * DEV-41: the show's live dictionary (every Fish request sends it), with its covered keys counted, not
       * listed; null when none is set.
       */
      fishDictionary: fishSend?.dictionary
        ? {
            id: fishSend.dictionary.id,
            version: fishSend.dictionary.version,
            ...(fishSend.dictionary.label ? {label: fishSend.dictionary.label} : {}),
            covered: fishSend.dictionary.covered.length,
          }
        : null,
      fishLatency: fishSend?.latency ?? null,
      /** DEV-43: archived episodes stay readable; new paid work and agent changes wait for unarchive. */
      ...this.archiveDetail(id),
      /** DEV-42: the Fish path new lines and retakes of this episode go out on (the show's, else the global). */
      fishProvider: this.fishProviderOf(episode.show.id),
      deliveries: (
        this.store.db
          .query('SELECT payload,created,id FROM episode_delivery_receipts WHERE episode=? ORDER BY created')
          .all(id) as {payload: string; created: number; id: string}[]
      ).map(r => ({...JSON.parse(r.payload), deliveryId: r.id, created: r.created})),
      audioRevision: this.takes.revision(id),
      status,
      reserved: plan.reserved - reuse.savedCredits + reservedAdjustment,
      ...credits,
      reuse: {lines: reuse.lines, savedCredits: reuse.savedCredits},
      creditLimit,
      showCreditLimit,
      remaining,
      issues: [
        ...plan.issues,
        ...sentIssues,
        ...plan.cues.flatMap(c =>
          c.music?.id && !titles.has(c.music.id)
            ? [`The music cue "${c.music.ref}" names a library track that is no longer retained.`]
            : [],
        ),
      ],
      cues: plan.cues.map(({origin: _, ...c}) =>
        c.music?.id ? {...c, music: {...c.music, title: titles.get(c.music.id) ?? c.music.title}} : c,
      ),
      music,
      appliedPronunciations: pronunciationPlan(
        lines.map(l => ({id: l.id, text: l.text, provider: l.provider})),
        episode.pronunciations || [],
        episode.fishSend,
      ),
      lines: lines.map(l => ({
        ...l,
        reusable: reuse.byLine.get(l.id) ?? null,
        heldReason: holdReasons.get(l.id) ?? null,
      })),
      reviews: (
        this.store.db.query('SELECT data FROM episode_reviews_v2 WHERE episode=? ORDER BY revision').all(id) as {
          data: string;
        }[]
      ).map(r => JSON.parse(r.data)),
      feedback: (
        this.store.db.query('SELECT data FROM episode_feedback_v2 WHERE episode=? ORDER BY rowid').all(id) as {
          data: string;
        }[]
      ).map(r => JSON.parse(r.data)),
    };
    const speechLoudness = this.speechLoudness(lines),
      musicLevels = this.musicLevels(episode, plan, music, speechLoudness, {...result, speechLoudness});
    return {
      ...result,
      speechLoudness,
      musicLevels,
      musicWarnings: musicLevels.flatMap(l =>
        l.peak?.over
          ? [
              {
                kind: 'music_peak_over_ceiling',
                afterLine: l.afterLine,
                ref: l.ref,
                at: l.peak.at,
                truePeak: l.peak.truePeak,
                ceiling: l.peak.ceiling,
                message: `The music cue "${l.ref}" (after line ${l.afterLine}) peaks at ${l.peak.truePeak} dBTP${l.peak.at === null ? '' : ` at ${l.peak.at}s`}, over the ${l.peak.ceiling} dBFS ceiling: lower its gain or level, or the master soft clip will shape it.`,
              },
            ]
          : [],
      ),
      adBreaks: this.adBreaks(result, plan),
      ...this.adSpacing(episode, result),
    };
  }
  /** The speech average (LUFS) of every generated line, or null until each line's loudness is measured. */
  private speechLoudness(lines: {jobId: string; status: string; project: {duration: number} | null}[]) {
    if (!lines.length || lines.some(l => l.status !== 'succeeded' || !l.project)) return null;
    return speechAverage(
      lines.map(l => {
        const measured = this.loudness.get('job:' + l.jobId);
        return {duration: l.project!.duration, integrated: measured ? measured.integrated : undefined};
      }),
    );
  }
  /**
   * The gain each music cue plays at and why (round 3 level matching): fixed, auto (from measured loudness, LU
   * relative to the speech average under speech) or unmeasured (a level was asked for before loudness was known).
   * Round 4: a bed's loop region (loop), the music-up move in each un-ducked [GAP] it plays (musicUps) and the
   * placed music's loudest true peak (peak). Once every line has audio these come from the generated layout itself,
   * so they are exactly what the app, the cloud seed and renders place; before that, from the cue alone.
   */
  private musicLevels(
    episode: Episode,
    plan: ReturnType<Production['plan']>,
    music: NonNullable<ReturnType<MusicCatalog['record']>>[],
    speechLoudness: number | null,
    layout: Record<string, unknown> & {status: string},
  ): ({
    afterLine: number;
    ref: string;
    action: string;
    trackId: string | null;
    loop: (LoopChoice & {joins?: LoopJoin[]}) | null;
    musicUps: MusicUpReport[];
    peak: PeakReport | null;
  } & CueLevel)[] {
    const records = new Map(music.map(m => [m.id, m])),
      defaults = episode.musicLevel ?? episode.show.musicLevel ?? null,
      duck = episode.duck ?? episode.show.duck ?? CUE_DUCK,
      placed: MusicCueReport[] = [];
    if (layout.status === 'ready_for_review')
      try {
        episodeProject(layout, undefined, placed);
      } catch {}
    return plan.cues.flatMap((c, i) => {
      const m = c.music;
      if (!m || MOVE_ACTIONS.includes(m.action) || m.action === 'bed_stop') return [];
      const record = m.id ? records.get(m.id) : undefined,
        bed = m.action === 'bed_start',
        known = placed[i],
        loop = bed && record ? loopRegion(m, record) : null,
        inPoint = m.inPoint ?? 0,
        end = loop?.end ?? Math.min(m.outPoint ?? record?.duration ?? 0, record?.duration ?? 0);
      return [
        {
          afterLine: c.afterLine,
          ref: m.ref,
          action: m.action,
          trackId: record?.id ?? null,
          ...(known?.level ??
            cueLevel(m, bed, {
              speech: speechLoudness,
              track: record?.loudness?.integrated,
              heard: record
                ? spansLoudness(record.envelope, [
                    [inPoint, bed ? end : Math.min(end, inPoint + (m.length ?? Infinity))],
                  ])
                : null,
              defaults,
              duck,
            })),
          loop: known?.loop ?? loop,
          musicUps: known?.musicUps ?? [],
          peak: known?.peak ?? null,
        },
      ];
    });
  }
  /**
   * Measures what level matching needs and is not measured yet: each generated line (`job:<id>`) and each cued
   * music track (lazy backfill of imports made before round 3). Failures leave the level unmeasured. With nothing
   * to measure, `episode` is the reply it read, so a caller that answers with the episode need not read it again.
   */
  async measureLoudness(id: string, options: {waitMs?: number} = {}) {
    // R4 (gap 11): every missing measurement starts at once (bounded service-wide by `measureSlots`) and a
    // read waits at most `waitMs` for them; the rest finish in the background and show up on a later read.
    const ep = this.episode(id),
      tasks: Promise<unknown>[] = [];
    for (const line of ep.lines)
      if (line.status === 'succeeded' && line.jobId && !this.loudness.get('job:' + line.jobId))
        tasks.push(this.loudness.ensure('job:' + line.jobId, join(this.store.dir, line.jobId + '.wav')));
    for (const m of ep.music)
      if (!m.loudness || !m.envelope) tasks.push(Promise.resolve(this.music?.ensureLoudness?.(m.id)));
    if (!tasks.length) return {pending: 0, episode: ep};
    let pending = tasks.length;
    const all = Promise.allSettled(tasks.map(t => t.finally(() => pending--)));
    if (options.waitMs === undefined) await all;
    else if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([all, new Promise(resolve => (timer = setTimeout(resolve, options.waitMs)))]);
      clearTimeout(timer);
    }
    return {pending};
  }
  /**
   * Ad-break spacing (R3 item 6): the program segments between ad breaks and non-blocking warnings
   * under the live show's adPolicy (else the episode snapshot's, else the defaults). Exact once every
   * line has audio (the generated layout); before that, lines without audio are estimated from the
   * voice's generated history (words per minute), else 150 wpm, and laid out with the real pauses,
   * gaps, ad-break gaps and music cues.
   */
  private adSpacing(
    episode: Episode,
    result: {
      status: string;
      lines: {id: string; speaker: string; text: string; status: string; project: any}[];
    } & Record<string, unknown>,
  ) {
    let policy = effectiveAdPolicy(episode.show.adPolicy);
    try {
      policy = effectiveAdPolicy(this.show(episode.show.id).adPolicy);
    } catch {}
    const rates = new Map<string, {wpm: number; source: 'history' | 'default'}>(),
      estimated = result.status !== 'ready_for_review',
      none = {adPolicy: policy, adSegments: [], adSegmentsEstimated: estimated, warnings: []};
    // Without an [AD BREAK] there is nothing to space (and no reason to read voice history).
    if (
      !result.lines.length ||
      !((result.cues as {kind?: string}[] | undefined) ?? []).some(c => c.kind === 'ad_break')
    )
      return none;
    const rate = (speaker: string) => {
      if (!rates.has(speaker)) rates.set(speaker, this.speechRate(episode.show.cast.find(c => c.name === speaker)));
      return rates.get(speaker)!;
    };
    const lines = result.lines.map(l => {
      const real = l.status === 'succeeded' && typeof l.project?.duration === 'number' && l.project.duration > 0;
      return {
        ...l,
        jobId: real ? (l as any).jobId : ESTIMATE_JOB,
        originalJobId: real ? (l as any).originalJobId || (l as any).jobId : ESTIMATE_JOB,
        project: {
          ...(real ? l.project : {}),
          duration: real
            ? l.project.duration
            : Math.min(7000, Math.max(0.5, (speechWords(l.text).length / rate(l.speaker).wpm) * 60)),
          peaks: real && Array.isArray(l.project.peaks) ? l.project.peaks : [0],
        },
      };
    });
    const layout = (withMusic: boolean) =>
      episodeProject({
        ...result,
        status: 'ready_for_review',
        lines,
        ...(withMusic ? {} : {cues: ((result.cues as any[]) ?? []).filter(c => c.kind !== 'music'), music: []}),
      });
    let project: ReturnType<typeof episodeProject>,
      musicCounted = true;
    try {
      project = layout(true);
    } catch {
      try {
        project = layout(false);
        musicCounted = false;
      } catch {
        return none;
      }
    }
    const breaks = (project.markers ?? []).filter(m => m.kind === 'ad_break').map(m => m.at),
      byId = new Map(project.segments.map(s => [s.id, s])),
      natural = naturalSeams((result.cues as SeamCue[] | undefined) ?? []),
      seams: Seam[] = lines.slice(0, -1).flatMap((l, i) => {
        const seg = byId.get(l.id);
        return seg ? [{at: seg.end, afterLine: i + 1, ...natural.get(i + 1)}] : [];
      });
    return {
      adPolicy: policy,
      adSegments: breaks.length ? adSegments(project.duration, breaks) : [],
      adSegmentsEstimated: estimated,
      ...(estimated
        ? {
            speechRates: [...rates.entries()].map(([speaker, r]) => ({speaker, ...r})),
            estimatedDuration: Math.round(project.duration * 10) / 10,
            ...(musicCounted ? {} : {estimateNote: 'Music cues that are not resolved yet are not counted.'}),
          }
        : {}),
      warnings: adWarnings(project.duration, breaks, policy, seams, estimated),
    };
  }
  /** The ad-break policy for an episode's renders: its live show's, else the snapshot's, else the defaults. */
  adPolicyFor(episodeId: string): AdPolicy {
    const row = this.store.db.query('SELECT data FROM episodes WHERE id=?').get(episodeId) as {data: string} | null;
    const snapshot = row ? (JSON.parse(row.data) as Episode).show : undefined;
    try {
      return effectiveAdPolicy(snapshot ? this.show(snapshot.id).adPolicy : undefined);
    } catch {
      return effectiveAdPolicy(snapshot?.adPolicy);
    }
  }
  /**
   * A cast member's speaking rate (words per minute) from the voice's retained generations: words in the
   * text sent over seconds of audio returned, over its newest 300 successful jobs (≥ 20 s of audio),
   * else 150 wpm scaled by the member's speed.
   */
  speechRate(member?: CastMember): {wpm: number; source: 'history' | 'default'} {
    const fallback = {wpm: Math.round(DEFAULT_WPM * (member?.speed ?? 1)), source: 'default' as const};
    if (!member?.voiceId || (member.provider ?? 'fish') !== 'fish') return fallback;
    const rows = this.store.db
      .query(
        "SELECT args,result FROM jobs WHERE status='succeeded' AND instr(args,?)>0 ORDER BY created DESC LIMIT 300",
      )
      .all(JSON.stringify(member.voiceId)) as {args: string; result: string | null}[];
    let words = 0,
      seconds = 0;
    for (const row of rows)
      try {
        const args = JSON.parse(row.args) as Record<string, unknown>,
          duration = JSON.parse(row.result ?? 'null')?.project?.duration;
        if (!Object.values(args).includes(member.voiceId) || typeof args.text !== 'string') continue;
        if (typeof duration !== 'number' || duration <= 0) continue;
        words += speechWords(args.text).length;
        seconds += duration;
      } catch {}
    if (seconds < 20 || !words) return fallback;
    return {wpm: Math.round(Math.min(260, Math.max(80, (words / seconds) * 60))), source: 'history'};
  }
  /**
   * Ad breaks as points: each [AD BREAK] cue's label, the spoken lines before it and, once every line has
   * audio, its time in the generated layout (the middle of its gap); null until then.
   */
  private adBreaks(
    episode: Record<string, unknown> & {status: string},
    plan: ReturnType<Production['plan']>,
  ): {at: number | null; label: string; afterLine: number}[] {
    const planned = plan.cues.filter(c => c.kind === 'ad_break');
    if (!planned.length) return [];
    let times: number[] = [];
    if (episode.status === 'ready_for_review')
      try {
        times = (episodeProject(episode).markers ?? []).filter(m => m.kind === 'ad_break').map(m => m.at);
      } catch {
        times = [];
      }
    return planned.map((c, i) => ({at: times[i] ?? null, label: c.label, afterLine: c.afterLine}));
  }
  /**
   * R3a take reuse, as generate_episode will apply it: for a draft, each Fish line whose exact arguments
   * (built with the last discovered Fish schema) match a succeeded take of this show, and the credits its
   * estimate no longer needs. After generation: the lines that did reuse audio. Without a known Fish
   * schema the draft estimate assumes no reuse (generation still checks).
   */
  private reuseEstimate(
    episode: Episode,
    lines: {
      id: string;
      speaker: string;
      text: string;
      provider: string;
      sentText: string;
      jobId: string;
      reusedFrom: string | null;
    }[],
  ): {lines: number; savedCredits: number; byLine: Map<string, string>} {
    const byLine = new Map<string, string>(),
      pvc = this.store.fishPvcVoices();
    let saved = 0;
    const estimate = (line: (typeof lines)[number]) => {
      const voice = episode.show.cast.find(c => c.name === line.speaker)?.voiceId ?? '';
      return fishCreditEstimate(Buffer.byteLength(line.sentText, 'utf8'), pvc.has(voice));
    };
    if (lines.some(l => l.jobId)) {
      for (const line of lines)
        if (line.reusedFrom) {
          byLine.set(line.id, line.reusedFrom);
          saved += estimate(line);
        }
      return {lines: byLine.size, savedCredits: saved, byLine};
    }
    const schema = this.fishSpeech(episode.show.id)?.schema;
    if (!schema) return {lines: 0, savedCredits: 0, byLine};
    for (const line of lines) {
      if (line.provider !== 'fish') continue;
      const member = episode.show.cast.find(c => c.name === line.speaker);
      if (!member) continue;
      try {
        const args = speechArguments(
            line.text,
            member,
            schema as Record<string, any>,
            episode.pronunciations || [],
            episode.show.renderWrapper ?? null,
            episode.fishSend,
          ),
          source = this.store.reusableFish(args, episode.show.id);
        if (source) {
          byLine.set(line.id, source.reusedFrom);
          saved += estimate(line);
        }
      } catch {}
    }
    return {lines: byLine.size, savedCredits: saved, byLine};
  }
  agentEpisode(id: string, {commentedOnly = false}: {commentedOnly?: boolean} = {}) {
    const episode = this.episode(id),
      // Round 6 #6: each listener note says whether it has a comment; commentedOnly lists the commented ones,
      // while feedbackCounts and feedbackEmptyClusters describe every note.
      feedback = (episode.feedback as (Omit<SummaryNote, 'lineId'> & Parameters<typeof noteLine>[0])[]).map(n => ({
        ...n,
        lineId: noteLine(n),
        empty: isEmptyNote(n),
      })),
      summary = noteSummary(feedback);
    // One query: every take's credits, so agents can total spend without a list_line_takes call per line.
    const takes = this.store.db
      .query(
        'SELECT t.line,t.job,j.status,j.reserved,j.quoted,j.charged,j.result,j.error FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=?',
      )
      .all(id) as {
      line: string;
      job: string;
      status: string;
      reserved: number;
      quoted: number | null;
      charged: number | null;
      result: string | null;
      error: string | null;
    }[];
    const byJob = new Map(takes.map(t => [t.job, t])),
      takesCharged = new Map<string, number>(),
      takeCount = new Map<string, number>();
    for (const t of takes) {
      takesCharged.set(t.line, (takesCharged.get(t.line) ?? 0) + (t.charged ?? 0));
      takeCount.set(t.line, (takeCount.get(t.line) ?? 0) + 1);
    }
    return {
      ...episode,
      feedback: commentedOnly ? feedback.filter(n => !n.empty) : feedback,
      feedbackCounts: summary.counts,
      feedbackEmptyClusters: summary.emptyClusters,
      charged: takes.reduce((sum, t) => sum + (t.charged ?? 0), 0),
      music: episode.music.map(m => ({
        id: m.id,
        title: m.credit.title,
        source: m.credit.catalog === 'owner' ? 'owner' : 'openverse',
        duration: m.duration,
        loudness: m.loudness?.integrated ?? null,
      })),
      lines: episode.lines.map(line => ({
        id: line.id,
        speaker: line.speaker,
        text: line.text,
        originalText: line.originalText,
        sentText: line.sentText,
        direction: line.direction,
        model: line.model,
        directionMode: line.directionMode,
        jobId: line.jobId,
        status: line.status,
        ...(line.status === 'held' ? {heldReason: line.heldReason} : {}),
        error: line.error,
        ...(line.status === 'failed'
          ? {
              providerError: this.takes.providerError(
                line.jobId,
                byJob.get(line.jobId)?.result ?? null,
                byJob.get(line.jobId)?.error ?? line.error,
              ),
            }
          : {}),
        reserved: byJob.get(line.jobId)?.reserved ?? 0,
        quoted: byJob.get(line.jobId)?.quoted ?? null,
        charged: byJob.get(line.jobId)?.charged ?? null,
        takeCount: takeCount.get(line.id) ?? 0,
        takesCharged: takesCharged.get(line.id) ?? 0,
        reusedFrom: line.reusedFrom,
        fishDictionary: line.fishDictionary,
        fishProvider: line.fishProvider,
        ...(line.status === 'draft' ? {reusable: line.reusable} : {}),
        duration: line.project?.duration || 0,
        audioPath: line.jobId ? `/v1/audio/${line.jobId}` : '',
      })),
    };
  }
  // Live generation refreshes the full list on each status change. Keep just the newest page's
  // summaries and hashes, never scripts. The SQL still supplies current archive and hold fields.
  private summaries = new Map<string, {key: string; value: EpisodeSummary}>();
  /**
   * Episode summaries, newest first, from one query (no per-episode or per-line lookups).
   * With no options this is every episode, as before. `before` is the last episode id of the previous page.
   */
  list({
    limit,
    before,
    archived = 'include',
  }: {
    limit?: number;
    before?: string;
    archived?: ArchiveFilter;
  } = {}): EpisodeSummary[] {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000))
      throw new Error('Episode page size must be 1–1,000.');
    const params: number[] = [];
    let where = '';
    if (before !== undefined) {
      const cursor = this.store.db.query('SELECT rowid AS seq FROM episodes WHERE id=?').get(before) as {
        seq: number;
      } | null;
      if (!cursor) throw new Error('Invalid episode page.');
      where = ' AND e.rowid<?';
      params.push(cursor.seq);
    }
    where = ' WHERE NOT EXISTS (SELECT 1 FROM episode_tombstones t WHERE t.episode=e.id)' + where;
    // DEV-43: the archive filter is applied before LIMIT, so pages are never short.
    if (archived === 'exclude') where += ' AND a.episode IS NULL';
    else if (archived === 'only') where += ' AND a.episode IS NOT NULL';
    if (limit !== undefined) params.push(limit);
    const rows = this.store.db
      .query(
        `SELECT e.id,e.data,a.archived,a.label AS archivedBy,CASE WHEN a.episode IS NULL THEN NULL ELSE ${HELD_CREDITS_SQL} END AS held,CASE WHEN a.episode IS NULL THEN NULL ELSE ${HELD_PROVIDER_SQL} END AS heldProvider,(SELECT json_group_array(json_array(l.line,j.status)) FROM episode_lines l LEFT JOIN jobs j ON j.id=l.job WHERE l.episode=e.id) AS lines,(SELECT value FROM settings WHERE key='${FISH_PVC_VOICES}') AS pvc FROM episodes e LEFT JOIN episode_archives a ON a.episode=e.id${where} ORDER BY e.rowid DESC${limit === undefined ? '' : ' LIMIT ?'}`,
      )
      .all(...params) as {
      id: string;
      data: string;
      archived: number | null;
      archivedBy: string | null;
      held: number | null;
      heldProvider: number | null;
      lines: string;
      pvc: string | null;
    }[];
    // Read in the same query (one query per page): voices whose dry-run quotes showed a PVC surcharge.
    const pvcVoices = new Set<string>(rows[0]?.pvc ? JSON.parse(rows[0].pvc) : []);
    const next: typeof this.summaries = new Map();
    const summaries = rows.map((row, index) => {
      const archive = {
        archived: row.archived !== null,
        archivedAt: row.archived,
        archivedBy: row.archivedBy,
        heldCredits: row.held,
        heldProviderMicroUSD: row.heldProvider,
      };
      // The stored episode covers script, cast, wrapper and pronunciations. Line status and
      // voice pricing can change independently, even when the episode revision stays put.
      const key =
        index < 1000 && !before
          ? createHash('sha256')
              .update(row.data)
              .update('\0')
              .update(row.lines)
              .update('\0')
              .update(row.pvc ?? '')
              .digest('hex')
          : undefined;
      const cached = this.summaries.get(row.id);
      if (cached && cached.key === key) {
        next.set(row.id, cached);
        return {...cached.value, ...archive};
      }
      const e = JSON.parse(row.data) as Episode,
        jobs = JSON.parse(row.lines) as [string, string | null][];
      const plan = planScript(e.script, e.show.cast, {
          pvcVoices,
          pronunciations: fishPicks(e.pronunciations || [], e.fishSend),
          wrapper: e.show.renderWrapper ?? null,
        }),
        statusOf = new Map(jobs.map(([line, status]) => [line, status || 'draft']));
      const statuses = plan.lines.map(line => statusOf.get(line.id) ?? 'draft'),
        // Round 4: lines a partial generation has not queued (no line row at all).
        unqueued = plan.lines.some(line => !statusOf.has(line.id));
      // Mirrors episode(): the same status precedence over the planned lines.
      const status =
        jobs.length === 0
          ? 'draft'
          : statuses.some(s => s === 'needs_review' || s === 'held')
            ? 'needs_review'
            : statuses.some(s => s === 'failed')
              ? 'failed'
              : statuses.every(s => s === 'succeeded')
                ? 'ready_for_review'
                : unqueued && plan.lines.every(l => !statusOf.has(l.id) || statusOf.get(l.id) === 'succeeded')
                  ? 'partial'
                  : 'generating';
      const value = {
        id: row.id,
        title: e.title,
        showId: e.show.id,
        showName: e.show.name,
        status,
        lineCount: plan.lines.length,
        completed: statuses.filter(s => s === 'succeeded').length,
        reserved: plan.reserved,
        created: e.created,
        ...archive,
      };
      if (key) next.set(row.id, {key, value: {...value}});
      return value;
    });
    if (!before && limit === undefined && archived === 'include') this.summaries = next;
    return summaries;
  }
  /**
   * Generates a prepared draft. `reuseTakes` (default true): a Fish line whose exact arguments match a
   * succeeded take of this show reuses that audio for 0 credits (`reusedFrom`) instead of calling Fish.
   * Round 4: each line reserves a fresh cached dry-run quote of its exact arguments when there is one,
   * else its offline estimate. Refuses with `insufficient_credits` (needed vs available) unless the
   * selection fits; `lines` {from, to} or `maxCredits` generate part of the episode (status `partial`),
   * and calling again generates lines not queued yet. Already queued lines are never queued twice.
   */
  async generate(
    id: string,
    revision: number,
    options: {
      reuseTakes?: boolean;
      lines?: LineRange;
      maxCredits?: number;
      /** R6 #1: checks the lines about to be queued (agent calls: the markup lint) before anything is reserved. */
      gate?: (episode: ReturnType<Production['episode']>, lines: {id: string}[]) => void;
    } = {},
  ) {
    // DEV-43: refuse before anything is written or Fish is asked; checked again where lines are queued. A
    // repeated call on an archived episode whose lines are all queued already returns it, as before.
    if (this.archives.state(id)) {
      const queued = (
          this.store.db.query('SELECT COUNT(*) AS n FROM episode_lines WHERE episode=?').get(id) as {n: number}
        ).n,
        current = queued ? this.episode(id) : null;
      if (current && current.revision === revision && queued >= current.lines.length) return current;
    }
    this.assertMayStart(id, 'generating');
    this.livePronunciations(id);
    const episode = this.episode(id),
      reuseTakes = options.reuseTakes !== false;
    if (episode.revision !== revision) throw new Error('Episode revision changed. Review the latest draft.');
    const rows = new Set(
        (this.store.db.query('SELECT line FROM episode_lines WHERE episode=?').all(id) as {line: string}[]).map(
          r => r.line,
        ),
      ),
      open = episode.lines.filter(line => !rows.has(line.id));
    if (!open.length) return episode;
    // Repeating a partial call whose lines are all queued already is a no-op, like a full one.
    const range = options.lines,
      inRange = (line: {id: string}) => !range || (Number(line.id) >= range.from && Number(line.id) <= range.to);
    if (range && episode.lines.some(inRange) && !open.some(inRange)) return episode;
    if (episode.issues.length) throw new Error(episode.issues.join(' '));
    const fishLines = open.filter(
      line => (episode.show.cast.find(c => c.name === line.speaker)?.provider ?? 'fish') === 'fish',
    );
    // DEV-42: the show's path (MCP or Fish's HTTP API) decides the schema; an API show needs its key first.
    const path = this.fishProviderOf(episode.show.id);
    // Only Fish lines this call would queue need the key: a range of other providers' lines goes ahead.
    if (fishLines.some(inRange)) this.assertFishPathReady(path);
    const speech = fishLines.length ? await this.fishSpeech(episode.show.id, {live: true}) : undefined,
      tool = speech ? {inputSchema: speech.schema} : undefined;
    if (fishLines.length && !tool)
      throw new Error('Fish text_to_speech is unavailable. Connect Fish and refresh its schema.');
    // DEV-41: a dictionary or latency Fish's live schema doesn't take refuses before anything is reserved.
    const fishSend = this.fishSendOf(id),
      sendIssue = fishLines.length ? fishSendIssue(tool!.inputSchema as Record<string, any>, fishSend) : null;
    if (sendIssue) throw new Invalid(sendIssue.message, {code: sendIssue.code});
    const validate = tool ? compiledValidator(tool.inputSchema) : null,
      billedFields = fishBilledFields(tool?.inputSchema),
      pvc = this.store.fishPvcVoices();
    const prepared = open.map(line => {
      const member = episode.show.cast.find(c => c.name === line.speaker)!;
      if ((member.provider ?? 'fish') !== 'fish') {
        if (!this.providers) throw new Error('This service has no installed dollar speech provider.');
        return {line, member, args: null, quote: undefined, cost: 0};
      }
      const args = speechArguments(
        line.text,
        member,
        tool!.inputSchema,
        episode.pronunciations || [],
        episode.show.renderWrapper ?? null,
        fishSend,
      );
      if (!validate!(args))
        throw new Error(`Fish rejected the planned arguments for ${line.speaker}: ${JSON.stringify(validate!.errors)}`);
      const quote = cachedQuote(this.store.db, args),
        reused = reuseTakes && !!this.store.reusableFish(args, episode.show.id),
        cost = reused ? 0 : (quote ?? fishCallEstimate(args, {billedFields, pvc: pvc.has(fishVoiceOf(args))}));
      return {line, member, args, quote, cost};
    });
    this.store.db
      .transaction(() => {
        // An archive or delete that landed while the Fish schema was read wins: nothing is queued.
        this.assertMayStart(id, 'generating');
        // Limits and usage may have changed during schema discovery. Select and reserve together.
        const selected = selectLines(
          prepared,
          options,
          this.store.fishRemaining(episode.show.id),
          (needed, available, lines) =>
            insufficientCredits(needed, available, {
              lines,
              creditLimit: this.store.fishLimit(),
              showCreditLimit: this.store.showFishLimit(episode.show.id),
              partial: options.maxCredits !== undefined,
            }),
        );
        options.gate?.(
          episode,
          selected.map(s => s.line),
        );
        // A concurrent call may have queued some of these lines already: never queue a line twice.
        const queued = new Set(
          (this.store.db.query('SELECT line FROM episode_lines WHERE episode=?').all(id) as {line: string}[]).map(
            r => r.line,
          ),
        );
        const refs = Object.fromEntries(episode.cues.flatMap(c => (c.music?.id ? [[c.music.ref, c.music.id]] : [])));
        if (!queued.size && Object.keys(refs).length) {
          // A hide while awaiting the provider schema wins over a new selection.
          if (Object.values(refs).some(track => this.music?.isHidden(track)))
            throw new Conflict('A music track was hidden. Refresh the draft before generating.', {
              code: 'track_hidden',
            });
          // Freeze music references so later library imports never re-point a generated episode's cues.
          const stored = this.stored(id);
          this.store.db
            .query('UPDATE episodes SET data=? WHERE id=?')
            .run(JSON.stringify({...stored, musicRefs: refs}), id);
        }
        const added: string[] = [];
        for (const {line, member, args, quote} of selected) {
          if (queued.has(line.id)) continue;
          const key = `episode:${id}:${line.id}`,
            job = args
              ? this.store.enqueue(args, key, undefined, {
                  billedFields,
                  show: episode.show.id,
                  reuse: reuseTakes,
                  quote,
                })
              : this.providers!.enqueue(id, line.id, key, line.text, member, '', episode.pronunciations || []);
          this.store.db.query('INSERT INTO episode_lines VALUES (?,?,?)').run(id, line.id, job.id);
          this.takes.record(id, line.id, job.id, line.text, '');
          added.push(line.id);
        }
        if (!added.length) return;
        this.store.event(id, 'episode_queued');
        const left = open.filter(l => !queued.has(l.id) && !added.includes(l.id)).map(l => l.id);
        if (left.length)
          this.store.db.query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)').run(
            id,
            'generation_partial',
            id,
            JSON.stringify({
              queued: added,
              notQueued: left,
              ...(options.lines ? {lines: options.lines} : {}),
              ...(options.maxCredits === undefined ? {} : {maxCredits: options.maxCredits}),
            }),
            Date.now(),
          );
      })
      .immediate();
    return this.episode(id);
  }
  /** DEV-43: refuses new paid or provider work on a deleted or archived episode (`episode_archived`). */
  /** DEV-43: the archive fields of an episode read; the holds only when archived (as in the list). */
  archiveDetail(id: string) {
    const fields = archiveFields(this.archives.state(id));
    return {
      ...fields,
      heldCredits: fields.archived ? heldCredits(this.store.db, id) : null,
      heldProviderMicroUSD: fields.archived ? heldProviderMicroUSD(this.store.db, id) : null,
    };
  }
  /** DEV-43: an agent's write after an await re-checks the archive in the turn that writes. */
  assertAgentMayChange(id: string) {
    assertAgentMayChange(this.store.db, id);
  }
  assertMayStart(id: string, action: string) {
    assertMayStart(this.store.db, id, action);
  }
  resume(id: string) {
    return this.store.db.transaction(() => {
      this.assertMayStart(id, 'resuming');
      const episode = this.episode(id);
      if (episode.status === 'draft') throw new Error('Generate the reviewed draft first.');
      const failed = episode.lines.filter(l => l.status === 'failed');
      // Only continue already paid work with a retained task or audio URL. Never resubmit an ambiguous call.
      const recover = failed.map(line => {
        const job = this.store.job(line.jobId);
        let hasAudio = false;
        try {
          const result = unpack(JSON.parse(job.result || 'null')),
            payload = result?.data || result;
          hasAudio = !!(payload?.audio_url || payload?.audio?.audio_url);
        } catch {}
        if (!hasAudio && !job.task_id)
          throw new Error(
            'A failed line has no recoverable result. Request and adopt a replacement take before resuming.',
          );
        return {job, status: hasAudio ? 'downloading' : 'waiting'};
      });
      if (episode.lines.some(l => l.status === 'needs_review'))
        throw new Error(
          'Inspect Fish history for uncertain submissions. Adopt a completed replacement take before resuming. No generation was resubmitted.',
        );
      for (const {job, status} of recover)
        this.store.update(job.id, status, {retry_count: 0, next_attempt: 0, poll_started: Date.now()});
      for (const line of episode.lines.filter(l => l.status === 'held'))
        this.store.update(line.jobId, 'queued', {retry_count: 0, next_attempt: 0});
      this.store.event(id, 'episode_resumed');
      return this.episode(id);
    })();
  }
  reconcileDelivery(id: string, raw: unknown) {
    const input = z
      .object({clientId: z.string().min(1).max(160), deliveryId: z.string().min(1).max(160), payload: z.unknown()})
      .strict()
      .parse(raw);
    return this.store.db.transaction(() => {
      const stored = this.store.db
        .query('SELECT payload,created FROM episode_delivery_receipts WHERE episode=? AND client=? AND id=?')
        .get(id, input.clientId, input.deliveryId) as {payload: string; created: number} | null;
      if (stored) {
        const parsed = feedbackInput.safeParse(input.payload);
        if (stored.payload !== JSON.stringify(parsed.success ? parsed.data : input.payload))
          return {status: 'retired', deliveryId: input.deliveryId, created: 0, conflict: true};
        return {status: 'delivered', deliveryId: input.deliveryId, created: stored.created, conflict: false};
      }
      // Fence an absent ID atomically: even a delayed POST cannot deliver it later.
      this.store.set(retiredKey(id, input.clientId, input.deliveryId), true);
      return {status: 'retired', deliveryId: input.deliveryId, created: 0, conflict: false};
    })();
  }
  private nextNoteSeq(id: string) {
    const seq = (this.store.get<number>(noteSeqKey(id)) ?? 0) + 1;
    this.store.set(noteSeqKey(id), seq);
    return seq;
  }
  /** Insert a shared marker in the caller's queue transaction. No device delivery, timeline or audio was made. */
  insertSuggestion(
    episode: string,
    note: {id: string; at: number; end: number; comment: string; anchor?: NoteAnchor},
    now: number,
  ) {
    const clientId = 'review-suggestions';
    const {id, at, end, comment} = note;
    if (
      this.store.db
        .query(
          "SELECT 1 FROM episode_feedback_v2 WHERE episode=? AND (json_extract(data,'$.entityId')=? OR (client=? AND note=?))",
        )
        .get(episode, id, clientId, id)
    )
      throw new Conflict('The suggestion ID already belongs to a note.', {code: 'note_id_conflict'});
    this.store.db.query('INSERT INTO episode_feedback_v2 VALUES (?,?,?,?)').run(
      episode,
      clientId,
      id,
      JSON.stringify({
        id,
        entityId: id,
        anchor: note.anchor,
        at,
        end,
        comment,
        kind: 'fix',
        version: 1,
        deleted: false,
        clientId,
        updatedBy: clientId,
        seq: this.nextNoteSeq(episode),
        updated: now,
        localRevision: 0,
        status: 'marked_for_review',
      }),
    );
  }
  feedback(id: string, raw: unknown) {
    try {
      this.stored(id);
    } catch (error) {
      if ((error as Error).message === 'Episode not found.') throw new DeliveryRejection('Episode not found.', 404);
      throw error;
    }
    const input = feedbackInput.parse(raw);
    return this.store.db.transaction(() => {
      const existing = input.deliveryId
        ? (this.store.db
            .query('SELECT payload,created FROM episode_delivery_receipts WHERE episode=? AND client=? AND id=?')
            .get(id, input.clientId, input.deliveryId) as {payload: string; created: number} | null)
        : null;
      if (existing) {
        if (existing.payload !== JSON.stringify(input))
          throw new DeliveryRejection('This delivery ID belongs to a different review package.');
        return {ok: true, count: input.notes.length, deliveryId: input.deliveryId, created: existing.created};
      }
      if (input.deliveryId && this.store.get(retiredKey(id, input.clientId, input.deliveryId)))
        throw new DeliveryRejection('This package was retired without delivery. Prepare a new package.', 410);
      if (input.timeline)
        this.store.db
          .query('INSERT OR REPLACE INTO episode_reviews_v2 VALUES (?,?,?,?)')
          .run(
            id,
            input.clientId,
            input.revision,
            JSON.stringify({clientId: input.clientId, revision: input.revision, timeline: input.timeline}),
          );
      for (const note of input.notes) {
        if (note.end < note.at) throw new DeliveryRejection('A note range must end after it starts.');
        for (const ref of note.anchor?.references || [])
          if (ref.sourceEnd < ref.sourceStart) throw new DeliveryRejection('Invalid note source range.');
        // A note keeps one row however many devices edit it: a device that took the note from another
        // (GET /notes) sends it under its own client and local id, but with the same entityId.
        const shared = note.entityId
          ? (this.store.db
              .query(
                "SELECT client,note,data FROM episode_feedback_v2 WHERE episode=? AND json_extract(data,'$.entityId')=? ORDER BY rowid LIMIT 1",
              )
              .get(id, note.entityId) as {client: string; note: string; data: string} | null)
          : null;
        const previous =
          shared ??
          (this.store.db
            .query('SELECT client,note,data FROM episode_feedback_v2 WHERE episode=? AND client=? AND note=?')
            .get(id, input.clientId, note.id) as {client: string; note: string; data: string} | null);
        const stored = previous ? JSON.parse(previous.data) : undefined;
        if (stored && (stored.version || 0) > note.version) continue;
        // A device without the suggestion's source revision can still edit its comment.
        // Keep the original capture on the service for devices with that history.
        const incoming =
          stored?.clientId === 'review-suggestions' && stored.anchor && !note.anchor
            ? {...note, anchor: stored.anchor}
            : note;
        const content = (n: any) => JSON.stringify([n.at, n.end, n.kind, n.comment, !!n.deleted, n.anchor || null]);
        if (stored && note.version > 0 && stored.version === note.version && content(stored) === content(incoming))
          continue;
        // The same version with other content from the same device is a bug; from another device it is
        // two edits made before either saw the other's, and the later arrival wins.
        if (
          stored &&
          note.version > 0 &&
          stored.version === note.version &&
          (stored.updatedBy ?? stored.clientId) === input.clientId
        )
          throw new DeliveryRejection(
            'Review note version conflict. Preserve both versions and reconcile before sending.',
          );
        const seq = this.nextNoteSeq(id);
        this.store.db.query('INSERT OR REPLACE INTO episode_feedback_v2 VALUES (?,?,?,?)').run(
          id,
          previous?.client ?? input.clientId,
          previous?.note ?? note.id,
          JSON.stringify({
            ...incoming,
            id: stored?.id ?? note.id,
            clientId: stored?.clientId ?? input.clientId,
            updatedBy: input.clientId,
            seq,
            updated: Date.now(),
            localRevision: input.revision,
            status: note.deleted ? 'withdrawn' : 'marked_for_review',
          }),
        );
      }
      const created = Date.now();
      if (input.deliveryId)
        this.store.db
          .query('INSERT INTO episode_delivery_receipts VALUES (?,?,?,?,?)')
          .run(id, input.clientId, input.deliveryId, JSON.stringify(input), created);
      this.store.event(id, 'review_sent_to_agent');
      return {ok: true, count: input.notes.length, deliveryId: input.deliveryId || '', created};
    })();
  }
  /**
   * The episode's review notes as every device should show them: one per note (by entityId), withdrawn
   * ones included so a delete reaches the other devices. `seq` grows with each change, so a device can
   * tell which notes changed since it last looked. Round 6 #6, for agents: each note's lineId and `empty` (no
   * comment), `counts` and `emptyClusters` over every note, and `commentedOnly`, which the devices never ask for
   * (a note commented later still reaches them).
   */
  episodeNotes(id: string, {commentedOnly = false}: {commentedOnly?: boolean} = {}) {
    this.stored(id);
    const notes = (
      this.store.db.query('SELECT data FROM episode_feedback_v2 WHERE episode=? ORDER BY rowid').all(id) as {
        data: string;
      }[]
    )
      .map(r => JSON.parse(r.data))
      .filter(n => typeof n.entityId === 'string')
      .map(n => ({
        entityId: n.entityId as string,
        at: n.at as number,
        end: n.end as number,
        kind: n.kind as string,
        comment: n.comment as string,
        version: (n.version ?? 0) as number,
        deleted: !!n.deleted,
        anchor: n.anchor ?? null,
        seq: (n.seq ?? 0) as number,
        updatedBy: (n.updatedBy ?? n.clientId ?? '') as string,
        lineId: noteLine(n),
        empty: isEmptyNote(n),
      }));
    const summary = noteSummary(notes.map(n => ({...n, id: n.entityId})));
    return {
      notes: commentedOnly ? notes.filter(n => !n.empty) : notes,
      seq: this.store.get<number>(noteSeqKey(id)) ?? 0,
      ...summary,
    };
  }
  /** Where the person last was in this episode, on whichever device: the hand-off between devices. */
  listening(id: string) {
    this.stored(id);
    return {listening: this.store.get<ListeningSpot>(listeningKey(id)) ?? null};
  }
  setListening(id: string, raw: unknown) {
    this.stored(id);
    // Device clocks differ; the service's clock orders the hand-off, and the latest report wins.
    const spot: ListeningSpot = {...listeningInput.parse(raw), updated: Date.now()};
    this.store.set(listeningKey(id), spot);
    return {listening: spot};
  }
}
