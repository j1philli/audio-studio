/**
 * Per-line speech checks (W12, item 11): a local, free speech recognizer transcribes each generated
 * line and the transcript is compared with the line's text (`line-compare.ts`): word error rate,
 * skipped and repeated words, tags read aloud and extra speech. No provider is called and no credit
 * or dollar is spent; OpenAI/xAI transcription stays a separate, paid, owner-authorized task.
 *
 * The recognizer is pluggable. Production uses whisper.cpp (`WhisperCpp`, installed in the image by
 * the Dockerfile with a pinned, sha256-checked model); tests use a fixture recognizer. Without one,
 * checks report `unavailable` and nothing is queued.
 *
 * Checks run in an in-process queue, one line at a time, keyed by (episode, line, take job): a take is
 * checked once, and a new take is a new check. A show opts in to automatic checks after each Fish line
 * succeeds with `checkLines: true` (save_show); `check_episode_lines` checks on demand.
 */
import {existsSync} from 'node:fs';
import {mkdir, readFile, rm} from 'node:fs/promises';
import {basename, join} from 'node:path';
import type {Store} from './store';
import type {Production} from './production';
import {runProcess} from './media';
import {
  compareLine,
  confirmFindings,
  locateTerms,
  needsConfirmation,
  type Heard,
  type HeardWord,
  type LineComparison,
} from './line-compare';
import {DomainError, NotFound} from './errors';
import {log} from './log';
import {defineTool, out, uuid as uuidArg, z, type ToolDefinition} from './mcp/registry';

/** A speech recognizer for one line of audio. `transcribe` receives the retained line recording. */
export interface Recognizer {
  readonly name: string;
  available(): boolean;
  /**
   * `prompt` biases recognition toward the given vocabulary (whisper.cpp's initial prompt). The line
   * check never prompts its verdict pass; only the separate name pass passes show terms. `variant: "confirm"`
   * (R4) decodes differently (whisper.cpp: greedy instead of beam search) to confirm a repeat or skip.
   */
  transcribe(
    path: string,
    options: {timeoutMs: number; work: string; prompt?: string; variant?: 'confirm'},
  ): Promise<Heard>;
}
/**
 * Result format of a stored check; checks stored before name passes (R3) are re-run on request. Version 3 (R4)
 * adds confirmation passes, sound-alike names and respelled terms; version 2 rows stay valid and are not re-run.
 */
export const LINE_CHECK_VERSION = 3;
/** Stored versions that need no re-run. */
const CURRENT_VERSIONS = new Set([2, LINE_CHECK_VERSION]);
/** Longest glossary prompt (characters); whisper.cpp keeps at most 224 prompt tokens. */
const PROMPT_CHARS = 700;
/**
 * A show term as heard in a line (R3 item 7). The verdict pass runs without a prompt; lines naming a
 * show term get a second pass prompted with the show's terms ("Glossary: …"), which spells names far
 * more often as written but can also write the expected name over a different one (measured in
 * docs/podbot-feedback-2026-11-19/round3/r3c-qa-names.md). So:
 * - `heard`: the unprompted pass spelled it as written;
 * - `mismatch`: even with the glossary the recognizer wrote another word (or nothing) there;
 * - `listen`: anything else (matched only with the glossary's help, or a close spelling).
 * No pass checks stress or phonemes: every name still needs a listen (`list_name_occurrences` clips).
 */
