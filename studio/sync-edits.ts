/**
 * Agent edits on this device (docs/implementation-reviews/agent-edits/resolution.md, phase 2).
 *
 * The service applies an agent's edit as it arrives and every device follows the head (sync-auto.ts); this
 * module names those arrivals, keeps the service's "waiting" list (GET …/pending) for the episode's
 * "Needs you" banner, and sends the owner's decisions: apply (POST …/apply), revert (POST …/revert) and
 * dismiss (POST …/dismiss). Each decision's request is saved before it is sent, so a lost reply is retried
 * under the same request key and the service answers with the first result. A service without these routes
 * (404) leaves everything as it was: no banner, the plain version list.
 *
 * Nothing here shows a hash or a device id: people and agents are named from the service's authors.
 *
 * DEV-44: a service with one live version per episode (GET …/live) also gives what each live change replaced
 * (`overwrote`) and the copies not in live; Restore (POST …/restore) puts a version back on top of live.
 */
import {z} from 'zod';
import type {Storage} from './app.contract.d.ts';
import type {Document} from './model';
import {documentPrintAsync, readSync, type SyncEntry, type SyncHttp} from './sync-client';
import {sha256Hex} from './hash';
import {stableJSON} from './stable-json';
import {nextTurn} from './turns';
import {gate} from './gates';
import {stateFs} from './state-files';

const hash = z.string().regex(/^[a-f0-9]{64}$/),
  authorSchema = z.object({kind: z.enum(['agent', 'owner', 'server']), name: z.string().nullable()}),
  pendingItem = z.object({
    version: hash,
    label: z.string(),
    created: z.number(),
    summary: z.string(),
    applies: z.enum(['fast-forward', 'clean', 'conflict', 'already']),
    reason: z.string().nullable().optional(),
    conflicts: z.array(z.object({clip: z.string(), what: z.string(), label: z.string()})).default([]),
  }),
  pendingReply = z.object({
    head: hash.nullable(),
    count: z.number(),
    groups: z.array(
      z.object({author: authorSchema, earlierAttempts: z.number().default(0), items: z.array(pendingItem)}),
    ),
  }),
  request = z.object({
    kind: z.enum(['apply', 'revert', 'dismiss', 'restore']),
    /** What the person asked for (the versions, or "all"): a retry of the same ask resends this body. */
    intent: z.string(),
    body: z.record(z.string(), z.unknown()),
  }),
  stopped = z.object({
    version: hash,
    label: z.string(),
    name: z.string(),
    message: z.string(),
    conflicts: z.array(z.string()),
  }),
  /** DEV-44: GET …/live (only what this device shows). */
  liveReply = z.object({
    liveVersion: hash.nullable(),
    items: z.array(
      z.object({
        version: hash,
        kind: z.string().nullable(),
        previous: hash.nullable(),
        isLive: z.boolean(),
        overwrote: z.array(z.object({clip: z.string(), group: z.string()})).default([]),
      }),
    ),
    aside: z.array(z.object({version: hash})).default([]),
  }),
  cacheSchema = z.object({
    format: z.literal(1),
    service: z.string(),
    source: z.string(),
    supported: z.boolean(),
    pending: pendingReply.nullable(),
    request: request.nullable(),
    stopped: stopped.nullable(),
    live: liveReply.nullable().default(null),
  });
type LiveHistory = z.infer<typeof liveReply>;
export type PendingEdits = z.infer<typeof pendingReply>;
type EditsCache = z.infer<typeof cacheSchema>;
type Stop = z.infer<typeof stopped>;
export type Author = z.infer<typeof authorSchema>;

const encoder = new TextEncoder(),
  decoder = new TextDecoder();
const cachePath = (service: string, source: string) =>
  'app:/data/sync-edits-' + sha256Hex(stableJSON([service, source])) + '.json';

