import {
  DEFAULT_FISH_MODEL,
  FISH_MODELS,
  SAMPLE_SCRIPT,
  normalizeCastModel,
  parseScript,
  planScript,
  type CastMember,
} from './script';
/** The Fish model a member generates with, reading the deprecated options.model alias. */
export function fishModelOf(member: CastMember): string {
  if ((member.provider ?? 'fish') !== 'fish') return '';
  return (
    member.model ?? (typeof member.options?.model === 'string' ? member.options.model : undefined) ?? DEFAULT_FISH_MODEL
  );
}
import type {Storage} from './app.contract.d.ts';
import {gate} from './gates';
import {stateFs} from './state-files';
export type LocalShow = {
  copyLabel?: string;
  id: string;
  remoteId: string;
  remoteRevision: number;
  name: string;
  cast: CastMember[];
};
export type Session = {src: string; title: string; path: string; showId?: string; showName?: string};
export type Draft = {
  id: string;
  revision: number;
  title: string;
  script: string;
  pause: number;
  episodeId: string;
  /**
   * The empty draft the library keeps when a show has none (the last one was deleted, or the show was
   * just made or chosen): it is listed nowhere until it is edited, so deleting a show's last draft
   * leaves the show with no drafts.
   */
  placeholder?: true;
};
export type Library = {
  /** The bundled sample was deleted with its show: it is listed nowhere again. */
  sampleRemoved?: boolean;
  providerStatus?: Partial<Record<'openai' | 'xai', {configured: boolean; available: number}>>;
  remoteOwners?: Record<string, string>;
  drafts?: Record<string, Draft[]>;
  selectedDrafts?: Record<string, string>;
  nextDraft?: number;
  clientId: string;
  nextShow: number;
  selectedShow: string;
  shows: LocalShow[];
  draft: Draft;
  cloudShows: {id: string; revision: number; name: string; cast: CastMember[]}[];
  episodes: {
    id: string;
    title: string;
    showId?: string;
    remoteShowId?: string;
    showName: string;
    status: string;
    lineCount: number;
    completed: number;
    reserved: number;
    created: number;
    /** DEV-43 (absent from older services). */
    archived?: boolean;
    archivedAt?: number | null;
    archivedBy?: string | null;
    heldCredits?: number | null;
    heldProviderMicroUSD?: number | null;
  }[];
  /** DEV-43: the service archives episodes (its last /v1/library said so). */
  archiving?: boolean;
  /** DEV-44: the service keeps one live version per episode and merges edits onto it (its last /v1/library). */
  liveEditing?: boolean;
  /**
   * DEV-43: a counter bumped by each archive or unarchive made here, and the count at each episode's last one, so
   * a library refresh that started before it keeps the newer archive state instead of the stale list's.
   */
  archiveSeq?: number;
  archiveEdits?: Record<string, number>;
  /**
   * Archive prune (docs/archive-prune/PLAN.md): the service (`serviceBase`) that sent the last library, and the
   * episodes it says were deleted (absent from older services). A device prunes only on its paired service's word.
   */
  service?: string;
  deleted?: string[];
  connected: boolean;
  /** Fish credits left under the service's limit (/v1/status budget less reserved); 0 when `unlimited`. */
  remaining: number;
  /** The service has no Fish credit limit (its budget reads null). Absent from older libraries: a limit. */
  unlimited?: boolean;
  /** Credits left under each show's own cap, keyed by its service id. */
  showAvailable?: Record<string, number | null>;
  sessions: Session[];
};
const FILE = 'app:/data/production.json';
export function defaultLibrary(): Library {
  return {
    clientId: '',
    nextShow: 2,
    selectedShow: '1',
    shows: [
      {
        id: '1',
        remoteId: '',
        remoteRevision: 0,
        name: 'Signal & Sound',
        cast: [
          {name: 'Maya', voiceId: '', personality: 'Warm, curious host. Conversational and welcoming.'},
          {name: 'Eli', voiceId: '', personality: 'Thoughtful cohost with a dry sense of humor.'},
        ],
      },
    ],
    draft: {id: '1', revision: 0, title: 'The first listen', script: SAMPLE_SCRIPT, pause: 0.35, episodeId: ''},
    cloudShows: [],
    episodes: [],
    connected: false,
    remaining: 10000,
    sessions: [],
  };
}
export async function readLibrary(storage: Storage): Promise<Library> {
  try {
    return normalizeLibrary(JSON.parse(new TextDecoder().decode(await stateFs(storage).readFile(FILE))));
  } catch (e) {
    if ((e as {code: string}).code === 'ENOENT') return defaultLibrary();
    throw e;
  }
}
export function normalizeLibrary(library: Library): Library {
  const draft = {...library.draft, id: library.draft.id || '1'};
  return stash({
    ...library,
    draft,
    nextDraft: library.nextDraft || 2,
    drafts: library.drafts || {},
    selectedDrafts: library.selectedDrafts || {},
  });
}
function stash(library: Library): Library {
  const list = library.drafts?.[library.selectedShow] || [];
  return {
    ...library,
    drafts: {
      ...library.drafts,
      [library.selectedShow]: [...list.filter(d => d.id !== library.draft.id), library.draft],
    },
    selectedDrafts: {...library.selectedDrafts, [library.selectedShow]: library.draft.id},
  };
}
function fresh(library: Library, placeholder = true): Draft {
  return {
    id: String(library.nextDraft || 2),
    revision: 0,
    title: 'Untitled episode',
    script: '',
    pause: 0.35,
    episodeId: '',
    ...(placeholder ? {placeholder: true as const} : {}),
  };
}
export function chooseDraft(library: Library, id: string): Library {
  const l = stash(library),
    draft = l.drafts?.[l.selectedShow]?.find(d => d.id === id);
  if (!draft) throw new Error('Episode draft not found.');
  return {...l, draft};
}
/**
 * Removes one of a show's drafts from this device. A cloud episode prepared from it (`episodeId`)
 * is the service's and stays. When it was the show's selected draft the show selects its most
 * recent other draft; when it was the active draft (`library.draft`, which must exist) the library
 * continues with that draft, else another show's selected draft, and only when no draft is left
 * anywhere starts a fresh untitled one.
 */
