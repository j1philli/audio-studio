import type {AudioStore} from '../sync-audio';
import type {CloudVersions} from '../sync';
import {quoteResearchTask, runResearchTask} from './pronunciation-research';
import {renameSync} from 'node:fs';
import {ProviderJobs} from './jobs';
import {quoteOpenAISpeech, runOpenAISpeech} from './openai-speech';
import {responseReceipt} from './http-result';
/** Trusted provider dispatch; credentials are resolved only inside the service worker. */
import {Store} from '../store';
import {Agents} from '../agents';
import {ProviderConfig} from './config';
import {TaskJournal, type TaskIntent} from './journal';
import {TaskCoordinator} from './coordinator';
import {TaskWorker} from './worker';
import {WorkerLease} from './lease';
import {quoteAssistant, runAssistant} from './assistant';
import {quoteTranscription, runTranscription} from './transcription';
import {quoteXaiSpeech, runXaiSpeech, type ArtifactSink} from './xai-speech';
import {downloadMedia, processMedia} from '../media';
import {join} from 'node:path';
import {assertMayStart} from '../episode-archive';
import {rm, writeFile} from 'node:fs/promises';
import type {HTTPTransport} from './http-result';
export function providerRuntime(
  store: Store,
  agents: Agents,
  config: ProviderConfig,
  journal: TaskJournal,
  transport: HTTPTransport = fetch,
  audio?: AudioStore,
  versions?: CloudVersions,
) {
  const quote = (intent: Readonly<TaskIntent>) => {
    // DEV-43: refuse new work on an archived (or deleted) episode before pricing it; the journal checks again
    // in the transaction that reserves.
    assertMayStart(store.db, intent.source.episode, 'new provider work');
    if (!config.credential(intent.provider))
      throw new Error('Connect this provider in native settings before authorizing generation.');
    if (intent.operation === 'research') return quoteResearchTask(agents, intent);
    if (intent.operation === 'assistant') return quoteAssistant(agents, intent);
    if (intent.operation === 'transcription') return quoteTranscription(store, agents, intent, audio, versions);
    if (intent.provider === 'xai') return quoteXaiSpeech(intent);
    return quoteOpenAISpeech(intent);
  };
  const coordinator = new TaskCoordinator(
    journal,
    (['openai', 'xai'] as const).map(provider => ({provider, quote})),
  );
  const jobs = new ProviderJobs(store, journal, coordinator);
  const worker = new TaskWorker(
    journal,
    new WorkerLease(store.db, Date.now),
    (['openai', 'xai'] as const).map(provider => ({
      provider,
      async run(intent, checkpoint, task) {
        const key = config.credential(provider) || '';
        if (intent.operation === 'research') return runResearchTask(agents, intent, key, checkpoint, transport);
        if (intent.operation === 'assistant')
          return runAssistant(agents, intent, key, task.id, checkpoint, transport, action => task.owned(action));
        if (intent.operation === 'transcription')
          return runTranscription(store, agents, intent, key, checkpoint, transport, audio, versions);
        if (provider === 'openai')
          return runOpenAISpeech(intent, key, task.id, store.dir, checkpoint, undefined, undefined, (from, to) =>
            task.owned(() => renameSync(from, to)),
          );
        if (provider === 'xai') {
          let retained: Record<string, unknown> | null = null;
          const sink: ArtifactSink = async response => {
            checkpoint({...responseReceipt(provider, response), stage: 'body-received'});
            const raw = join(store.dir, 'provider-' + task.id + '.raw'),
              wav = join(store.dir, task.id + '.wav'),
              staging = join(store.dir, 'provider-' + task.id + '.normalized-' + crypto.randomUUID() + '.wav');
            const bytes = await downloadMedia(response, raw, 72 * 1024 * 1024, 180000);
            retained = {...responseReceipt(provider, response), task: task.id, artifact: 'raw', bytes};
            checkpoint(retained);
            try {
              const project = await processMedia(raw, staging, 'tools/audio_metadata.py', {seconds: 900});
              task.owned(() => renameSync(staging, wav));
              // Keep the complete raw receipt and its request identity until journal completion.
              checkpoint({...retained, stage: 'normalized', duration: project.duration});
              return {bytes, path: wav, project};
            } finally {
              await rm(staging, {force: true});
            }
          };
          // The body is retained by the owned sink. The adapter makes exactly one request.
          const outcome = await runXaiSpeech(intent, key, sink, transport as typeof fetch);
          return outcome.kind === 'uncertain' && retained ? {...outcome, receipt: retained} : outcome;
        }
        return {
          kind: 'rejected' as const,
          receipt: {provider, submitted: false, classification: 'unsupported-operation'},
        };
      },
    })),
    async (task, outcome) => {
      const body = JSON.stringify(outcome);
      if (Buffer.byteLength(body) > 2 * 1024 * 1024) throw new Error('Late provider receipt exceeds retention limit.');
      await writeFile(join(store.dir, 'provider-' + task + '.orphan-' + crypto.randomUUID() + '.json'), body, {
        flag: 'wx',
        mode: 0o600,
      });
    },
    id => jobs.sync(id),
    id => jobs.eligible(id),
    async id => {
      await Promise.all(
        ['provider-' + id + '.raw', 'provider-' + id + '.pcm', 'provider-' + id + '.realtime.wav'].map(name =>
          rm(join(store.dir, name), {force: true}),
        ),
      );
    },
  );
  return {coordinator, worker, jobs};
}
