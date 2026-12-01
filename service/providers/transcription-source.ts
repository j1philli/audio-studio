/** Imported recordings bind to a retained cloud archive before a paid chunk is requested. */
import {z} from 'zod';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {join} from 'node:path';
import {rm} from 'node:fs/promises';
import {AudioStore} from '../sync-audio';
import {CloudVersions} from '../sync';
import {Agents} from '../agents';
import {currentProject, openDocument} from '../../studio/model';
import {projectIdentity} from '../../studio/proposals';
import {runMedia} from '../media';
import type {TaskIntent} from './journal';
export const sourceChunk = z
  .object({
    version: z.string().regex(/^[a-f0-9]{64}$/),
    src: z.string().min(1).max(1500),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
    offset: z.number().finite().nonnegative().max(7200),
    seconds: z.number().finite().min(0.05).max(300),
  })
  .strict();
export function checkedTranscriptionSource(
  agents: Agents,
  versions: CloudVersions,
  audio: AudioStore,
  intent: Readonly<TaskIntent>,
  contextId: string,
  chunk: z.infer<typeof sourceChunk>,
) {
  const context = agents.context(contextId),
    project = agents.project(contextId),
    branch = versions.get(chunk.version);
  if (
    branch.episode !== intent.source.episode ||
    context.episode !== intent.source.episode ||
    project.revision !== intent.source.revision ||
    intent.source.clips.some(id => !project.segments.some(c => c.id === id)) ||
    projectIdentity(currentProject(openDocument(branch.snapshot.document))) !== projectIdentity(project)
  )
    throw new Error('The transcription source does not match its immutable shared episode state.');
  const media = branch.snapshot.media.find(m => m.src === chunk.src && m.hash === chunk.hash),
    asset = project.assets.find(a => a.src === chunk.src);
  if (
    !media ||
    !asset ||
    Math.abs(media.duration - asset.duration) > 3 / 44100 ||
    chunk.offset + chunk.seconds > asset.duration + 3 / 44100
  )
    throw new Error('The requested transcription chunk is outside its verified source recording.');
  audio.assertReady(media.hash, media.bytes, media.duration);
  return {media, path: audio.path(media.hash)};
}
export async function prepareTranscriptionChunk(
  path: string,
  hash: string,
  chunk: z.infer<typeof sourceChunk>,
  dir: string,
) {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(path)) digest.update(bytes as Buffer);
  if (digest.digest('hex') !== hash)
    throw new Error('The retained recording no longer matches its immutable hash. Repair it before transcribing.');
  const target = join(dir, 'transcription-' + crypto.randomUUID() + '.wav');
  try {
    await runMedia(
      [
        'ffmpeg',
        '-v',
        'error',
        '-nostdin',
        '-y',
        '-ss',
        String(chunk.offset),
        '-i',
        path,
        '-t',
        String(chunk.seconds),
        '-ar',
        '16000',
        '-ac',
        '1',
        '-c:a',
        'pcm_s16le',
        '-f',
        'wav',
        target,
      ],
      120000,
    );
    const file = Bun.file(target);
    if (file.size > 25 * 1024 * 1024 || file.size < 45)
      throw new Error('The transcription chunk did not normalize within its upload bound.');
    return {file, cleanup: () => rm(target, {force: true})};
  } catch (e) {
    await rm(target, {force: true});
    throw e;
  }
}
