import {rename, rm, writeFile} from 'node:fs/promises';
import {existsSync, renameSync, statSync} from 'node:fs';
import {downloadMedia, processMedia} from './media';
import {resolve} from 'node:path';
import type {Store, Job} from './store';
import {type Fish, unpack} from './fish';
import {
  fishBilledBytes,
  fishBilledFields,
  fishCallEstimate,
  fishVoiceOf,
  parseFishQuote,
  quoteShowsPvc,
  reportedFishCharge,
  supportsDryRun,
} from './fish-credits';
import {assets} from './env';
import {
  FISH_API_BODY_MS,
  FISH_API_TTS_SCHEMA,
  type FishApi,
  errorDetail,
  fishApiRequest,
  fishPathOf,
  isAudioType,
  readPrefix,
  receiptHeaders,
  scrubKey,
} from './fish-api';
import {log, logFailure} from './log';
import {VOICE_RATE} from './voice-format';
/** DEV-48: settings key prefix for a job's stored voice rate (`Worker.voiceRate`). */
export const VOICE_RATE_RECORD = 'job.voice-rate:';
/** The rate every generated line was stored at before DEV-48. */
const LEGACY_VOICE_RATE = 24000;
/**
 * DEV-48: settings key prefix marking a job whose line was stored before DEV-48 and is being repaired, so the
 * repair rebuilds it exactly as it was made (its rate, and for a span retake its hard joins: `takes.ts`).
 */