async function readCache(storage: Storage, service: string, source: string): Promise<EditsCache> {
  try {
    const v = cacheSchema.parse(
      JSON.parse(decoder.decode(await stateFs(storage).readFile(cachePath(service, source)))),
    );
    if (v.service === service && v.source === source) return v;
  } catch {}
  return {format: 1, service, source, supported: false, pending: null, request: null, stopped: null, live: null};
}
async function changeCache(
  storage: Storage,
  service: string,
  source: string,
  change: (cache: EditsCache) => EditsCache,
) {
  const lock = await gate(storage, cachePath(service, source) + '.lock');
  try {
    const after = change(await readCache(storage, service, source));
    await stateFs(storage).atomicWriteFile(cachePath(service, source), encoder.encode(JSON.stringify(after)));
    return after;
  } finally {
    await lock.unlock();
  }
}

// ---- names -----------------------------------------------------------------------------------------------

/** A person's or agent's name for a version, never an id. */
export function whoMade(item: Pick<SyncEntry, 'author' | 'device'>, thisDevice: string) {
  const a = item.author;
  if (!a) return item.device === thisDevice ? 'This device' : 'Another device';
  if (a.kind === 'agent') return a.name || 'An agent';
  if (a.kind === 'server') return a.name || 'Audio Studio';
  if (item.device === thisDevice) return 'You on this device';
  return a.name ? `You on ${a.name}` : 'You';
}
/**
 * What a version did, in a person's words. A device's own publication is labelled with the episode title,
 * which says nothing, so it reads as "Your edits"; a service-made version (a revert, a merge) keeps its label.
 */
export function whatChanged(item: Pick<SyncEntry, 'author' | 'label' | 'applies'>) {
  if (item.author?.kind === 'owner' && !item.applies) return 'Your edits';
  return item.label;
}
/** The undo step a fast-forward to `head` adds: "Grokbot · Name retakes and master −6 dB". */
export function arrivalStep(head: SyncEntry | undefined, earlier: number) {
  if (!head?.author) return 'Update from another device';
  const more = earlier > 0 ? ` · and ${earlier} earlier ${earlier === 1 ? 'change' : 'changes'}` : '';
  if (head.author.kind === 'owner' && !head.applies)
    return head.author.name ? `Update from ${head.author.name}` : 'Update from another device';
  const who = head.author.kind === 'agent' ? head.author.name || 'An agent' : head.author.name || 'Audio Studio';
  return `${who} · ${head.label}${more}`.slice(0, 200);
}
/** Agent-made versions newer than `base` in this page (the head among them): the rest are "earlier changes". */
export function arrivalsSince(items: SyncEntry[], head: string, base: string | null) {
  const since = base ? (items.find(i => i.version === base)?.created ?? 0) : 0;
  return items.filter(
    i =>
      i.version !== head &&
      i.created > since &&
      i.state === 'applied' &&
      (i.appliedAs ?? i.version) === i.version &&
      i.author?.kind === 'agent',
  ).length;
}

