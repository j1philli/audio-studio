// Audition assets, saved auditions, waveform windows and take candidates.
// Part of the data module composed in app.ts.
import type {Storage, Store as SecretStore} from './app.contract.d.ts';
import {currentProject, peakBins, type Document, type Project} from './model';
import {changeCache, contextFor, entryFor, hydrateTakeAsset, readCache, type Candidate} from './takes';
import {localMediaAvailable} from './app-document';
import {downloadRecording} from './recording-download';
import {api} from './app-service';
import {readPronunciationAudio} from './pronunciation-audio';
import {voiceAssets} from './voice-workshop';
import {musicAssets} from './music';
import {syncAuditionAssets} from './sync-client';
import type {Review} from './workspace';
import {historyPlan, referencePlan, type AudioPlan} from './audition';
import {heardDocument} from './sync-history';
import {auditionWavesAsync, type WaveLane} from './audition-wave';
import {isDemoSource} from './demo';
declare const scheduler: {yield(): Promise<void>};
export async function candidateFor(
  storage: Storage,
  project: Project,
  clipId: string,
  takeId: string,
  endpoint: string,
  token: string,
  store: SecretStore,
  native?: import('./app.contract.d.ts').NativeModule | null,
): Promise<Candidate> {
  const context = contextFor(project, clipId),
    cache = await readCache(storage, project.src);
  const take = entryFor(context, cache).takes.find(t => t.id === takeId);
  if (!take || take.status !== 'succeeded') throw new Error('Choose a completed take from this clip’s take list.');
  if (take.asset) {
    if (await localMediaAvailable(storage, take.asset.src))
      return {...take, asset: await hydrateTakeAsset(storage, take.asset)};
    if (token.trim()) await store.set('trial.service', token.trim());
    const credential = token.trim() || (await store.get('trial.service'));
    if (!credential) throw new Error('Pair this device in Settings first.');
    await downloadRecording(storage, endpoint, credential, take.id, take.asset.duration, native);
    return {...take, asset: await hydrateTakeAsset(storage, take.asset)};
  }
  const job = await api(endpoint, `/v1/jobs/${take.id}`, token, store);
  if (job.status !== 'succeeded' || !job.result) throw new Error('This take has not finished.');
  const metadata = JSON.parse(job.result).project;
  if (
    !Number.isFinite(metadata.duration) ||
    metadata.duration < 0.05 ||
    metadata.duration > 7200 ||
    !Array.isArray(metadata.peaks)
  )
    throw new Error('Invalid take audio metadata.');
  const credential = token.trim() || (await store.get('trial.service'));
  const src = await downloadRecording(storage, endpoint, credential || '', take.id, metadata.duration, native);
  const downloaded: Candidate = {
    ...take,
    sourceStart: 0,
    sourceEnd: metadata.duration,
    duration: metadata.duration,
    asset: {
      id: take.original ? context.lineId : `${context.lineId}@${take.id}`,
      src,
      duration: metadata.duration,
      bins: peakBins(metadata.peaks, metadata.duration),
    },
  };
  await changeCache(
    storage,
    c => {
      const entry = c.entries[context.key];
      if (entry) entry.takes = entry.takes.map(t => (t.id === take.id ? downloaded : t));
    },
    project.src,
  );
  return downloaded;
}
const assetIndexes = new WeakMap<Document, Promise<Map<string, number>>>();
export async function auditionAssets(storage: Storage, doc: Document) {
  let index = assetIndexes.get(doc);
  if (!index) {
    index = (async () => {
      const map = new Map<string, number>(),
        seen = new Set<object>();
      for (let i = 0; i < doc.states.length; i++) {
        const list = doc.states[i].project.assets;
        if (!seen.has(list)) {
          seen.add(list);
          for (const a of list) map.set(a.src, Math.max(map.get(a.src) || 0, a.duration));
        }
        if (i % 16 === 15 && typeof scheduler !== 'undefined') await scheduler.yield();
      }
      return map;
    })();
    assetIndexes.set(doc, index);
  }
  const project = currentProject(doc),
    map = new Map(await index),
    cache = await readCache(storage, project.src),
    demo =
      isDemoSource(project.src) && project.segments.some(c => c.id === '1')
        ? entryFor(contextFor(project, '1'), cache).takes
        : [];
  for (const t of [...Object.values(cache.entries).flatMap(e => e.takes), ...demo])
    if (t.asset) map.set(t.asset.src, Math.max(map.get(t.asset.src) || 0, t.asset.duration));
  for (const reference of await readPronunciationAudio(storage))
    map.set(reference.src, Math.max(reference.duration, map.get(reference.src) || 0));
  for (const [src, duration] of await voiceAssets(storage)) map.set(src, Math.max(duration, map.get(src) || 0));
  for (const [src, duration] of await musicAssets(storage)) map.set(src, Math.max(duration, map.get(src) || 0));
  for (const [src, duration] of await syncAuditionAssets(storage, project.src))
    map.set(src, Math.max(duration, map.get(src) || 0));
  return map;
}
export function savedAudition(doc: Document, review: Review, kind: string, takeId: string, context: boolean) {
  let audition, label;
  if (kind === 'note' || kind === 'receipt') {
    const split = takeId.lastIndexOf('/');
    const note =
      kind === 'receipt'
        ? review.receipts
            ?.find(r => r.id === takeId.slice(0, split))
            ?.snapshot?.find(n => n.id === takeId.slice(split + 1))
        : review.markers.find(n => n.id === takeId);
    if (!note || (kind === 'note' && note.deleted)) throw new Error('This review note is unavailable.');
    audition = referencePlan(heardDocument(doc, review, note, kind === 'receipt' ? takeId.slice(0, split) : ''), note);
    label = `${kind === 'receipt' ? 'Delivered mix' : 'Heard mix'} · revision ${note.anchor!.revision}`;
  } else {
    const revision = doc.states.find(s => String(s.id) === takeId);
    if (!revision) throw new Error('This audio revision is unavailable.');
    audition = historyPlan(doc, revision.id, kind === 'history-before', context);
    label = `${kind === 'history-before' ? 'Before' : 'After'} revision ${revision.id} · ${revision.label}${context && revision.focus ? ' · start of change (up to 20s)' : ''}${!audition.plan.clips.length ? ' · silence in this window' : ''}`;
  }
  return {audition, label};
}
// The active preview and its waveform consume the same validated plan. Never reuse
// it across document changes, owners or altered specs. File availability is still
// checked at the point of playback, including after a download has been removed.
export const preparedAuditionProjects = new WeakMap<
  Document,
  {owner: string; spec: string; project: Project; plan: AudioPlan}
