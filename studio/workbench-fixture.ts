import {
  makeProject,
  openDocument,
  currentProject,
  commit,
  editGain,
  editTiming,
  replaceTake,
  appendAsset,
  splitClip,
  removeClip,
  type Project,
  MAX_CLIPS,
} from './model';
/** Repeated bundled audio, explicitly synthetic: tests scale, not a generated episode. */
export function workbenchFixture(minutes: 10 | 60, passages = minutes * 10): Project {
  const base = makeProject(),
    duration = minutes * 60,
    count = passages,
    step = duration / count;
  if (!Number.isInteger(count) || count < 2 || count > MAX_CLIPS) throw new Error('Choose 2–2,000 synthetic passages.');
  const segments = Array.from({length: count}, (_, i) => {
    const start = i * step - (i > 0 && i % 37 === 0 ? 0.25 : 0),
      length = Math.min(
        duration - start,
        i === count - 1 ? step : i % 29 === 0 ? 0.08 : i % 37 === 0 ? step + 0.5 : (step * 11) / 12,
      );
    return {
      id: String(i + 1),
      speaker: `Speaker ${(i % 8) + 1}`,
      text: `Synthetic passage ${i + 1}. Repeated bundled source for workspace scale testing.`,
      start,
      end: start + length,
      gain: 0.75,
      assetId: 'original',
      sourceStart: 0,
      sourceEnd: length,
    };
  });
  if (segments.some(c => c.sourceEnd > base.assets[0].duration))
    throw new Error('Increase the passage count so each synthetic source range fits the bundled recording.');
  return {
    ...base,
    src: `synthetic:${minutes}min`,
    episode: `Synthetic ${minutes}-minute workbench`,
    provenance: 'Synthetic scale fixture · repeated bundled system-voice recording',
    duration,
    segments,
  };
}

/** Deterministic production-shaped edits; still repeated bundled audio, no provider calls. */
export function workbenchHistory(
  minutes: 10 | 60,
  edits: number,
  mode: 'gain' | 'mixed' | 'split' | 'remove' = 'gain',
  passages = minutes * 10,
) {
  let doc = openDocument(workbenchFixture(minutes, passages));
  for (let i = 0; i < edits; i++) {
    const p = currentProject(doc);
    const eligible = p.segments.find(c => c.end - c.start >= 0.3)!;
    const next =
      mode === 'split'
        ? splitClip(p, eligible.id, (eligible.start + eligible.end) / 2)
        : mode === 'remove'
          ? removeClip(p, eligible.id)
          : mode === 'gain'
            ? editGain(p, '2', p.segments[1].gain === 0.5 ? 0.6 : 0.5)
            : i % 10 < 7
              ? replaceTake(p, '1', {...p.assets[0], id: `take-${i}`}, 0, i % 2 ? 5.5 : 6, `Performance ${i}`, true)
              : i % 10 === 7
                ? editTiming(p, '2', p.segments[1].start + 0.125, p.segments[1].sourceStart, p.segments[1].sourceEnd)
                : i % 10 === 8
                  ? editGain(p, '2', p.segments[1].gain === 0.4 ? 0.6 : 0.4)
                  : appendAsset(p, {...p.assets[0], id: `import-${i}`}, `Import ${i}`);
    doc = commit(doc, next, 'Synthetic edit');
  }
  return doc;
}
