// Per-clip mix settings and their preview.
// Part of the data module composed in app.ts.
import {edit, read} from './app-document';
import {assertSource} from './navigation';
import {mixDraft} from './mix-preview';
import {duckedLaneClips, editClipMix, editDuck} from './mix-controls';
import type {Sources} from './app.contract.d.ts';
import {errorMessage} from './reply';
export const mixSources = {
  clipMixPreview: async (
    [source, id, role, fi, fo, duck, floor, attack, release, hold, at, solo, _revision],
    _store,
    storage,
  ) => {
    const blank = {ok: false, error: '', config: '', path: '', start: 0, end: 0, duration: 0, level: 0};
    try {
      const project = await read(storage);
      assertSource(project, source);
      const {project: _, ...preview} = mixDraft(
        project,
        id,
        role,
        fi,
        fo,
        duck,
        floor,
        attack,
        release,
        at,
        solo,
        hold,
      );
      return {...blank, ...preview, ok: true};
    } catch (e) {
      return {...blank, error: errorMessage(e)};
    }
  },
  clipMix: async ([source, id], _store, storage) => {
    const p = await read(storage);
    assertSource(p, source);
    const clip = p.segments.find(c => c.id === id);
    if (!clip) throw new Error('Select an audio passage.');
    return {
      source,
      id,
      revision: p.revision,
      speaker: clip.speaker,
      role: clip.role || 'speech',
      fadeIn: clip.mix?.fadeIn || 0,
      fadeOut: clip.mix?.fadeOut || 0,
      duck: !!clip.mix?.duck,
      floor: clip.mix?.duck?.floor ?? 0.25,
      attack: clip.mix?.duck?.attack ?? 0.2,
      release: clip.mix?.duck?.release ?? 0.6,
      hold: clip.mix?.duck?.hold ?? 0,
      moves: clip.mix?.automation?.length ?? 0,
      // Other ducked music clips on this clip's lane, which "Apply to the lane" also changes.
      laneDucked: clip.role === 'music' ? duckedLaneClips(p, clip.speaker).filter(c => c.id !== id).length : 0,
    };
  },
  /** Sets this music clip's duck and every other ducked music clip on its lane to these values (one undo step). */
  setLaneDuck: async ([source, revision, id, floor, attack, release, hold], _store, storage, native) =>
    edit(
      storage,
      'Change ducking for the music lane',
      p => {
        if (p.revision !== revision) throw new Error('The episode changed. Reopen its mix controls.');
        const clip = p.segments.find(c => c.id === id);
        if (!clip || clip.role !== 'music') throw new Error('Choose a music clip.');
        const ids = [id, ...duckedLaneClips(p, clip.speaker).flatMap(c => (c.id === id ? [] : [c.id]))];
        return ids.reduce((next, clipId) => editDuck(next, clipId, {floor, attack, release, hold}), p);
      },
      source,
      native,
    ),
  setClipMix: async (
    [source, revision, id, role, fadeIn, fadeOut, duck, floor, attack, release, hold],
    _store,
    storage,
    native,
  ) =>
    edit(
      storage,
      'Change fades and voice ducking',
      p => {
        if (p.revision !== revision) throw new Error('The episode changed. Reopen its mix controls.');
        if (!['speech', 'music', 'sound'].includes(role)) throw new Error('Choose voice, music or sound.');
        return editClipMix(p, id, role as 'speech' | 'music' | 'sound', {
          fadeIn,
          fadeOut,
          ...(duck ? {duck: {floor, attack, release, ...(hold > 0 ? {hold} : {})}} : {}),
        });
      },
      source,
      native,
    ),
} satisfies Partial<Sources>;