export type NameCheck = {
  term: string;
  expected: string;
  /** Unprompted (verdict) pass. */
  heard: string;
  match: 'exact' | 'near' | 'different' | 'missing';
  /** Glossary-prompted pass ('' and null when it did not run). */
  promptedHeard: string;
  promptedMatch: 'exact' | 'near' | 'different' | 'missing' | null;
  flag: 'heard' | 'listen' | 'mismatch';
  /** Seconds into the line's recording (prompted pass when it located the term, else the plain pass). */
  start: number | null;
  end: number | null;
};
/** Combines the two passes' occurrences of one show term (see NameCheck). */
export function nameFlag(plain: NameCheck['match'], prompted: NameCheck['promptedMatch']): NameCheck['flag'] {
  if (plain === 'exact') return 'heard';
  const worst = prompted ?? plain;
  return worst === 'different' || worst === 'missing' ? 'mismatch' : 'listen';
}
/** The glossary prompt for a line: other show terms first, then the line's own (the most recent tokens weigh most). */
export function glossaryPrompt(all: readonly string[], inLine: readonly string[]) {
  const own = [...new Set(inLine)],
    others = [...new Set(all)].filter(t => !own.includes(t));
  let list = [...others, ...own];
  while (list.length > own.length && `Glossary: ${list.join(', ')}.`.length > PROMPT_CHARS) list = list.slice(1);
  return `Glossary: ${list.join(', ')}.`.slice(-PROMPT_CHARS);
}

/** Bounds for the check queue. */
export const LINE_CHECK_LIMITS = {
  /** Longest line recording transcribed (a line is one paragraph; Fish calls are far shorter). */
  seconds: 600,
  /** Wall clock per line, conversion and recognition included. */
  processMs: 5 * 60 * 1000,
  /** Lines waiting service-wide; requests beyond it are refused (each take is checked once). */
  queued: 5000,
} as const;

/**
 * whisper.cpp's `whisper-cli` JSON (`-ojf`): segments with tokens and millisecond offsets, plus `t_dtw`
 * (centiseconds, −1 when off) when run with `-dtw`.
 */
type WhisperJSON = {
  transcription?: {
    text?: string;
    tokens?: {text?: string; offsets?: {from?: number; to?: number}; t_dtw?: number}[];
  }[];
};
/**
 * Words with start/end seconds from whisper.cpp tokens (a token starting with a space starts a word).
 * With DTW token times (`-dtw`), a word starts at its first token's DTW time and ends where the next
 * word starts (the last word at its last token's offset end); the plain offsets are often a second or
 * more off around names (measured in docs/podbot-feedback-2026-11-19/round3/r3c-qa-names.md).
 */
export function parseWhisperJson(json: WhisperJSON): Heard {
  const segments = json.transcription ?? [],
    words: {word: string; start: number; end: number; dtw?: number}[] = [];
  for (const segment of segments)
    for (const token of segment.tokens ?? []) {
      const text = token.text ?? '';
      if (!text || text.startsWith('[_') || text.startsWith('<|')) continue;
      const start = (token.offsets?.from ?? 0) / 1000,
        end = (token.offsets?.to ?? 0) / 1000,
        dtw = typeof token.t_dtw === 'number' && token.t_dtw >= 0 ? token.t_dtw / 100 : undefined,
        last = words.at(-1);
      if (text.startsWith(' ') || !last)
        words.push({word: text.trim(), start, end, ...(dtw === undefined ? {} : {dtw})});
      else {
        last.word += text;
        last.end = end;
      }
    }
  if (words.length && words.every(w => w.dtw !== undefined))
    words.forEach((w, i) => {
      const next = words[i + 1];
      w.start = w.dtw!;
      w.end = Math.max(w.start, next ? next.dtw! : Math.max(w.end, w.start));
    });
  for (const w of words) delete w.dtw;
  return {
    text: segments
      .map(s => s.text ?? '')
      .join('')
      .trim(),
    words: words.filter(w => w.word),
  };
}