export function deleteDraft(library: Library, show: string, id: string): Library {
  const l = stash(library),
    list = l.drafts?.[show] || [];
  if (!list.some(d => d.id === id)) throw new Error('This draft is no longer on this device.');
  const rest = list.filter(d => d.id !== id),
    drafts = {...l.drafts, [show]: rest},
    selectedDrafts = {...l.selectedDrafts};
  if (selectedDrafts[show] === id) {
    if (rest.length) selectedDrafts[show] = rest[rest.length - 1].id;
    else delete selectedDrafts[show];
  }
  const next: Library = {...l, drafts, selectedDrafts};
  if (l.selectedShow !== show || l.draft.id !== id) return next;
  if (rest.length) return {...next, draft: rest.find(d => d.id === selectedDrafts[show]) || rest[rest.length - 1]};
  // Only a show with a listed draft is worth switching to; a hidden placeholder alone looks empty.
  const listed = (d: Draft) => !d.placeholder || !!d.episodeId;
  const other = l.shows.find(s => s.id !== show && (drafts[s.id] ?? []).some(listed));
  if (other) {
    const theirs = drafts[other.id]!.filter(listed);
    return {...next, selectedShow: other.id, draft: theirs.find(d => d.id === selectedDrafts[other.id]) || theirs[0]};
  }
  return {...next, draft: fresh(next), nextDraft: (next.nextDraft || 2) + 1};
}
/**
 * The cloud show a Library row stands for: "remote:<id>" for a cloud-only show, else the linked local
 * show's `remoteId` (or its `remoteOwners` entry). Empty when the show was never sent to the cloud.
 */