export const LEGACY_LINE_RECORD = 'job.legacy-line:';
export class Worker {
  busy = false;
  /** Called after a Fish job's audio is retained and settled (W12 line checks). Must not throw. */
  onSucceeded: ((id: string) => void) | null = null;
  /** `rate`: the line's stored sample rate (`voiceRate`); a test double may ignore it. */
  processAudio = (raw: string, wav: string, rate?: number) =>
    processMedia(raw, wav, assets.audioMetadata, rate ? {rate} : {});
  /**
   * Runs on a job's processed audio before it is published (W11: span retakes splice their span into
   * the take they patch). May rewrite `wav` and return new metadata and segment text.
   */
  finishAudio: (
    job: Job,
    wav: string,
    metadata: {duration: number; peaks: number[]},
  ) => Promise<{metadata: {duration: number; peaks: number[]}; text?: string}> = async (_job, _wav, metadata) => ({
    metadata,
  });
  /** DEV-42: Fish's HTTP API, for jobs marked `fish_path: 'api'` (set by the service; none in bare workers). */
  fishApi: FishApi | null = null;
  constructor(
    public store: Store,
    public fish: Fish,
    public download: (input: URL, init?: RequestInit) => Promise<Response> = fetch,
    public now: () => number = Date.now,
    recover = true,
  ) {
    if (recover) this.recoverInFlight();
  }
  private ownership: <T>(action: () => T) => T = action => action();
  private captureOwnership = () => this.ownership;
  private runOwnership: typeof this.ownership | null = null;
  useOwnership(guard: <T>(action: () => T) => T, capture?: () => typeof guard) {
    if (this.busy) throw new Error('Wait for the current worker before changing ownership.');
    this.ownership = guard;
    this.captureOwnership = capture ?? (() => guard);
  }
  /** Lane recovery (run by `BackgroundEngine` inside the adopting lease). Bridged provider lines are recovered by the journal. */
  recoverInFlight() {
    return this.ownership(
      () =>
        this.store.db
          .query(
            "UPDATE jobs SET status='needs_review',error='Service restarted during submission. Inspect Fish history before retrying.' WHERE status='submitting' AND NOT EXISTS (SELECT 1 FROM provider_jobs p WHERE p.job=jobs.id)",
          )
          .run().changes,
    );
  }
  private update(...args: Parameters<Store['update']>) {
    return (this.runOwnership ?? this.ownership)(() => this.store.update(...args));
  }
  private record(...args: Parameters<Store['set']>) {
    return (this.runOwnership ?? this.ownership)(() => this.store.set(...args));
  }
  private async retainReceipt(id: string, value: unknown) {
    const body = JSON.stringify(value);
    if (Buffer.byteLength(body) > 1024 * 1024)
      throw new Error(
        'The provider receipt exceeds its retention bound. Inspect the provider history before retrying.',
      );
    await writeFile(resolve(this.store.dir, `${id}.receipt-${crypto.randomUUID()}.json`), body, {
      flag: 'wx',
      mode: 0o600,
    });
    this.record('job.provider-receipt:' + id, value);
  }
  /** A failed re-quote must not let a resumed line bypass a limit that held it. */
  private keepReservation(job: Job): boolean {
    const prior = job.quoted;
    if (prior == null || prior <= job.reserved) return true;
    return (this.runOwnership ?? this.ownership)(() => this.store.applyFishQuote(job.id, prior));
  }
  /**
   * Asks Fish for a free `dry_run` quote of exactly the arguments about to be submitted and reserves
   * exactly that quote. When the live schema has no `dry_run`, or the quote fails or is unrecognized,
   * the job keeps its reservation unless a prior quote requires more. Returns false when the quote no longer fits a limit (held).
   */
  private quote(job: Job): boolean | Promise<boolean> {
    // A Fish client without live tool discovery cannot offer dry runs; submit without an extra await.
    if (typeof this.fish.tools !== 'function') return this.keepReservation(job);
    return this.dryRun(job);
  }
  private async dryRun(job: Job): Promise<boolean> {
    let schema: unknown;
    try {
      schema = (await this.fish.tools()).find(t => t.name === 'text_to_speech')?.inputSchema;
    } catch {
      return this.keepReservation(job);
    }
    if (!supportsDryRun(schema)) return this.keepReservation(job);
    const args = JSON.parse(job.args) as Record<string, unknown>;
    let quote: number | undefined;
    try {
      quote = parseFishQuote(await this.fish.call('text_to_speech', {...args, dry_run: true}, {timeoutMs: 30000}));
    } catch (error) {
      log.warn('Fish dry-run quote failed. Checking the last known reservation.', {task: job.id, err: error});
    }
    if (quote === undefined) return this.keepReservation(job);
    const billed = fishBilledBytes(args, fishBilledFields(schema)),
      amount = quote;
    return (this.runOwnership ?? this.ownership)(() => {
      this.store.rememberFishVoice(fishVoiceOf(args), quoteShowsPvc(amount, billed));
      return this.store.applyFishQuote(job.id, amount);
    });
  }
  /** Records the actual charge: Fish's reported charge, else the dry-run quote, else the reservation. */
  private settle(id: string, ...responses: unknown[]) {
    const job = this.store.job(id);
    let charged: number | undefined;
    for (const response of responses) charged ??= reportedFishCharge(response);
    charged ??= this.store.get<number>('job.fish-charge:' + id);
    (this.runOwnership ?? this.ownership)(() =>
      this.store.settleFish(id, charged ?? job.quoted ?? job.charged ?? job.reserved),
    );
  }
  /** Keeps a charge Fish reported mid-task (e.g. on submission) until the task settles. */
  private noteCharge(id: string, response: unknown) {
    const charged = reportedFishCharge(response);
    if (charged !== undefined) this.record('job.fish-charge:' + id, charged);
  }
  inflight: Promise<void> | null = null;
  /** Re-fetch retained provider work; this never calls text_to_speech. */
  repairDownload(id: string) {
    return this.ownership(() => this.repairRetainedDownload(id));
  }
  private repairRetainedDownload(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid recording identity.');
    const job = this.store.job(id);
    if (!job) throw new Error('Recording was not found.');
    const wav = resolve(this.store.dir, `${id}.wav`);
    if (job.status === 'succeeded' && existsSync(wav)) return job;
    if (this.busy || this.inflight)
      throw new Error('A background audio task is active. Try the download repair again shortly.');
    if (!['failed', 'needs_review', 'succeeded', 'downloading'].includes(job.status))
      throw new Error('This task is not ready for download repair.');
    // DEV-42: an API job has no provider address to fetch again; its audio exists only as `<id>.download`.
    // Repair reprocesses that retained file locally; it never sends another request.
    if (this.isApiJob(job)) {
      // A failed API line was released (never synthesized, or refused): there is nothing paid to repair.
      if (job.status === 'failed') throw new Error('This line was not synthesized; retake it instead.');
      // DEV-48: a processed line keeps Fish's file as `<id>.original`; repair reprocesses it like a download.
      const download = resolve(this.store.dir, `${id}.download`),
        original = resolve(this.store.dir, `${id}.original`);
      if (!existsSync(download) && existsSync(original)) renameSync(original, download);
      if (!existsSync(download))
        throw new Error(
          'Fish’s audio for this line is not retained here. Restore it from the server backup; the line is not resent.',
        );
      this.pinVoiceRate(job);
      this.update(id, 'downloading', {error: '', retry_count: 0, next_attempt: 0});
      return this.store.job(id);
    }
    const receipt =
      this.store.get<unknown>('job.provider-receipt:' + id) ?? (job.result ? JSON.parse(job.result) : undefined);
    if (!receipt)
      throw new Error('There is no retained provider response. Inspect its history before authorizing a new take.');
    const result = unpack(receipt),
      payload = result.data || result,
      url = payload.audio_url || payload.audio?.audio_url;
    if (!job.task_id && (!url || new URL(url).protocol !== 'https:'))
      throw new Error('Restore this recording from its server backup; no recoverable provider address is retained.');
    const raw = resolve(this.store.dir, `${id}.download`),
      original = resolve(this.store.dir, `${id}.original`);
    if (existsSync(raw)) renameSync(raw, raw + '.rejected-' + crypto.randomUUID());
    // DEV-48: a processed line kept Fish's file; it is reprocessed instead of fetched again.
    if (existsSync(original)) renameSync(original, raw);
    this.pinVoiceRate(job);
    this.update(id, job.task_id ? 'waiting' : 'downloading', {
      result: receipt,
      error: '',
      retry_count: 0,
      next_attempt: 0,
      poll_started: this.now(),
    });
    return this.store.job(id);
  }
  /**
   * DEV-48: the sample rate a job's line is stored at, recorded when its audio is first processed, so a repair
   * reproduces the line in its own format even after VOICE_RATE changes. Lines stored before DEV-48 have no
   * record; a repair of one that had succeeded pins 24 kHz (`repairRetainedDownload`).
   */
  private voiceRate(id: string) {
    return this.store.get<number>(VOICE_RATE_RECORD + id) ?? VOICE_RATE;
  }
  private pinVoiceRate(job: Job) {
    if (job.status === 'succeeded' && this.store.get<number>(VOICE_RATE_RECORD + job.id) === undefined) {
      this.record(VOICE_RATE_RECORD + job.id, LEGACY_VOICE_RATE);
      this.record(LEGACY_LINE_RECORD + job.id, true);
    }
  }
  private isApiJob(job: Job) {
    try {
      return fishPathOf(JSON.parse(job.args)) === 'api';
    } catch {
      return false;
    }
  }
  /**
   * A definite refusal before or without synthesis: the job fails and its reservation is released, together.
   * A job no longer queued or submitting (cancelled meanwhile) is left as it is.
   */
  private failReleased(id: string, error: string) {
    (this.runOwnership ?? this.ownership)(() =>
      this.store.db.transaction(() => {
        if (!['queued', 'submitting'].includes(this.store.job(id)?.status ?? '')) return;
        this.store.update(id, 'failed', {error});
        this.store.settleFish(id, 0);
      })(),
    );
  }
  /** An uncertain outcome: Fish may have synthesized and charged. Kept reserved for review, never resent. */
  private review(id: string, error: string) {
    this.update(id, 'needs_review', {error: error.slice(0, 1000)});
  }
  /**
   * A bounded excerpt of a non-audio answer for the receipt and the job's error: at most 4 KB is read (the rest
   * is cancelled), and the request's key is removed in case an upstream echoed it.
   */
  private async answerDetail(response: Response, key: string) {
    try {
      return scrubKey(errorDetail(await readPrefix(response, 4096, key)), key);
    } catch {
      return '';
    }
  }
  /**
   * DEV-42: one step of a Fish HTTP API job. Queued: check the key and arguments (definite failures release
   * the reservation), mark `submitting`, POST once, and keep `submitting` until the whole answer is stored as
   * `<id>.download`, so a crash or broken stream ends in `needs_review`, never in a second POST. Downloading:
   * process the stored audio locally (retried, never resubmitted), then publish the take and settle its charge
   * at the billed bytes (×2 for a known foreign PVC, as reserved) in one transaction.
   */
  private async runApi(job: Job, guard: typeof this.ownership) {
    const args = JSON.parse(job.args) as Record<string, unknown>,
      raw = resolve(this.store.dir, `${job.id}.download`);
    if (job.status === 'queued') {
      try {
        fishApiRequest(args);
      } catch (error) {
        return this.failReleased(job.id, `Fish API request not sent: ${(error as Error).message}`);
      }
      let key: string | undefined;
      try {
        key = this.fishApi?.key();
      } catch {
        key = undefined;
      }
      if (!this.fishApi || !key)
        return this.failReleased(
          job.id,
          'Fish API key not configured, so this line was not sent (nothing was charged). The owner adds the key in Settings (Fish Audio) or on the server; then retake the line or generate it again.',
        );
      let request: ReturnType<FishApi['request']>;
      try {
        request = this.fishApi.request(args, key);
      } catch (error) {
        return this.failReleased(
          job.id,
          `Fish API request not sent: ${scrubKey((error as Error).message, key).slice(0, 300)} Nothing was charged; the owner can replace the key in Settings (Fish Audio).`,
        );
      }
      // A job cancelled meanwhile (its episode deleted) is never submitted.
      if (this.store.job(job.id)?.status !== 'queued') return;
      this.update(job.id, 'submitting');
      let response: Response;
      try {
        response = await this.fishApi.speak(request);
      } catch (error) {
        const said = scrubKey(String(error), key);
        await this.retainReceipt(job.id, {path: 'api', error: said.slice(0, 300)}).catch(() => {});
        return this.review(
          job.id,
          `The Fish API request may have reached Fish but no answer arrived (${said.slice(0, 200)}). Fish may have charged for it. Check Fish’s usage before a new take; this line is not resent automatically.`,
        );
      }
      const headers = Object.fromEntries(Object.entries(receiptHeaders(response.headers, key))),
        receipt = {path: 'api', status: response.status, headers},
        type = scrubKey(response.headers.get('content-type') ?? '', key).slice(0, 100);
      if (response.status >= 200 && response.status < 300) {
        if (!isAudioType(response.headers.get('content-type'))) {
          const detail = await this.answerDetail(response, key);
          await this.retainReceipt(job.id, {...receipt, detail}).catch(() => {});
          return this.review(
            job.id,
            `Fish answered ${response.status} without audio (${type || 'no content type'}${detail ? `: ${detail}` : ''}). Fish may have charged for it; this line is not resent automatically.`,
          );
        }
        const staged = raw + '.worker-' + crypto.randomUUID();
        try {
          await downloadMedia(response, staged, undefined, FISH_API_BODY_MS);
          if (!statSync(staged).size) throw new Error('Fish sent an empty answer.');
          guard(() => renameSync(staged, raw));
        } catch (error) {
          await rm(staged, {force: true}).catch(() => {});
          const said = scrubKey(String(error), key);
          await this.retainReceipt(job.id, {...receipt, error: said.slice(0, 300)}).catch(() => {});
          return this.review(
            job.id,
            `Fish answered with audio, but it did not arrive whole (${said.slice(0, 200)}). Fish has likely charged for it; this line is not resent automatically.`,
          );
        }
        const stored = {...receipt, bytes: statSync(raw).size};
        await this.retainReceipt(job.id, stored).catch(
          logFailure('Could not retain a Fish API receipt file.', {task: job.id}),
        );
        this.update(job.id, 'downloading', {result: stored, retry_count: 0, next_attempt: 0});
        job = this.store.job(job.id);
      } else {
        const detail = await this.answerDetail(response, key);
        await this.retainReceipt(job.id, {...receipt, detail}).catch(() => {});
        const said = detail ? `: ${detail}` : '';
        if (response.status === 401)
          return this.failReleased(
            job.id,
            `Fish refused the API key (HTTP 401${said}). Nothing was synthesized or charged. Replace the Fish API key in Settings.`,
          );
        if (response.status === 402)
          return this.failReleased(
            job.id,
            `Fish refused the request: the account has no API credit (HTTP 402${said}). Nothing was synthesized or charged. Add API credit on fish.audio, then retake the line.`,
          );
        if (response.status === 403)
          return this.failReleased(
            job.id,
            `Fish refused the request (HTTP 403${said}). Nothing was synthesized or charged.`,
          );
        if (response.status === 429)
          return this.failReleased(
            job.id,
            `Fish refused the request: too many requests at once on this account (HTTP 429${said}). Fish documents this as a rejected request, so its reservation is released; retake the line or generate it again shortly.`,
          );
        // 3xx (never followed), other 4xx and 5xx: not documented as unbilled, so a person decides.
        return this.review(
          job.id,
          `Fish answered HTTP ${response.status}${said}. Fish may or may not have charged for it; this line is not resent automatically.`,
        );
      }
    }
    if (job.status !== 'downloading') return;
    if (!existsSync(raw))
      return this.review(
        job.id,
        'The audio Fish returned for this line is no longer retained. Restore it from the server backup; the line is not resent automatically.',
      );
    const wav = resolve(this.store.dir, `${job.id}.wav`),
      staged = wav + '.worker-' + crypto.randomUUID() + '.wav';
    let finished: Awaited<ReturnType<typeof this.finishAudio>>;
    try {
      const rate = this.voiceRate(job.id);
      finished = await this.finishAudio(job, staged, await this.processAudio(raw, staged, rate));
      this.record(VOICE_RATE_RECORD + job.id, rate);
      guard(() => renameSync(staged, wav));
    } catch (error) {
      await rm(staged, {force: true}).catch(() => {});
      guard(() => {});
      const retries = job.retry_count + 1;
      // The audio is paid for and kept: retry locally, then leave it for review rather than fail it.
      if (retries > 5)
        return this.review(
          job.id,
          `Fish’s audio for this line is stored (${job.id}.download) but could not be processed: ${String(error).slice(0, 300)}`,
        );
      return this.update(job.id, 'downloading', {
        error: String(error).slice(0, 1000),
        retry_count: retries,
        next_attempt: this.now() + Math.min(60000, 1000 * 2 ** (retries - 1)),
      });
    }
    const metadata = finished.metadata,
      project = {
        ...metadata,
        title: 'Signal & Sound',
        episode: 'Fish generation trial',
        provenance: 'Generated through the Fish Audio API',
        segments: [
          {id: '1', speaker: 'Fish cast', text: finished.text ?? args.text, start: 0, end: metadata.duration, gain: 1},
        ],
      },
      billedFields = fishBilledFields(FISH_API_TTS_SCHEMA),
      billed = fishBilledBytes(args, billedFields),
      // The ×2 foreign-PVC basis is the one the job was reserved with (a voice classified later changes nothing),
      // and the charge never exceeds the reservation the owner's limits approved.
      reservedAsPvc = job.reserved >= fishCallEstimate(args, {billedFields, pvc: true}),
      charged = Math.min(billed * (reservedAsPvc ? 2 : 1), job.reserved);
    try {
      (this.runOwnership ?? this.ownership)(() =>
        this.store.db.transaction(() => {
          this.store.update(job.id, 'succeeded', {result: {project}, retry_count: 0, next_attempt: 0, error: ''});
          this.store.settleFish(job.id, charged);
        })(),
      );
    } catch (error) {
      // Paid audio that could not be published stays for a person, with its download and reservation kept.
      guard(() => {});
      return this.review(
        job.id,
        `Fish’s audio for this line is stored (${job.id}.download) but could not be published: ${String(error).slice(0, 300)}`,
      );
    }
    this.onSucceeded?.(job.id);
    await this.keepOriginal(raw, job.id);
  }
  /**
   * DEV-48: the provider's own file is kept beside the processed line as `<id>.original` (any format Fish
   * returned), so a line can be reprocessed or audited later without another request. Nothing reads it.
   */
  private async keepOriginal(raw: string, id: string) {
    await rename(raw, resolve(this.store.dir, `${id}.original`)).catch(
      logFailure('Could not keep a processed download as its original.', {task: id}),
    );
  }
  tick(): Promise<void> {
    if (!this.inflight) {
      let guard: typeof this.ownership;
      try {
        guard = this.captureOwnership();
      } catch (error) {
        return Promise.reject(error);
      }
      this.inflight = this.run(guard).finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }
  private async run(guard: typeof this.ownership) {
    if (this.busy) return;
    this.busy = true;
    this.runOwnership = guard;
    try {
      const job = this.store.db
        .query(
          "SELECT * FROM jobs WHERE status IN ('queued','waiting','downloading') AND NOT EXISTS (SELECT 1 FROM provider_jobs p WHERE p.job=jobs.id) AND next_attempt<=? ORDER BY next_attempt,created LIMIT 1",
        )
        .get(this.now()) as Job | null;
      if (!job) return;
      if (job.status === 'queued' && job.request_key.startsWith('episode:')) {
        const blocked = this.store.db
          .query(
            `SELECT 1 FROM episode_lines own JOIN episode_lines sibling ON sibling.episode=own.episode JOIN jobs j ON j.id=sibling.job WHERE own.job=? AND j.status IN ('failed','needs_review') LIMIT 1`,
          )
          .get(job.id);
        if (blocked) {
          this.update(job.id, 'held', {error: 'Another line requires review. This line was not submitted to Fish.'});
          return;
        }
      }
      if (job.status === 'waiting' && job.poll_started && this.now() - job.poll_started >= 30 * 60 * 1000) {
        this.update(job.id, 'failed', {
          error:
            'Fish task exceeded the 30-minute polling window. The task ID is retained; resume to poll it again without another submission.',
        });
        return;
      }
      let result: any;
      try {
        // DEV-42: an API job never touches the MCP connection (no dry run, no text_to_speech, no get_speech).
        if (this.isApiJob(job)) return await this.runApi(job, guard);
        if (job.status === 'queued') {
          const quoted = this.quote(job);
          if (quoted !== true && !(await quoted)) return;
          // A job cancelled while it was being quoted (its episode was deleted) is never submitted.
          if (this.store.job(job.id)?.status !== 'queued') return;
          this.update(job.id, 'submitting');
          const raw = await this.fish.call('text_to_speech', JSON.parse(job.args));
          await this.retainReceipt(job.id, raw);
          this.update(job.id, 'submitting', {result: raw});
          if ((raw as {isError?: boolean})?.isError) {
            // Fish answered with a failure, which it refunds; nothing is left to recover.
            this.update(job.id, 'failed', {
              error:
                'Fish refused this request, and refunds failed calls. Read the reason with get_take_response (or providerError in list_line_takes) before a new take.',
            });
            (this.runOwnership ?? this.ownership)(() => this.store.settleFish(job.id, 0));
            return;
          }
          this.noteCharge(job.id, raw);
          result = unpack(raw);
        } else if (job.status === 'waiting') {
          const raw = await this.fish.call('get_speech', {
            task_id: job.task_id,
          });
          await this.retainReceipt(job.id, raw);
          this.update(job.id, 'waiting', {result: raw});
          this.noteCharge(job.id, raw);
          result = unpack(raw);
        } else {
          const retained = JSON.parse(job.result!);
          this.record('job.provider-receipt:' + job.id, retained);
          result = unpack(retained);
        }
        const payload = result.data || result;
        if (['failed', 'error', 'cancelled', 'canceled'].includes(String(payload.status).toLowerCase())) {
          this.update(job.id, 'failed', {
            error:
              typeof payload.error === 'string'
                ? payload.error.slice(0, 1000)
                : 'The provider reported that this audio task did not complete.',
          });
          // Fish refunds failed calls.
          (this.runOwnership ?? this.ownership)(() => this.store.settleFish(job.id, 0));
          return;
        }
        const url = payload.audio_url || payload.audio?.audio_url;
        if (url) {
          const u = new URL(url);
          if (u.protocol !== 'https:') throw new Error('Audio must use HTTPS.');
          this.update(job.id, 'downloading', job.status === 'waiting' ? {retry_count: 0} : {});
          const raw = resolve(this.store.dir, `${job.id}.download`);
          if (!(await Bun.file(raw).exists())) {
            const response = await this.download(u, {signal: AbortSignal.timeout(120000)});
            if (!response.ok) throw new Error('Fish audio download failed.');
            const staged = raw + '.worker-' + crypto.randomUUID();
            await downloadMedia(response, staged);
            guard(() => renameSync(staged, raw));
          }
          const wav = resolve(this.store.dir, `${job.id}.wav`);
          const staged = wav + '.worker-' + crypto.randomUUID() + '.wav';
          const rate = this.voiceRate(job.id),
            finished = await this.finishAudio(job, staged, await this.processAudio(raw, staged, rate)),
            metadata = finished.metadata;
          this.record(VOICE_RATE_RECORD + job.id, rate);
          guard(() => renameSync(staged, wav));
          const args = JSON.parse(job.args);
          const project = {
            ...metadata,
            title: 'Signal & Sound',
            episode: 'Fish generation trial',
            provenance: 'Generated through Fish Audio MCP',
            segments: [
              {
                id: '1',
                speaker: 'Fish cast',
                text: finished.text ?? args.text,
                start: 0,
                end: metadata.duration,
                gain: 1,
              },
            ],
          };
          this.update(job.id, 'succeeded', {result: {project}, retry_count: 0, next_attempt: 0});
          this.settle(job.id, result);
          this.onSucceeded?.(job.id);
          await this.keepOriginal(raw, job.id);
        } else if (payload.task_id)
          this.update(job.id, 'waiting', {
            task_id: String(payload.task_id),
            poll_started: job.poll_started || this.now(),
            next_attempt: job.status === 'queued' ? 0 : this.now() + 5000,
            retry_count: 0,
          });
        else if (job.task_id && ['pending', 'processing', 'queued', 'running'].includes(payload.status))
          this.update(job.id, 'waiting', {
            poll_started: job.poll_started || this.now(),
            next_attempt: this.now() + 5000,
            retry_count: 0,
          });
        else
          throw new Error(
            'Unexpected Fish result; read the retained response with get_take_response before continuing.',
          );
      } catch (error) {
        try {
          guard(() => {});
        } catch (lost) {
          log.warn('Worker ownership was lost mid-job; the job is left for the current owner.', {
            task: job.id,
            err: error,
            ownership: lost,
          });
          return;
        }
        const current = this.store.job(job.id);
        const recoverable = ['waiting', 'downloading'].includes(current.status);
        const retries = current.retry_count + 1;
        this.update(
          job.id,
          current.status === 'submitting'
            ? 'needs_review'
            : recoverable && retries <= 5
              ? current.status
              : // DEV-42: a downloaded API line is paid for; a person decides rather than the line failing.
                this.isApiJob(current) && current.status === 'downloading'
                ? 'needs_review'
                : 'failed',
          {
            error: String(error),
            retry_count: retries,
            next_attempt: recoverable ? this.now() + Math.min(60000, 1000 * 2 ** (retries - 1)) : 0,
          },
        );
      }
    } finally {
      this.busy = false;
      this.runOwnership = null;
    }
  }
}