/** whisper.cpp's DTW alignment-head presets (`-dtw`), by model name. */
const DTW_PRESETS = new Set([
  'tiny',
  'tiny.en',
  'base',
  'base.en',
  'small',
  'small.en',
  'medium',
  'medium.en',
  'large.v1',
  'large.v2',
  'large.v3',
  'large.v3.turbo',
]);
/** The DTW preset for a model file (`ggml-base.en-q5_1.bin` → `base.en`), or null when there is none. */
export function dtwPreset(model: string) {
  const name = basename(model)
    .replace(/^ggml-|\.bin$/g, '')
    .replace(/-q\d+_\d+$|-q\d+$/, '')
    .replace(/-v(\d)/g, '.v$1')
    .replace(/-turbo$/, '.turbo');
  return DTW_PRESETS.has(name) ? name : null;
}
/**
 * whisper.cpp from the image (`ASR_WHISPER_BIN`, `ASR_WHISPER_MODEL`). Each line is converted to
 * 16 kHz mono with ffmpeg and recognized in English. The verdict pass runs without a prompt (a prompt
 * with the script would bias the recognizer toward the expected words and hide mistakes) and with
 * context carry-over off (`-mc 0`) to limit repetition hallucinations; the name pass adds the show's
 * glossary (`prompt`). Word times come from DTW token alignment (`-dtw <preset>`, which needs flash
 * attention off), which located every name within 0.35 s where token offsets were often a second off.
 */
export class WhisperCpp implements Recognizer {
  readonly name: string;
  private readonly dtw: string | null;
  constructor(private readonly options: {bin: string; model: string; threads?: number}) {
    this.name = `whisper.cpp/${basename(options.model).replace(/^ggml-|\.bin$/g, '')}`;
    this.dtw = dtwPreset(options.model);
  }
  available() {
    return existsSync(this.options.bin) && existsSync(this.options.model);
  }
  async transcribe(
    path: string,
    {timeoutMs, work, prompt, variant}: {timeoutMs: number; work: string; prompt?: string; variant?: 'confirm'},
  ) {
    const id = crypto.randomUUID(),
      wav = join(work, `${id}.wav`),
      base = join(work, id),
      deadline = Date.now() + timeoutMs,
      left = () => Math.max(1000, deadline - Date.now());
    await mkdir(work, {recursive: true});
    try {
      await runProcess(
        [
          'ffmpeg',
          '-v',
          'error',
          '-nostdin',
          '-y',
          '-i',
          path,
          '-t',
          String(LINE_CHECK_LIMITS.seconds),
          '-ar',
          '16000',
          '-ac',
          '1',
          '-c:a',
          'pcm_s16le',
          wav,
        ],
        {timeoutMs: left(), failure: 'The line recording could not be decoded.', timeout: 'The line check timed out.'},
      );
      await runProcess(
        [
          // R4: recognition runs below the service (reads, the Fish worker) in CPU priority.
          ...NICE,
          this.options.bin,
          '-m',
          this.options.model,
          '-f',
          wav,
          '-l',
          'en',
          '-t',
          String(this.options.threads ?? 2),
          // `-mc 0` would also drop the initial prompt (whisper.cpp keeps at most -mc prompt tokens), so
          // a prompted pass keeps the default context and re-sends the prompt in every 30 s window.
          ...(prompt ? ['-mc', '224', '--prompt', prompt, '--carry-initial-prompt'] : ['-mc', '0']),
          ...(this.dtw ? ['-nfa', '-dtw', this.dtw] : []),
          // The confirmation pass decodes greedily: a beam-search repeat or dropout seldom survives it.
          ...(variant === 'confirm' ? ['-bs', '1'] : []),
          '-np',
          '-ojf',
          '-of',
          base,
        ],
        {timeoutMs: left(), failure: 'The speech recognizer failed.', timeout: 'The line check timed out.'},
      );
      return parseWhisperJson(JSON.parse(await readFile(base + '.json', 'utf8')) as WhisperJSON);
    } finally {
      await rm(wav, {force: true});
      await rm(base + '.json', {force: true});
    }
  }
}
/** `nice -n 10` when the system has it (Debian image, macOS), so recognition yields the CPU to the service. */
const NICE = (() => {
  try {
    const nice = Bun.which('nice');
    return nice ? [nice, '-n', '10'] : [];
  } catch {
    return [];
  }
})();
/** The image's recognizer when both files exist, else null (checks report unavailable). */
export function recognizerFrom(asr: {bin?: string; model?: string; threads: number}): Recognizer | null {
  if (!asr.bin || !asr.model) return null;
  return new WhisperCpp({bin: asr.bin, model: asr.model, threads: asr.threads});
}

