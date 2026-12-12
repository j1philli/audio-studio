/** Portable history identities prevent repeated device exchanges from duplicating the shared past. */
import type {Document, Project} from './model';
import type {Review} from './review';
import {sha256HexJSON} from './hash';
import {isEditingProject} from './document-codec';
import {textHashAsync} from './sync-hash';
import {stableJSON} from './stable-json';
import {nextTurn} from './turns';
const digest = sha256HexJSON;
const contents = new WeakMap<object, string>();
/** What a version's content identity covers: the project without its revision, show, or waveform bins. */
function contentOf(project: Project) {
  const {revision, showId, bins, assets, ...rest} = project;
  return {...rest, assets: assets.map(({bins, ...asset}) => asset)};
}
export function historyContent(project: Project) {
  const known = contents.get(project);
  if (known) return known;
  const identity = digest(contentOf(project));
  if (isEditingProject(project)) contents.set(project, identity);
  return identity;
}
/**
 * The same identity in a turn of its own, hashed by the runtime. A whole episode's project is tens of kilobytes of
 * canonical JSON, and hashing it in script, in one turn, can alone exceed the data module's budget on a phone
 * (studio/turns.ts). The JSON is written in one step, so nothing can change the project half-way through it.
 */
export async function historyContentAsync(project: Project) {
  const known = contents.get(project);
  if (known) return known;
  await nextTurn();
  const identity = await textHashAsync(stableJSON(contentOf(project)));
  if (isEditingProject(project)) contents.set(project, identity);
  return identity;
}
function originBuilder(
  document: Document,
  review: Review,
  device: string,
  content: (project: Project) => string = historyContent,
) {
  const origins = {...review.origins},
    states = new Map(document.states.map(s => [s.id, s])),
    covered = new Set(Object.values(origins));
  for (const [key, revision] of Object.entries(origins))
    if (!/^[a-f0-9]{64}$/.test(key) || !states.has(revision))
      throw new Error('A history identity is outside its retained archive.');
  const parentOf = (state: Document['states'][number]) =>
    state.parent === undefined ? undefined : states.get(state.parent);
  return {
    needs: (state: Document['states'][number]) => !covered.has(state.id),
    parentOf,
    state: (state: Document['states'][number]) => {
      if (covered.has(state.id)) return;
      const parent = parentOf(state),
        key = digest([
          device,
          state.project.src,
          state.id,
          content(state.project),
          parent ? content(parent.project) : null,
          state.label,
        ]);
      origins[key] = state.id;
    },
    finish: () => ({...review, origins}),
  };
}
export function canonicalHistory(document: Document, review: Review, device: string): Review {
  const builder = originBuilder(document, review, device);
  for (const state of document.states) builder.state(state);
  return builder.finish();
}
export async function canonicalHistoryAsync(document: Document, review: Review, device: string) {
  // Projects outside the editing decoder are not cached across calls, so this call keeps the identities it hashed.
  const hashed = new Map<Project, string>(),
    builder = originBuilder(document, review, device, project => hashed.get(project)!);
  for (const state of document.states) {
    if (!builder.needs(state)) continue;
    for (const project of [state.project, builder.parentOf(state)?.project])
      if (project && !hashed.has(project)) hashed.set(project, await historyContentAsync(project));
    builder.state(state);
  }
  return builder.finish();
}
/** Reidentify a snapshot without eagerly retaining every lazy clip layout. */
export function identifyProject(
  project: Project,
  fields: Partial<Pick<Project, 'src' | 'showId' | 'revision'>>,
): Project {
  const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(project);
  for (const [key, value] of Object.entries(fields))
    descriptors[key] = {value, enumerable: true, writable: false, configurable: false};
  return Object.freeze(Object.create(Object.getPrototypeOf(project), descriptors)) as Project;
}
