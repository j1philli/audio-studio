/** Owner console playback. Stream the current line mix, with no export or change to the episode. */
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {reviewLineSpan} from '../studio/line-label';
import {renderSpec} from '../studio/model';
import {historyContent} from '../studio/sync-origins';
import {NotFound} from './errors';
import {decodePlan, mixRange, type MixSource} from './mix-analysis';
import type {NoteReviews} from './note-reviews';
import {applyMaster, clipWindow, mixClip, RATE, samplePlan, toPcm16, wavHeader} from './render-mix';
import {byteRange, type Renders} from './renders';

export function reviewAudio(req: Request, reviews: NoteReviews, renders: Renders, episodeId: string, entity: string) {
  const note = reviews.list(episodeId, {includeDeleted: false}).notes.find(n => n.entityId === entity);
  if (!note?.lineAnchored) throw new NotFound('No playable line suggestion.');
  const source = renders.analysisSource({episodeId}),
    span = reviewLineSpan(source.project, note.lines, note, note.links);
  if (!span) throw new NotFound('The selected lines are no longer in the episode.');
  const {first, last} = mixRange(source, span.start, span.end),
    header = wavHeader(last - first),
    etag = `"${source.versionId ?? historyContent(source.project)}-${first}-${last}"`,
    bytes = byteRange(req, header.length + 4 * (last - first), etag);
  if (bytes instanceof Response) return bytes;
  const {start, end, status, headers} = bytes;
  const plan = samplePlan(renderSpec(source.project));
  source.assertRecordings(decodePlan(plan.clips, first, last).windows.map(w => w.src));
  const cancel = new AbortController(),
    signal = AbortSignal.any([req.signal, cancel.signal]),
    chunks = audioChunks(source, plan, header, first, last, start, end + 1, signal);
  return new Response(
    req.method === 'HEAD'
      ? null
      : new ReadableStream({
          async pull(controller) {
            const next = await chunks.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          async cancel() {
            cancel.abort();
            await chunks.return();
          },
        }),
    {status, headers: {...headers, ETag: etag, 'Content-Type': 'audio/wav'}},
  );
}

// A browser may probe just the WAV header, seek to a non-frame boundary or cancel mid-line.
// Decode in aligned windows so seeks reuse the same samples and cancellation bounds work.
// The decoder cache is shared with mix analysis. A stopped player leaves its in-flight
// window to finish for other readers but never schedules another one.
async function* audioChunks(
  source: MixSource,
  plan: ReturnType<typeof samplePlan>,
  header: Uint8Array,
  first: number,
  last: number,
  start: number,
  stop: number,
  signal: AbortSignal,
) {
  if (start < header.length) yield header.slice(start, stop);
  if (stop <= header.length || signal.aborted) return;
  const from = first + Math.max(0, Math.floor((start - header.length) / 4)),
    to = first + Math.ceil((stop - header.length) / 4),
    size = 10 * RATE,
    work = await mkdtemp(join(tmpdir(), 'studio-review-'));
  try {
    for (
      let baseFrame = first + Math.floor((from - first) / size) * size;
      baseFrame < to && !signal.aborted;
      baseFrame += size
    ) {
      const limit = Math.min(baseFrame + size, last),
        {windows, byId} = decodePlan(plan.clips, baseFrame, limit),
        files = await source.decode(windows, work, Date.now() + 30000, signal);
      try {
        const until = Math.min(limit, to);
        for (let at = Math.max(from, baseFrame); at < until && !signal.aborted; at += RATE) {
          const count = Math.min(RATE, until - at),
            block = new Float32Array(count * 2);
          for (const clip of plan.clips) {
            const w = clipWindow(clip, at, count);
            if (!w) continue;
            const span = byId.get(clip.id)!,
              file = files.get(span.key)!,
              pos = clip.sourceStart + w.first - clip.start - span.start * RATE,
              frames = Math.min(w.end - w.first, file.frames - pos);
            if (frames <= 0) continue;
            const offset = (file.byteOffset ?? 0) + pos * 4,
              samples = new Int16Array(
                await Bun.file(file.path)
                  .slice(offset, offset + frames * 4)
                  .arrayBuffer(),
              );
            mixClip(block, at, clip, w.first, samples, samples.length / 2, plan.speech, plan.origin);
          }
          applyMaster(block, plan.master);
          const pcm = new Int16Array(block.length),
            base = header.length + (at - first) * 4;
          toPcm16(block, pcm, {peak: 0, clipped: 0});
          yield new Uint8Array(pcm.buffer).subarray(Math.max(0, start - base), stop - base);
        }
      } finally {
        for (const file of files.values()) file.release?.();
      }
    }
  } finally {
    await rm(work, {recursive: true, force: true});
  }
}
