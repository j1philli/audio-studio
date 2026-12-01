/** Portable history identities prevent repeated device exchanges from duplicating the shared past. */
import type {Document, Project} from './model';
import type {Review} from './review';
import {sha256HexJSON} from './hash';
const digest = sha256HexJSON;
const contents = new WeakMap<object, string>();
export function historyContent(project: Project) {
  const known = contents.get(project);
  if (known) return known;
  const {revision, showId, bins, assets, ...rest} = project,
    identity = digest({...rest, assets: assets.map(({bins, ...asset}) => asset)});
  if (Object.isFrozen(project)) contents.set(project, identity);
  return identity;
}
declare const scheduler: {yield(): Promise<void>};
function originBuilder(document: Document, review: Review, device: string) {
  const origins = {...review.origins},
    states = new Map(document.states.map(s => [s.id, s])),
    covered = new Set(Object.values(origins));
  for (const [key, revision] of Object.entries(origins))
    if (!/^[a-f0-9]{64}$/.test(key) || !states.has(revision))
      throw new Error('A history identity is outside its retained archive.');
  return {
    state: (state: Document['states'][number]) => {
      if (covered.has(state.id)) return false;
      const parent = state.parent === undefined ? undefined : states.get(state.parent),
        key = digest([
          device,
          state.project.src,
          state.id,
          historyContent(state.project),
          parent ? historyContent(parent.project) : null,
          state.label,
        ]);
      origins[key] = state.id;
      return true;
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
  const builder = originBuilder(document, review, device);
  for (const state of document.states) {
    if (builder.state(state) && typeof scheduler !== 'undefined') await scheduler.yield();
  }
  return builder.finish();
}
export async function warmHistory(document: Document) {
  for (const state of document.states) {
    const known = contents.has(state.project);
    historyContent(state.project);
    if (!known && typeof scheduler !== 'undefined') await scheduler.yield();
  }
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