/** "Nov 23, 3:16 PM" at the person's UTC offset (minutes). */
export function when(ms: number, offset: number) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms + offset * 60000),
    months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
    h = d.getUTCHours(),
    m = String(d.getUTCMinutes()).padStart(2, '0');
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${h % 12 || 12}:${m} ${h < 12 ? 'AM' : 'PM'}`;
}

// ---- the service -----------------------------------------------------------------------------------------

class ServiceRefusal extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}
async function answer(response: Response) {
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(text);
  } catch {}
  if (!response.ok)
    throw new ServiceRefusal(
      typeof data.error === 'string' ? data.error : 'The sync service could not complete this request.',
      response.status,
      typeof data.code === 'string' ? data.code : '',
    );
  return data;
}
const post = (http: SyncHttp, path: string, body: unknown) =>
  http(path, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});

/**
 * Asks the service what waits for the owner and keeps it for the banner. Edits already inside the head
 * (a comparison on a device adopted them) are marked applied, quietly: they need nobody.
 */
export async function refreshPendingEdits(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  device: string,
  /** Whether to apply the edits the live version already holds (a POST); a read-only live probe leaves them. */
  tidy = true,
) {
  const episode = source.slice(8),
    [response, history] = await Promise.all([
      http(`/v1/sync/episodes/${episode}/pending`),
      http(`/v1/sync/episodes/${episode}/live`).catch(() => null),
    ]);
  if (response.status === 404) {
    await response.text().catch(() => '');
    await history?.text().catch(() => '');
    return changeCache(storage, service, source, c => ({...c, supported: false, pending: null, live: null}));
  }
  // DEV-44: live history, where the service keeps it (an older service answers 404: nothing changes).
  let live: LiveHistory | null = null;
  try {
    if (!history) throw new Error('Live history unavailable.');
    if (history.status === 404) await history.text().catch(() => '');
    else live = liveReply.parse(await answer(history));
  } catch {
    live = (await readCache(storage, service, source)).live;
  }
  let pending = pendingReply.parse(await answer(response));
  await nextTurn();
  const already = pending.groups.flatMap(g => g.items.filter(i => i.applies === 'already').map(i => i.version));
  if (tidy && already.length) {
    try {
      await answer(
        await post(http, `/v1/sync/episodes/${episode}/apply`, {
          device,
          requestKey: 'tidy:' + sha256Hex(stableJSON([pending.head, already])),
          expectedHead: pending.head,
          versions: already,
        }),
      );
      pending = pendingReply.parse(await answer(await http(`/v1/sync/episodes/${episode}/pending`)));
    } catch {
      // Left for the next cycle; the banner never counts them.
    }
  }
  return changeCache(storage, service, source, c => ({...c, supported: true, pending, live}));
}

/** DEV-44: whether this service answered /live for the episode (it keeps one live version and merges onto it). */
export async function keepsLive(storage: Storage, service: string, source: string) {
  return (await readCache(storage, service, source)).live !== null;
}

/** Sends the saved request for `intent`, or saves a new one first; it is forgotten once the service answers. */
async function decide(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  kind: 'apply' | 'revert' | 'dismiss' | 'restore',
  intent: string,
  fresh: () => Promise<Record<string, unknown>>,
) {
  const cache = await readCache(storage, service, source),
    reuse = cache.request && cache.request.kind === kind && cache.request.intent === intent ? cache.request : null,
    body = reuse?.body ?? (await fresh());
  if (!reuse) await changeCache(storage, service, source, c => ({...c, request: {kind, intent, body}}));
  try {
    const result = await answer(await post(http, `/v1/sync/episodes/${source.slice(8)}/${kind}`, body));
    await changeCache(storage, service, source, c => ({...c, request: null}));
    return result;
  } catch (error) {
    // A refusal is final for this request (a stale head, a reused key): the next ask starts afresh. A lost
    // connection or a failing service (5xx) keeps it, so the retry carries the same key.
    if (error instanceof ServiceRefusal && error.status < 500)
      await changeCache(storage, service, source, c => ({...c, request: null}));
    throw error;
  }
}
/** The service's head now (from …/pending, or the plain list on an older service). */
async function headNow(http: SyncHttp, episode: string) {
  const r = await http(`/v1/sync/episodes/${episode}/pending`);
  if (r.status !== 404) return pendingReply.parse(await answer(r)).head;
  await r.text().catch(() => '');
  return ((await answer(await http(`/v1/sync/episodes/${episode}`))).head as string | null) ?? null;
}
const stale = (e: unknown) =>
  e instanceof ServiceRefusal && (e.code === 'stale_head' || e.code === 'request_key_reused');

export type EditOutcome = {applied: number; stopped: Stop | null; reverted: boolean; message: string; review: string};

/** Applies the listed waiting edits (none listed: all of them). Stops at the first that overlaps newer edits. */
export async function applyEdits(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  versions: string[],
): Promise<EditOutcome> {
  const episode = source.slice(8),
    device = (await readSync(storage, service, source)).device,
    intent = versions.length ? [...versions].sort().join(',') : 'all';
  const once = () =>
    decide(storage, service, source, http, 'apply', intent, async () => ({
      device,
      requestKey: crypto.randomUUID(),
      expectedHead: await headNow(http, episode),
      ...(versions.length ? {versions} : {}),
    }));
  let result;
  try {
    result = await once();
  } catch (e) {
    if (!stale(e)) throw e;
    result = await once();
  }
  const s = result.stopped as {
    version: string;
    label: string;
    message: string;
    conflicts: {label: string}[];
    author?: Author;
  } | null;
  const stop = s
    ? {
        version: s.version,
        label: s.label,
        name: s.author?.name || 'The agent',
        message: s.message,
        conflicts: s.conflicts.map(c => c.label),
      }
    : null;
  await changeCache(storage, service, source, c => ({...c, stopped: stop}));
  return {
    applied: (result.applied as unknown[]).length,
    stopped: stop,
    reverted: false,
    message: stop ? overlapWords(stop) : '',
    review: stop?.version ?? '',
  };
}
/** "Grokbot's “Name retakes” overlaps your edits: Maya · 0:03 · Volume, Eli · 1:20 · Timing." */
export function overlapWords(stop: Stop) {
  const where =
    stop.conflicts.slice(0, 4).join(', ') + (stop.conflicts.length > 4 ? ` and ${stop.conflicts.length - 4} more` : '');
  return stop.conflicts.length
    ? `${stop.name}’s “${stop.label}” changes the same clips you did: ${where}.`
    : `${stop.name}’s “${stop.label}” can’t be combined with the current version on its own. ${stop.message}`;
}

/** Reverts one applied change on the service; an overlap with later edits comes back to review. */
export async function revertChange(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  version: string,
  before: string,
): Promise<EditOutcome> {
  const episode = source.slice(8),
    device = (await readSync(storage, service, source)).device;
  const once = () =>
    decide(storage, service, source, http, 'revert', version, async () => ({
      device,
      requestKey: crypto.randomUUID(),
      expectedHead: await headNow(http, episode),
      version,
    }));
  let result;
  try {
    result = await once();
  } catch (e) {
    if (!stale(e)) throw e;
    result = await once();
  }
  if (result.reverted) return {applied: 0, stopped: null, reverted: true, message: '', review: ''};
  const conflicts = (result.conflicts as {label: string}[]).map(c => c.label);
  return {
    applied: 0,
    stopped: null,
    reverted: false,
    message: conflicts.length
      ? `Later edits changed the same clips: ${conflicts.slice(0, 4).join(', ')}${conflicts.length > 4 ? ` and ${conflicts.length - 4} more` : ''}. Review to choose.`
      : String(result.message || 'This change can’t be reverted on its own. Review to choose.'),
    review: before,
  };
}

/**
 * DEV-44: puts `version` back as the live episode, on top of live (nothing is lost: the version it replaces
 * stays in history). Every device follows it like any change.
 */
export async function restoreVersion(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  version: string,
): Promise<EditOutcome & {restored: boolean}> {
  const episode = source.slice(8),
    device = (await readSync(storage, service, source)).device;
  const once = () =>
    decide(storage, service, source, http, 'restore', version, async () => ({
      device,
      requestKey: crypto.randomUUID(),
      version,
      mode: 'replace',
      expectedLiveVersion: await headNow(http, episode),
    }));
  let result;
  try {
    result = await once();
  } catch (e) {
    if (!stale(e)) throw e;
    result = await once();
  }
  return {
    applied: 0,
    stopped: null,
    reverted: false,
    restored: result.changed === true,
    message: result.changed === true ? '' : 'This version is already what plays.',
    review: '',
  };
}

/** Declines waiting edits; they stay listed under Advanced. */
export async function dismissEdits(
  storage: Storage,
  service: string,
  source: string,
  http: SyncHttp,
  versions: string[],
): Promise<EditOutcome> {
  const device = (await readSync(storage, service, source)).device;
  await decide(storage, service, source, http, 'dismiss', [...versions].sort().join(','), async () => ({
    device,
    requestKey: crypto.randomUUID(),
    versions,
  }));
  return {applied: 0, stopped: null, reverted: false, message: '', review: ''};
}

/** Forgets an apply's overlap message (the person reviewed it, or a new edit replaced it). */
export async function clearStopped(storage: Storage, service: string, source: string) {
  await changeCache(storage, service, source, c => (c.stopped ? {...c, stopped: null} : c));
}

// ---- the view --------------------------------------------------------------------------------------------

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** The episode's "Needs you", notice and Versions screen, from what this device has saved. */
export async function editsView(storage: Storage, service: string, source: string, document: Document, offset: number) {
  const cache = await readCache(storage, service, source),
    state = await readSync(storage, service, source);
  await nextTurn();
  const groups = (cache.pending?.groups ?? [])
      .map(g => ({...g, items: g.items.filter(i => i.applies !== 'already')}))
      .filter(g => g.items.length > 0),
    items = groups.flatMap(g => g.items),
    overlaps = items.filter(i => i.applies === 'conflict'),
    names = [...new Set(groups.map(g => g.author.name || 'An agent'))],
    count = items.length;
  const title = !count
    ? ''
    : overlaps.length === count && names.length === 1
      ? count === 1
        ? `${names[0]}’s change overlaps yours`
        : `${plural(count, 'change')} from ${names[0]} overlap yours`
      : names.length === 1
        ? `${names[0]} has ${plural(count, 'change')} waiting`
        : `${plural(count, 'change')} waiting from ${names.join(' and ')}`;
  // Overlaps say where ("Louder opening line · Narrator · 0:00 · Volume"); otherwise the newest labels.
  const where = (i: (typeof items)[number]) =>
    [i.label, ...i.conflicts.slice(0, 2).map(c => c.label)].join(' · ') +
    (i.conflicts.length > 2 ? ` · and ${i.conflicts.length - 2} more` : '');
  const detail =
    overlaps.length === count
      ? overlaps.slice(0, 2).map(where).join(' · ') + (count > 2 ? ` · and ${count - 2} more` : '')
      : items
          .slice(-2)
          .map(i => i.label)
          .join(' · ') + (count > 2 ? ` · and ${count - 2} more` : '');

  // An apply's overlap stays said while that edit still waits.
  const stop = cache.stopped && items.some(i => i.version === cache.stopped!.version) ? cache.stopped : null;
  // The arrival notice is for agents only; the view keeps it until the next edit (arrivalRevision).
  const a = state.arrival,
    arrival = a && a.kind === 'agent' ? a : null;

  // Current: the head, its author and when; this device's state.
  const head = state.items.find(i => i.version === state.head),
    local = state.head ? await documentPrintAsync(document) : '';
  await nextTurn();
  const deviceState = !state.head
    ? state.pending
      ? 'sharing'
      : 'not-shared'
    : state.pending
      ? 'sharing'
      : state.head === state.base
        ? local === state.sharedDocument
          ? 'up-to-date'
          : 'sharing'
        : local === state.sharedDocument
          ? 'downloading'
          : 'review';

  // History: every applied change, newest first. A change merged into a service version shows once, as
  // that version (named by its author); without the history route, every version as listed.
  // DEV-44: with live history, any earlier live version can be restored, and copies not in live say so.
  const live = cache.live,
    inLive = new Map((live?.items ?? []).map(i => [i.version, i])),
    aside = new Set((live?.aside ?? []).map(i => i.version));
  const supported = state.items.some(i => i.author !== undefined),
    visible = (i: SyncEntry) =>
      !supported || ((i.state === 'applied' || i.state === 'reverted') && (i.appliedAs ?? i.version) === i.version),
    rows = state.items.filter(visible).map(i => ({
      id: i.version,
      who: whoMade(i, state.device),
      title: whatChanged(i),
      when: when(i.created, offset),
      current: i.version === state.head,
      reverted: i.state === 'reverted',
      canRevert: supported && i.state === 'applied' && i.inHead === true && (i.base !== null || i.parents.length > 0),
      before: i.base ?? i.parents[0] ?? '',
      agent: i.author?.kind === 'agent',
      canRestore: !!live && i.version !== state.head && (inLive.has(i.version) || i.inHead === true),
    })),
    others = supported
      ? state.items
          .filter(i => !visible(i))
          .map(i => ({
            id: i.version,
            who: whoMade(i, state.device),
            title: whatChanged(i),
            when: when(i.created, offset),
            status:
              aside.has(i.version) && i.state !== 'dismissed' && i.state !== 'replaced'
                ? 'Not in live'
                : i.state === 'waiting'
                  ? 'Waiting'
                  : i.state === 'replaced'
                    ? 'Replaced by a newer attempt'
                    : i.state === 'dismissed'
                      ? 'Dismissed'
                      : (i.appliedAs ?? i.version) !== i.version && i.state === 'applied'
                        ? 'Included in a later version'
                        : i.author?.kind === 'server'
                          ? 'Recordings not in use'
                          : 'Not in the current version',
          }))
      : [];
  return {
    source,
    supported: cache.supported || supported,
    count,
    overlaps: overlaps.length,
    title,
    detail,
    first: overlaps[0]?.version ?? '',
    latest: items.at(-1)?.version ?? '',
    groups: groups.map((g, gi) => ({
      id: `${g.author.kind}-${gi}`,
      name: g.author.name || 'An agent',
      versions: g.items.map(i => i.version),
      earlier: g.earlierAttempts,
      items: g.items.map(i => ({
        id: i.version,
        label: i.label,
        summary: i.summary,
        when: when(i.created, offset),
        overlaps: i.applies === 'conflict',
        conflicts: i.conflicts.map(c => c.label).join(', '),
      })),
    })),
    stoppedVersion: stop?.version ?? '',
    stoppedMessage: stop ? overlapWords(stop) : '',
    stoppedName: stop?.name ?? '',
    arrivalName: arrival?.name ?? '',
    arrivalLabel: arrival?.label ?? '',
    arrivalSummary: arrival?.summary ?? '',
    arrivalVersion: arrival?.version ?? '',
    arrivalRevision: arrival?.revision ?? -1,
    currentWho: head ? whoMade(head, state.device) : '',
    currentTitle: head ? whatChanged(head) : '',
    currentWhen: head ? when(head.created, offset) : '',
    deviceState,
    history: rows,
    others,
    liveEditing: !!live,
    ...overwroteNotice(live, state.head, head ? whoMade(head, state.device) : ''),
  };
}
/**
 * DEV-44: when the live change was made on an older version and replaced newer edits to the same items (the
 * newer edit wins), say so and offer the version before it.
 */
function overwroteNotice(live: LiveHistory | null, head: string | null, who: string) {
  const entry = live?.items.find(i => i.version === head);
  if (!entry || !entry.overwrote.length || !entry.previous) return {overwroteNote: '', overwroteBefore: ''};
  const clips = new Set(entry.overwrote.map(o => o.clip)).size;
  return {
    overwroteNote: `${who || 'This change'} replaced newer edits to ${plural(clips, 'clip')}. Restore the version before it to get them back.`,
    overwroteBefore: entry.previous,
  };
}
export type EditsView = Awaited<ReturnType<typeof editsView>>;
/** The view for a source this device can't read (not a cloud episode, or nothing saved yet). */
export const emptyEditsView = (source: string): EditsView => ({
  source,
  supported: false,
  count: 0,
  overlaps: 0,
  title: '',
  detail: '',
  first: '',
  latest: '',
  groups: [],
  stoppedVersion: '',
  stoppedMessage: '',
  stoppedName: '',
  arrivalName: '',
  arrivalLabel: '',
  arrivalSummary: '',
  arrivalVersion: '',
  arrivalRevision: -1,
  currentWho: '',
  currentTitle: '',
  currentWhen: '',
  deviceState: 'not-shared',
  history: [],
  others: [],
  liveEditing: false,
  overwroteNote: '',
  overwroteBefore: '',
});
