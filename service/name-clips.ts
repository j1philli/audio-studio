/**
 * Name clips (R3 item 7b): every occurrence of a show pronunciation term in an episode's generated
 * lines, located with the line check's word timestamps and cut into a short audition clip (0.3 s
 * padding each side), so the owner or an agent can hear every "Bell-er-in" quickly. The recognizer
 * locates and spells; it does not judge stress or phonemes. Listening to the clips is the check.
 *
 * Clips are served from the retained line recording on request (no files are written) through a signed,
 * expiring link like render downloads: `GET /v1/name-clips/<take job>?from=<ms>&to=<ms>&expires=&sig=`.
 */
import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {episodeProject} from '../studio/episode-project';
import type {LineChecks, NameCheck} from './line-checks';
import {locateTerms} from './line-compare';
import type {Production} from './production';
import type {Store} from './store';
import {encodePcm16, parsePcm16} from './splice';
import {Conflict, Forbidden, NotFound} from './errors';
import {pattern, route, type Route} from './http/routes';
import {defineTool, out, uuid as uuidArg, z, type ToolDefinition} from './mcp/registry';

/** Seconds of audio kept before and after each occurrence. */
export const NAME_CLIP_PADDING = 0.3;
/** Longest clip served (a term plus padding is far shorter). */
const MAX_CLIP_SECONDS = 30;
const LINK_SECONDS = 3600,
  MAX_LINK_SECONDS = 24 * 3600;
/** A show term as the clips list it: its pronunciation entry and the chosen rendering, if any. */
export type ShowTerm = {id: string; term: string; rendering: string; chosenBy: string};
export type NameOccurrence = {
  term: string;
  entryId: string;
  rendering: string;
  lineId: string;
  speaker: string;
  jobId: string;
  expected: string;
  heard: string;
  promptedHeard: string;
  flag: NameCheck['flag'];
  /** Seconds into the line's recording. */
  start: number;
  end: number;
  /** The clip: start − 0.3 s to end + 0.3 s, inside the recording. */
  clipStart: number;
  clipEnd: number;
  /** Where the occurrence sits in the generated episode layout, once every line has audio; else null. */
  episodeAt: number | null;
  clipUrl: string;
  expiresAt: string;
};

