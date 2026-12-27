// Script line numbers (DEV-45). `L n` is the n-th spoken `Speaker:` turn as parseScript counts it, the same
// `lineId` Pod Bot and agents use. A generated episode's speech clip plays line n's audio, so its asset id is
// "n" (or "n@<job uuid>" after a retake is adopted); splits, duplicates and sync keep that asset id.

const SCRIPT_ASSET = /^(\d+)(?:@([a-f0-9-]{36}))?$/;

/** The script line id a clip speaks ("12"), or '' for music, the demo and imported or transcribed recordings. */
export function scriptLineOf(project: {src: string}, asset: {id: string}): string {
  if (!project.src.startsWith('episode:')) return '';
  return SCRIPT_ASSET.exec(asset.id)?.[1] ?? '';
}

/** The take job a script asset id names ("n@<job uuid>"), or '' for the line's original audio. */
export function scriptJobOf(asset: {id: string}): string {
  return SCRIPT_ASSET.exec(asset.id)?.[2] ?? '';
}

/** "L12", or "L12 · clip 134" when the clip is a split piece or copy with its own id; '' with no line. */
export function lineLabel(line: string, clipId: string): string {
  if (!line) return '';
  return clipId === line ? `L${line}` : `L${line} · clip ${clipId}`;
}

/** Script lines as people read them: "L6", "L6–L7" for a run, "L1–L2, L4" when a line in between is missing. */
export function lineRuns(lines: number[]): string {
  const sorted = [...new Set(lines)].sort((a, b) => a - b),
    runs: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    runs.push(i === j ? `L${sorted[i]}` : `L${sorted[i]}–L${sorted[j]}`);
    i = j + 1;
  }
  return runs.join(', ');
}

type Project = import('./model').Project;
type LineLink = {line: number | null; takeId?: string};

/** Group by script asset, never by a numeric music clip ID. Duplicating a passage creates a
 * separate speaker lane. Prefer the requested occurrence, or the original lane by default.
 * A split stays on one lane even if its continuation was moved past a pause. */
export function reviewLineClips(project: Project, ids: string[], at?: number, links: LineLink[] = []) {
  const selected = new Map(ids.map(id => [id, [] as Project['segments']])),
    latest = new Map<string, string>();
  for (const link of links) if (link.line && link.takeId) latest.set(String(link.line), link.takeId);
  for (const c of project.segments) {
    if (c.role !== 'music' && c.role !== 'sound') selected.get(scriptLineOf(project, {id: c.assetId}))?.push(c);
  }
  let takeMissing = false;
  for (const [line, pieces] of selected) {
    const take = latest.get(line),
      linked = take ? pieces.filter(c => scriptJobOf({id: c.assetId}) === take) : [];
    if (take && !linked.length) takeMissing = true;
    const candidates = linked.length ? linked : pieces;
    if (!candidates.length) continue;
    const distance = (c: Project['segments'][number]) =>
        at === undefined ? Number(c.id !== line) : Math.max(0, c.start - at, at - c.end),
      best = candidates.reduce((a, b) => (distance(b) < distance(a) ? b : a));
    selected.set(
      line,
      candidates.filter(c => c.speaker === best.speaker),
    );
  }
  return {selected, takeMissing};
}

/** The current mix span of a suggestion. Never play only part of a range when a line disappeared. */
export function reviewLineSpan(project: Project, lines: number[], note: {at: number}, links: LineLink[]) {
  const {selected, takeMissing} = reviewLineClips(project, lines.map(String), note.at, links);
  if (!selected.size || [...selected.values()].some(pieces => !pieces.length)) return null;
  const clips = [...selected.values()].flat(),
    first = clips.reduce((a, b) => (a.start <= b.start ? a : b));
  return {
    clipId: first.id,
    start: first.start,
    end: Math.max(...clips.map(c => c.end)),
    speaker: first.speaker,
    takeMissing,
  };
}