type Row = {
  episode: string;
  line: string;
  job: string;
  status: 'queued' | 'running' | 'checked' | 'failed';
  origin: 'auto' | 'request';
  recognizer: string;
  result: string | null;
  error: string | null;
  created: number;
  updated: number;
};
/** Most timed words kept per check (a 600 s line is about 1,800 words). */
const TIMED_WORDS = 5000;
export type LineCheckResult = {
  heard: string;
  words: number;
  comparison: LineComparison;
  text: string;
  /** LINE_CHECK_VERSION when stored; absent on W12 rows. */
  version?: number;
  /**
   * The unprompted pass's words with seconds into the take (DTW-aligned when the recognizer supports
   * it), rounded to ms: the one word timeline for both render captions and name clips. Absent on
   * checks stored before R3.
   */
  timed?: HeardWord[];
  names?: NameCheck[];
  /** The glossary prompt of the name pass, when it ran. */
  prompt?: string;
  promptedHeard?: string;
  promptedTimed?: HeardWord[];
  /** R4: the confirmation pass's transcript, when a repeat or skip needed one. */
  confirmHeard?: string;
};
export type LineCheckView = {
  lineId: string;
  speaker: string;
  jobId: string;
  status: 'not_generated' | 'unavailable' | 'queued' | 'running' | 'checked' | 'failed';
  verdict: LineComparison['verdict'] | null;
  wer: number | null;
  summary: string;
  heard: string;
  findings: LineComparison['findings'];
  recognizer: string;
  checkedAt: number | null;
  error: string;
  /** Show terms in this line as heard (R3); empty for checks stored before name passes. */
  names: NameCheck[];
};