export class NameClips {
  /** The show's pronunciation entries (set by the server). */
  terms: (show: string) => ShowTerm[] = () => [];
  constructor(
    private readonly deps: {
      store: Store;
      production: Production;
      checks: LineChecks;
      origin: string;
      now?: () => number;
    },
  ) {}
  private now() {
    return (this.deps.now ?? Date.now)();
  }
  private key() {
    let value = this.deps.store.get<string>('name-clip.signing-key');
    if (!value) {
      value = randomBytes(32).toString('base64url');
      this.deps.store.set('name-clip.signing-key', value);
    }
    return Buffer.from(value, 'base64url');
  }
  private sign(job: string, from: number, to: number, expires: number) {
    return createHmac('sha256', this.key()).update(`name-clip:${job}:${from}:${to}:${expires}`).digest('base64url');
  }
  /** A signed, expiring link to one clip (milliseconds into the take's recording). */
  link(job: string, from: number, to: number, ttlSeconds = LINK_SECONDS) {
    const ttl = Math.max(60, Math.min(MAX_LINK_SECONDS, Math.floor(ttlSeconds))),
      expires = this.now() + ttl * 1000;
    return {
      url: new URL(
        `/v1/name-clips/${job}?from=${from}&to=${to}&expires=${expires}&sig=${this.sign(job, from, to, expires)}`,
        this.deps.origin,
      ).href,
      expiresAt: new Date(expires).toISOString(),
    };
  }
  /**
   * Every occurrence of the show's terms (or `only`, matched case-insensitively against show terms, else
   * looked up as given) in the episode's current takes. Lines not yet checked are queued for a check
   * (as check_episode_lines does) and listed in `pending`.
   */
  list(episodeId: string, only?: string[], ttlSeconds?: number) {
    const episode = this.deps.production.episode(episodeId),
      memory = this.terms(episode.show.id),
      wanted = only?.length
        ? [...new Set(only.map(t => t.trim()).filter(Boolean))].map(
            t =>
              memory.find(m => m.term.toLocaleLowerCase() === t.toLocaleLowerCase()) ?? {
                id: '',
                term: t,
                rendering: '',
                chosenBy: '',
              },
          )
        : memory,
      byTerm = new Map(wanted.map(t => [t.term.toLocaleLowerCase(), t])),
      aliases = this.deps.checks.aliases(episode.show.id),
      named = episode.lines.filter(
        l =>
          locateTerms(
            l.text,
            {text: l.text},
            [...byTerm.values()].map(t => t.term),
            aliases,
          ).length,
      );
    // Check the lines that name a term (no-op for lines already checked with name passes).
    const view = named.length
      ? this.deps.checks.request(
          episodeId,
          named.map(l => l.id),
        )
      : this.deps.checks.view(episodeId, []);
    let layout: Map<string, {start: number; sourceStart: number}> | null = null;
    if (episode.status === 'ready_for_review')
      try {
        layout = new Map(
          episodeProject(episode)
            .segments.filter(s => s.role === undefined || s.role === 'speech')
            .map(s => [s.id, {start: s.start, sourceStart: s.sourceStart}]),
        );
      } catch {
        layout = null;
      }
    const occurrences: NameOccurrence[] = [],
      pending: string[] = [],
      unlocated: {lineId: string; term: string; reason: string}[] = [];
    for (const line of named) {
      const check = view.lines.find(l => l.lineId === line.id);
      if (!check || check.status !== 'checked') {
        pending.push(line.id);
        continue;
      }
      const stored = this.deps.checks.stored(episodeId, line.id, check.jobId);
      // Show terms come from the name pass; other requested words from the plain pass's timed words.
      const fromPass: (NameCheck & {word?: number})[] = (stored?.names ?? []).filter(n =>
        byTerm.has(n.term.toLocaleLowerCase()),
      );
      const covered = new Set(fromPass.map(n => n.term.toLocaleLowerCase()));
      const extra = wanted.filter(t => !covered.has(t.term.toLocaleLowerCase()));
      if (extra.length && stored?.timed?.length)
        for (const o of locateTerms(
          stored.text,
          {text: stored.heard, words: stored.timed},
          extra.map(t => t.term),
          aliases,
        ))
          fromPass.push({
            term: o.term,
            expected: o.expected,
            heard: o.heard,
            match: o.match,
            promptedHeard: '',
            promptedMatch: null,
            flag:
              o.match === 'exact' ? 'heard' : o.match === 'different' || o.match === 'missing' ? 'mismatch' : 'listen',
            start: o.start,
            end: o.end,
          });
      const duration = typeof line.project?.duration === 'number' ? line.project.duration : Number.POSITIVE_INFINITY;
      for (const n of fromPass) {
        const term = byTerm.get(n.term.toLocaleLowerCase())!;
        if (n.start === null || n.end === null) {
          unlocated.push({lineId: line.id, term: n.term, reason: 'The recognizer gave no word times for this line.'});
          continue;
        }
        const clipStart = round(Math.max(0, n.start - NAME_CLIP_PADDING)),
          clipEnd = round(Math.min(duration, Math.max(n.end, n.start) + NAME_CLIP_PADDING)),
          place = layout?.get(line.id),
          link = this.link(check.jobId, Math.round(clipStart * 1000), Math.round(clipEnd * 1000), ttlSeconds);
        occurrences.push({
          term: term.term,
          entryId: term.id,
          rendering: term.rendering,
          lineId: line.id,
          speaker: line.speaker,
          jobId: check.jobId,
          expected: n.expected,
          heard: n.heard,
          promptedHeard: n.promptedHeard,
          flag: n.flag,
          start: round(n.start),
          end: round(n.end),
          clipStart,
          clipEnd,
          episodeAt: place ? round(place.start + n.start - place.sourceStart) : null,
          clipUrl: link.url,
          expiresAt: link.expiresAt,
        });
      }
    }
    const count = (flag: NameCheck['flag']) => occurrences.filter(o => o.flag === flag).length;
    return {
      episodeId,
      recognizer: view.recognizer,
      terms: wanted.map(t => ({
        term: t.term,
        entryId: t.id,
        rendering: t.rendering,
        chosenBy: t.chosenBy,
        occurrences: occurrences.filter(o => o.term === t.term).length,
      })),
      counts: {total: occurrences.length, heard: count('heard'), listen: count('listen'), mismatch: count('mismatch')},
      occurrences,
      pending,
      unlocated,
      next: !view.recognizer.available
        ? 'No local speech recognizer is installed on this service, so names cannot be located. Listen to the lines instead.'
        : pending.length
          ? `${pending.length} line${pending.length === 1 ? ' is' : 's are'} still being checked. Call list_name_occurrences again.`
          : occurrences.length
            ? 'Play each clipUrl (no credential needed until expiresAt). flag "mismatch": the recognizer heard another word even when told the name; "listen": spelled differently, or right only with the glossary’s help; "heard": spelled as written without help. Stress and sounds are not checked by any pass: listen to every clip.'
            : 'No show term occurs in this episode’s generated lines.',
    };
  }
  /** One clip, cut from the retained line recording (16-bit WAV). The signed link is the capability. */
  async clip(job: string, url: URL) {
    const from = Number(url.searchParams.get('from')),
      to = Number(url.searchParams.get('to')),
      expires = Number(url.searchParams.get('expires')),
      given = Buffer.from(url.searchParams.get('sig') ?? ''),
      now = this.now(),
      valid = [from, to, expires].every(Number.isSafeInteger),
      wanted = valid ? Buffer.from(this.sign(job, from, to, expires)) : Buffer.alloc(0);
    if (!wanted.length || given.length !== wanted.length || !timingSafeEqual(given, wanted))
      throw new Forbidden('This clip link is invalid. Call list_name_occurrences for a fresh link.', {
        code: 'invalid_link',
      });
    if (expires <= now || expires > now + (MAX_LINK_SECONDS + 60) * 1000)
      throw new Forbidden('This clip link has expired. Call list_name_occurrences for a fresh link.', {
        code: 'link_expired',
      });
    if (from < 0 || to <= from || to - from > MAX_CLIP_SECONDS * 1000) throw new Conflict('This clip is out of range.');
    const path = join(this.deps.store.dir, `${job}.wav`);
    if (!existsSync(path)) throw new NotFound('The line recording is no longer retained.');
    const pcm = parsePcm16(new Uint8Array(await readFile(path))),
      frames = pcm.samples.length / pcm.channels,
      a = Math.min(frames, Math.round((from / 1000) * pcm.rate)),
      b = Math.min(frames, Math.round((to / 1000) * pcm.rate));
    const body = encodePcm16({
      rate: pcm.rate,
      channels: pcm.channels,
      samples: pcm.samples.slice(a * pcm.channels, b * pcm.channels),
    });
    return new Response(new Blob([body as Uint8Array<ArrayBuffer>]), {
      headers: {
        'Content-Type': 'audio/wav',
        'Content-Length': String(body.byteLength),
        'Content-Disposition': `inline; filename="name-${job.slice(0, 8)}-${from}.wav"`,
        'Cache-Control': 'private, no-store',
      },
    });
  }
}
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Signed clip downloads: the link itself is the (expiring) capability. */
export function nameClipRoutes(clips: NameClips): Route[] {
  return [
    route('public', 'GET', pattern('/v1/name-clips/([a-f0-9-]{36})'), ({url, params: [job]}) => clips.clip(job, url)),
  ];
}

