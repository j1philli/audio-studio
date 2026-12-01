/**
 * Show and episode access for agent connections (SEC-7), in the owner's words. The service takes
 * `resources: {shows, episodes?}` or `null` (every show) and returns the same form; this turns the
 * service library into the choices the New connection sheet offers and a scope into its list label.
 */
export type AgentConnectionView = {
  id: string;
  label: string;
  scopes: string[];
  created: number;
  expires: number;
  revoked: boolean;
  /** "Apply its edits automatically" (absent on a service that predates it). */
  autoApply?: boolean;
  resources?: {shows: string[]; episodes: string[]} | null;
};
export type AgentShowChoice = {id: string; name: string; episodes: {id: string; title: string}[]};

/** The service library (`GET /v1/library`) as show choices, each with its episodes, newest show first. */
export function agentShowChoices(
  library: {shows?: {id: string; name: string}[]; episodes?: {id: string; title: string; showId?: string}[]} | null,
): AgentShowChoice[] {
  if (!library) return [];
  const episodes = library.episodes ?? [];
  return (library.shows ?? []).map(s => ({
    id: s.id,
    name: s.name,
    episodes: episodes
      .filter(e => e.showId === s.id)
      .map(e => ({id: e.id, title: e.title.trim() || 'Untitled episode'})),
  }));
}

const list = (names: string[]) =>
  names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** "All shows", or each show by name with its episodes when the show is narrowed to some. */
export function agentAccessLabel(resources: AgentConnectionView['resources'], shows: AgentShowChoice[]): string {
  if (!resources) return 'All shows';
  const narrowed = new Set(resources.episodes);
  const parts = resources.shows.map(id => {
    const show = shows.find(s => s.id === id);
    if (!show) return 'A show that’s no longer on the service';
    const picked = show.episodes.filter(e => narrowed.has(e.id)).map(e => e.title);
    return picked.length ? `${show.name}: ${list(picked)}` : show.name;
  });
  // Episodes the library no longer lists still narrow their show; say so rather than claim all.
  const known = new Set(shows.flatMap(s => s.episodes.map(e => e.id))),
    missing = resources.episodes.filter(id => !known.has(id)).length;
  return (
    parts.join(' · ') + (missing ? ` · ${missing === 1 ? '1 removed episode' : `${missing} removed episodes`}` : '')
  );
}

/** The `resources` a create request sends: null for every show. Episodes only narrow listed shows. */
export function agentResources(selected: boolean, shows: string[], episodes: string[]) {
  if (!selected) return null;
  const unique = [...new Set(shows)];
  if (!unique.length) throw new Error('Choose at least one show, or allow all shows.');
  const picked = [...new Set(episodes)];
  return picked.length ? {shows: unique, episodes: picked} : {shows: unique};
}

/** A refused create, in plain words. */
export function agentIssueError(e: unknown) {
  const code = (e as {code?: string}).code;
  if (code === 'invalid_resources')
    return 'A show or episode you chose is no longer on the service. Review the list and choose again.';
  return (e as Error).message;
}