export class LineChecks {
  private pumps = new Set<Promise<void>>();
  private stopped = false;
  constructor(
    private readonly deps: {
      store: Store;
      production: Production;
      recognizer: Recognizer | null;
      now?: () => number;
      /** Lines checked at once (R4; ASR_PARALLEL, default 1 here and 2 in the service). */
      parallel?: number;
    },
  ) {}
  /** The show's pronunciation terms (set by the server once show memory exists). */
  terms: (show: string) => string[] = () => [];
  /** R4: respellings a script may carry instead of a term (an entry's respelled alternatives). */
  aliases: (show: string) => ReadonlyMap<string, readonly string[]> = () => new Map();
  private get db() {
    return this.deps.store.db;
  }
  private now() {
    return (this.deps.now ?? Date.now)();
  }
  get recognizer() {
    const r = this.deps.recognizer;
    return {name: r?.name ?? 'none', available: !!r?.available()};
  }
  private enqueue(episode: string, line: string, job: string, origin: Row['origin']) {
    const existing = this.db
      .query('SELECT status,result FROM line_checks WHERE episode=? AND line=? AND job=?')
      .get(episode, line, job) as {status: Row['status']; result: string | null} | null;
    if (existing && existing.status !== 'failed' && !(origin === 'request' && this.stale(existing))) return false;
    const now = this.now();
    if (existing)
      this.db
        .query(
          "UPDATE line_checks SET status='queued',origin=?,error=NULL,result=NULL,updated=? WHERE episode=? AND line=? AND job=?",
        )
        .run(origin, now, episode, line, job);
    else
      this.db
        .query('INSERT INTO line_checks VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(episode, line, job, 'queued', origin, this.deps.recognizer!.name, null, null, now, now);
    return true;
  }
  /**
   * Background hook: a Fish line take succeeded. Queues a check when the episode's show opted in
   * (`checkLines`) and a recognizer is installed. Never throws into the worker.
   */
  onJobSucceeded(job: string) {
    try {
      if (!this.recognizer.available) return;
      const take = this.db.query('SELECT episode,line FROM episode_takes WHERE job=?').get(job) as {
        episode: string;
        line: string;
      } | null;
      if (!take) return;
      const episode = this.deps.production.episode(take.episode);
      let opted = episode.show.checkLines === true;
      try {
        opted = this.deps.production.show(episode.show.id).checkLines === true;
      } catch {}
      if (!opted) return;
      if (this.enqueue(take.episode, take.line, job, 'auto')) this.kick();
    } catch (err) {
      log.warn('Could not queue a line check.', {task: job, err});
    }
  }
  /** Queues checks for the episode's current takes (all lines, or `lineIds`) and returns their state. */
  request(episodeId: string, lineIds?: string[]) {
    const episode = this.episode(episodeId),
      wanted = this.select(episode, lineIds);
    if (this.recognizer.available) {
      const waiting = (
        this.db.query("SELECT COUNT(*) AS n FROM line_checks WHERE status='queued'").get() as {n: number}
      ).n;
      const fresh = wanted.filter(l => {
        if (l.status !== 'succeeded' || !l.jobId) return false;
        const row = this.row(episodeId, l.id, l.jobId);
        return !row || this.stale(row);
      });
      if (waiting + fresh.length > LINE_CHECK_LIMITS.queued)
        throw new DomainError(
          'quota_exceeded',
          429,
          'Too many line checks are waiting on this service. Poll check_episode_lines until they finish, then ask again.',
        );
      this.db.transaction(() => {
        for (const line of wanted)
          if (line.status === 'succeeded' && line.jobId) this.enqueue(episodeId, line.id, line.jobId, 'request');
      })();
      this.kick();
    }
    return this.view(episodeId, lineIds);
  }
  /** A check stored before name passes; re-run when asked so its names get clips. */
  private stale(row: {status: Row['status']; result: string | null}) {
    if (row.status !== 'checked' || !row.result) return false;
    try {
      return !CURRENT_VERSIONS.has((JSON.parse(row.result) as LineCheckResult).version ?? 0);
    } catch {
      return true;
    }
  }
  private episode(id: string) {
    try {
      return this.deps.production.episode(id);
    } catch {
      throw new NotFound('Episode not found. Call list_episodes to see what you can work on.');
    }
  }
  private select(episode: ReturnType<Production['episode']>, lineIds?: string[]) {
    if (!lineIds?.length) return episode.lines;
    const known = new Map(episode.lines.map(l => [l.id, l]));
    const missing = lineIds.filter(id => !known.has(id));
    if (missing.length)
      throw new NotFound(
        `Line ${missing.slice(0, 5).join(', ')} is not in this episode. Read get_episode for line ids.`,
      );
    return [...new Set(lineIds)].map(id => known.get(id)!);
  }
  private row(episode: string, line: string, job: string) {
    return this.db
      .query('SELECT * FROM line_checks WHERE episode=? AND line=? AND job=?')
      .get(episode, line, job) as Row | null;
  }
  /** The stored result of one take's check (text, timed words, names), or null. */
  stored(episode: string, line: string, job: string): LineCheckResult | null {
    const row = this.row(episode, line, job);
    if (row?.status !== 'checked' || !row.result) return null;
    try {
      return JSON.parse(row.result) as LineCheckResult;
    } catch {
      return null;
    }
  }
  /** The checks of the episode's current takes, in script order. */
  view(episodeId: string, lineIds?: string[]) {
    const episode = this.episode(episodeId),
      lines = this.select(episode, lineIds),
      recognizer = this.recognizer;
    const items: LineCheckView[] = lines.map(line => {
      const row = line.jobId ? this.row(episodeId, line.id, line.jobId) : null,
        result = row?.result ? (JSON.parse(row.result) as LineCheckResult) : null;
      return {
        lineId: line.id,
        speaker: line.speaker,
        jobId: line.jobId,
        status: row
          ? row.status
          : line.status !== 'succeeded' || !line.jobId
            ? 'not_generated'
            : recognizer.available
              ? 'not_generated'
              : 'unavailable',
        verdict: result?.comparison.verdict ?? null,
        wer: result?.comparison.wer ?? null,
        summary: result?.comparison.summary ?? '',
        heard: result?.heard ?? '',
        findings: result?.comparison.findings ?? [],
        recognizer: row?.recognizer ?? recognizer.name,
        checkedAt: row?.status === 'checked' ? row.updated : null,
        error: row?.error ?? '',
        names: result?.names ?? [],
      };
    });
    const tally = (s: string) => items.filter(i => i.status === s).length,
      flagged = items.filter(i => i.verdict === 'fail' || i.verdict === 'warn').length,
      names = items.flatMap(i => i.names),
      count = (flag: NameCheck['flag']) => names.filter(n => n.flag === flag).length;
    return {
      episodeId,
      recognizer,
      checked: tally('checked'),
      pending: tally('queued') + tally('running'),
      flagged,
      names: {total: names.length, heard: count('heard'), listen: count('listen'), mismatch: count('mismatch')},
      lines: items,
      next: !recognizer.available
        ? 'No local speech recognizer is installed on this service, so lines cannot be checked. Listen to the lines instead.'
        : tally('queued') + tally('running')
          ? 'Checks are running. Call check_episode_lines again to read the results.'
          : flagged
            ? 'Listen to the flagged lines. If a take is wrong, request_line_retake; the new take is checked when you call this again (or automatically when the show has checkLines on).'
            : 'No line needs attention. Checks are a transcript comparison: still listen for pronunciation and delivery.',
    };
  }

  // ---- Queue -------------------------------------------------------------------------------------

  /** Requeues checks interrupted by a previous process and starts the queue. */
  resume() {
    this.stopped = false;
    this.db.query("UPDATE line_checks SET status='queued' WHERE status='running'").run();
    this.kick();
  }
  /** Starts queue workers up to `parallel` (each claims one queued line at a time). */
  kick() {
    if (this.stopped || !this.recognizer.available) return;
    const parallel = Math.max(1, this.deps.parallel ?? 1);
    while (this.pumps.size < parallel) {
      const pump: Promise<void> = this.pump()
        .catch(err => log.warn('Line check queue stopped.', {task: 'line-check', err}))
        .finally(() => {
          this.pumps.delete(pump);
        });
      this.pumps.add(pump);
    }
  }
  async drain() {
    while (this.pumps.size) await Promise.all(this.pumps);
  }
  async stop() {
    this.stopped = true;
    await this.drain();
  }
  private async pump() {
    while (!this.stopped) {
      const next = this.db
        .query("SELECT * FROM line_checks WHERE status='queued' ORDER BY created,rowid LIMIT 1")
        .get() as Row | null;
      if (!next) return;
      const claimed = this.db
        .query(
          "UPDATE line_checks SET status='running',updated=? WHERE episode=? AND line=? AND job=? AND status='queued'",
        )
        .run(this.now(), next.episode, next.line, next.job).changes;
      if (claimed) await this.run(next);
    }
  }
  private async run(row: Row) {
    const finish = (status: Row['status'], result: LineCheckResult | null, error: string | null) =>
      this.db
        .query(
          'UPDATE line_checks SET status=?,result=?,error=?,recognizer=?,updated=? WHERE episode=? AND line=? AND job=?',
        )
        .run(
          status,
          result ? JSON.stringify(result) : null,
          error,
          this.deps.recognizer!.name,
          this.now(),
          row.episode,
          row.line,
          row.job,
        );
    try {
      const take = this.db.query('SELECT text FROM episode_takes WHERE job=?').get(row.job) as {text: string} | null,
        job = this.deps.store.job(row.job),
        path = join(this.deps.store.dir, `${row.job}.wav`);
      if (!take || job?.status !== 'succeeded' || !existsSync(path))
        throw new Error('The line recording is not retained on the service.');
      let sent = take.text;
      try {
        sent = String(JSON.parse(job.args).text ?? take.text);
      } catch {}
      const heard = await this.deps.recognizer!.transcribe(path, {
        timeoutMs: LINE_CHECK_LIMITS.processMs,
        work: join(this.deps.store.dir, 'line-checks'),
      });
      if (this.stopped) throw new Error('stopping');
      let comparison = compareLine(take.text, heard, sent),
        confirmHeard: string | undefined;
      // R4: a repeat or skip fails the line only when a second, greedy pass hears it too (decoder artifacts:
      // the "you're you're" and "the the" of the Jace 3 run); otherwise it is a warn to listen to.
      if (needsConfirmation(comparison)) {
        const second = await this.deps.recognizer!.transcribe(path, {
          timeoutMs: LINE_CHECK_LIMITS.processMs,
          work: join(this.deps.store.dir, 'line-checks'),
          variant: 'confirm',
        });
        if (this.stopped) throw new Error('stopping');
        comparison = confirmFindings(comparison, compareLine(take.text, second, sent));
        confirmHeard = second.text.slice(0, 20000);
      }
      // Name pass (R3): only for lines that name a show term, prompted with the show's glossary.
      let terms: string[] = [],
        aliases: ReadonlyMap<string, readonly string[]> = new Map();
      try {
        const show = this.deps.production.episode(row.episode).show.id;
        terms = this.terms(show);
        aliases = this.aliases(show);
      } catch {}
      const plain = locateTerms(take.text, heard, terms, aliases);
      let prompt: string | undefined,
        prompted: Heard | null = null;
      // R4: the glossary pass only matters for names the plain pass did not spell exactly (an exact name is
      // `heard` whatever the glossary pass says), so lines whose names all came out right skip it.
      if (plain.some(o => o.match !== 'exact')) {
        prompt = glossaryPrompt(
          terms,
          plain.map(o => o.term),
        );
        prompted = await this.deps.recognizer!.transcribe(path, {
          timeoutMs: LINE_CHECK_LIMITS.processMs,
          work: join(this.deps.store.dir, 'line-checks'),
          prompt,
        });
        if (this.stopped) throw new Error('stopping');
      }
      const second = prompted ? locateTerms(take.text, prompted, terms, aliases) : [],
        names: NameCheck[] = plain.map(o => {
          const p = second.find(q => q.word === o.word && q.term === o.term),
            located = p && p.match !== 'missing' && p.start !== null ? p : o;
          return {
            term: o.term,
            expected: o.expected,
            heard: o.heard,
            match: o.match,
            promptedHeard: p?.heard ?? '',
            promptedMatch: p?.match ?? null,
            flag: nameFlag(o.match, p?.match ?? null),
            start: located.start,
            end: located.end,
          };
        });
      names.forEach((n, i) => {
        if (n.flag === 'mismatch')
          comparison.findings.push({
            kind: 'name_mismatch',
            severity: 'warn',
            expected: n.expected,
            heard: n.promptedHeard || n.heard,
            at: n.start,
            word: plain[i].word,
          });
      });
      const mismatched = names.filter(n => n.flag === 'mismatch').length;
      if (mismatched) {
        if (comparison.verdict === 'ok') comparison.verdict = 'warn';
        comparison.summary += ` · ${mismatched} show name${mismatched === 1 ? '' : 's'} heard differently`;
      }
      const trim = (w: HeardWord[] | undefined) =>
        (w ?? []).slice(0, TIMED_WORDS).map(x => ({
          word: x.word.slice(0, 80),
          start: Math.round(x.start * 1000) / 1000,
          end: Math.round(x.end * 1000) / 1000,
        }));
      finish(
        'checked',
        {
          heard: heard.text.slice(0, 20000),
          words: heard.words?.length ?? 0,
          comparison,
          text: take.text,
          version: LINE_CHECK_VERSION,
          timed: trim(heard.words),
          names,
          ...(prompted
            ? {prompt, promptedHeard: prompted.text.slice(0, 20000), promptedTimed: trim(prompted.words)}
            : {}),
          ...(confirmHeard === undefined ? {} : {confirmHeard}),
        },
        null,
      );
    } catch (error) {
      if (this.stopped) {
        this.db
          .query("UPDATE line_checks SET status='queued' WHERE episode=? AND line=? AND job=?")
          .run(row.episode, row.line, row.job);
        return;
      }
      log.warn('Line check failed.', {task: row.job, err: error});
      finish('failed', null, (error instanceof Error ? error.message : String(error)).slice(0, 500));
    }
  }
}

// ---- MCP ------------------------------------------------------------------------------------------

const finding = out({
  kind: z
    .string()
    .describe('skipped, missing, repeated, leaked_tag, extra, substituted, name or name_mismatch (a show term).'),
  severity: z.string().describe('info, warn or fail.'),
  expected: z.string(),
  heard: z.string(),
  at: z.number().nullable().describe('Seconds into the line’s own recording, when known.'),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      'repeated/skipped only: true when a second, differently decoded pass heard it too (fail); false when only one pass did (downgraded to warn: listen before retaking).',
    ),
});
export function lineCheckTools(checks: LineChecks): ToolDefinition[] {
  return [
    defineTool({
      name: 'check_episode_lines',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'Check generated lines against their script text with the service’s local speech recognizer (free: no provider call, no credits). Each line’s current take is transcribed and compared: word error rate, skipped or missing words, repeated words, delivery tags read aloud (slow, pause, [direction] words) and extra speech; a repeat or skip fails the line only when a second, differently decoded pass hears it too (confirmed: true), else it is a warn to listen to (confirmed: false). Names spelled differently by the recognizer (or merged with a neighbouring word, such as “jason” for “Jace and”) are listed as “name” (check by ear), not counted as errors. Lines that say a show pronunciation term (or one of its respelled alternatives) get a second, glossary-prompted pass for names only (the verdict pass stays unprompted so the glossary cannot hide errors): each line’s names[] gives term, heard (unprompted), promptedHeard, flag (heard = spelled as written without help; listen = close, or right only with the glossary’s help; mismatch = another word even with the glossary, also a name_mismatch warn finding) and start/end; names totals them. Stress and phonemes are not checked: use list_name_occurrences for audition clips. Checks run in the background, once per take: call again to read results (status queued, running, checked or failed). lineIds limits the check to some lines. Results are stored and shown to the owner in Review. A show with checkLines on (save_show) checks each Fish line automatically after it succeeds. recognizer.available is false when the service has no local recognizer installed.',
      annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
      input: z
        .object({
          episodeId: uuidArg(),
          lineIds: z
            .array(z.string().max(32))
            .max(2000)
            .optional()
            .describe('Line ids from get_episode. Default: every line.'),
        })
        .strict(),
      output: out({
        episodeId: z.string(),
        recognizer: out({name: z.string(), available: z.boolean()}),
        checked: z.number().int(),
        pending: z.number().int(),
        flagged: z.number().int(),
        names: out({
          total: z.number().int(),
          heard: z.number().int(),
          listen: z.number().int(),
          mismatch: z.number().int(),
        }).describe('Show pronunciation terms found in checked lines, by flag.'),
        lines: z.array(
          out({
            lineId: z.string(),
            jobId: z.string(),
            status: z.string(),
            verdict: z.string().nullable().describe('ok, warn or fail.'),
            wer: z.number().nullable(),
            summary: z.string(),
            heard: z.string(),
            findings: z.array(finding),
            names: z.array(
              out({
                term: z.string(),
                heard: z.string(),
                promptedHeard: z.string(),
                flag: z.enum(['heard', 'listen', 'mismatch']),
                start: z.number().nullable(),
                end: z.number().nullable(),
              }),
            ),
          }),
        ),
        next: z.string(),
      }),
      handler: v => checks.request(v.episodeId, v.lineIds),
    }),
  ];
}
