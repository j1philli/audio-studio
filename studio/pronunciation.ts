/** Offline show pronunciation choices are staged against explicit retained evidence. */
import {z} from 'zod';
import {chooserLabel, evidenceKindLabel, pronunciationEntry, pronunciationStatus} from './creative-resources';
import {syncValueHash} from './sync-client';
import type {Storage} from './app.contract.d.ts';
import {gate} from './gates';
import {stateFs} from './state-files';
export const pronunciationMemory = z
  .object({
    show: z.string().uuid(),
    revision: z.number().int().nonnegative(),
    pronunciations: z.array(pronunciationEntry).max(500),
    /** The owner's show setting (R3): agent connections may choose pronunciations. Absent from older services. */
    agentsMaySelectPronunciations: z.boolean().optional(),
  })
  .strict();
const staged = z
  .object({entry: z.string().uuid(), chosen: z.string().uuid().nullable(), before: pronunciationEntry})
  .strict();
const cached = z
  .object({base: pronunciationMemory, pending: z.array(staged).max(500), remote: pronunciationMemory.nullable()})
  .strict();
export type PronunciationCache = z.infer<typeof cached>;
const path = (service: string, show: string) => 'app:/data/pronunciation-' + syncValueHash([service, show]) + '.json';
export async function readPronunciations(
  storage: Storage,
  service: string,
  show: string,
): Promise<PronunciationCache | null> {
  try {
    return cached.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path(service, show)))));
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return null;
    throw e;
  }
}
export async function changePronunciations(
  storage: Storage,
  service: string,
  show: string,
  change: (value: PronunciationCache | null) => PronunciationCache,
) {
  const lock = await gate(storage, path(service, show) + '.lock');
  try {
    const value = cached.parse(change(await readPronunciations(storage, service, show)));
    await stateFs(storage).atomicWriteFile(path(service, show), new TextEncoder().encode(JSON.stringify(value)));
    return value;
  } finally {
    await lock.unlock();
  }
}
export const refreshPronunciations = (storage: Storage, service: string, show: string, value: unknown) => {
  const memory = pronunciationMemory.parse(value);
  return changePronunciations(storage, service, show, prior =>
    prior?.pending.length ? {...prior, remote: memory} : {base: memory, pending: [], remote: null},
  );
};
export const choosePronunciation = (storage: Storage, service: string, show: string, id: string, chosen: string) =>
  changePronunciations(storage, service, show, value => {
    if (!value) throw new Error('Download this show’s pronunciation evidence first.');
    const entry = value.base.pronunciations.find(e => e.id === id);
    if (!entry || !entry.alternatives.some(a => a.id === chosen))
      throw new Error('Choose one of the retained alternatives.');
    const old = value.pending.find(p => p.entry === id),
      pending = {entry: id, chosen, before: old?.before ?? entry};
    return {...value, pending: [...value.pending.filter(p => p.entry !== id), pending]};
  });
const statusLabels = {
  pending: 'Needs research',
  researched: 'Researched · no choice yet',
  chosen: 'Chosen',
} as const;
export function pronunciationView(value: PronunciationCache | null) {
  const entries = (value?.base.pronunciations ?? []).map(e => {
    const pending = value!.pending.find(p => p.entry === e.id),
      remote = value!.remote?.pronunciations.find(r => r.id === e.id),
      chosen = pending ? pending.chosen : e.chosen,
      conflict =
        !!pending &&
        !!value!.remote &&
        (!remote || remote.chosen !== pending.before.chosen || !remote.alternatives.some(a => a.id === chosen));
    const status = pronunciationStatus({...e, chosen});
    return {
      id: e.id,
      term: e.term,
      locale: e.locale,
      meaning: e.meaning,
      status,
      statusLabel: statusLabels[status] + (pending ? ' on this device' : ''),
      /** "Chosen by Pod Bot" / "Chosen by you" for the shared choice; '' while a local choice is staged. */
      chosenBy: pending ? '' : chooserLabel(e),
      pending: !!pending,
      conflict,
      cloudChoice: remote?.alternatives.find(a => a.id === remote.chosen)?.rendering || 'No selection',
      alternatives: e.alternatives.map(a => ({
        id: a.id,
        rendering: a.rendering,
        notation: a.notation,
        note: a.note,
        chosen: a.id === chosen,
        sources: a.sources.map((s, i) => ({
          id: String(i),
          title: s.title,
          url: s.url ?? '',
          excerpt: s.excerpt,
          kind: s.kind,
          kindLabel: evidenceKindLabel(s.kind),
          reference: s.reference ?? '',
          audio: s.audio ?? '',
        })),
      })),
    };
  });
  return {
    available: !!value,
    revision: value?.base.revision ?? 0,
    agentsMaySelect: (value?.remote ?? value?.base)?.agentsMaySelectPronunciations !== false,
    pending: value?.pending.length ?? 0,
    needsResearch: entries.filter(e => e.status === 'pending').length,
    researched: entries.filter(e => e.status === 'researched').length,
    chosen: entries.filter(e => e.status === 'chosen').length,
    entries,
  };
}
