// The data module keeps its current episode document and notes in memory (docs/STATE-ARCHITECTURE.md). A writer
// that replaces one of their files outside the owning module (the sync journal) says so here, and the owner drops
// its copy.
export type StoreFile = 'project' | 'review';
const listeners: ((storage: object, file: StoreFile) => void)[] = [];
export function onStoreChanged(listener: (storage: object, file: StoreFile) => void) {
  listeners.push(listener);
}
export function storeChanged(storage: object, file: StoreFile) {
  for (const listener of listeners) listener(storage, file);
}
