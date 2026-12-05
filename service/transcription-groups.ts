/** One immutable recording, independently journaled five-minute chunks and honest partial results. */
import {assertMayStart} from './episode-archive';
import {z} from 'zod';
import type {Store} from './store';
import type {Agents} from './agents';
import type {CloudVersions} from './sync';
import type {AudioStore} from './sync-audio';
import type {TaskJournal} from './providers/journal';
import type {TaskCoordinator} from './providers/coordinator';
import {checkedTranscriptionSource, sourceChunk} from './providers/transcription-source';
import {stableJSON} from '../studio/stable-json';
import {compareTranscript, type TranscriptWord} from '../studio/transcript-compare';
const input = z
  .object({
    context: z.string().uuid(),
    provider: z.enum(['openai', 'xai']),
    version: z.string().regex(/^[a-f0-9]{64}$/),
    src: z.string().min(1).max(1500),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    reference: z.string().max(250000).default(''),
    requestKey: z.string().min(1).max(160),
  })
  .strict();
type Row = {id: string; episode: string; key: string; payload: string; tasks: string; result: string | null};
export class TranscriptionGroups {
  constructor(
    readonly store: Store,
    readonly agents: Agents,
    readonly versions: CloudVersions,
    readonly audio: AudioStore,
    readonly journal: TaskJournal,
    readonly coordinator: TaskCoordinator,
  ) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS transcription_groups(id TEXT PRIMARY KEY,episode TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,tasks TEXT NOT NULL,result TEXT,UNIQUE(episode,key));CREATE TABLE IF NOT EXISTS transcription_retries(group_id TEXT NOT NULL,task TEXT NOT NULL,attempt TEXT NOT NULL,replacement TEXT NOT NULL,PRIMARY KEY(group_id,task,attempt));',
    );
  }
  queue(value: unknown) {
    const v = input.parse(value),
      context = this.agents.context(v.context),
      project = this.agents.project(v.context),
      asset = project.assets.find(a => a.src === v.src);
    if (!asset) throw new Error('Choose a recording in this shared episode.');
    const payload = stableJSON(v),
      previous = this.store.db
        .query('SELECT * FROM transcription_groups WHERE episode=? AND key=?')
        .get(context.episode, v.requestKey) as Row | null;
    if (previous) {
      if (previous.payload !== payload)
        throw new Error('This transcription request already names different source audio or reference text.');
      return {id: previous.id, episode: context.episode, chunks: JSON.parse(previous.tasks).length};
    }
    // DEV-43: an archived (or deleted) episode starts no new transcription; each chunk's task checks again.
    assertMayStart(this.store.db, context.episode, 'transcribing');
    if (
      (
        this.store.db.query('SELECT COUNT(*) AS n FROM transcription_groups WHERE episode=?').get(context.episode) as {
          n: number;
        }
      ).n >= 500
    )
      throw new Error('This episode reached 500 retained transcription groups. Prior results are preserved.');
    const id = crypto.randomUUID(),
      clips = project.segments.filter(c => c.assetId === asset.id).map(c => c.id),
      chunks: z.infer<typeof sourceChunk>[] = [];
    const count = Math.ceil(asset.duration / 300),
      span = asset.duration / count;
    if (span < 0.05) throw new Error('The recording is too short to transcribe.');
    for (let index = 0; index < count; index++)
      chunks.push({
        version: v.version,
        src: v.src,
        hash: v.hash,
        offset: index * span,
        seconds: index === count - 1 ? asset.duration - index * span : span,
      });
    for (const chunk of chunks)
      checkedTranscriptionSource(
        this.agents,
        this.versions,
        this.audio,
        {
          provider: v.provider,
          operation: 'transcription',
          requestKey: 'preflight',
          source: {episode: context.episode, revision: project.revision, clips},
          input: {},
        },
        v.context,
        chunk,
      );
    return this.store.db
      .transaction(() => {
        const replay = this.store.db
          .query('SELECT * FROM transcription_groups WHERE episode=? AND key=?')
          .get(context.episode, v.requestKey) as Row | null;
        if (replay) {
          if (replay.payload !== payload) throw new Error('This request changed during preparation.');
          return {id: replay.id, episode: context.episode, chunks: JSON.parse(replay.tasks).length};
        }
        const tasks = chunks.map(
          (chunk, index) =>
            this.coordinator.queue({
              provider: v.provider,
              operation: 'transcription',
              requestKey: 'transcription:' + id + ':' + index,
              source: {episode: context.episode, revision: project.revision, clips},
              input: {context: v.context, chunk},
            }).id,
        );
        this.store.db
          .query('INSERT INTO transcription_groups VALUES(?,?,?,?,?,NULL)')
          .run(id, context.episode, v.requestKey, payload, JSON.stringify(tasks));
        return {id, episode: context.episode, chunks: tasks.length};
      })
      .immediate();
  }
  private row(id: string) {
    const row = this.store.db
      .query('SELECT * FROM transcription_groups WHERE id=?')
      .get(z.string().uuid().parse(id)) as Row | null;
    if (!row) throw new Error('Transcription group not found.');
    return row;
  }
  async read(id: string, page = 0, all = false): Promise<any> {
    const row = this.row(id),
      v = input.parse(JSON.parse(row.payload)),
      tasks = (JSON.parse(row.tasks) as string[]).map(id => this.journal.get(id)!);
    if (tasks.some(t => !t)) throw new Error('A retained transcription task is missing.');
    const chunks = tasks.map((task, index) => ({
        id: task.id,
        index,
        status: task.status,
        offset: sourceChunk.parse(JSON.parse(task.payload).input.chunk).offset,
        seconds: sourceChunk.parse(JSON.parse(task.payload).input.chunk).seconds,
      })),
      complete = tasks.every(t => t.status === 'completed');
    let result = row.result ? JSON.parse(row.result) : null;
    if (complete && !result) {
      const artifacts = tasks.map(t => JSON.parse(t.result!));
      for (let i = 0; i < artifacts.length; i++) {
        const expected = JSON.parse(tasks[i].payload).input.chunk,
          r = artifacts[i];
        if (r.type !== 'transcription' || stableJSON(r.recording) !== stableJSON(expected))
          throw new Error('A transcript result belongs to different audio.');
      }
      const text = artifacts.map(a => a.text).join(' ');
      if (text.length > 250000)
        throw new Error('The combined transcript exceeds its review limit. All original chunk results are retained.');
      const timed = artifacts.every(
          a => a.alignment === 'provider-words' && Array.isArray(a.words) && a.words.length > 0,
        ),
        words: TranscriptWord[] = timed
          ? artifacts.flatMap(a =>
              a.words.map((w: any) => ({
                text: w.text,
                start: w.start + a.recording.offset,
                end: w.end + a.recording.offset,
              })),
            )
          : [];
      let comparison = null,
        comparisonError = '';
      if (v.reference.trim())
        try {
          comparison = await compareTranscript(v.reference, timed ? words : text, {
            yield: () => new Promise(resolve => setTimeout(resolve, 0)),
          });
        } catch (e) {
          comparisonError = (e as Error).message;
        }
      result = {text, alignment: timed ? 'provider-words' : 'text-only', comparison, comparisonError};
      if (
        !this.store.db
          .query('UPDATE transcription_groups SET result=? WHERE id=? AND tasks=?')
          .run(JSON.stringify(result), id, row.tasks).changes
      )
        return this.read(id, page);
    }
    const pages = Math.ceil((result?.text?.length ?? 0) / 4000),
      at = Math.max(0, Math.min(Number.isInteger(page) ? page : 0, Math.max(0, pages - 1)));
    return {
      id,
      episode: row.episode,
      provider: v.provider,
      reference: v.reference,
      src: v.src,
      hash: v.hash,
      version: v.version,
      complete,
      chunks,
      completed: tasks.filter(t => t.status === 'completed').length,
      pages,
      page: at,
      text: all ? (result?.text ?? '') : (result?.text ?? '').slice(at * 4000, (at + 1) * 4000),
      alignment: result?.alignment ?? 'none',
      comparison: result?.comparison ?? null,
      comparisonError: result?.comparisonError ?? '',
      boundaryNote:
        'Five-minute source windows may cut a word. Review chunk boundaries. Text agreement does not verify pronunciation, emotion or speaker identity.',
    };
  }
  /**
   * Provider word timings for a generated take's recording (`…/<job>.wav` in an episode context), from
   * the newest complete transcription whose every chunk returned actual word intervals; else null.
   */
  recordingWords(episode: string, job: string): {text: string; start: number; end: number}[] | null {
    const rows = this.store.db
      .query('SELECT * FROM transcription_groups WHERE episode=? ORDER BY rowid DESC')
      .all(episode) as Row[];
    for (const row of rows) {
      const src = String(JSON.parse(row.payload).src ?? '');
      if (!src.endsWith(`/${job}.wav`)) continue;
      const tasks = (JSON.parse(row.tasks) as string[]).map(id => this.journal.get(id));
      if (!tasks.length || tasks.some(t => t?.status !== 'completed' || !t.result)) continue;
      const artifacts = tasks.map(t => JSON.parse(t!.result!));
      if (!artifacts.every(a => a.alignment === 'provider-words' && Array.isArray(a.words) && a.words.length)) continue;
      return artifacts.flatMap(a =>
        a.words.map((w: {text: string; start: number; end: number}) => ({
          text: String(w.text),
          start: w.start + a.recording.offset,
          end: w.end + a.recording.offset,
        })),
      );
    }
    return null;
  }
  retry(id: string, taskId: string, attempt: string) {
    return this.store.db
      .transaction(() => {
        const prior = this.store.db
          .query('SELECT replacement FROM transcription_retries WHERE group_id=? AND task=? AND attempt=?')
          .get(id, taskId, attempt) as {replacement: string} | null;
        if (prior) return {id, task: prior.replacement};
        const row = this.row(id),
          tasks = JSON.parse(row.tasks) as string[],
          index = tasks.indexOf(z.string().uuid().parse(taskId));
        if (index < 0) throw new Error('This task is not part of the recording transcription.');
        const next = this.coordinator.requestAgain(taskId, z.string().uuid().parse(attempt));
        tasks[index] = next.id;
        this.store.db.query('INSERT INTO transcription_retries VALUES(?,?,?,?)').run(id, taskId, attempt, next.id);
        this.store.db
          .query('UPDATE transcription_groups SET tasks=?,result=NULL WHERE id=?')
          .run(JSON.stringify(tasks), id);
        return {id, task: next.id};
      })
      .immediate();
  }
}
