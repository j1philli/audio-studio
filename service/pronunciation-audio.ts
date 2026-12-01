/** Download only audio explicitly retained as show pronunciation evidence. No synthesis. */
import {z} from 'zod';
import {join} from 'node:path';
import {mkdir, rm} from 'node:fs/promises';
import {Store} from './store';
import {ShowResources} from './show-resources';
import {AudioStore} from './sync-audio';
import {publicAudioResponse} from './public-audio';
import {downloadMedia, processMedia} from './media';
import {stableJSON} from '../studio/stable-json';
import {
  HourlyWindow,
  REFERENCE_AUDIO_QUOTAS,
  quotaExceeded,
  sweepStaleEntries,
  type ImportQuotas,
  type SweepResult,
} from './quotas';
const input = z
  .object({
    show: z.string().uuid(),
    entry: z.string().uuid(),
    alternative: z.string().uuid(),
    source: z.number().int().min(0).max(11),
    requestKey: z.string().min(1).max(128),
  })
  .strict();
export class PronunciationAudio {
  private flights = new Map<string, Promise<any>>();
  readonly quotas: Readonly<ImportQuotas>;
  private requests: HourlyWindow;
  constructor(
    readonly store: Store,
    readonly resources: ShowResources,
    readonly audio: AudioStore,
    readonly download: (url: string) => Promise<Response> = publicAudioResponse,
    quotas: Partial<ImportQuotas> = {},
  ) {
    this.quotas = {...REFERENCE_AUDIO_QUOTAS, ...quotas};
    this.requests = new HourlyWindow(this.quotas.requestsPerHour);
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS pronunciation_audio(key TEXT PRIMARY KEY,payload TEXT NOT NULL,id TEXT NOT NULL,result TEXT);',
    );
  }
  async retain(value: unknown) {
    const v = input.parse(value),
      old = this.store.db.query('SELECT * FROM pronunciation_audio WHERE key=?').get(v.requestKey) as {
        payload: string;
        id: string;
        result: string | null;
      } | null;
    let payload: string, id: string;
    if (old) {
      const saved = JSON.parse(old.payload);
      if (stableJSON(saved.request) !== stableJSON(v))
        throw new Error('This reference request names different evidence.');
      if (old.result) return JSON.parse(old.result);
      payload = old.payload;
      id = old.id;
    } else {
      const entry = this.resources.read(v.show).pronunciations.find(e => e.id === v.entry),
        alternative = entry?.alternatives.find(a => a.id === v.alternative),
        source = alternative?.sources[v.source];
      if (!source?.audio) throw new Error('Retain a sourced audio URL in this alternative before listening.');
      payload = stableJSON({request: v, source, term: entry!.term, rendering: alternative!.rendering});
      id = crypto.randomUUID();
      const saved = this.store.db
        .transaction(() => {
          const found = this.store.db
            .query('SELECT * FROM pronunciation_audio WHERE key=?')
            .get(v.requestKey) as typeof old;
          if (found) return found;
          if ((this.store.db.query('SELECT COUNT(*) AS n FROM pronunciation_audio').get() as {n: number}).n >= 1000)
            throw new Error('The retained reference library reached its limit.');
          const retained = this.retainedBytes();
          if (retained >= this.quotas.retainedBytes)
            throw quotaExceeded('bytes', 'The retained reference library reached its storage allowance.', {
              limit: this.quotas.retainedBytes,
              held: retained,
            });
          this.requests.take('Reference audio');
          this.store.db.query('INSERT INTO pronunciation_audio VALUES(?,?,?,NULL)').run(v.requestKey, payload, id);
          return {payload, id, result: null};
        })
        .immediate();
      if (saved.payload !== payload) throw new Error('The reference request was concurrently changed.');
      id = saved.id;
    }
    const existing = this.flights.get(v.requestKey);
    if (existing) return existing;
    if (this.flights.size >= 2)
      throw new Error('Two reference downloads are already running. Try this saved request again shortly.');
    const flight = this.perform(v.requestKey, id, JSON.parse(payload)).finally(() => this.flights.delete(v.requestKey));
    this.flights.set(v.requestKey, flight);
    return flight;
  }
  /** Verified bytes retained by completed reference downloads. */
  retainedBytes() {
    return (
      this.store.db
        .query(
          "SELECT COALESCE(SUM(json_extract(result,'$.audio.bytes')),0) AS n FROM pronunciation_audio WHERE result IS NOT NULL",
        )
        .get() as {n: number}
    ).n;
  }
  /** Removes staging files left by interrupted downloads. */
  sweepStale(now = Date.now()): Promise<SweepResult> {
    return sweepStaleEntries(join(this.store.dir, 'pronunciation-audio'), now - this.quotas.staleAfterMs, name =>
      /\.(raw|wav)$/.test(name),
    );
  }
  private async perform(key: string, id: string, payload: any) {
    const folder = join(this.store.dir, 'pronunciation-audio'),
      attempt = id + '-' + crypto.randomUUID(),
      raw = join(folder, attempt + '.raw'),
      wav = join(folder, attempt + '.wav');
    await mkdir(folder, {recursive: true});
    try {
      const response = await this.download(payload.source.audio);
      if (!response.ok) throw new Error('This reference recording is unavailable.');
      await downloadMedia(response, raw, 64 * 1024 * 1024, 180000);
      const project = await processMedia(raw, wav, 'tools/audio_metadata.py', {
          seconds: 120,
          stereo: true,
          processMs: 180000,
        }),
        audio = await this.audio.registerFile(wav, project.duration),
        result = {
          id,
          src: 'app:/data/recordings/' + id + '.wav',
          duration: project.duration,
          peaks: project.peaks,
          source: payload.source,
          term: payload.term,
          rendering: payload.rendering,
          audio: {hash: audio.hash, bytes: audio.bytes, duration: audio.duration, chunks: audio.chunks},
        };
      return this.store.db
        .transaction(() => {
          const prior = this.store.db.query('SELECT result FROM pronunciation_audio WHERE key=?').get(key) as {
            result: string | null;
          };
          if (prior.result) return JSON.parse(prior.result);
          this.store.db
            .query('UPDATE pronunciation_audio SET result=? WHERE key=? AND result IS NULL')
            .run(JSON.stringify(result), key);
          return result;
        })
        .immediate();
    } finally {
      await Promise.all([rm(raw, {force: true}), rm(wav, {force: true})]);
    }
  }
}
