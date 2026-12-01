/** Explicit cast reconciliation keeps voice/model controls together and retains the old local show. */
import {z} from 'zod';
import {stableJSON} from './stable-json';
import {
  type Library,
  type LocalShow,
  type Draft,
  readLibrary,
  writeLibrary,
  assertDraft,
  fishModelOf,
} from './production';
import type {CastMember} from './script';
import type {Storage} from './app.contract.d.ts';
import {sha256HexJSON} from './hash';
import {gate} from './gates';
import {stateFs} from './state-files';
type Cloud = Library['cloudShows'][number];
type Choice = 'local' | 'cloud';
const saved = z
  .object({
    local: z.string(),
    remote: z.string(),
    revision: z.number().int().nonnegative(),
    fingerprint: z.string(),
    choices: z.record(z.enum(['local', 'cloud'])),
  })
  .strict();
const hash = sha256HexJSON;
const path = (show: string) => 'app:/data/cast-merge-' + encodeURIComponent(show) + '.json';
const voice = (m: CastMember) => ({
  provider: m.provider ?? 'fish',
  voiceId: m.voiceId,
  language: m.language ?? 'en',
  speed: m.speed ?? 1,
  ...((m.provider ?? 'fish') === 'fish' ? {model: fishModelOf(m)} : {}),
  options: Object.fromEntries(Object.entries(m.options ?? {}).filter(([key]) => key !== 'model')),
});
export function castMerge(local: LocalShow, cloud: Cloud, choices: Record<string, Choice> = {}) {
  const changes: {id: string; label: string; local: string; cloud: string; choice: string}[] = [],
    used = new Set<string>(),
    same = (a: unknown, b: unknown) => stableJSON(a) === stableJSON(b);
  function pick(id: string, label: string, a: unknown, b: unknown, format?: (value: unknown) => string) {
    if (same(a, b)) return a;
    changes.push({
      id,
      label,
      local: format ? format(a) : a === undefined ? 'Absent' : typeof a === 'string' ? a : stableJSON(a),
      cloud: format ? format(b) : b === undefined ? 'Absent' : typeof b === 'string' ? b : stableJSON(b),
      choice: choices[id] ?? '',
    });
    if (!Object.hasOwn(choices, id)) return a;
    used.add(id);
    return choices[id] === 'local' ? a : b;
  }
  const describeVoice = (value: unknown) => {
    const v = value as ReturnType<typeof voice>,
      provider = v.provider === 'fish' ? 'Fish Audio' : v.provider === 'openai' ? 'OpenAI' : 'xAI',
      controls = Object.entries(v.options)
        .map(
          ([key, value]) => key.replaceAll('_', ' ') + ': ' + (typeof value === 'string' ? value : stableJSON(value)),
        )
        .join(' · ');
    return `${provider} · ${v.voiceId || 'Voice not assigned'}${v.model ? ' · Model ' + v.model : ''} · Language ${v.language} · Speed ${v.speed}×${controls ? ' · ' + controls : ''}`;
  };
  const name = pick('show:name', 'Show name', local.name, cloud.name) as string,
    cast: CastMember[] = [],
    mine = new Map(local.cast.map(c => [c.name, c])),
    theirs = new Map(cloud.cast.map(c => [c.name, c]));
  for (const speaker of new Set([...mine.keys(), ...theirs.keys()])) {
    const a = mine.get(speaker),
      b = theirs.get(speaker);
    if (!a || !b) {
      const value = pick(stableJSON([speaker, 'presence']), speaker + ' · presence', a, b);
      if (value) cast.push(value as CastMember);
      continue;
    }
    const performance = pick(
        stableJSON([speaker, 'voice']),
        speaker + ' · voice and model controls',
        voice(a),
        voice(b),
        describeVoice,
      ) as ReturnType<typeof voice>,
      personality = pick(
        stableJSON([speaker, 'personality']),
        speaker + ' · personality',
        a.personality,
        b.personality,
      ) as string;
    cast.push({name: speaker, personality, ...performance, provider: performance.provider as CastMember['provider']});
  }
  if (Object.keys(choices).some(id => !used.has(id)))
    throw new Error('Cast choices are stale. Compare the current cast again.');
  if (!cast.length || cast.length > 50 || new Set(cast.map(c => c.name.toLocaleLowerCase())).size !== cast.length)
    throw new Error('The resolved cast must have 1–50 distinct speaker names.');
  return {name, cast, changes, ready: changes.every(c => !!c.choice), fingerprint: hash([local, cloud])};
}
async function choicesFor(storage: Storage, local: LocalShow, cloud: Cloud) {
  try {
    const value = saved.parse(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(path(local.id)))));
    return value.local === local.id &&
      value.remote === cloud.id &&
      value.revision === cloud.revision &&
      value.fingerprint === hash([local, cloud])
      ? value.choices
      : {};
  } catch (e) {
    if ((e as {code?: string}).code === 'ENOENT') return {};
    throw e;
  }
}
export async function castSyncStatus(storage: Storage, show: string, draft: string) {
  const library = await readLibrary(storage);
  assertDraft(library, show, draft);
  const local = library.shows.find(s => s.id === show)!,
    cloud = library.cloudShows.find(s => s.id === local.remoteId),
    blank = {
      show,
      draft,
      cloudId: cloud?.id ?? '',
      revision: cloud?.revision ?? 0,
      fingerprint: '',
      ready: false,
      changed: false,
      changes: [] as ReturnType<typeof castMerge>['changes'],
    };
  if (!cloud || cloud.revision < local.remoteRevision) return blank;
  const merge = castMerge(local, cloud, await choicesFor(storage, local, cloud));
  return {
    ...blank,
    fingerprint: merge.fingerprint,
    ready: merge.ready,
    changed: cloud.revision > local.remoteRevision,
    changes: merge.changes.map(c => ({...c, local: c.local, cloud: c.cloud})),
  };
}
export async function castSyncChoice(
  storage: Storage,
  show: string,
  draft: string,
  fingerprint: string,
  id: string,
  choice: string,
) {
  const lock = await gate(storage, 'app:/data/production.lock');
  try {
    const library = await readLibrary(storage);
    assertDraft(library, show, draft);
    const local = library.shows.find(s => s.id === show)!,
      cloud = library.cloudShows.find(s => s.id === local.remoteId);
    if (!cloud || hash([local, cloud]) !== fingerprint)
      throw new Error('The local or cloud cast changed. Compare again.');
    if (!['local', 'cloud'].includes(choice)) throw new Error('Choose this device or cloud.');
    const choices = await choicesFor(storage, local, cloud),
      merge = castMerge(local, cloud, choices);
    if (!merge.changes.some(c => c.id === id)) throw new Error('This cast choice is no longer needed.');
    await stateFs(storage).atomicWriteFile(
      path(show),
      new TextEncoder().encode(
        JSON.stringify({
          local: show,
          remote: cloud.id,
          revision: cloud.revision,
          fingerprint,
          choices: {...choices, [id]: choice},
        }),
      ),
    );
  } finally {
    await lock.unlock();
  }
}
export function applyCastMerge(
  library: Library,
  show: string,
  cloud: Cloud,
  choices: Record<string, Choice>,
  fingerprint: string,
) {
  const local = library.shows.find(s => s.id === show);
  if (!local || hash([local, cloud]) !== fingerprint)
    throw new Error('The cast changed before adoption. Compare again.');
  const merge = castMerge(local, cloud, choices);
  if (!merge.ready) throw new Error('Choose a version of each changed cast field first.');
  if (!merge.changes.length && local.remoteRevision === cloud.revision) return library;
  const backup = String(library.nextShow),
    drafts = [
      ...(library.drafts?.[show] ?? []).filter(d => library.selectedShow !== show || d.id !== library.draft.id),
      ...(library.selectedShow === show ? [library.draft] : []),
    ].map(d => ({...d})),
    next = (d: Draft) => ({...d, revision: d.revision + 1, episodeId: ''});
  return {
    ...library,
    nextShow: library.nextShow + 1,
    shows: [
      ...library.shows.map(s =>
        s.id === show ? {...s, name: merge.name, cast: merge.cast, remoteRevision: cloud.revision} : s,
      ),
      {...local, id: backup, copyLabel: 'Before cast reconciliation'},
    ],
    drafts: {...library.drafts, [backup]: drafts, [show]: drafts.map(next)},
    selectedDrafts: {...library.selectedDrafts, [backup]: library.draft.id},
    draft: library.selectedShow === show ? next(library.draft) : library.draft,
  };
}
export async function adoptCastSync(storage: Storage, show: string, draft: string, fingerprint: string) {
  const lock = await gate(storage, 'app:/data/production.lock');
  try {
    const library = await readLibrary(storage);
    assertDraft(library, show, draft);
    const local = library.shows.find(s => s.id === show)!,
      cloud = library.cloudShows.find(s => s.id === local.remoteId);
    if (!cloud) throw new Error('Refresh the cloud cast first.');
    await writeLibrary(
      storage,
      applyCastMerge(library, show, cloud, await choicesFor(storage, local, cloud), fingerprint),
    );
  } finally {
    await lock.unlock();
  }
}
