/**
 * Where the service announces live changes (live.ts, docs/LIVE-SYNC.md): one list of the domain writes the apps show,
 * each with the topics it changes. Each hook runs after the method returns (or its promise resolves), so a write that
 * throws announces nothing; the bus itself waits for the outermost transaction.
 *
 * Kept in one place on purpose: the domain modules stay as they are, and a renamed method fails `liveHooks` at start
 * (and in live-hooks.test.ts) instead of silently going quiet. Owner routes not listed here still poke through the
 * route fallback (http/routes.ts); MCP tools and background workers call these same instances, so agent and worker
 * writes publish too.
 */
import type {Agents} from './agents';
import type {Fish} from './fish';
import type {ReviewNotes} from './review-notes';
import type {NoteReviews} from './note-reviews';
import type {Pairing} from './pairing';
import {topics} from './live';
import type {Production} from './production';
import type {TaskJournal} from './providers/journal';
import type {Store} from './store';
import type {SyncApi} from './sync-api';

type Topics = (args: any[], result: any) => (string | null | undefined | false)[];

export function liveHooks(d: {
  store: Store;
  production: Production;
  agents: Agents;
  sync: SyncApi;
  journal: TaskJournal;
  fish: Fish;
  pairing: Pairing;
  noteReviews: NoteReviews;
  reviewNotes: ReviewNotes;
}) {
  const live = d.store.live;
  const after = (target: object, name: string, topicsFor: Topics) => {
    const method = (target as Record<string, unknown>)[name];
    if (typeof method !== 'function') throw new Error(`Live hook: ${target.constructor.name}.${name} is not a method.`);
    (target as Record<string, unknown>)[name] = (...args: any[]) => {
      const result = method.apply(target, args),
        announce = (value: unknown) => {
          for (const topic of topicsFor(args, value)) if (topic) live.publish(topic);
          return value;
        };
      return result instanceof Promise ? result.then(announce) : announce(result);
    };
  };
  const {production} = d,
    episodeOf = (value: unknown) =>
      value && typeof value === 'object' && typeof (value as {episode?: unknown}).episode === 'string'
        ? (value as {episode: string}).episode
        : null,
    idOf = (value: unknown) =>
      value && typeof value === 'object' && typeof (value as {id?: unknown}).id === 'string'
        ? (value as {id: string}).id
        : null;

  // The library: shows, drafts, episodes and their production state.
  after(production, 'saveShow', (_, show) => [topics.library, idOf(show) && topics.show(idOf(show)!)]);
  after(production, 'saveShowSettings', ([id]) => [topics.library, topics.show(id)]);
  after(production, 'deleteShow', ([id]) => [topics.library, topics.show(id)]);
  after(production, 'prepare', (_, ep) => [topics.library, idOf(ep) && topics.status(idOf(ep)!)]);
  after(production, 'submitDraft', (_, ep) => [topics.library, idOf(ep) && topics.status(idOf(ep)!)]);
  after(production, 'updateDraft', (_, ep) => [topics.library, idOf(ep) && topics.status(idOf(ep)!)]);
  after(production, 'deleteEpisode', ([id]) => [topics.library, topics.status(id)]);
  after(production, 'generate', ([id]) => [topics.status(id)]);
  after(production, 'resume', ([id]) => [topics.status(id)]);
  after(production.archives, 'archive', ([id]) => [topics.library, topics.status(id)]);
  after(production.archives, 'unarchive', ([id]) => [topics.library, topics.status(id)]);
  // Generation progress and arrived takes: a job's status, only when it really changes (the worker rewrites
  // `waiting` every few seconds).
  const store = d.store;
  const update = store.update.bind(store);
  store.update = (id, status, extra) => {
    const before = store.db.query('SELECT status FROM jobs WHERE id=?').get(id) as {status: string} | null;
    update(id, status, extra);
    if (before?.status === status) return;
    live.publish(topics.jobs);
    const line = store.db.query('SELECT episode FROM episode_lines WHERE job=?').get(id) as {episode: string} | null,
      take = store.db.query('SELECT episode FROM episode_takes WHERE job=?').get(id) as {episode: string} | null;
    if (line) live.publish(topics.status(line.episode));
    if (take) live.publish(topics.takes(take.episode));
  };

  // Notes and the listening place.
  after(production, 'feedback', ([id]) => [topics.notes(id)]);
  after(production, 'reconcileDelivery', ([id]) => [topics.notes(id)]);
  after(production, 'setListening', ([id]) => [topics.listening(id)]);
  // The review queue's states ride along with the notes (note-reviews.ts), so a link, an address (Pod Bot's MCP
  // tools, which no route fallback sees) or a verdict announces the episode's notes.
  const reviewEpisode = ([raw]: any[]) => [
    raw && typeof raw === 'object' && typeof raw.episodeId === 'string' && topics.notes(raw.episodeId),
  ];
  // Announce only after the outer add or promotion commits. A refused batch, preview or replay is silent.
  after(d.reviewNotes, 'add', (_, result) => [result.entityId && !result.replayed && topics.notes(result.episodeId)]);
  after(d.reviewNotes, 'promote', (_, result) => [
    result.notes.some((n: {status: string}) => n.status === 'promoted') && topics.notes(result.episodeId),
  ]);
  after(d.noteReviews, 'link', reviewEpisode);
  after(d.noteReviews, 'address', reviewEpisode);
  after(d.noteReviews, 'verdict', reviewEpisode);

  // Takes: recorded, requested, adopted.
  after(production.takes, 'record', ([id]) => [topics.takes(id)]);
  after(production.takes, 'request', ([id]) => [topics.takes(id)]);
  // Adopting a take can change the episode's state too (a failed line becomes ready).
  after(production.takes, 'adopt', ([id]) => [topics.takes(id), topics.status(id)]);
  after(production.takes, 'followLive', ([id]) => [topics.takes(id), topics.status(id)]);

  // Cloud versions: every head move (publish, choice, live move, restore) and every new version (a pending agent
  // edit is one). DEV-44's live merges move the head through these too.
  after(d.sync.versions, 'publish', ([value]) => [episodeOf(value) && topics.sync(episodeOf(value)!)]);
  after(d.sync.versions, 'choose', ([value]) => [episodeOf(value) && topics.sync(episodeOf(value)!)]);
  after(d.sync.versions, 'moveHead', ([episode], moved) => [moved !== false && topics.sync(episode)]);
  // Declining a waiting edit moves no head, and /v1/sync/* is not an owner route, so no fallback covers it.
  after(d.sync.edits, 'dismiss', ([episode]) => [topics.sync(episode)]);

  // Agent proposals, decisions and authorizations (the activity log). A saved context is the app's own upload and
  // shows nowhere: announcing it would make devices poke each other.
  after(d.agents, 'event', ([episode, kind]) => [kind !== 'context_saved' && topics.proposals(episode)]);

  // Provider work: every task transition goes through the journal's activity log.
  after(d.journal, 'event', ([id]) => [topics.providerTask(id), topics.providerTasks]);

  // Public routes, which the route fallback never covers: Fish sign-in finishing in the browser, and a new device
  // redeeming its pairing code.
  // (Tests stand in a Fish without sign-in.)
  if (typeof (d.fish as {finish?: unknown}).finish === 'function')
    after(d.fish, 'finish', () => [topics.library, topics.settings]);
  after(d.pairing, 'redeem', () => [topics.settings]);
}
