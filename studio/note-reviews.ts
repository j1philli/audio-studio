// The review queue on this device (docs/podbot-feedback-2026-11-19/review-queue/PLAN.md). The owner's notes are the
// focal point: an agent marks a note `addressed` after changing what it asked about, and the owner listens and marks
// it `fixed` or `reopened` (needs review again). A note with no review is `open`.
//
// Review state arrives with the notes (`GET /v1/episodes/{id}/notes` carries `reviews` and `reviewSeq`; pullNotes
// hands them here) and lives beside the notes, never on them: notes travel in strict schemas (sync-format.ts) that
// older builds would refuse a new field in. Two state_files rows, so the app database keeps its schema:
// - `note-reviews/<episode>`: the service's states as last pulled, a cache only the pull writes;
// - `note-verdicts`: the owner's verdicts not yet accepted by the service, an outbox only verdicts and sends write.
// The queue shows the cache overlaid by the outbox, so a verdict shows at once and one the service refuses (the
// agent changed the note again) falls back by itself. Each read-change-write holds an in-memory gate, never across
// a fetch (gates.ts).
import type {Storage, Store as SecretStore} from './app.contract.d.ts';
import {stateFs} from './state-files';
import {withGate, inOrder} from './gates';
import {api} from './app-service';
import {errorMessage, refuse} from './reply';
import {projection, type Marker, type Review} from './review';
import type {Project} from './model';
import {scriptJobOf, scriptLineOf, lineRuns, reviewLineSpan} from './line-label';

export type ReviewState = 'open' | 'addressed' | 'fixed' | 'reopened';
export type ReviewLink = {
  kind: 'take' | 'edit';
  takeId?: string;
  versionId?: string;
  line: number | null;
  by: string;
  created: number;
};
export type CachedReview = {
  targetLines?: number[];
  entityId: string;
  state: ReviewState;
  rev: number;
  seq: number;
  summary: string;
  reply: string;
  updated: number;
  by: {kind: string; label: string};
  links: ReviewLink[];
};
type EpisodeReviews = {seq: number; reviews: Record<string, CachedReview>};
export type Verdict = {
  requestKey: string;
  source: string;
  endpoint: string;
  entityId: string;
  verdict: 'fixed' | 'reopened' | 'addressed';
  expectedRev: number;
  comment: string;
  /** Sent at least once: a reply may have been lost, so it is followed, never replaced. */
  sent: boolean;
};
type Outbox = {verdicts: Verdict[]; notices: Record<string, string>};

/** Seconds of the episode played before and after a line, so a fix is heard in its place. */
export const CONTEXT_BEFORE = 2;
export const CONTEXT_AFTER = 1;
/** Refusals that will never succeed as sent: the verdict is dropped and the row says why. */
const TERMINAL = new Set([
  'note_review_changed',
  'invalid_transition',
  'note_not_found',
  'note_deleted',
  'request_key_reused',
  'invalid',
  'episode_deleted',
]);

const episodePath = (source: string) => `app:/data/note-reviews/${source.slice(8)}.json`;
const OUTBOX = 'app:/data/note-verdicts.json';
const decoder = new TextDecoder(),
  encoder = new TextEncoder();
