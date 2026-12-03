/**
 * Round 6 #1: the markup lint (studio/markup-lint.ts) for episodes. The lint context is the show's current
 * pronunciation memory (terms, alternatives, chosen pick) and the episode's pinned render wrapper. Reads
 * (prepare_episode, get_episode, quote_episode, lint_script_markup) report it without blocking; agent calls
 * that spend (generate_episode, request_line_retake) refuse with `markup_lint` before anything is reserved or
 * queued, unless `acceptMarkup` lets a deliberate exception through. Owner generation is never gated.
 * An episode can store its acceptMarkup (prepare_episode, set_episode_markup_overrides); the effective set is the
 * stored one ∪ the call's. Accepted findings stay reported (`accepted: true`) and never block.
 * Everything here goes in MCP replies only: the app's parsers never see it.
 */
import {z} from 'zod/v4';
import {
  blockingMarkup,
  lintSpeechMarkup,
  markupAccepter,
  type AcceptMarkup,
  type MarkupFinding,
  type MarkupLine,
  type MarkupLintEntry,
} from '../studio/markup-lint';
import type {RenderWrapper} from '../studio/script';
import {Invalid} from './errors';

export const acceptMarkupInput = z
  .object({
    lines: z.array(z.string().max(20)).max(2000).optional().describe('Line ids whose blocking findings to accept.'),
    terms: z
      .array(z.string().max(160))
      .max(500)
      .optional()
      .describe('Terms (a finding’s term or text, case-insensitive) whose blocking findings to accept.'),
  })
  .strict()
  .describe(
    'Let a deliberate markup exception through the markup_lint refusal, by line id or by term. Findings stay reported.',
  );

/** A normalized acceptMarkup: line ids and terms (trimmed), each once (terms case-insensitively, first spelling kept). */
export type StoredAcceptMarkup = {lines: string[]; terms: string[]};
export function mergeAccept(...sets: (AcceptMarkup | null | undefined)[]): StoredAcceptMarkup {
  const lines = new Set<string>(),
    terms = new Map<string, string>();
  for (const set of sets) {
    for (const line of set?.lines ?? []) if (line.trim()) lines.add(line.trim());
    for (const term of set?.terms ?? []) {
      const t = term.trim(),
        k = t.normalize('NFC').toLocaleLowerCase();
      if (t && !terms.has(k)) terms.set(k, t);
    }
  }
  return {lines: [...lines], terms: [...terms.values()]};
}

export type MarkupSource = {
  entries: (show: string) => MarkupLintEntry[];
  /** DEV-41: the keys the show's Fish pronunciation dictionary covers (none when no dictionary is set). */
  covered?: (show: string) => string[];
  /** The episode's stored acceptMarkup. */
  overrides?: (episode: string) => AcceptMarkup | null;
};
type EpisodeLike = {
  id: string;
  show: {id: string; renderWrapper?: RenderWrapper | null};
  lines: {id: string; text: string; provider?: string}[];
};
/**
 * Lints lines and applies `accept`: accepted blocking findings are marked `accepted: true`; the summary's
 * `blocking` counts only those not accepted and `accepted` the rest. `acceptMarkup` is the set applied.
 */
export function lintLines(
  lines: MarkupLine[],
  entries: MarkupLintEntry[],
  wrapper?: RenderWrapper | null,
  accept?: AcceptMarkup | null,
  covered?: string[],
) {
  const lint = lintSpeechMarkup(lines, {entries, wrapper: wrapper ?? null, covered: covered ?? []}),
    acceptMarkup = mergeAccept(accept),
    accepts = markupAccepter(acceptMarkup);
  const findings: (MarkupFinding & {accepted?: true})[] = lint.findings.map(f =>
    accepts(f) ? {...f, accepted: true as const} : f,
  );
  const accepted = findings.filter(f => f.accepted).length;
  return {
    ...lint,
    findings,
    summary: {...lint.summary, blocking: lint.summary.blocking - accepted, accepted},
    acceptMarkup,
  };
}
/**
 * The episode's lines linted (optionally one line's text replaced, for a retake), with the episode's stored
 * acceptMarkup ∪ `accept` (the call's) applied.
 */
export function lintEpisode(
  source: MarkupSource,
  episode: EpisodeLike,
  replace?: {lineId: string; text: string},
  accept?: AcceptMarkup | null,
) {
  const lines = episode.lines.map(l => ({
    id: l.id,
    text: replace && l.id === replace.lineId ? replace.text : l.text,
    provider: l.provider,
  }));
  return lintLines(
    lines,
    source.entries(episode.show.id),
    episode.show.renderWrapper,
    mergeAccept(source.overrides?.(episode.id), accept),
    source.covered?.(episode.show.id),
  );
}
/**
 * MCP reply fields: findings, summary, the stored acceptMarkup applied, and `suggestedText` (null without one)
 * on each listed line.
 */
export function withMarkup<T extends {lines: {id: string}[]}>(reply: T, lint: ReturnType<typeof lintEpisode>) {
  return {
    ...reply,
    markupFindings: lint.findings,
    markupSummary: lint.summary,
    acceptMarkup: lint.acceptMarkup,
    lines: reply.lines.map(l => ({...l, suggestedText: lint.suggestedText.get(l.id) ?? null})),
  };
}
/** Refuses (code markup_lint) when a blocking finding sits on a line about to be sent and is not accepted. */
export function assertMarkup(lint: ReturnType<typeof lintLines>, lineIds: Iterable<string>) {
  const blocking = blockingMarkup(lint.findings, lineIds, lint.acceptMarkup);
  if (!blocking.length) return;
  const lines = [...new Set(blocking.map(f => f.lineId))];
  const shown = blocking
    .slice(0, 12)
    .map(f => `Line ${f.lineId} ${f.rule} “${f.text}”: ${f.fix}`)
    .join(' ');
  throw new Invalid(
    `Markup lint: ${blocking.length} blocking ${blocking.length === 1 ? 'finding' : 'findings'} on ${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')}. ${shown}${blocking.length > 12 ? ` (and ${blocking.length - 12} more)` : ''} Fix the script (each line’s suggestedText in get_episode applies the mechanical fixes) and update the draft, or accept a deliberate exception with acceptMarkup {lines, terms} (on this call, or stored with set_episode_markup_overrides). Nothing was reserved or queued.`,
    {code: 'markup_lint', details: {findings: blocking, lines}},
  );
}