export function remoteShowOf(library: Library, show: string): string {
  if (show.startsWith('remote:')) return show.slice(7);
  return (
    library.shows.find(s => s.id === show)?.remoteId ||
    Object.entries(library.remoteOwners || {}).find(([, owner]) => owner === show)?.[0] ||
    ''
  );
}
/**
 * Removes a show from this device after the cloud deleted it: its local copy, drafts, cached cloud
 * episodes, downloaded episode copies (`sessions`) and cloud row. Other local copies of the same cloud
 * show forget the link, so preparing from them starts a new cloud show. When it was the selected show,
 * another local show is selected, else a cloud show is adopted, else an empty "My show" starts.
 */
export function deleteShow(library: Library, show: string): Library {
  const l = stash(library),
    local = l.shows.find(s => s.id === show),
    remote = remoteShowOf(l, show),
    drafts = {...l.drafts},
    selectedDrafts = {...l.selectedDrafts},
    remoteOwners = {...l.remoteOwners};
  delete drafts[show];
  delete selectedDrafts[show];
  if (remote) delete remoteOwners[remote];
  const next: Library = {
    ...l,
    drafts,
    selectedDrafts,
    remoteOwners,
    shows: l.shows
      .filter(s => s.id !== show)
      .map(s => (remote && s.remoteId === remote ? {...s, remoteId: '', remoteRevision: 0} : s)),
    cloudShows: remote ? l.cloudShows.filter(s => s.id !== remote) : l.cloudShows,
    episodes: l.episodes.filter(e => e.showId !== show && !(remote && e.remoteShowId === remote)),
    sessions: l.sessions.filter(s => s.showId !== show),
  };
  if (l.selectedShow !== show) return next;
  let base = next,
    id = base.shows[0]?.id;
  if (!id && base.cloudShows.length) ({library: base, id} = adoptCloudShow(base, base.cloudShows[0].id));
  if (!id) {
    id = String(base.nextShow);
    base = {
      ...base,
      nextShow: base.nextShow + 1,
      shows: [
        {
          id,
          remoteId: '',
          remoteRevision: 0,
          name: 'My show',
          cast: (local?.cast ?? []).map(c => ({...c, voiceId: ''})),
        },
      ],
    };
  }
  const list = base.drafts?.[id] || [],
    draft = list.find(d => d.id === base.selectedDrafts?.[id]) || list[list.length - 1];
  return stash(
    draft
      ? {...base, selectedShow: id, draft}
      : {...base, selectedShow: id, draft: fresh(base), nextDraft: (base.nextDraft || 2) + 1},
  );
}
/** A new episode draft the person asked for, listed at once; it takes the place of the show's placeholder. */
export function newDraft(library: Library): Library {
  const l = stash(library),
    kept = (l.drafts?.[l.selectedShow] || []).filter(d => !d.placeholder || !!d.episodeId);
  return stash({
    ...l,
    drafts: {...l.drafts, [l.selectedShow]: kept},
    draft: fresh(l, false),
    nextDraft: (l.nextDraft || 2) + 1,
  });
}
export async function writeLibrary(storage: Storage, value: Library) {
  value = stash(value);
  await stateFs(storage).atomicWriteFile(FILE, new TextEncoder().encode(JSON.stringify(value)));
}
export async function changeLibrary(
  storage: Storage,
  stamp: string,
  change: (value: Library) => Library | Promise<Library>,
) {
  const lock = await gate(storage, 'app:/data/production.lock');
  try {
    const library = await readLibrary(storage);
    if (!library.clientId) library.clientId = stamp;
    await writeLibrary(storage, await change(library));
    return {ok: true, error: ''};
  } catch (e) {
    return {ok: false, error: (e as Error).message};
  } finally {
    await lock.unlock();
  }
}
/** The service's Fish limit from /v1/status: a null budget is No limit, never 0 credits left. */
export function fishBudget(status: any) {
  return {
    unlimited: status.budget === null,
    remaining: Math.max(0, (Number(status.budget) || 0) - (Number(status.reserved) || 0)),
    showAvailable: status.fish?.showAvailable ?? {},
  };
}
/** A prepared draft must fit both the global cap and its show's own cap. */
function draftCredits(library: Library) {
  const remote = library.draft.episodeId && selectedShow(library)?.remoteId;
  const show = remote ? library.showAvailable?.[remote] : null;
  if (typeof show === 'number' && Number.isFinite(show))
    return {remaining: library.unlimited ? show : Math.min(library.remaining, show), unlimited: false};
  return {remaining: library.remaining, unlimited: library.unlimited === true};
}
export const selectedShow = (library: Library) => library.shows.find(s => s.id === library.selectedShow)!;
export function productionView(library: Library) {
  library = normalizeLibrary(library);
  const show = selectedShow(library),
    plan = planScript(library.draft.script, show.cast);
  const generationReady = plan.speakers.every(name => {
    const provider = show.cast.find(c => c.name === name)?.provider ?? 'fish';
    return provider === 'fish'
      ? library.connected
      : !!library.providerStatus?.[provider]?.configured && (library.providerStatus?.[provider]?.available ?? 0) > 0;
  });
  return {
    generationReady,
    draftId: library.draft.id,
    drafts: (library.drafts?.[show.id] || [])
      .filter(d => !d.placeholder || d.episodeId)
      .map(d => ({id: d.id, name: d.title})),
    showId: show.id,
    showName: show.name,
    cast: show.cast.map(c => ({
      name: c.name,
      voiceId: c.voiceId,
      personality: c.personality,
      provider: c.provider ?? 'fish',
      language: c.language ?? 'en',
      speed: c.speed ?? 1,
      model: fishModelOf(c),
      optionsText: JSON.stringify(c.options ?? {}),
    })),
    shows: library.shows.map(s => ({id: s.id, name: s.name + (s.copyLabel ? ' · ' + s.copyLabel : '')})),
    title: library.draft.title,
    script: library.draft.script,
    pause: library.draft.pause,
    lines: plan.lines,
    issues: plan.issues,
    reserved: plan.reserved,
    episodeId: library.draft.episodeId,
    episodes: library.episodes.map(({id, title, showName, status, lineCount, completed, reserved, created}) => ({
      id,
      title,
      showName,
      status,
      lineCount,
      completed,
      reserved,
      created,
    })),
    cloudShows: library.cloudShows.map(s => ({id: s.id, name: s.name})),
    connected: library.connected,
    ...draftCredits(library),
    sessions: library.sessions.map(({src, title, path}) => ({src, title, path})),
  };
}
/** A draft bound to a prepared cloud episode: real work, so no longer a placeholder. */
export function boundDraft(draft: Draft, episodeId: string): Draft {
  const {placeholder: _, ...rest} = draft;
  return {...rest, episodeId};
}
// An edit makes a placeholder a real draft (listed from then on).
const changed = (library: Library): Draft => {
  const {placeholder: _, ...draft} = library.draft;
  return {...draft, revision: draft.revision + 1, episodeId: ''};
};
// Shared show changes must invalidate every draft's pinned preparation/request key.
function showChanged(library: Library): Library {
  const l = stash(library),
    drafts = (l.drafts![l.selectedShow] || []).map(d => ({...d, revision: d.revision + 1, episodeId: ''}));
  return {...l, drafts: {...l.drafts, [l.selectedShow]: drafts}, draft: drafts.find(d => d.id === l.draft.id)!};
}
export function setDraft(library: Library, field: string, value: string): Library {
  if (field === 'newEpisode') return newDraft(library);
  const draft = changed(library),
    show = selectedShow(library);
  if (field === 'showName') {
    if (!value.trim()) throw new Error('Give the show a name.');
    return value === show.name
      ? library
      : {...showChanged(library), shows: library.shows.map(s => (s.id === show.id ? {...s, name: value} : s))};
  }
  if (field === 'script') draft.script = value;
  else if (field === 'title') draft.title = value;
  else if (field === 'pause') {
    const pause = Number(value);
    if (!Number.isFinite(pause) || pause < 0 || pause > 10) throw new Error('Pause must be between 0 and 10 seconds.');
    draft.pause = pause;
  } else if (field === 'newEpisode') {
    draft.title = 'Untitled episode';
    draft.script = '';
  } else throw new Error('Unknown draft field.');
  return {...library, draft};
}
export function setMember(library: Library, name: string, field: string, value: string): Library {
  if (
    !['voiceId', 'personality', 'provider', 'language', 'speed', 'model', 'options'].includes(field) ||
    value.length > (field === 'options' ? 8192 : 4000)
  )
    throw new Error('Invalid cast field.');
  const show = selectedShow(library),
    member = show.cast.find(c => c.name === name);
  if (!member) throw new Error('Cast member not found.');
  let replacement = {...member};
  if (field === 'provider') {
    if (!['fish', 'openai', 'xai'].includes(value)) throw new Error('Choose Fish, OpenAI or xAI.');
    if ((member.provider ?? 'fish') === value) return library;
    replacement = {
      ...replacement,
      provider: value as 'fish' | 'openai' | 'xai',
      voiceId: '',
      options: {},
      language: 'en',
      speed: 1,
    };
    delete replacement.model;
  } else if (field === 'model') {
    if ((member.provider ?? 'fish') !== 'fish') throw new Error('Only Fish voices have a model choice.');
    if (!(FISH_MODELS as readonly string[]).includes(value))
      throw new Error(`Choose a Fish model: ${FISH_MODELS.join(', ')}.`);
    const {model: _alias, ...options} = member.options ?? {};
    replacement = {...replacement, model: value, ...(member.options ? {options} : {})};
  } else if (field === 'language') {
    if (!/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(value))
      throw new Error('Enter a supported language code, such as en.');
    replacement.language = value;
  } else if (field === 'speed') {
    const speed = Number(value);
    if (!Number.isFinite(speed) || speed < 0.7 || speed > 1.5) throw new Error('xAI speed must be 0.7–1.5.');
    replacement.speed = speed;
  } else if (field === 'options') {
    const options = JSON.parse(value);
    if (
      !options ||
      typeof options !== 'object' ||
      Array.isArray(options) ||
      Object.keys(options).some(k => ['__proto__', 'constructor', 'prototype'].includes(k))
    )
      throw new Error('Model controls must be a JSON object with supported field names.');
    replacement = normalizeCastModel({...replacement, options});
  } else replacement = {...replacement, [field]: value};
  if (JSON.stringify(replacement) === JSON.stringify(member)) return library;
  return {
    ...showChanged(library),
    shows: library.shows.map(s =>
      s.id === show.id ? {...s, cast: s.cast.map(c => (c.name === name ? replacement : c))} : s,
    ),
  };
}
export function detectCast(library: Library): Library {
  const show = selectedShow(library),
    speakers = parseScript(library.draft.script).speakers;
  const cast = [
    ...show.cast,
    ...speakers.filter(n => !show.cast.some(c => c.name === n)).map(name => ({name, voiceId: '', personality: ''})),
  ];
  if (cast.length > 50) throw new Error('Keep the show cast to 50 speakers or fewer.');
  return cast.length === show.cast.length
    ? library
    : {...showChanged(library), shows: library.shows.map(s => (s.id === show.id ? {...s, cast} : s))};
}
export function chooseLocalShow(library: Library, id: string): Library {
  if (!library.shows.some(s => s.id === id)) throw new Error('Show not found.');
  const l = stash(library),
    list = l.drafts?.[id] || [],
    draft = list.find(d => d.id === l.selectedDrafts?.[id]) || list[0];
  return draft
    ? {...l, selectedShow: id, draft}
    : stash({...l, selectedShow: id, draft: fresh(l), nextDraft: (l.nextDraft || 2) + 1});
}
export function createLocalShow(library: Library, name: string): Library {
  if (!name.trim()) throw new Error('Give the new show a name.');
  const id = String(library.nextShow),
    cast = selectedShow(library).cast.map(c => ({...c, voiceId: ''}));
  const l = stash(library);
  return stash({
    ...l,
    nextShow: l.nextShow + 1,
    selectedShow: id,
    shows: [...l.shows, {id, remoteId: '', remoteRevision: 0, name: name.trim(), cast}],
    draft: fresh(l),
    nextDraft: (l.nextDraft || 2) + 1,
  });
}
/**
 * A show that exists only in the cloud (for example one an agent created) gets a linked local copy the
 * first time the owner starts a draft in it: same cast, `remoteId` pointing at the cloud show, and a
 * `remoteOwners` entry so the Library keeps showing one row. Preparing from it updates that cloud show.
 * Returns the library and the local show id; an existing linked copy is reused.
 */
