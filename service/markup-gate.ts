/**
 * Round 6 #1: the markup lint (studio/markup-lint.ts) for episodes. The lint context is the show's current
 * pronunciation memory (terms, alternatives, chosen pick) and the episode's pinned render wrapper. Reads
 * (prepare_episode, get_episode, quote_episode, lint_script_markup) report it without blocking; agent calls
 * that spend (generate_episode, request_line_retake) refuse with `markup_lint` before anything is reserved or
 * queued, unless `acceptMarkup` lets a deliberate exception through. Owner generation is never gated.
 * Everything here goes in MCP replies only: the app's parsers never see it.
 */
import {z} from 'zod/v4';
import {
  blockingMarkup,
  lintSpeechMarkup,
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

export type MarkupSource = {
  entries: (show: string) => MarkupLintEntry[];
};
type EpisodeLike = {
  show: {id: string; renderWrapper?: RenderWrapper | null};
  lines: {id: string; text: string; provider?: string}[];
};
export function lintLines(lines: MarkupLine[], entries: MarkupLintEntry[], wrapper?: RenderWrapper | null) {
  return lintSpeechMarkup(lines, {entries, wrapper: wrapper ?? null});
}
/** The episode's lines linted (optionally one line's text replaced, for a retake). */
export function lintEpisode(source: MarkupSource, episode: EpisodeLike, replace?: {lineId: string; text: string}) {
  const lines = episode.lines.map(l => ({
    id: l.id,
    text: replace && l.id === replace.lineId ? replace.text : l.text,
    provider: l.provider,
  }));
  return lintLines(lines, source.entries(episode.show.id), episode.show.renderWrapper);
}
/** MCP reply fields: findings, summary, and `suggestedText` (null without one) on each listed line. */
export function withMarkup<T extends {lines: {id: string}[]}>(reply: T, lint: ReturnType<typeof lintEpisode>) {
  return {
    ...reply,
    markupFindings: lint.findings,
    markupSummary: lint.summary,
    lines: reply.lines.map(l => ({...l, suggestedText: lint.suggestedText.get(l.id) ?? null})),
  };
}
/** Refuses (code markup_lint) when a blocking finding sits on a line about to be sent and is not accepted. */
export function assertMarkup(findings: MarkupFinding[], lineIds: Iterable<string>, accept?: AcceptMarkup) {
  const blocking = blockingMarkup(findings, lineIds, accept);
  if (!blocking.length) return;
  const lines = [...new Set(blocking.map(f => f.lineId))];
  const shown = blocking
    .slice(0, 12)
    .map(f => `Line ${f.lineId} ${f.rule} “${f.text}”: ${f.fix}`)
    .join(' ');
  throw new Invalid(
    `Markup lint: ${blocking.length} blocking ${blocking.length === 1 ? 'finding' : 'findings'} on ${lines.length === 1 ? 'line' : 'lines'} ${lines.join(', ')}. ${shown}${blocking.length > 12 ? ` (and ${blocking.length - 12} more)` : ''} Fix the script (each line’s suggestedText in get_episode applies the mechanical fixes) and update the draft, or pass acceptMarkup {lines, terms} for a deliberate exception. Nothing was reserved or queued.`,
    {code: 'markup_lint', details: {findings: blocking, lines}},
  );
}
