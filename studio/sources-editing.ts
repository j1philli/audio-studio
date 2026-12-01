// The project, workspace, clip edits, history, import and arrangement.
// Part of the data module composed in app.ts.
import {edit, read, readDocument, validateAssets, withProject, writeDocument} from './app-document';
import {readSnapshotPair} from './app-sync';
import {
  appendAsset,
  assertClipCapacity,
  commit,
  currentProject,
  duplicateClip,
  editGain,
  editTiming,
  historyEntries,
  peakBins,
  removeClip,
  restore,
  splitClip,
  stepHistory,
} from './model';
import {buildWorkspaceAsync, workspaceView} from './workspace';
import {assertSource} from './navigation';
import {unavailable} from './app-native';
import {buildArrangementAsync, compactArrangement} from './arrangement';
import {readReview} from './app-review';
import type {Sources} from './app.contract.d.ts';
import {refuse} from './reply';
export const editingSources = {
  project: async (_args, _store, storage) => {
    const {showId, title, episode, provenance, duration, src, revision, muted} = await read(storage);
    return {showId, title, episode, provenance, duration, src, revision, muted};
  },
  workspace: async ([includeHistory], _store, storage) => {
    const pair = await readSnapshotPair(storage),
      doc = pair.document,
      project = currentProject(doc);
    const workspace = await buildWorkspaceAsync(project, pair.review);
    return {
      ...workspaceView(
        workspace,
        new Set(project.segments.filter(s => s.role !== 'music' && s.role !== 'sound').map(s => s.id)),
      ),
      stateCount: doc.states.length,
      canUndo: doc.undo.length > 0,
      canRedo: doc.redo.length > 0,
      history: includeHistory ? historyEntries(doc) : [],
    };
  },
  setMuted: async ([source, speaker, muted], _store, storage, native) =>
    edit(
      storage,
      `${muted ? 'Mute' : 'Unmute'} ${speaker}`,
      p => ({...p, muted: muted ? [...new Set([...p.muted, speaker])] : p.muted.filter(s => s !== speaker)}),
      source,
      native,
    ),
  setGain: async ([source, id, gain], _store, storage, native) =>
    edit(storage, 'Change clip volume', p => editGain(p, id, gain), source, native),
  setTimingAtRevision: async ([source, revision, id, start, sourceStart, sourceEnd], _store, storage, native) =>
    edit(
      storage,
      'Move or trim clip',
      p => {
        if (p.revision !== revision) throw new Error('The episode changed during this drag. Try the edit again.');
        return editTiming(p, id, start, sourceStart, sourceEnd);
      },
      source,
      native,
    ),
  setTiming: async ([source, id, start, sourceStart, sourceEnd], _store, storage, native) =>
    edit(storage, 'Move or trim clip', p => editTiming(p, id, start, sourceStart, sourceEnd), source, native),
  split: async ([source, id, at], _store, storage, native) =>
    edit(storage, 'Split clip', p => splitClip(p, id, at), source, native),
  duplicate: async ([source, id], _store, storage, native) =>
    edit(storage, 'Duplicate to new lane', p => duplicateClip(p, id), source, native),
  remove: async ([source, id], _store, storage, native) =>
    edit(storage, 'Remove clip', p => removeClip(p, id), source, native),
  historyStep: async ([source, direction], _store, storage, native) => {
    try {
      return await withProject(storage, async () => {
        const doc = await readDocument(storage);
        assertSource(currentProject(doc), source);
        const next = stepHistory(doc, direction);
        await validateAssets(storage, currentProject(next), native);
        return writeDocument(storage, next);
      });
    } catch (e) {
      return refuse(e);
    }
  },
  historyRestore: async ([source, id], _store, storage, native) => {
    try {
      return await withProject(storage, async () => {
        const doc = await readDocument(storage);
        assertSource(currentProject(doc), source);
        const next = restore(doc, id);
        await validateAssets(storage, currentProject(next), native);
        return writeDocument(storage, next);
      });
    } catch (e) {
      return refuse(e);
    }
  },
  importRecording: async ([source, path, name], _store, storage, native) => {
    if (!native?.available) return unavailable;
    try {
      return await withProject(storage, async () => {
        const doc = await readDocument(storage),
          project = currentProject(doc);
        assertSource(project, source);
        assertClipCapacity(project);
        await validateAssets(storage, project, native);
        const result = (await native.later({op: 'import', path})) as {
          id: string;
          src: string;
          duration: number;
          peaks: number[];
          error?: string;
        };
        if (result.error) return {ok: false, error: result.error};
        return writeDocument(
          storage,
          commit(
            doc,
            appendAsset(
              project,
              {
                id: result.id,
                src: result.src,
                duration: result.duration,
                bins: peakBins(result.peaks, result.duration),
              },
              name,
            ),
            `Import ${name}`,
          ),
        );
      });
    } catch (e) {
      return refuse(e);
    }
  },
  arrangement: async ([source, revision, start, span], _store, storage) => {
    const project = await read(storage);
    if (project.src !== source || project.revision !== revision)
      return {start: 0, end: 0, span: 0, total: 0, clips: [], lanes: [], ticks: [], largeTicks: []};
    return compactArrangement(await buildArrangementAsync(project, await readReview(storage), start, span));
  },
} satisfies Partial<Sources>;
