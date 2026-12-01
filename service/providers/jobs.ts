import {
  pronunciationInstructions,
  pronunciationReplacements,
  type PronunciationRule,
} from '../../studio/pronunciation-binding';
/** USD speech tasks join the same recording/take graph without consuming Fish credits. */
import {Store} from '../store';
import type {CastMember} from '../../studio/script';
import {TaskJournal, type TaskIntent} from './journal';
import {TaskCoordinator} from './coordinator';
export function memberSpeechInput(
  text: string,
  member: CastMember,
  direction = '',
  pronunciations: PronunciationRule[] = [],
) {
  const provider = member.provider ?? 'fish';
  if (provider === 'fish') throw new Error('Fish uses its live MCP schema.');
  if (provider === 'openai' && Object.keys(member.options || {}).length)
    throw new Error('OpenAI Realtime uses voice and delivery instructions; these custom controls are not supported.');
  if (provider === 'xai' && Object.keys(member.options || {}).some(key => key !== 'replace'))
    throw new Error(
      'xAI custom controls support the pronunciation map; use its language and speed fields for delivery.',
    );
  if (provider === 'openai')
    return {
      text,
      voice: member.voiceId,
      direction: [member.personality, direction, pronunciationInstructions(text, pronunciations)]
        .filter(Boolean)
        .join('\n'),
    };
  if (direction && !/^(?:\[[^\]\r\n]{1,120}\]\s*)+$/.test(direction))
    throw new Error(
      'xAI uses supported inline delivery tags, language and speed; freeform direction is not a model parameter.',
    );
  return {
    text: direction ? direction + '\n' + text : text,
    voiceId: member.voiceId,
    language: member.language ?? 'en',
    speed: member.speed ?? 1,
    ...(pronunciations.length || member.options?.replace
      ? {replace: pronunciationReplacements(text, pronunciations, member.options?.replace)}
      : {}),
  };
}
export class ProviderJobs {
  constructor(
    readonly store: Store,
    readonly journal: TaskJournal,
    readonly coordinator: TaskCoordinator,
  ) {}
  enqueue(
    episode: string,
    line: string,
    key: string,
    text: string,
    member: CastMember,
    direction = '',
    pronunciations: PronunciationRule[] = [],
  ) {
    const provider = member.provider;
    if (provider !== 'openai' && provider !== 'xai') throw new Error('Choose an installed dollar provider.');
    const task = this.coordinator.queue({
      provider,
      operation: 'synthesis',
      requestKey: key,
      source: {episode, revision: 0, clips: [line]},
      input: memberSpeechInput(text, member, direction, pronunciations),
    });
    const job = this.store.enqueueExternal(task.id, provider, JSON.parse(task.payload).input, key);
    this.store.db.query('INSERT OR IGNORE INTO provider_jobs(job,task) VALUES (?,?)').run(job.id, task.id);
    this.sync(task.id);
    return this.store.job(job.id);
  }
  requestAgain(id: string, attempt: string) {
    return this.store.db
      .transaction(() => {
        const task = this.coordinator.requestAgain(id, attempt),
          linked = this.store.db.query('SELECT job FROM provider_jobs WHERE task=?').get(id) as {job: string} | null;
        if (!linked) return task;
        const input = JSON.parse(task.payload),
          job = this.store.enqueueExternal(task.id, input.provider, input.input, input.requestKey);
        this.store.db.query('INSERT OR IGNORE INTO provider_jobs VALUES (?,?)').run(job.id, task.id);
        const take = this.store.db.query('SELECT * FROM episode_takes WHERE job=?').get(linked.job) as {
          episode: string;
          line: string;
          text: string;
          direction: string;
        } | null;
        if (take) {
          const controls = this.store.db.query('SELECT settings FROM retake_controls WHERE job=?').get(linked.job) as {
            settings: string;
          } | null;
          if (controls)
            this.store.db.query('INSERT OR IGNORE INTO retake_controls VALUES (?,?)').run(job.id, controls.settings);
          this.store.db
            .query('INSERT OR IGNORE INTO episode_takes VALUES (?,?,?,?,?,?)')
            .run(job.id, take.episode, take.line, take.text, take.direction, Date.now());
          // Only replace the still-selected failed attempt. A newer choice is retained.
          this.store.db
            .query('UPDATE episode_lines SET job=? WHERE episode=? AND line=? AND job=?')
            .run(job.id, take.episode, take.line, linked.job);
        }
        this.sync(task.id);
        return task;
      })
      .immediate();
  }
  eligible(id: string) {
    return !this.store.db
      .query(
        "SELECT 1 FROM provider_jobs p JOIN episode_lines own ON own.job=p.job JOIN episode_lines sibling ON sibling.episode=own.episode JOIN jobs j ON j.id=sibling.job WHERE p.task=? AND j.status IN ('failed','needs_review') LIMIT 1",
      )
      .get(id);
  }
  sync(id: string) {
    if (id === '*') {
      const rows = this.store.db.query('SELECT task FROM provider_jobs').all() as {task: string}[];
      for (const row of rows) this.sync(row.task);
      return;
    }
    const link = this.store.db.query('SELECT job FROM provider_jobs WHERE task=?').get(id) as {job: string} | null;
    if (!link) return;
    const task = this.journal.get(id);
    if (!task) throw new Error('Linked speech task is missing.');
    const statuses: Record<string, string> = {
        queued: 'queued',
        submitting: 'submitting',
        completed: 'succeeded',
        needs_review: 'needs_review',
        rejected: 'failed',
        cancelled: 'failed',
      },
      status = statuses[task.status];
    if (!status) throw new Error('Unknown provider task state.');
    const job = this.store.job(link.job);
    if (job.status === status) return;
    if (status === 'succeeded') {
      const result = task.result ? JSON.parse(task.result) : null,
        metadata = result?.project;
      if (
        !metadata ||
        !Number.isFinite(metadata.duration) ||
        metadata.duration <= 0 ||
        metadata.duration > 7200 ||
        !Array.isArray(metadata.peaks)
      )
        throw new Error('The provider task has no validated audio metadata.');
      this.store.update(job.id, status, {
        result: {
          project: {
            ...metadata,
            provenance: `Generated through ${task.provider === 'openai' ? 'OpenAI Realtime' : 'xAI'} speech`,
          },
        },
        error: '',
      });
    } else
      this.store.update(job.id, status, {
        error:
          status === 'needs_review'
            ? 'Provider submission outcome is uncertain. Inspect the retained task receipt before authorizing another take.'
            : status === 'failed'
              ? 'Provider task was rejected or cancelled before a complete recording was retained.'
              : '',
      });
  }
}
