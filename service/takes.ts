import {stableJSON} from '../studio/stable-json';
import {z} from 'zod';
import {compiledValidator} from './schema-cache';
import type {Production} from './production';
import {fishSendIssue, sentTextIssues, speechArguments} from '../studio/script';
import {fishBilledFields} from './fish-credits';
import {Invalid} from './errors';
import {
  directionIssue,
  directionSupport,
  effectiveFishModel,
  suggestInlineDirection,
} from '../studio/model-capabilities';
import {normalizeCastModel} from '../studio/script';
import {spliceFiles} from './splice';
import {LEGACY_LINE_RECORD} from './worker';
import {join, resolve} from 'node:path';
import {peakBins, type Project} from '../studio/model';
import {addLiveColumns} from './migrations';
import {existsSync} from 'node:fs';

import {redact} from './log';

/** Who adopted a take, recorded in the episode's agent activity log. */
export type Adopter = {kind: 'owner'} | {kind: 'agent'; id: string; label: string};
export type ProviderError = {status?: number; code?: string; message: string};
const ERROR_BOUND = 2048,
  RESPONSE_BOUND = 32 * 1024;
/** Redacts credentials and paths (`redact`) and signed URL query strings from provider text. */
export const sanitizeProviderText = (text: string) =>
  redact(text).replace(/(https?:\/\/[^\s"'?#]+)\?[^\s"'#]*/g, '$1?[redacted]');
function sanitizeValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return sanitizeProviderText(value);
  if (!value || typeof value !== 'object' || depth > 32) return value;
  if (Array.isArray(value)) return value.map(v => sanitizeValue(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeValue(v, depth + 1)]));
}
const clip = (text: string, bound: number) => (text.length > bound ? text.slice(0, bound - 1) + '…' : text);
/** The provider's own refusal or error, read from a retained response, else the job's error text. */
export function providerErrorOf(receipt: unknown, fallback: string | null | undefined): ProviderError | null {
  const candidates: Record<string, unknown>[] = [],
    texts: string[] = [];
  const consider = (value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const v = value as Record<string, unknown>;
      candidates.push(v);
      for (const key of ['data', 'error', 'detail']) {
        const inner = v[key];
        if (inner && typeof inner === 'object' && !Array.isArray(inner))
          candidates.push(inner as Record<string, unknown>);
      }
    }
  };
  const r = receipt as Record<string, unknown> | null | undefined;
  if (r && typeof r === 'object') {
    consider(r.structuredContent);
    for (const item of Array.isArray(r.content) ? r.content : [])
      if (item && typeof item === 'object' && (item as {type?: unknown}).type === 'text') {
        const text = String((item as {text?: unknown}).text ?? '');
        texts.push(text);
        try {
          consider(JSON.parse(text));
        } catch {}
      }
    if (!('content' in r) && !('structuredContent' in r)) consider(r);
  }
  let status: number | undefined, code: string | undefined, message: string | undefined;
  for (const c of candidates) {
    for (const key of ['status', 'statusCode', 'status_code', 'http_status', 'code'])
      if (status === undefined && typeof c[key] === 'number') status = c[key] as number;
    for (const key of ['code', 'error_code', 'type', 'reason'])
      if (code === undefined && typeof c[key] === 'string' && (c[key] as string).length <= 120) code = c[key] as string;
    for (const key of ['message', 'error', 'detail', 'error_message', 'msg'])
      if (message === undefined && typeof c[key] === 'string' && c[key]) message = c[key] as string;
  }
  const text = texts.filter(Boolean).join('\n');
  message ??= (r && typeof r === 'object' && r.isError ? text : '') || fallback || text;
  if (!message && status === undefined && code === undefined) return null;
  return {
    ...(status === undefined ? {} : {status}),
    ...(code === undefined ? {} : {code: sanitizeProviderText(code)}),
    message: clip(sanitizeProviderText(message || 'The provider gave no reason.'), ERROR_BOUND),
  };
}
const retakeInput = z
  .object({
    lineId: z.string().min(1).max(40),
    requestKey: z.string().min(1).max(80),
    text: z.string().trim().min(1).max(100000),
    direction: z.string().trim().max(4000).default(''),
    options: z
      .record(z.unknown())
      .refine(v => JSON.stringify(v).length <= 8192, 'Passage controls exceed their bound.')
      .default({}),
    confirmUncertain: z.boolean().default(false),
    /** W11 span retake: replace only these characters of the adopted take's text. */
    range: z
      .object({startChar: z.number().int().min(0), endChar: z.number().int().min(1)})
      .strict()
      .optional(),
    /** W11 span retake: replace only this sentence (0-based) of the adopted take's text. */
    sentence: z.number().int().min(0).max(5000).optional(),
    /** Seconds in the adopted take where the span starts and ends (when no word timings exist). */
    sourceStart: z.number().min(0).max(7200).optional(),
    sourceEnd: z.number().min(0).max(7200).optional(),
  })
  .strict();