>();
export function preparedAudition(doc: Document, owner: string, spec: string) {
  const prepared = preparedAuditionProjects.get(doc);
  return prepared?.owner === owner && prepared.spec === spec ? prepared : undefined;
}
const waveformWindows = new WeakMap<Document, Map<string, Promise<WaveLane[]>>>();
export async function wavesFor(
  storage: Storage,
  doc: Document,
  plan: AudioPlan,
  snapshot?: Project,
  focusStart = 0,
  focusEnd = plan.duration,
  focusIds: string[] = [],
) {
  const project = snapshot || currentProject(doc),
    key = JSON.stringify([project.revision, plan, focusStart, focusEnd, focusIds]);
  let windows = waveformWindows.get(doc);
  if (!windows) {
    windows = new Map();
    waveformWindows.set(doc, windows);
  }
  const known = windows.get(key);
  if (known) return known;
  const pending = (async () => {
    const needed = new Set(plan.clips.map(c => c.src)),
      assets = new Map(project.assets.filter(a => needed.has(a.src)).map(a => [a.src, a])),
      labels = new Map(project.segments.map(c => [c.id, c.speaker]));
    if (assets.size < needed.size) {
      const cache = await readCache(storage, project.src),
        demo =
          isDemoSource(project.src) && project.segments.some(c => c.id === '1')
            ? entryFor(contextFor(project, '1'), cache).takes
            : [];
      for (const take of [...Object.values(cache.entries).flatMap(e => e.takes), ...demo])
        if (take.asset && needed.has(take.asset.src))
          assets.set(take.asset.src, await hydrateTakeAsset(storage, take.asset));
    }
    return auditionWavesAsync(plan, assets, labels, {start: focusStart, end: focusEnd}, new Set(focusIds));
  })();
  if (windows.size >= 12) windows.delete(windows.keys().next().value!);
  windows.set(key, pending);
  void pending.catch(() => windows!.delete(key));
  return pending;
}