export function adoptCloudShow(library: Library, cloudId: string): {library: Library; id: string} {
  const linked = library.remoteOwners?.[cloudId] ?? library.shows.find(s => s.remoteId === cloudId)?.id;
  if (linked && library.shows.some(s => s.id === linked)) return {library, id: linked};
  const cloud = library.cloudShows.find(s => s.id === cloudId);
  if (!cloud) throw new Error('Refresh the library, then try again.');
  const id = String(library.nextShow);
  return {
    id,
    library: {
      ...library,
      nextShow: library.nextShow + 1,
      shows: [
        ...library.shows,
        {id, remoteId: cloud.id, remoteRevision: cloud.revision, name: cloud.name, cast: cloud.cast},
      ],
      remoteOwners: {...library.remoteOwners, [cloud.id]: id},
    },
  };
}
export function useCloudShow(library: Library, id: string): Library {
  const cloud = library.cloudShows.find(s => s.id === id);
  if (!cloud) throw new Error('Refresh the cloud library first.');
  // Explicitly loading a cloud version creates a local copy, preserving unsynced cast edits.
  const local = String(library.nextShow);
  const l = stash(library);
  return stash({
    ...l,
    nextShow: l.nextShow + 1,
    selectedShow: local,
    shows: [
      ...l.shows,
      {
        id: local,
        copyLabel: 'Cloud cast copy',
        remoteId: cloud.id,
        remoteRevision: cloud.revision,
        name: cloud.name,
        cast: cloud.cast,
      },
    ],
    draft: {...l.draft, id: String(l.nextDraft || 2), revision: 0, episodeId: ''},
    nextDraft: (l.nextDraft || 2) + 1,
  });
}

export function assertDraft(library: Library, show: string, draft: string) {
  if (library.selectedShow !== show || library.draft.id !== draft)
    throw new Error('This screen belongs to another draft. Reopen its show and episode before editing.');
}
/** Reopening an immutable cloud draft makes a separate local show/draft copy. */
export function useRemoteDraft(
  library: Library,
  value: {
    id: string;
    show: {id: string; revision: number; name: string; cast: CastMember[]};
    title: string;
    script: string;
    pause: number;
  },
) {
  const l = stash(library),
    id = String(l.nextShow),
    draft = {
      id: String(l.nextDraft || 2),
      revision: 0,
      title: value.title,
      script: value.script,
      pause: value.pause,
      episodeId: value.id,
    };
  return stash({
    ...l,
    nextShow: l.nextShow + 1,
    nextDraft: (l.nextDraft || 2) + 1,
    selectedShow: id,
    shows: [
      ...l.shows,
      {
        id,
        copyLabel: 'Cloud draft copy',
        remoteId: value.show.id,
        remoteRevision: value.show.revision,
        name: value.show.name,
        cast: value.show.cast,
      },
    ],
    draft,
    remoteOwners: {...l.remoteOwners, [value.show.id]: id},
  });
}