type RetakeInput = z.infer<typeof retakeInput>;
/** A span retake's stored splice (`take_splices`). */
export type Splice = {
  job: string;
  base: string;
  startChar: number;
  endChar: number;
  sourceStart: number;
  sourceEnd: number;
  span: string;
  timing: 'words' | 'agent';
  spec: string;
};
/** Timed words of a take's recording, when a provider transcription with word timings exists. */
export type TakeWords = (episode: string, job: string) => {text: string; start: number; end: number}[] | null;
/** Sentence character ranges: each ends after its terminal punctuation (and closing quotes), trimmed. */
export function sentenceRanges(text: string): {startChar: number; endChar: number; text: string}[] {
  const out: {startChar: number; endChar: number; text: string}[] = [],
    pattern = /[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)/g;
  for (const m of text.matchAll(pattern)) {
    const lead = m[0].length - m[0].trimStart().length,
      body = m[0].trim();
    if (body) out.push({startChar: m.index + lead, endChar: m.index + lead + body.length, text: body});
  }
  return out;
}
const spanSpec = (input: RetakeInput) =>
  input.range === undefined && input.sentence === undefined
    ? ''
    : stableJSON({
        text: input.text,
        range: input.range ?? null,
        sentence: input.sentence ?? null,
        sourceStart: input.sourceStart ?? null,
        sourceEnd: input.sourceEnd ?? null,
      });
const normalWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, '');
/**
 * DEV-41: the dictionary a Fish take was sent with (`jobs.args.pronunciation_dictionary`), else null.
 * `verified` is always false: Fish skips an id or version it can't resolve and still returns audio.
 */
