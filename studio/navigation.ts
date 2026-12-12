import type {Project} from './model';
import {normalizeLibrary, readLibrary, type Library} from './production';
import type {Storage} from './app.contract.d.ts';
import {isDemoSource} from './demo';
export function ownerOf(project: Project, library: Library) {
  if (project.showId) return project.showId;
  const remembered = library.sessions.find(s => s.src === project.src)?.showId;
  if (remembered) return remembered;
  const matches = library.shows.filter(s => s.name === project.title);
  return matches.length === 1 ? matches[0].id : `legacy:${project.title || 'Recovered episodes'}`;
}
export function remoteOwner(library: Library, id: string) {
  return library.remoteOwners?.[id] || library.shows.find(s => s.remoteId === id)?.id || `remote:${id}`;
}
// Navigation reads must stay read-only: concurrent native resource requests cannot
// migrate the library or contend for its write lock during hydration.
export async function navigationLibrary(storage: Storage, _current: Project): Promise<Library> {
  return readLibrary(storage);
}

export type CatalogItem = {
  id: string;
  kind: 'audio' | 'draft' | 'job';
  source: string;
  title: string;
  showId: string;
  showName: string;
  cached: boolean;
  status: string;
  draftId: string;
  episodeId: string;
  progress: number;
  duration: number;
  current: boolean;
  /** DEV-43: archived on the service (matched by episode id, so downloaded copies and drafts follow). */
  archived: boolean;
  /** "Archived Dec 5, 2026 · by Owner" (empty when not archived). */
  archivedNote: string;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** What an archived row says under its title: when, by whom, and any credits still held for review. */
export function archivedNote(episode: {
  archivedAt?: number | null;
  archivedBy?: string | null;
  heldCredits?: number | null;
  heldProviderMicroUSD?: number | null;
}) {
  const at = typeof episode.archivedAt === 'number' ? new Date(episode.archivedAt) : null,
    when = at && Number.isFinite(at.getTime()) ? ` ${MONTHS[at.getMonth()]} ${at.getDate()}, ${at.getFullYear()}` : '',
    by = episode.archivedBy ? ` · by ${episode.archivedBy}` : '',
    held = episode.heldCredits ? ` · ${episode.heldCredits.toLocaleString('en-US')} credits held for review` : '',
    // Provider tasks reserve micro-dollars, not credits.
    dollars = episode.heldProviderMicroUSD ? (episode.heldProviderMicroUSD / 1e6).toFixed(2) : '',
    provider = dollars ? ` · US$${dollars} of provider work held` : '';
  return `Archived${when}${by}${held}${provider}`;
}

type NavigationEpisode = {
  source: string;
  title: string;
  showId: string;
  showName: string;
  cached: boolean;
  status: string;
};

function jobStatus(value: string) {
  if (value === 'draft') return 'Cloud draft';
  const words = value.replaceAll('_', ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Status unavailable';
}

function catalogItems(
  project: Project,
  library: Library,
  episodes: NavigationEpisode[],
  showNames: Map<string, string>,
) {
  const jobs = new Map(library.episodes.map(job => [job.id, job]));
  const archiveOf = (episodeId: string) => {
    const job = episodeId ? jobs.get(episodeId) : undefined;
    return job?.archived ? {archived: true, archivedNote: archivedNote(job)} : {archived: false, archivedNote: ''};
  };
  const bySource = new Map<string, CatalogItem>();
  for (const episode of episodes) {
    if (!episode.source || bySource.has(episode.source)) continue;
    const current = episode.source === project.src;
    const episodeId = episode.source.startsWith('episode:') ? episode.source.slice(8) : '';
    const job = jobs.get(episodeId);
    const playable = episode.cached || job?.status === 'ready_for_review';
    const fraction = job && job.lineCount > 0 ? job.completed / job.lineCount : 0;
    let status = episode.cached ? 'On this device' : jobStatus(job?.status ?? '');
    if (isDemoSource(episode.source)) status = 'Sample episode';
    bySource.set(episode.source, {
      id: episodeId ? episode.source : `audio:${episode.source}`,
      kind: playable ? 'audio' : 'job',
      source: episode.source,
      title: episode.title,
      showId: episode.showId,
      showName: showNames.get(episode.showId) ?? episode.showName,
      cached: episode.cached,
      status,
      draftId: '',
      episodeId,
      progress: playable ? 1 : Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0,
      duration: current && Number.isFinite(project.duration) ? Math.max(0, project.duration) : 0,
      current,
      ...archiveOf(episodeId),
    });
  }

  const items = [...bySource.values()];
  // On first launch the active draft exists before a per-show draft collection has been saved.
  const draftsByShow = normalizeLibrary(library).drafts!;
  for (const [showId, drafts] of Object.entries(draftsByShow)) {
    const showName = showNames.get(showId);
    if (showName === undefined) continue;
    for (const draft of drafts) {
      // An untouched placeholder is listed nowhere; one bound to a cloud episode is real work.
      if (draft.placeholder && !draft.episodeId) continue;
      const source = draft.episodeId ? `episode:${draft.episodeId}` : '';
      const recording = bySource.get(source);
      // A local copy of another show's script remains addressable under its own show.
      if (recording && recording.showId === showId && !recording.draftId) {
        recording.draftId = draft.id;
        if (recording.kind === 'job' && jobs.get(draft.episodeId)?.status === 'draft') {
          recording.kind = 'draft';
        }
        continue;
      }
      items.push({
        id: `draft:${encodeURIComponent(showId)}:${encodeURIComponent(draft.id)}`,
        kind: 'draft',
        source,
        title: draft.title,
        showId,
        showName,
        cached: false,
        status: draft.episodeId ? 'Saved draft' : 'Local draft',
        draftId: draft.id,
        episodeId: draft.episodeId,
        progress: 0,
        duration: 0,
        current: false,
        ...archiveOf(draft.episodeId),
      });
    }
  }
  return items.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
}

export function navigationIndex(project: Project, library: Library) {
  const activeShow = ownerOf(project, library),
    // A sample deleted with its show is listed nowhere, even while it is the document kept open
    // underneath (the app always has one).
    listed = (source: string) => !(library.sampleRemoved && isDemoSource(source));
  const episodes = [
    ...library.sessions
      .filter(s => s.src !== project.src && listed(s.src))
      .map(s => ({
        source: s.src,
        title: s.title,
        showId: s.showId || 'unavailable',
        showName: s.showName || 'Unavailable episodes',
        cached: true,
        status: 'On this device',
      })),
    ...(listed(project.src)
      ? [
          {
            source: project.src,
            title: project.episode,
            showId: activeShow,
            showName: project.title,
            cached: true,
            status: 'Current episode',
          },
        ]
      : []),
  ];
  const knownSources = new Set(episodes.map(e => e.source));
  for (const ep of library.episodes) {
    const source = `episode:${ep.id}`;
    if (knownSources.has(source)) continue;
    const showId = ep.remoteShowId ? remoteOwner(library, ep.remoteShowId) : ep.showId || `legacy:${ep.showName}`;
    episodes.push({
      source,
      title: ep.title,
      showId,
      showName: ep.showName,
      cached: false,
      status: ep.status.replaceAll('_', ' '),
    });
    knownSources.add(source);
  }
  const showNames = new Map(library.shows.map(s => [s.id, s.name + (s.copyLabel ? ' · ' + s.copyLabel : '')]));
  for (const ep of episodes) {
    if (!showNames.has(ep.showId)) showNames.set(ep.showId, ep.showName);
  }
  for (const show of library.cloudShows) {
    const owner = remoteOwner(library, show.id);
    if (!showNames.has(owner)) showNames.set(owner, show.name);
  }
  const items = catalogItems(project, library, episodes, showNames);
  const shows = [...showNames].map(([id, name]) => ({id, name, episodeCount: 0, draftCount: 0, archivedCount: 0}));
  const showsById = new Map(shows.map(show => [show.id, show]));
  for (const item of items) {
    const show = showsById.get(item.showId);
    if (!show) continue;
    // DEV-43: archived episodes (and their drafts) count only in the show's Archived list.
    if (item.archived) show.archivedCount++;
    else if (item.kind === 'draft' || (item.kind === 'job' && item.status === 'Cloud draft')) show.draftCount++;
    else show.episodeCount++;
  }
  // DEV-43: the service can archive (it said so in its last library); older services show no archive controls.
  // DEV-43: one archive state for the open episode (a recording and a linked draft copy can both match it).
  const open = items.find(item => item.archived && item.episodeId && item.source === project.src);
  return {
    activeShow,
    shows,
    episodes,
    items,
    archiving: !!library.archiving,
    openArchived: open?.episodeId ?? '',
    openArchivedNote: open?.archivedNote ?? '',
    ...prunedOf(library),
  };
}
/** Archive prune: the archived and deleted episodes (docs/archive-prune/PLAN.md), as the view guards routes with. */
function prunedOf(library: Library) {
  const archived = library.episodes.filter(e => e.archived === true).map(e => `episode:${e.id}`),
    deleted = (library.deleted ?? []).map(id => `episode:${id}`),
    pruned = [...new Set([...archived, ...deleted])].sort();
  // Each kind on its own, so an archived episode deleted later is tidied again (deleted goes without proof).
  return {pruned, pruneKey: `${library.service ?? ''}|${archived.sort().join(',')}|${deleted.sort().join(',')}`};
}
export const episodePath = (show: string, source: string) =>
  `/shows/${encodeURIComponent(show)}/episodes/${encodeURIComponent(source)}`;
export function viewLocation(show: string, source: string, url: string) {
  const prefix = episodePath(show, source),
    base = url.split('#')[0];
  return base === prefix ||
    base.startsWith(prefix + '/passage/') ||
    base === prefix + '/review' ||
    base.startsWith(prefix + '/review/note/') ||
    base.startsWith(prefix + '/review/receipt/') ||
    base === prefix + '/produce' ||
    base === prefix + '/storage' ||
    base === prefix + '/transcription' ||
    base === prefix + '/pronunciation' ||
    base === prefix + '/music' ||
    base === prefix + '/quality' ||
    base === prefix + '/agent' ||
    base.startsWith(prefix + '/agent/') ||
    base === prefix + '/sync' ||
    base.startsWith(prefix + '/sync/') ||
    base === prefix + '/history' ||
    base.startsWith(prefix + '/history/')
    ? url
    : prefix;
}
export function assertSource(project: Project, source: string) {
  if (project.src !== source)
    throw new Error('This screen belongs to another episode. Reopen its episode before editing.');
}
