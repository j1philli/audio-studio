/** Bounded lexical comparison. Agreement measures words, never pronunciation or emotion. */
export type TranscriptWord = {text: string; start?: number; end?: number};
export type WordDifference = {
  kind: 'replace' | 'omit' | 'insert';
  scriptIndex: number;
  transcriptIndex: number;
  expected: string;
  actual: string;
  start?: number;
  end?: number;
};
export type WordComparison = {
  aligned: boolean;
  reason: string;
  unit: 'words' | 'characters';
  scriptTokens: number;
  transcriptTokens: number;
  errors: number;
  errorRate: number;
  agreement: number;
  differences: WordDifference[];
};
const normalize = (text: string) => text.normalize('NFKC').replaceAll('’', "'").toLowerCase();
export function words(text: string) {
  return [...text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu)].map(m => ({
    text: m[0],
    offset: m.index!,
    end: m.index! + m[0].length,
  }));
}
export async function compareTranscript(
  script: string,
  transcript: string | TranscriptWord[],
  options: {maxErrors?: number; unit?: 'words' | 'characters'; yield?: () => Promise<void>} = {},
): Promise<WordComparison> {
  if (script.length > 250000 || (typeof transcript === 'string' && transcript.length > 250000))
    throw new Error('Choose a script or transcript with at most 250,000 characters.');
  const unit: 'words' | 'characters' =
      options.unit ?? (/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u.test(script) ? 'characters' : 'words'),
    tokenize = (text: string) =>
      unit === 'words'
        ? words(text)
        : [...text.normalize('NFKC').matchAll(/[\p{L}\p{M}\p{N}]/gu)].map(m => ({
            text: m[0],
            offset: m.index!,
            end: m.index! + m[0].length,
          }));
  const expected = tokenize(script),
    actual: TranscriptWord[] =
      typeof transcript === 'string'
        ? tokenize(transcript)
        : transcript.flatMap(word => {
            if (typeof word.text !== 'string' || word.text.length > 1000) throw new Error('Invalid transcript word.');
            if (
              word.start !== undefined &&
              (!Number.isFinite(word.start) ||
                word.start < 0 ||
                word.end === undefined ||
                !Number.isFinite(word.end) ||
                word.end < word.start)
            )
              throw new Error('Invalid transcript word timing.');
            return tokenize(word.text).map(w => ({...w, start: word.start, end: word.end}));
          });
  const n = expected.length,
    m = actual.length,
    max = options.maxErrors ?? 256;
  if (!Number.isInteger(max) || max < 0 || max > 512 || n > 14000 || m > 14000)
    throw new Error('Compare at most 14,000 words, with an alignment limit from 0 to 512 edits.');
  const base = {unit, scriptTokens: n, transcriptTokens: m},
    unmatched = (reason: string): WordComparison => ({
      ...base,
      aligned: false,
      reason,
      errors: Math.max(max + 1, Math.abs(n - m)),
      errorRate: 1,
      agreement: 0,
      differences: [],
    });
  if (Math.abs(n - m) > max)
    return unmatched('The text differs too much for a reliable bounded alignment. Review a shorter passage.');
  const a = expected.map(w => normalize(w.text)),
    b = actual.map(w => normalize(w.text)),
    width = 2 * max + 1,
    inf = max + 1,
    trace = new Uint8Array((n + 1) * width);
  let previous = new Uint16Array(width).fill(inf),
    next = new Uint16Array(width).fill(inf);
  previous[max] = 0;
  // Column j at row i is stored at j-i+max. 1=equal/replace, 2=omit, 3=insert.
  for (let j = 1; j <= Math.min(m, max); j++) {
    previous[j + max] = j;
    trace[j + max] = 3;
  }
  for (let i = 1; i <= n; i++) {
    next.fill(inf);
    const lo = Math.max(0, i - max),
      hi = Math.min(m, i + max);
    for (let j = lo; j <= hi; j++) {
      const index = j - i + max;
      if (j === 0) {
        next[index] = i;
        trace[i * width + index] = 2;
        continue;
      }
      const diagonal = previous[index] + (a[i - 1] === b[j - 1] ? 0 : 1),
        omit = index + 1 < width ? previous[index + 1] + 1 : inf,
        insert = index > 0 ? next[index - 1] + 1 : inf;
      if (diagonal <= omit && diagonal <= insert) {
        next[index] = Math.min(inf, diagonal);
        trace[i * width + index] = 1;
      } else if (omit <= insert) {
        next[index] = Math.min(inf, omit);
        trace[i * width + index] = 2;
      } else {
        next[index] = Math.min(inf, insert);
        trace[i * width + index] = 3;
      }
    }
    [previous, next] = [next, previous];
    if (options.yield && i % 64 === 0) await options.yield();
  }
  const errors = previous[m - n + max];
  if (errors > max)
    return unmatched('The text differs too much for a reliable bounded alignment. Review a shorter passage.');
  const differences: WordDifference[] = [];
  let i = n,
    j = m;
  const difference = (kind: WordDifference['kind'], si: number, ti: number) => {
    const timing = kind === 'omit' ? undefined : actual[ti];
    differences.push({
      kind,
      scriptIndex: si,
      transcriptIndex: ti,
      expected: kind === 'insert' ? '' : expected[si].text,
      actual: kind === 'omit' ? '' : actual[ti].text,
      ...(timing?.start === undefined ? {} : {start: timing.start, end: timing.end}),
    });
  };
  while (i > 0 || j > 0) {
    const direction = trace[i * width + j - i + max];
    if (direction === 1) {
      i--;
      j--;
      if (a[i] !== b[j]) difference('replace', i, j);
    } else if (direction === 2) {
      i--;
      difference('omit', i, j);
    } else if (direction === 3) {
      j--;
      difference('insert', i, j);
    } else throw new Error('The bounded transcript alignment is incomplete. No verification was recorded.');
  }
  const rate = errors / Math.max(1, n);
  return {
    ...base,
    aligned: true,
    reason: '',
    errors,
    errorRate: rate,
    agreement: Math.max(0, 1 - rate),
    differences: differences.reverse(),
  };
}