export function sentDictionary(raw: unknown): {id: string; version: string; verified: false} | null {
  try {
    const refs = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const ref = Array.isArray(refs) ? refs[0] : undefined;
    return ref && typeof ref.id === 'string' && typeof ref.version === 'string'
      ? {id: ref.id, version: ref.version, verified: false}
      : null;
  } catch {
    return null;
  }
}
export class Takes {
  /** DEV-44: set by the service (SyncApi.adoptOnLive): MCP adoptions land on the live episode. */
  liveAdopt?: (
    episode: string,
    adoptions: {lineId: string; takeId: string; expectedTakeId?: string}[],
    requestKey: string | undefined,
    by: Adopter,
  ) => Promise<Record<string, unknown>>;
  constructor(public production: Production) {
    const db = production.store.db;
    db.exec(`CREATE TABLE IF NOT EXISTS episode_takes(job TEXT PRIMARY KEY,episode TEXT NOT NULL,line TEXT NOT NULL,text TEXT NOT NULL,direction TEXT NOT NULL,created INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS retake_fences(key TEXT PRIMARY KEY,episode TEXT NOT NULL,line TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS retake_controls(job TEXT PRIMARY KEY,settings TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS episode_audio_revisions(episode TEXT PRIMARY KEY,revision INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS take_adoptions(id INTEGER PRIMARY KEY,episode TEXT NOT NULL,line TEXT NOT NULL,previous TEXT NOT NULL,adopted TEXT NOT NULL,created INTEGER NOT NULL);`);
    db.exec(
      `INSERT OR IGNORE INTO episode_takes SELECT j.id,l.episode,l.line,json_extract(j.args,'$.text'),'',j.created FROM episode_lines l JOIN jobs j ON j.id=l.job;`,
    );
    addLiveColumns(db);
  }
  /**
   * DEV-44: a succeeded take of a line as the asset a live timeline plays (the same id, source and length
   * `episodeProject` gives it), and the WAV to register as sync audio.
   */
  liveTake(id: string, lineId: string, takeId: string) {
    const store = this.production.store,
      ep = this.production.episode(id),
      line = ep.lines.find(l => l.id === lineId);
    if (!line) throw new Invalid('Episode line not found.', {code: 'line_not_found'});
    const row = store.db
        .query('SELECT text FROM episode_takes WHERE episode=? AND line=? AND job=?')
        .get(id, lineId, takeId) as {text: string} | null,
      job = store.job(takeId);
    if (!row || job?.status !== 'succeeded')
      throw new Invalid('Only a completed take from this episode line can be adopted.', {code: 'take_not_adoptable'});
    const project = JSON.parse(job.result!).project as {duration: number; peaks: number[]};
    return {
      lineId,
      takeId,
      previous: line.jobId,
      text: row.text || line.text,
      asset: {
        id: line.originalJobId !== takeId ? `${line.id}@${takeId}` : line.id,
        src: `app:/data/${takeId}.wav`,
        duration: project.duration,
        bins: peakBins(project.peaks, project.duration),
      },
      path: join(store.dir, takeId + '.wav'),
    };
  }
  /**
   * DEV-44: the live timeline decides which take each line plays. Every line whose clip (the clip with the line's
   * id) plays a succeeded take of that line now uses it: the take counter goes up once per changed line, and each
   * change is recorded like an adoption. Split pieces and removed lines keep their production default.
   * `previous` (the live version this one replaced): only clips whose recording changed since it are followed,
   * so a take adopted in production alone is not undone by an unrelated live edit. Returns the lines that changed.
   */
  followLive(id: string, project: Project, by?: Adopter, previous?: Project | null) {
    const store = this.production.store,
      db = store.db;
    return db.transaction(() => {
      const lines = new Map(
          (db.query('SELECT line,job FROM episode_lines WHERE episode=?').all(id) as {line: string; job: string}[]).map(
            r => [r.line, r.job],
          ),
        ),
        owners = new Map(
          (db.query('SELECT job,line FROM episode_takes WHERE episode=?').all(id) as {job: string; line: string}[]).map(
            r => [r.job, r.line],
          ),
        ),
        sources = new Map(project.assets.map(a => [a.id, a.src])),
        before = previous
          ? new Map(
              previous.segments.map(c => [c.id, previous.assets.find(a => a.id === c.assetId)?.src ?? ''] as const),
            )
          : null,
        changed: {lineId: string; previous: string; adopted: string}[] = [];
      let revision = this.revision(id);
      for (const clip of project.segments) {
        const match = /^app:\/data\/([a-f0-9-]{36})\.wav$/i.exec(sources.get(clip.assetId) ?? ''),
          job = match?.[1];
        if (!job || owners.get(job) !== clip.id) continue;
        if (before && before.get(clip.id) === sources.get(clip.assetId)) continue;
        const current = lines.get(clip.id);
        if (current === undefined || current === job || store.job(job)?.status !== 'succeeded') continue;
        revision++;
        db.query('UPDATE episode_lines SET job=? WHERE episode=? AND line=?').run(job, id, clip.id);
        db.query('INSERT INTO take_adoptions(episode,line,previous,adopted,created,revision) VALUES (?,?,?,?,?,?)').run(
          id,
          clip.id,
          current,
          job,
          Date.now(),
          revision,
        );
        if (by)
          db.query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)').run(
            id,
            'take_adopted',
            job,
            JSON.stringify({lineId: clip.id, previous: current, adopted: job, by}),
            Date.now(),
          );
        lines.set(clip.id, job);
        changed.push({lineId: clip.id, previous: current, adopted: job});
      }
      if (changed.length) {
        db.query('INSERT OR REPLACE INTO episode_audio_revisions VALUES (?,?)').run(id, revision);
        store.event(id, 'take_adopted');
      }
      return changed;
    })();
  }
  revision(id: string): number {
    return (
      (
        this.production.store.db.query('SELECT revision FROM episode_audio_revisions WHERE episode=?').get(id) as {
          revision: number;
        } | null
      )?.revision || 0
    );
  }
  current(job: string): {id: string; text: string; direction: string} | undefined {
    const row = this.production.store.db
      .query('SELECT job AS id,text,direction FROM episode_takes WHERE job=?')
      .get(job) as {id: string; text: string; direction: string} | null;
    return row || undefined;
  }
  controls(job: string) {
    return (
      (
        this.production.store.db.query('SELECT settings FROM retake_controls WHERE job=?').get(job) as {
          settings: string;
        } | null
      )?.settings ?? '{}'
    );
  }
  record(
    episode: string,
    line: string,
    job: string,
    text: string,
    direction: string,
    options: Record<string, unknown> = {},
  ) {
    this.production.store.db.query('INSERT OR IGNORE INTO retake_controls VALUES (?,?)').run(job, stableJSON(options));
    this.production.store.db
      .query('INSERT OR IGNORE INTO episode_takes VALUES (?,?,?,?,?,?)')
      .run(job, episode, line, text, direction, Date.now());
  }
  /** Optional source of word timings for a take's recording (provider transcriptions). */
  words?: TakeWords;
  splice(job: string): Splice | null {
    const row = this.production.store.db.query('SELECT * FROM take_splices WHERE job=?').get(job) as {
      job: string;
      base: string;
      start_char: number;
      end_char: number;
      source_start: number;
      source_end: number;
      span: string;
      timing: 'words' | 'agent';
      spec: string;
    } | null;
    return row
      ? {
          job: row.job,
          base: row.base,
          startChar: row.start_char,
          endChar: row.end_char,
          sourceStart: row.source_start,
          sourceEnd: row.source_end,
          span: row.span,
          timing: row.timing,
          spec: row.spec,
        }
      : null;
  }
  /** Whether an existing take answers this request exactly (same key → same content). */
  private sameRequest(
    existing: {job: string; episode: string; line: string; text: string; direction: string},
    id: string,
    input: RetakeInput,
  ) {
    const splice = this.splice(existing.job),
      spec = spanSpec(input);
    return (
      existing.episode === id &&
      existing.line === input.lineId &&
      existing.direction === input.direction &&
      this.controls(existing.job) === stableJSON(input.options) &&
      (splice ? splice.spec === spec : !spec && existing.text === input.text)
    );
  }
  /**
   * Plans a span retake against the adopted take: the characters it replaces, the full take text
   * after the splice, and where the span sits in the adopted recording (word timings, else the
   * agent's sourceStart/sourceEnd).
   */
  private spanPlan(id: string, input: RetakeInput, line: {jobId: string; status: string}) {
    if (input.range !== undefined && input.sentence !== undefined)
      throw new Invalid('Pass range or sentence, not both.', {code: 'conflicting_arguments'});
    if ((input.sourceStart === undefined) !== (input.sourceEnd === undefined))
      throw new Invalid('Pass sourceStart and sourceEnd together.', {code: 'invalid_range'});
    const job = this.production.store.job(line.jobId);
    if (job?.status !== 'succeeded' || !existsSync(resolve(this.production.store.dir, `${job.id}.wav`)))
      throw new Invalid('A span retake patches the adopted take; wait until it has finished.', {code: 'not_ready'});
    const base = this.current(job.id)?.text ?? JSON.parse(job.result!).project.segments?.[0]?.text ?? '',
      duration = JSON.parse(job.result!).project.duration as number;
    let startChar: number, endChar: number;
    if (input.sentence !== undefined) {
      const sentences = sentenceRanges(base),
        picked = sentences[input.sentence];
      if (!picked)
        throw new Invalid(
          `The adopted take has ${sentences.length} sentences (0–${sentences.length - 1}): ${sentences
            .slice(0, 50)
            .map((s, i) => `${i}: “${s.text.slice(0, 60)}”`)
            .join(' ')}`,
          {code: 'unknown_sentence'},
        );
      ({startChar, endChar} = picked);
    } else {
      ({startChar, endChar} = input.range!);
      if (endChar <= startChar || endChar > base.length)
        throw new Invalid(`Use a character range inside the adopted take's ${base.length}-character text.`, {
          code: 'invalid_range',
        });
    }
    let sourceStart = input.sourceStart,
      sourceEnd = input.sourceEnd,
      timing: Splice['timing'] = 'agent';
    if (sourceStart === undefined) {
      const words = this.words?.(id, job.id) ?? null,
        // Delivery tags ([direction], <slow>…</slow>) are not spoken: blank them, keeping positions.
        spoken = base.replace(/\[[^\]\n]*\]|<\/?[a-z][^>\n]*>/gi, (tag: string) => ' '.repeat(tag.length)),
        tokens = [...spoken.matchAll(/\S+/g)].map(m => ({
          start: m.index!,
          end: m.index! + m[0].length,
          word: normalWord(m[0]),
        }));
      const aligned =
        words &&
        words.length === tokens.length &&
        tokens.every(
          (t, i) =>
            t.word === normalWord(words[i].text) && Number.isFinite(words[i].start) && words[i].end >= words[i].start,
        );
      if (!aligned)
        throw new Invalid(
          'No word timings match the adopted take, so pass sourceStart and sourceEnd: the seconds in the adopted take where the replaced span starts and ends.',
          {code: 'timing_required'},
        );
      const first = tokens.findIndex(t => t.end > startChar),
        last = tokens.findLastIndex(t => t.start < endChar);
      if (first < 0 || last < first)
        throw new Invalid('The range covers no words of the adopted take.', {code: 'invalid_range'});
      sourceStart = words![first].start;
      sourceEnd = words![last].end;
      timing = 'words';
    }
    if (sourceEnd! <= sourceStart || sourceEnd! > duration + 0.001)
      throw new Invalid(
        `Use a span inside the adopted take's ${duration.toFixed(3)} s, with sourceEnd after sourceStart.`,
        {code: 'invalid_range'},
      );
    return {
      base: job.id,
      startChar,
      endChar,
      sourceStart,
      sourceEnd: Math.min(sourceEnd!, duration),
      timing,
      full: base.slice(0, startChar) + input.text + base.slice(endChar),
    };
  }
  private recordSplice(job: string, plan: ReturnType<Takes['spanPlan']>, input: RetakeInput) {
    this.production.store.db
      .query('INSERT OR IGNORE INTO take_splices VALUES (?,?,?,?,?,?,?,?,?)')
      .run(
        job,
        plan.base,
        plan.startChar,
        plan.endChar,
        plan.sourceStart,
        plan.sourceEnd,
        input.text,
        plan.timing,
        spanSpec(input),
      );
  }
  /**
   * Worker hook: when `job` is a span retake, splice its freshly processed span audio (at `wav`)
   * into the take it patches. Returns the take's metadata and full text; other jobs pass through.
   */
  async finishAudio(job: {id: string}, wav: string, metadata: {duration: number; peaks: number[]}) {
    const splice = this.splice(job.id);
    if (!splice) return {metadata};
    const base = resolve(this.production.store.dir, `${splice.base}.wav`);
    if (!existsSync(base)) throw new Error('The take this span patches is no longer retained.');
    // DEV-48: a retake spliced before DEV-48 and repaired now keeps its hard joins, so it comes back as stored.
    const legacy = this.production.store.get<boolean>(LEGACY_LINE_RECORD + job.id) === true,
      result = await spliceFiles(base, wav, splice.sourceStart, splice.sourceEnd, legacy ? 'hard' : 'faded');
    return {metadata: result.metadata, text: this.current(job.id)?.text, layout: result.layout};
  }
  /**
   * The schema `show`'s Fish lines are built against, without a network call: on MCP Fish's last discovered
   * text_to_speech schema (null before any discovery); on the API path (DEV-42) the HTTP API's.
   */
  fishSchema(show: string): Record<string, any> | null {
    return this.production.fishSpeech(show)?.schema ?? null;
  }
  list(id: string, lineId: string, limit = 3) {
    const ep = this.production.episode(id),
      line = ep.lines.find(l => l.id === lineId);
    if (!line) throw new Error('Episode line not found.');
    if (!Number.isInteger(limit) || limit < 0 || limit > 5000)
      throw new Error('Use a take limit from 0 (all) to 5,000.');
    const rows = this.production.store.db
      .query(
        "SELECT t.job AS id,t.text,t.direction,t.created,j.request_key,j.status,j.error,j.reserved,j.quoted,j.charged,j.result,json_extract(j.args,'$.pronunciation_dictionary') AS dictionary,json_extract(j.args,'$.fish_path') AS fish_path FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=? AND t.line=? ORDER BY t.created DESC,t.rowid DESC",
      )
      .all(id, lineId) as {
      id: string;
      text: string;
      direction: string;
      created: number;
      status: string;
      error: string | null;
      reserved: number;
      quoted: number | null;
      charged: number | null;
      result: string | null;
      request_key: string;
      dictionary: string | null;
      fish_path: string | null;
    }[];
    const member = ep.show.cast.find(c => c.name === line.speaker),
      provider = member?.provider ?? 'fish',
      // Round 6 #3: the model a retake sends and how it takes a direction (from the last discovered Fish schema).
      schema = provider === 'fish' ? this.fishSchema(ep.show.id) : null,
      model = provider === 'fish' ? effectiveFishModel(member && normalizeCastModel(member).model, schema) : null;
    return {
      episodeId: id,
      lineId,
      provider,
      model,
      directions: directionSupport(provider, model ?? undefined, schema),
      /** DEV-42: the Fish path a new retake of this line goes out on (the show's, else the global setting). */
      fishProvider: provider === 'fish' ? this.production.fishProviderOf(ep.show.id) : null,
      personality: member?.personality || '',
      audioRevision: this.revision(id),
      creditLimit: this.production.store.fishLimit(),
      showCreditLimit: ep.showCreditLimit,
      remaining: this.production.store.fishRemaining(ep.show.id),
      total: rows.length,
      takes: (limit ? rows.slice(0, limit) : rows).map(r => ({
        id: r.id,
        requestKey: r.request_key.startsWith(`retake:${id}:`) ? r.request_key.slice(`retake:${id}:`.length) : '',
        original: r.id === line.originalJobId,
        text: r.text,
        direction: r.direction,
        options: JSON.parse(this.controls(r.id)),
        created: r.created,
        status: r.status,
        error: r.error || '',
        reserved: r.reserved,
        quoted: r.quoted,
        charged: r.charged,
        duration: r.status === 'succeeded' ? JSON.parse(r.result!).project.duration : 0,
        adopted: r.id === line.jobId,
        ...this.audioLink(r.id, r.status),
        fishDictionary: sentDictionary(r.dictionary),
        /** DEV-42: the Fish path this take was submitted on (its job's arguments); null for other providers. */
        fishProvider: provider === 'fish' ? (r.fish_path === 'api' ? 'api' : 'mcp') : null,
        ...(r.status === 'failed' ? {providerError: this.providerError(r.id, r.result, r.error)} : {}),
        ...this.spliceView(r.id),
      })),
    };
  }
  /**
   * Where a take's audio is served (GET /v1/audio/{takeId}, with the owner's or an agent's bearer credential):
   * the same stored `<id>.wav` for every provider and Fish path. Null until the take has succeeded.
   */
  audioLink(job: string, status: string) {
    if (status !== 'succeeded') return {audioPath: null, audioUrl: null};
    const audioPath = `/v1/audio/${job}`,
      origin = this.production.origin;
    return {audioPath, audioUrl: origin ? new URL(audioPath, origin).href : audioPath};
  }
  /** The retained provider response for a job: the receipt the worker kept, else the job's stored result. */
  retained(job: string, result?: string | null): unknown {
    const receipt = this.production.store.get<unknown>('job.provider-receipt:' + job);
    if (receipt !== undefined) return receipt;
    const stored = result === undefined ? this.production.store.job(job)?.result : result;
    if (!stored) return undefined;
    try {
      return JSON.parse(stored);
    } catch {
      return stored;
    }
  }
  /** A failed take's readable reason (`{status?, code?, message}`), sanitized and bounded to about 2 KB. */
  providerError(job: string, result?: string | null, error?: string | null): ProviderError | null {
    return providerErrorOf(
      this.retained(job, result),
      error === undefined ? this.production.store.job(job)?.error : error,
    );
  }
  /**
   * The retained provider response of one take of `episode` (`takeId`, or `jobId` of a line), redacted and
   * bounded to about 32 KB. Never calls the provider.
   */
  response(episode: string, take: string) {
    const store = this.production.store,
      row = store.db
        .query(
          'SELECT line FROM episode_takes WHERE episode=? AND job=? UNION ALL SELECT line FROM episode_lines WHERE episode=? AND job=? LIMIT 1',
        )
        .get(episode, take, episode, take) as {line: string} | null,
      job = row ? store.job(take) : null;
    if (!row || !job) throw new Error('This take was not found in this episode. Call list_line_takes for its takes.');
    const retained = this.retained(take, job.result);
    let response: unknown = retained === undefined ? null : sanitizeValue(retained),
      text = JSON.stringify(response),
      truncated = false;
    if (Buffer.byteLength(text) > RESPONSE_BOUND) {
      truncated = true;
      text = Buffer.from(text).subarray(0, RESPONSE_BOUND).toString('utf8');
      response = null;
    }
    return {
      episodeId: episode,
      takeId: take,
      lineId: row.line,
      status: job.status,
      error: job.error ? clip(sanitizeProviderText(job.error), ERROR_BOUND) : '',
      providerError: job.status === 'failed' ? this.providerError(take, job.result, job.error) : null,
      ...this.audioLink(take, job.status),
      retained: retained !== undefined,
      response,
      truncated,
      ...(truncated ? {responseText: text} : {}),
    };
  }
  private spliceView(job: string) {
    const splice = this.splice(job);
    return splice
      ? {
          splice: {
            baseTakeId: splice.base,
            startChar: splice.startChar,
            endChar: splice.endChar,
            sourceStart: splice.sourceStart,
            sourceEnd: splice.sourceEnd,
            spanText: splice.span,
            timing: splice.timing,
          },
        }
      : {};
  }
  resolve(id: string, raw: unknown) {
    const v = z
        .object({lineId: z.string().min(1).max(40), requestKey: z.string().min(1).max(80)})
        .strict()
        .parse(raw),
      key = `retake:${id}:${v.requestKey}`;
    return this.production.store.db
      .transaction(() => {
        const ep = this.production.episode(id);
        if (!ep.lines.some(l => l.id === v.lineId)) throw new Error('Episode line not found.');
        const row = this.production.store.db
          .query('SELECT t.* FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE j.request_key=?')
          .get(key) as {episode: string; line: string} | null;
        if (row) {
          if (row.episode !== id || row.line !== v.lineId) throw new Error('This saved request names another passage.');
          return {delivered: true, fenced: false, panel: this.list(id, v.lineId, 0)};
        }
        this.production.store.db.query('INSERT OR IGNORE INTO retake_fences VALUES(?,?,?)').run(key, id, v.lineId);
        return {delivered: false, fenced: true, panel: this.list(id, v.lineId, 0)};
      })
      .immediate();
  }
  private assertUnfenced(key: string) {
    if (this.production.store.db.query('SELECT 1 FROM retake_fences WHERE key=?').get(key))
      throw new Error('This absent request was fenced during delivery recovery. Prepare a new request key.');
  }
  private requireSeparateAuthorization(id: string, lineId: string, confirmed: boolean) {
    if (
      !confirmed &&
      this.production.store.db
        .query(
          "SELECT 1 FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE t.episode=? AND t.line=? AND j.status='needs_review' LIMIT 1",
        )
        .get(id, lineId)
    )
      throw new Error(
        'A previous take submission may already have used credits. Inspect provider history; only the owner can authorize a separate paid retake.',
      );
  }
  /** `gate` (R6 #1, agent calls): checks the take's full text before anything is queued; replays skip it. */
  async request(
    id: string,
    raw: unknown,
    gate?: (episode: ReturnType<Production['episode']>, lineId: string, text: string) => void,
  ) {
    const input = retakeInput.parse(raw),
      key = `retake:${id}:${input.requestKey}`,
      store = this.production.store;
    const prior = store.db
      .query('SELECT t.* FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE j.request_key=?')
      .get(key) as {job: string; episode: string; line: string; text: string; direction: string} | null;
    if (prior) {
      if (!this.sameRequest(prior, id, input))
        throw new Error('Retake request key belongs to different content. Use a new request key.');
      return this.list(id, input.lineId, 0);
    }
    this.assertUnfenced(key);
    // DEV-43: refuse before anything is written or Fish is asked (a replayed key returned above).
    this.production.assertMayStart(id, 'requesting a retake');
    // Round 6: a new retake sends the show's live picks (a replayed key returned the original take above).
    const picks = this.production.livePronunciations(id),
      ep = this.production.episode(id),
      line = ep.lines.find(l => l.id === input.lineId);
    if (!line || !['succeeded', 'failed', 'needs_review'].includes(line.status))
      throw new Error('Wait for the original line to finish before requesting a retake.');
    const span = spanSpec(input) ? this.spanPlan(id, input, line) : null;
    if (!span && (input.sourceStart !== undefined || input.sourceEnd !== undefined))
      throw new Invalid('sourceStart and sourceEnd apply to a span retake: pass range or sentence too.', {
        code: 'invalid_range',
      });
    // The take's full text: a span retake keeps the rest of the adopted take's words.
    const takeText = span ? span.full : input.text;
    gate?.(ep, input.lineId, takeText);
    this.requireSeparateAuthorization(id, input.lineId, input.confirmUncertain);
    const baseMember = ep.show.cast.find(c => c.name === line.speaker)!,
      {model: takeModel, ...takeOptions} = input.options,
      // The pinned cast model reaches every take; a Fish retake may name another model for this passage only.
      member =
        (baseMember.provider ?? 'fish') === 'fish' && takeModel !== undefined
          ? {...baseMember, model: takeModel as string, options: {...baseMember.options, ...takeOptions}}
          : {...baseMember, options: {...baseMember.options, ...input.options}};
    if ((member.provider ?? 'fish') !== 'fish') {
      if (span) throw new Invalid('Span retakes are available for Fish voices only.', {code: 'unsupported'});
      if (!this.production.providers) throw new Error('This service has no installed dollar speech provider.');
      store.db
        .transaction(() => {
          this.assertUnfenced(key);
          const existing = store.db
            .query('SELECT t.* FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE j.request_key=?')
            .get(key) as {job: string; episode: string; line: string; text: string; direction: string} | null;
          if (existing) {
            if (!this.sameRequest(existing, id, input))
              throw new Error('Retake request key belongs to different content.');
            return;
          }
          this.production.assertMayStart(id, 'requesting a retake');
          this.requireSeparateAuthorization(id, input.lineId, input.confirmUncertain);
          const job = this.production.providers!.enqueue(
            id,
            input.lineId,
            key,
            input.text,
            member,
            input.direction,
            picks,
          );
          this.record(id, input.lineId, job.id, input.text, input.direction, input.options);
          store.event(id, 'retake_queued');
        })
        .immediate();
      return this.list(id, input.lineId, 0);
    }
    // DEV-42: the show's path (MCP or Fish's HTTP API) decides the schema; an API show needs its key first.
    const path = this.production.fishProviderOf(ep.show.id);
    this.production.assertFishPathReady(path);
    const speech = await this.production.fishSpeech(ep.show.id, {live: true}),
      tool = speech ? {inputSchema: speech.schema} : undefined;
    if (!tool) throw new Error('Fish speech generation is unavailable.');
    // DEV-41: a dictionary or latency Fish's live schema doesn't take refuses before anything is reserved.
    const fishSend = this.production.fishSendOf(id),
      sendIssue = fishSendIssue(tool.inputSchema as Record<string, any>, fishSend);
    if (sendIssue) throw new Invalid(sendIssue.message, {code: sendIssue.code});
    const args = speechArguments(input.text, member, tool.inputSchema, picks, ep.show.renderWrapper ?? null, fishSend);
    if (input.direction) {
      // Round 6 #3: the live schema says how this model takes a direction (instructions, else inline [tags]).
      const model = effectiveFishModel(normalizeCastModel(member).model, tool.inputSchema),
        support = directionSupport('fish', model, tool.inputSchema);
      if (support.mode === 'instructions')
        args.instructions = [args.instructions, input.direction].filter(Boolean).join('\n');
      else if (!directionIssue(input.direction, support)) args.text = `${input.direction}\n${args.text}`;
      else {
        const suggestedDirection = suggestInlineDirection(input.direction);
        throw new Invalid(
          `Fish ${model} takes inline delivery tags such as [tender] here, not a freeform direction (this model has no instructions field). ${suggestedDirection ? `Send direction "${suggestedDirection}" instead.` : 'Write the delivery as [tags] in direction, with paired tags such as <soft>…</soft> around the words in text.'} No generation was queued.`,
          {
            code: 'direction_needs_inline_tags',
            details: {provider: 'fish', model, mode: support.mode, suggestedDirection},
          },
        );
      }
    }
    const validate = compiledValidator(tool.inputSchema);
    if (!validate(args)) throw new Error(`Retake arguments do not match Fish: ${JSON.stringify(validate.errors)}`);
    // R3a: the text as sent (wrapper, respellings and any inline direction) must fit Fish's span and call limits.
    // The account limit comes from the MCP connection's balance; it governs MCP calls only.
    const sentIssues = sentTextIssues(
      String(args.text),
      `Line ${input.lineId} (${line.speaker})`,
      path === 'mcp' ? this.production.perCallTextLimit() : undefined,
    );
    if (sentIssues.length)
      throw new Invalid(`${sentIssues.join(' ')} No generation was queued.`, {code: 'text_too_long'});
    store.db
      .transaction(() => {
        this.assertUnfenced(key);
        const existing = store.db
          .query('SELECT t.* FROM episode_takes t JOIN jobs j ON j.id=t.job WHERE j.request_key=?')
          .get(key) as {job: string; episode: string; line: string; text: string; direction: string} | null;
        if (existing) {
          if (!this.sameRequest(existing, id, input))
            throw new Error('Retake request key belongs to different content.');
          return;
        }
        // An archive or delete that landed while the Fish schema was read wins: nothing is queued.
        this.production.assertMayStart(id, 'requesting a retake');
        this.requireSeparateAuthorization(id, input.lineId, input.confirmUncertain);
        const job = store.enqueue(args, key, undefined, {
          billedFields: fishBilledFields(tool.inputSchema),
          show: ep.show.id,
        });
        this.record(id, input.lineId, job.id, takeText, input.direction, input.options);
        if (span) this.recordSplice(job.id, span, input);
        store.event(id, span ? 'span_retake_queued' : 'retake_queued');
      })
      .immediate();
    return this.list(id, input.lineId, 0);
  }
  /**
   * DEV-44: the counter moves with every line's take (other lines, live edits), so the guard is per line:
   * refused only when this line's take changed after the counter the caller read.
   */
  assertLineUnchanged(id: string, lineId: string, expected: number) {
    const revision = this.revision(id);
    if (
      expected > revision ||
      (revision !== expected &&
        this.production.store.db
          .query('SELECT 1 FROM take_adoptions WHERE episode=? AND line=? AND (revision IS NULL OR revision>?)')
          .get(id, lineId, expected))
    )
      throw new Error(
        'Take conflict: another agent or device changed the cloud choice. Refresh and compare before publishing. Your local edits are unchanged.',
      );
  }
  /**
   * Selects a completed take for a line. Reversible: adopting the original or any other completed take
   * works the same way. `by`, when given, is recorded in the episode's agent activity log.
   */
  adopt(id: string, raw: unknown, by?: Adopter) {
    const input = z
        .object({
          lineId: z.string().min(1).max(40),
          takeId: z.string().uuid(),
          // DEV-44: optional. Apps on a live-editing service omit it: the take is also on the timeline they
          // share, and live decides (the newer edit wins). Given, the per-line guard below applies.
          expectedAudioRevision: z.number().int().nonnegative().optional(),
        })
        .strict()
        .parse(raw),
      store = this.production.store;
    return store.db.transaction(() => {
      const ep = this.production.episode(id),
        line = ep.lines.find(l => l.id === input.lineId);
      if (!line) throw new Error('Episode line not found.');
      const take = store.db
        .query('SELECT job FROM episode_takes WHERE episode=? AND line=? AND job=?')
        .get(id, input.lineId, input.takeId) as {job: string} | null;
      if (!take || store.job(take.job)?.status !== 'succeeded')
        throw new Error('Only a completed take from this episode line can be adopted.');
      if (line.jobId === input.takeId) return this.list(id, input.lineId, 0);
      const revision = this.revision(id);
      if (input.expectedAudioRevision !== undefined)
        this.assertLineUnchanged(id, input.lineId, input.expectedAudioRevision);
      store.db.query('UPDATE episode_lines SET job=? WHERE episode=? AND line=?').run(input.takeId, id, input.lineId);
      store.db.query('INSERT OR REPLACE INTO episode_audio_revisions VALUES (?,?)').run(id, revision + 1);
      store.db
        .query('INSERT INTO take_adoptions(episode,line,previous,adopted,created,revision) VALUES (?,?,?,?,?,?)')
        .run(id, input.lineId, line.jobId, input.takeId, Date.now(), revision + 1);
      store.event(id, 'take_adopted');
      if (by)
        store.db
          .query('INSERT INTO agent_activity(episode,kind,target,data,created) VALUES (?,?,?,?,?)')
          .run(
            id,
            'take_adopted',
            input.takeId,
            JSON.stringify({lineId: input.lineId, previous: line.jobId, adopted: input.takeId, by}),
            Date.now(),
          );
      return this.list(id, input.lineId, 0);
    })();
  }
}