export function nameClipTools(clips: NameClips): ToolDefinition[] {
  return [
    defineTool({
      name: 'list_name_occurrences',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'Every place a show pronunciation term (get_show_pronunciations) is said in an episode’s generated lines, with a short audition clip of each (0.3 s padding) so a person can hear every occurrence by ear. Located with the service’s local speech recognizer and its word timestamps (free: no provider call, no credits); lines not yet checked are checked now, so call again while pending is non-empty. Each occurrence has the line, speaker, take (jobId), seconds into the take (start, end, clipStart, clipEnd), its place in the generated episode (episodeAt, once every line has audio), what the recognizer wrote without help (heard) and when given the show’s terms as a glossary (promptedHeard), a flag and a signed clipUrl (WAV, no credential needed until expiresAt). flag: "heard" = spelled as written without help; "listen" = a close spelling, or right only with the glossary’s help (the glossary can make the recognizer write the expected name over a different one); "mismatch" = another word even with the glossary. Stress and phonemes are not verified by any pass: the clips are for listening. terms limits the list (case-insensitive; a word that is not a show term is located from the unprompted pass only).',
      annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
      input: z
        .object({
          episodeId: uuidArg(),
          terms: z.array(z.string().min(1).max(160)).max(200).optional().describe('Default: every show term.'),
          ttlSeconds: z
            .number()
            .int()
            .min(60)
            .max(MAX_LINK_SECONDS)
            .optional()
            .describe('Clip link lifetime (default 3600).'),
        })
        .strict(),
      output: out({
        episodeId: z.string(),
        recognizer: out({name: z.string(), available: z.boolean()}),
        terms: z.array(out({term: z.string(), entryId: z.string(), occurrences: z.number().int()})),
        counts: out({
          total: z.number().int(),
          heard: z.number().int(),
          listen: z.number().int(),
          mismatch: z.number().int(),
        }),
        occurrences: z.array(
          out({
            term: z.string(),
            lineId: z.string(),
            jobId: z.string(),
            heard: z.string(),
            promptedHeard: z.string(),
            flag: z.enum(['heard', 'listen', 'mismatch']),
            start: z.number(),
            end: z.number(),
            clipStart: z.number(),
            clipEnd: z.number(),
            episodeAt: z.number().nullable(),
            clipUrl: z.string(),
            expiresAt: z.string(),
          }),
        ),
        pending: z.array(z.string()).describe('Line ids still being checked.'),
        next: z.string(),
      }),
      handler: v => clips.list(v.episodeId, v.terms, v.ttlSeconds),
    }),
  ];
}
