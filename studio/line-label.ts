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
