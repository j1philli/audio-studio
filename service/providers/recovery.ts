/** Local artifact recovery never contacts a provider or releases an uncertain bill. */
import {join} from 'node:path';
import {stat, rm} from 'node:fs/promises';
import {runMedia, processMedia} from '../media';
import {taskIntent, TaskJournal} from './journal';
export async function recoverProviderArtifact(
  journal: TaskJournal,
  dir: string,
  id: string,
  owned: <T>(action: () => T) => T,
) {
  const task = journal.get(id);
  if (!task || task.status !== 'needs_review') throw new Error('Choose an interrupted provider task.');
  const intent = taskIntent.parse(JSON.parse(task.payload)),
    receipt = task.receipt ? JSON.parse(task.receipt) : null;
  if (intent.operation !== 'synthesis')
    throw new Error(
      'This task has no recoverable audio recording. Inspect its receipt; no request will be resubmitted.',
    );
  owned(() => {});
  const wav = join(dir, id + '.wav'),
    raw = join(dir, 'provider-' + id + '.raw'),
    pcm = join(dir, 'provider-' + id + '.pcm'),
    wrapped = join(dir, 'provider-' + id + '.recovery.wav');
  let source = raw,
    bytes = 0;
  if (intent.provider === 'openai') {
    if (
      receipt?.status !== 'completed' ||
      !Number.isSafeInteger(receipt.bytes) ||
      receipt.bytes <= 0 ||
      receipt.bytes % 2
    )
      throw new Error(
        'Only partial or unconfirmed Realtime audio remains. Keep its receipt; it cannot become a complete take.',
      );
    const info = await stat(pcm);
    if (info.size !== receipt.bytes || info.size > 72 * 1024 * 1024)
      throw new Error('Retained PCM does not match its completion receipt.');
    bytes = info.size;
    await runMedia([
      'ffmpeg',
      '-v',
      'error',
      '-nostdin',
      '-y',
      '-f',
      's16le',
      '-ar',
      '24000',
      '-ac',
      '1',
      '-i',
      pcm,
      '-c:a',
      'pcm_s16le',
      wrapped,
    ]);
    source = wrapped;
  } else {
    // The HTTP sink writes this checkpoint only after the bounded download is complete.
    if (receipt?.artifact !== 'raw' || !Number.isSafeInteger(receipt.bytes) || receipt.bytes <= 0)
      throw new Error('No complete downloaded artifact is confirmed. Keep this task for provider reconciliation.');
    const info = await stat(raw);
    if (info.size !== receipt.bytes || info.size > 72 * 1024 * 1024)
      throw new Error('Retained download does not match its receipt.');
    bytes = info.size;
  }
  const staging = join(dir, id + '.recovered-' + crypto.randomUUID() + '.wav');
  try {
    const project = await processMedia(source, staging, 'tools/audio_metadata.py', {seconds: 900});
    // No await within the ownership transaction. A fenced predecessor cannot publish a take.
    const {renameSync} = await import('node:fs');
    owned(() => {
      const current = journal.get(id);
      if (current?.receipt !== task.receipt || current.status !== 'needs_review')
        throw new Error('The task changed while recovery was processing.');
      renameSync(staging, wav);
      journal.recoverArtifact(id, {path: wav, bytes, project});
    });
    await rm(raw, {force: true});
    await rm(pcm, {force: true});
    await rm(join(dir, 'provider-' + id + '.realtime.wav'), {force: true});
    return {id, project};
  } finally {
    await rm(staging, {force: true});
    await rm(wrapped, {force: true});
  }
}