/** What each storage's rows held when last read or written; `null` is a row that does not exist. */
const cache = new WeakMap<object, Map<string, unknown>>();
async function load<T>(storage: Storage, path: string, empty: () => T): Promise<T> {
  let known = cache.get(storage);
  if (!known) cache.set(storage, (known = new Map()));
  if (!known.has(path)) {
    let value: T | null = null;
    try {
      value = JSON.parse(decoder.decode(await stateFs(storage).readFile(path))) as T;
    } catch (e) {
      if ((e as {code?: string}).code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
    }
    if (!known.has(path)) known.set(path, value);
  }
  return (known.get(path) as T | null) ?? empty();
}
async function save(storage: Storage, path: string, value: unknown) {
  try {
    await stateFs(storage).atomicWriteFile(path, encoder.encode(JSON.stringify(value)));
  } catch (e) {
    cache.get(storage)?.delete(path);
    throw e;
  }
  cache.get(storage)?.set(path, value);
}
const emptyEpisode = (): EpisodeReviews => ({seq: 0, reviews: {}});
const emptyOutbox = (): Outbox => ({verdicts: [], notices: {}});

/** The review seq this device has taken for an episode (0: none yet, or a service without the queue). */
export async function reviewSeq(storage: Storage, source: string) {
  if (!source.startsWith('episode:')) return 0;
  return (await load(storage, episodePath(source), emptyEpisode)).seq;
}

const STATES = new Set<ReviewState>(['open', 'addressed', 'fixed', 'reopened']);
function parseReview(raw: any): CachedReview | null {
  if (!raw || typeof raw.entityId !== 'string' || !STATES.has(raw.state)) return null;
  return {
    entityId: raw.entityId,
    ...(Array.isArray(raw.targetLines) && raw.targetLines.length && raw.targetLines.every(Number.isSafeInteger)
      ? {targetLines: raw.targetLines as number[]}
      : {}),
    state: raw.state,
    rev: Number(raw.rev) || 0,
    seq: Number(raw.seq) || 0,
    summary: String(raw.summary ?? '').slice(0, 1000),
    reply: String(raw.reply ?? '').slice(0, 1000),
    updated: Number(raw.updated) || 0,
    by: {kind: String(raw.by?.kind ?? ''), label: String(raw.by?.label ?? '')},
    links: (Array.isArray(raw.links) ? raw.links : []).slice(0, 50).map((l: any) => ({
      kind: l.kind === 'edit' ? 'edit' : 'take',
      ...(typeof l.takeId === 'string' ? {takeId: l.takeId} : {}),
      ...(typeof l.versionId === 'string' ? {versionId: l.versionId} : {}),
      line: typeof l.line === 'number' ? l.line : null,
      by: String(l.by ?? ''),
      created: Number(l.created) || 0,
    })),
  };
}

/**
 * Takes the review states a notes pull brought (pullNotes). A reply without them (a service before the queue)
 * changes nothing. A state older than one already taken (a reply fetched before a verdict landed) is ignored.
 * Returns the episode's review seq as this device now has it; a poll that brings nothing new writes nothing.
 */
export async function takeReviews(storage: Storage, source: string, reply: {reviews?: unknown; reviewSeq?: unknown}) {
  if (!source.startsWith('episode:')) return 0;
  const path = episodePath(source),
    seq = Number(reply.reviewSeq);
  if (!Array.isArray(reply.reviews) || !Number.isFinite(seq)) return reviewSeq(storage, source);
  const known = await load(storage, path, emptyEpisode);
  // An earlier build may already have cached this seq without the line targets.
  if (seq === known.seq && !reply.reviews.some(r => r?.targetLines?.length && !known.reviews[r.entityId]?.targetLines))
    return known.seq;
  return withGate(storage, 'note-reviews:' + source, async () => {
    const current = await load(storage, path, emptyEpisode),
      reviews = {...current.reviews};
    let changed = seq !== current.seq;
    for (const raw of reply.reviews as unknown[]) {
      const r = parseReview(raw);
      if (!r) continue;
      const mine = reviews[r.entityId];
      if (mine && mine.seq > r.seq) continue;
      reviews[r.entityId] = r;
      changed = true;
    }
    if (!changed) return current.seq;
    const next = {seq: Math.max(seq, current.seq), reviews};
    await save(storage, path, next);
    return next.seq;
  });
}

/**
 * Queues the owner's verdict on a note (Fixed, Needs review again, or Undo back to the queue). It shows at once and
 * goes to the service in the background (`sendVerdicts`). A verdict not yet sent replaces the note's queued one; a
 * verdict that only takes back an unsent one (Undo) leaves nothing to send.
 */
export async function giveVerdict(
  storage: Storage,
  source: string,
  endpoint: string,
  entityId: string,
  verdict: string,
  expectedRev: number,
  comment: string,
) {
  try {
    if (!/^episode:[a-f0-9-]{36}$/i.test(source)) throw new Error('Open a cloud episode first.');
    if (verdict !== 'fixed' && verdict !== 'reopened' && verdict !== 'addressed' && verdict !== 'open')
      throw new Error('Choose Fixed or Needs work.');
    if (!entityId) throw new Error('This note isn’t synced yet.');
    if (comment.length > 1000) throw new Error('Keep the reply under 1,000 characters.');
    const server = (await load(storage, episodePath(source), emptyEpisode)).reviews[entityId],
      serverState = server?.state ?? 'open';
    await withGate(storage, 'note-verdicts', async () => {
      const outbox = await load(storage, OUTBOX, emptyOutbox),
        verdicts = outbox.verdicts.filter(v => v.sent || v.source !== source || v.entityId !== entityId),
        unchanged = serverState === verdict && (verdict !== 'reopened' || (server?.reply ?? '') === comment.trim());
      // An in-flight verdict on this note is followed by the new one, so the later decision lands last.
      const inFlight = outbox.verdicts.some(v => v.sent && v.source === source && v.entityId === entityId);
      // Undo of a verdict on a note nothing was done for yet: only an unsent verdict can be taken back.
      if (verdict === 'open' && (!unchanged || inFlight))
        throw new Error('This verdict already reached the service. Mark the note Needs work instead.');
      if (!unchanged || inFlight)
        verdicts.push({
          requestKey: crypto.randomUUID(),
          source,
          endpoint,
          entityId,
          verdict: verdict as Verdict['verdict'],
          expectedRev,
          comment: comment.trim(),
          sent: false,
        });
      const {[source]: _old, ...notices} = outbox.notices;
      await save(storage, OUTBOX, {verdicts, notices});
    });
    return {ok: true, error: ''};
  } catch (e) {
    return refuse(e);
  }
}

/** How many verdicts wait to reach the service, on any episode. */
export async function waitingVerdicts(storage: Storage) {
  return (await load(storage, OUTBOX, emptyOutbox)).verdicts.length;
}

/**
 * Sends the queued verdicts, oldest first, each to the service it was given against. An accepted one updates the
 * cache and leaves the outbox; a refusal that can never succeed (the agent changed the note again, the note was
 * deleted) is dropped with a notice; anything else (offline, a service that has no queue yet) stays for the next try.
 */
export async function sendVerdicts(storage: Storage, token: string, store: SecretStore) {
  return inOrder(storage, 'note-verdicts-send', async () => {
    // A note whose verdict failed in this pass waits for the next one, with every later verdict on it, so the
    // owner's decisions land in the order made and a pass always ends.
    const held = new Set<string>(),
      noteKey = (v: Verdict) => `${v.source}|${v.entityId}`;
    let error = '',
      sent = 0;
    for (;;) {
      // Claimed in the gate: an Undo after this sees it as sent and follows it, never takes it back unseen.
      const next = await withGate(storage, 'note-verdicts', async () => {
        const outbox = await load(storage, OUTBOX, emptyOutbox),
          claim = outbox.verdicts.find(v => !held.has(noteKey(v)));
        if (claim && !claim.sent)
          await save(storage, OUTBOX, {
            ...outbox,
            verdicts: outbox.verdicts.map(v => (v.requestKey === claim.requestKey ? {...v, sent: true} : v)),
          });
        return claim;
      });
      if (!next) break;
      let reply: any = null,
        refusal = '';
      try {
        reply = await api(next.endpoint, `/v1/episodes/${next.source.slice(8)}/note-reviews/verdict`, token, store, {
          entityId: next.entityId,
          verdict: next.verdict,
          expectedRev: next.expectedRev,
          comment: next.comment,
          requestKey: next.requestKey,
        });
      } catch (e) {
        if (!TERMINAL.has((e as {code?: string}).code ?? '')) {
          error = errorMessage(e);
          held.add(noteKey(next));
          continue;
        }
        refusal =
          (e as {code?: string}).code === 'note_review_changed'
            ? 'Pod Bot changed a note again before your verdict arrived. Listen to it again.'
            : errorMessage(e);
      }
      const note = reply?.note;
      if (!refusal) {
        // Only the service's own answer about this note settles it; anything else (a proxy's page) is kept and
        // sent again with the same request key.
        if (!note || note.entityId !== next.entityId || !STATES.has(note.state)) {
          error = 'The service gave an answer the app could not read. Trying again soon.';
          held.add(noteKey(next));
          continue;
        }
        await withGate(storage, 'note-reviews:' + next.source, async () => {
          const path = episodePath(next.source),
            current = await load(storage, path, emptyEpisode),
            mine = current.reviews[next.entityId],
            seq = Number(note.seq) || 0;
          // A reply older than a state already pulled (a replay of the first reply, after the agent changed the
          // note again) leaves the newer state alone.
          if (mine && (seq === 0 || seq < mine.seq)) return;
          await save(storage, path, {
            ...current,
            reviews: {
              ...current.reviews,
              [next.entityId]: {
                ...(mine ?? {
                  entityId: next.entityId,
                  summary: '',
                  updated: 0,
                  by: {kind: 'owner', label: 'Owner'},
                  links: [],
                }),
                state: note.state,
                rev: Number(note.rev) || mine?.rev || 0,
                seq,
                reply: next.verdict === 'reopened' ? next.comment : '',
              },
            },
          });
        });
        sent++;
      }
      await withGate(storage, 'note-verdicts', async () => {
        const outbox = await load(storage, OUTBOX, emptyOutbox);
        await save(storage, OUTBOX, {
          verdicts: outbox.verdicts.filter(v => v.requestKey !== next.requestKey),
          notices: refusal ? {...outbox.notices, [next.source]: refusal} : outbox.notices,
        });
      });
    }
    return {ok: !error, error, sent};
  });
}

export type QueueRow = {
  id: string;
  entityId: string;
  state: ReviewState;
  rev: number;
  kind: string;
  title: string;
  lineLabel: string;
  line: number;
  speaker: string;
  summary: string;
  reply: string;
  by: string;
  change: string;
  clipId: string;
  start: number;
  end: number;
  contextStart: number;
  contextEnd: number;
  located: boolean;
  takeMissing: boolean;
  referenceAvailable: boolean;
  waitingToSend: boolean;
};
const stateRank: Record<ReviewState, number> = {addressed: 0, reopened: 1, open: 2, fixed: 3};
/**
 * The open episode's review queue: every live note with its state, where its line is now, and what to play.
 * addressed first (To check), then reopened and open (waiting on the agent), then fixed; each in script order.
 */
export async function reviewQueueView(storage: Storage, project: Project, review: Review) {
  const source = project.src,
    episode = source.startsWith('episode:') ? await load(storage, episodePath(source), emptyEpisode) : emptyEpisode(),
    outbox = await load(storage, OUTBOX, emptyOutbox),
    queued = new Map<string, Verdict>();
  for (const v of outbox.verdicts) if (v.source === source) queued.set(v.entityId, v);
  const assets = new Map(project.assets.map(a => [a.id, a])),
    spoken = project.segments.filter(c => c.role !== 'music' && c.role !== 'sound'),
    lineOf = new Map(spoken.map(c => [c.id, Number(scriptLineOf(project, assets.get(c.assetId) ?? {id: ''})) || 0]));
  const items: (QueueRow & {at: number})[] = [];
  for (const note of review.markers) {
    if (note.deleted) continue;
    const server = note.entityId ? episode.reviews[note.entityId] : undefined,
      pending = note.entityId ? queued.get(note.entityId) : undefined,
      state: ReviewState = pending?.verdict ?? server?.state ?? 'open';
    const lines = server?.targetLines ?? [
      ...new Set(
        (note.anchor?.references ?? []).map(r => Number(scriptLineOf(project, {id: r.assetId})) || 0).filter(n => n),
      ),
    ];
    const links = server?.links ?? [],
      span = server?.targetLines ? reviewLineSpan(project, lines, note, links) : null,
      place = server?.targetLines
        ? span
          ? {...span, located: true}
          : {clipId: '', start: note.at, end: note.end, located: false}
        : locate(project, note, lines, lineOf, links),
      takes = links.flatMap(l => (l.takeId ? [l.takeId] : [])),
      takeMissing = server?.targetLines
        ? !!span?.takeMissing
        : takes.length > 0 &&
          !spoken.some(c => lines.includes(lineOf.get(c.id) ?? 0) && takes.includes(scriptJobOf({id: c.assetId})));
    const quote = note.anchor?.references.map(r => r.text).join(' / ') ?? '';
    items.push({
      id: note.id,
      entityId: note.entityId ?? '',
      state,
      rev: server?.rev ?? 0,
      kind: note.kind,
      title:
        note.comment.trim() ||
        (quote ? `“${quote.slice(0, 120)}${quote.length > 120 ? '…' : ''}”` : note.kind === 'keep' ? 'Praise' : 'Fix'),
      lineLabel: lines.length ? lineRuns(lines) : '',
      line: lines[0] ?? 0,
      speaker: span?.speaker ?? note.anchor?.references[0]?.speaker ?? '',
      summary: server?.summary ?? '',
      reply: pending?.verdict === 'reopened' ? pending.comment : (server?.reply ?? ''),
      by: server?.by.label ?? '',
      change: changeLabel(server?.links ?? []),
      clipId: place.clipId,
      start: place.start,
      end: place.end,
      contextStart: Math.max(0, place.start - CONTEXT_BEFORE),
      contextEnd: Math.min(project.duration, place.end + CONTEXT_AFTER),
      located: place.located,
      takeMissing,
      referenceAvailable: !!note.anchor,
      waitingToSend: !!pending,
      at: note.at,
    });
  }
  items.sort((a, b) => stateRank[a.state] - stateRank[b.state] || (a.line || 1e9) - (b.line || 1e9) || a.at - b.at);
  const count = (s: ReviewState) => items.filter(i => i.state === s).length;
  return {
    source,
    seq: episode.seq,
    available: episode.seq > 0 || Object.keys(episode.reviews).length > 0,
    toCheck: count('addressed'),
    waiting: items.filter(i => i.kind === 'fix' && (i.state === 'open' || i.state === 'reopened')).length,
    fixed: count('fixed'),
    unsent: outbox.verdicts.filter(v => v.source === source).length,
    notice: outbox.notices[source] ?? '',
    items: items.map(({at: _at, ...rest}) => rest),
  };
}

/** "New take", "2 edits", "New take and an edit": what the agent linked, in a few words. */
function changeLabel(links: ReviewLink[]) {
  const takes = links.filter(l => l.kind === 'take').length,
    edits = links.length - takes;
  const parts = [
    takes ? (takes === 1 ? 'New take' : `${takes} new takes`) : '',
    edits ? (edits === 1 ? (takes ? 'an edit' : 'Edit') : `${edits} edits`) : '',
  ].filter(Boolean);
  return parts.join(' and ');
}

/**
 * Where the note's line is now. The script line survives a retake (asset "6" becomes "6@<take>"), so the line's
 * current spoken clips are found by line; a linked take's clips are preferred, and among split pieces or copies the
 * run nearest the note. A note without a line (a recording, or silence) falls back to where its audio is now.
 */
function locate(
  project: Project,
  note: Marker,
  lines: number[],
  lineOf: Map<string, number>,
  links: ReviewLink[],
): {clipId: string; start: number; end: number; located: boolean} {
  if (lines.length) {
    let clips = project.segments.filter(c => lines.includes(lineOf.get(c.id) ?? 0));
    const takes = links.filter(l => l.takeId).map(l => l.takeId!),
      linked = clips.filter(c => takes.includes(scriptJobOf({id: c.assetId})));
    if (linked.length) clips = linked;
    if (clips.length) {
      // Pieces of one line within a second of each other play as one run; otherwise the run nearest the note.
      const sorted = [...clips].sort((a, b) => a.start - b.start),
        runs: (typeof sorted)[] = [];
      for (const c of sorted) {
        const run = runs.at(-1);
        if (run && c.start <= Math.max(...run.map(x => x.end)) + 1) run.push(c);
        else runs.push([c]);
      }
      const distance = (run: typeof sorted) =>
          Math.min(Math.abs(run[0].start - note.at), Math.abs(Math.max(...run.map(x => x.end)) - note.at)),
        best = runs.reduce((a, b) => (distance(b) < distance(a) ? b : a));
      return {clipId: best[0].id, start: best[0].start, end: Math.max(...best.map(c => c.end)), located: true};
    }
    return {clipId: '', start: note.at, end: note.end, located: false};
  }
  const place = projection(project, note);
  return {clipId: place.clipId, start: place.at, end: place.end, located: !place.previous};
}
