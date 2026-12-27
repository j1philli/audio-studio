/** Public, shared (owner or agent) and owner-only HTTP routes, in dispatch order. Paths and success shapes are stable. */
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {z} from 'zod';
import type {Fish} from '../fish';
import type {Store} from '../store';
import type {Production} from '../production';
import type {Agents} from '../agents';
import type {Approval} from '../approval';
import type {AgentPrincipal, AgentTokens} from '../agent-tokens';
import type {ProviderConfig} from '../providers/config';
import type {FishAccount} from '../fish-account';
import type {Worker} from '../worker';
import type {FishVoices} from '../fish-voice';
import type {TranscriptionGroups} from '../transcription-groups';
import type {SyncApi} from '../sync-api';
import type {CreativeApi} from '../creative-api';
import type {Kick, ProviderTasks, TrialJobs} from '../provider-tasks';
import type {Renders} from '../renders';
import {reviewAudio} from '../review-audio';
import type {ReviewNotes} from '../review-notes';
import {heardFields, type NoteReviews} from '../note-reviews';
import {DeliveryRejection} from '../delivery';
import {fishCreditView} from '../fish-credits';
import {lineRange} from '../credit-plan';
import {FISH_CREDIT_LIMIT_MAX} from '../limits';
import {READ_MEASURE_WAIT_MS} from '../loudness';
import {Forbidden, NotFound} from '../errors';
import {callerScope, outOfScope, type ResourceIndex} from '../resource-scope';
import {log} from '../log';
import {PairingRateLimited, type Pairing} from '../pairing';
import type {OwnerAuth} from './auth';
import {errorResponse, json, readJson} from './respond';
import {ID, pattern, route, type Route} from './routes';

const consoleHeaders = {
  'Content-Type': 'text/html',
  'Cache-Control': 'no-store',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
};
const audioHeaders = {'Content-Type': 'audio/wav', 'Cache-Control': 'private, max-age=31536000'};
/** Who changed a Fish limit: the owner's paired device by name when known, else "Owner". */
const limitActor = (device: {id: string; name: string} | null) =>
  device ? {actor: `device:${device.id}`, label: device.name} : {actor: 'owner', label: 'Owner'};
const before = (url: URL) => (url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined);

/** Health, the owner console, console sign-in, device pairing and the Fish OAuth callback. */
export function publicRoutes(d: {
  auth: OwnerAuth;
  pairing: Pairing;
  fish: Fish;
  origin: string;
  consolePath: string;
}): Route[] {
  return [
    route('public', '*', '/health', () => json({ok: true})),
    route(
      'public',
      '*',
      '/',
      async () => new Response(await Bun.file(d.consolePath).text(), {headers: consoleHeaders}),
    ),
    route('public', 'POST', '/session', async ({req}) => {
      const body = await req.json().catch(() => ({})),
        owner = d.auth.credential(body?.token || '');
      if (!owner) return json({error: 'Invalid pairing token', code: 'unauthorized'}, 401);
      return new Response(null, {status: 204, headers: {'Set-Cookie': d.auth.sessionCookie(owner.device?.id ?? null)}});
    }),
    // Device pairing (docs/pairing/API.md).
    route('public', 'GET', '/v1/pairing/status', () => json(d.pairing.status())),
    route('public', 'POST', '/v1/pairing/redeem', async ({req, requestId, client}) => {
      try {
        return json(d.pairing.redeem(await readJson(req), client));
      } catch (error) {
        if (!(error instanceof PairingRateLimited)) throw error;
        return errorResponse(error, requestId, {headers: {'Retry-After': String(error.retryAfterSeconds)}});
      }
    }),
    route('public', '*', '/oauth/callback', async ({req, url, requestId}) => {
      // A browser returning from fish.audio gets a page that says what happened; API clients keep
      // the JSON error and the redirect to the console.
      const browser = (req.headers.get('accept') || '').includes('text/html');
      try {
        await d.fish.finish(
          url.searchParams.get('code') || '',
          url.searchParams.get('state') || '',
          url.searchParams.get('iss'),
        );
      } catch (err) {
        log.warn('Fish sign-in callback failed', {requestId, err});
        if (browser)
          return callbackPage(
            400,
            'Fish Audio wasn’t connected',
            'The sign-in didn’t finish or has expired. Go back to Audio Studio and tap Connect Fish Audio again.',
            requestId,
          );
        return json(
          {error: 'Fish sign-in failed or expired. Start a new connection.', code: 'oauth_failed', requestId},
          400,
        );
      }
      log.info('Fish connected.', {requestId});
      if (browser)
        return callbackPage(
          200,
          'Fish Audio is connected',
          'Your Audio Studio service can now use your Fish subscription. You can close this page and return to Audio Studio.',
          requestId,
        );
      return new Response(null, {status: 303, headers: {Location: `${d.origin}/`, 'Cache-Control': 'no-store'}});
    }),
  ];
}

/**
 * A generated take's audio (`<id>.wav`, the same file for every provider and Fish path). The owner reads any
 * succeeded job, exactly as before. An agent credential needs the read scope, and the job must be a take or
 * line of an episode inside its resource scope (SEC-7: anything else, unknown ids included, is out_of_scope for
 * a scoped credential). For an unrestricted credential a job of no episode (the original Fish trial), of a
 * deleted episode or show, or one that has not succeeded is not found.
 */
function takeAudio(
  d: {store: Store; resources?: ResourceIndex},
  id: string,
  caller: {owner: boolean; principal: AgentPrincipal | null},
  method = 'GET',
) {
  if (!caller.owner) {
    if (!d.resources || !caller.principal?.scopes.includes('read')) throw new Forbidden('Read scope is required.');
    const scope = callerScope(caller);
    if (scope) d.resources.assert(scope, {job: id});
    const at = d.resources.locate({job: id});
    // A deleted episode (or show) keeps its rows and audio for audit; agents no longer read it.
    if (
      !at ||
      d.store.db.query('SELECT 1 FROM episode_tombstones WHERE episode=?').get(at.episode!) ||
      d.store.db.query('SELECT 1 FROM show_tombstones WHERE show=?').get(at.show)
    )
      throw new NotFound('Not found');
  }
  if (!/^[a-f0-9-]{36}$/.test(id) || d.store.job(id)?.status !== 'succeeded') throw new NotFound('Not found');
  const file = Bun.file(resolve(d.store.dir, `${id}.wav`));
  // The owner's (app) response is unchanged.
  if (caller.owner) return new Response(file, {headers: audioHeaders});
  if (!existsSync(resolve(d.store.dir, `${id}.wav`)))
    throw new NotFound(
      'This take’s audio is not retained on the service. The owner can restore it (repair_job_audio); it is not regenerated.',
    );
  // An agent's copy is not cached, so each read rechecks its access; HEAD answers with the size and no body.
  return new Response(method === 'HEAD' ? null : file, {
    headers: {...audioHeaders, 'Cache-Control': 'private, no-store', 'Content-Length': String(file.size)},
  });
}

/**
 * Routes agent tokens may reach; each checks verb scope itself. Resource scope (SEC-7) is checked
 * here: the show-bound agent HTTP actions are downloading cloud audio, which a show-limited
 * credential may do only for audio its shows reference, audio it uploaded, or imported music, and
 * downloading a take's audio (`GET /v1/audio/{takeId}`), only for takes of episodes in scope.
 */
export function principalRoutes(d: {
  sync: SyncApi;
  mcp: {fetch: (req: Request) => Response | Promise<Response>};
  resources: ResourceIndex;
  store: Store;
}): Route[] {
  return [
    // DEV-42 follow-up: agents read take audio here (audioUrl in list_line_takes and get_take_response), for
    // MCP and HTTP API takes alike. Other methods stay owner-only (the owner route below).
    ...['GET', 'HEAD'].map(method =>
      route('principal', method, pattern(`/v1/audio/${ID}`), ({req, owner, principal, params: [id]}) =>
        takeAudio(d, id, {owner, principal}, req.method),
      ),
    ),
    route('principal', '*', /^\/v1\/sync\/.*$/, ({req, url, owner, principal, requestId, device}) => {
      const scope = callerScope({owner, principal}),
        audio = /^\/v1\/sync\/audio\/([a-f0-9]{64})(?:\/file|\/parts\/\d+)?$/.exec(url.pathname);
      if (
        scope &&
        principal &&
        audio &&
        ['GET', 'HEAD'].includes(req.method) &&
        !d.resources.allowsAudio(scope, audio[1], principal.id)
      )
        throw outOfScope(
          'This audio is not part of the shows this agent credential may use. Read it through a cloud version of one of your episodes, or ask the owner to extend the credential.',
          scope,
        );
      return d.sync.fetch(req, owner, principal?.scopes, requestId, principal?.id, device?.name);
    }),
    route('principal', '*', '/mcp', ({req}) => d.mcp.fetch(req)),
  ];
}

export type OwnerRouteDeps = {
  store: Store;
  pairing: Pairing;
  fish: Fish;
  production: Production;
  agents: Agents;
  approval: Approval;
  agentTokens: AgentTokens;
  providerConfig: ProviderConfig;
  fishAccount: FishAccount;
  worker: Worker;
  voices: FishVoices;
  transcriptions: TranscriptionGroups;
  sync: SyncApi;
  creative: CreativeApi;
  tasks: ProviderTasks;
  trial: TrialJobs;
  kick: Kick;
  initialAgentContext: (episode: string) => unknown;
  reviewNotes: ReviewNotes;
  renders: Renders;
  noteReviews: NoteReviews;
};

export function ownerRoutes(d: OwnerRouteDeps): Route[] {
  const {production, agents, approval, tasks, voices, transcriptions, kick} = d;
  const creative: Route['handler'] = ({req, requestId}) => d.creative.fetch(req, requestId);
  const requireShow = (id: string) => {
    if (!production.shows().some(s => s.id === id)) throw new NotFound('Show not found.');
  };
  return [
    // Show research memory and sourced music.
    route('owner', '*', '/v1/pronunciation/audio', creative),
    route('owner', '*', /^\/v1\/music\/.*$/, creative),
    route('owner', '*', /^\/v1\/shows\/[^/]+\/pronunciations$/, creative),
    // Paired devices (any owner credential may manage them).
    route('owner', 'POST', '/v1/pairing/codes', () => json(d.pairing.createCode())),
    route('owner', 'GET', '/v1/pairing/devices', ({device}) => json({devices: d.pairing.devices(device?.id ?? null)})),
    route('owner', 'DELETE', pattern(`/v1/pairing/devices/${ID}`), ({params: [id]}) => {
      d.pairing.revoke(id);
      return json({revoked: true});
    }),
    route('owner', 'GET', '/v1/pairing/me', ({device}) =>
      json({device: device ? {id: device.id, name: device.name} : null}),
    ),
    // Connections, providers and agent credentials.
    route('owner', 'POST', '/connect', async () => json({url: await d.fish.begin()})),
    route('owner', 'POST', '/v1/fish/disconnect', () => {
      d.fish.disconnect();
      d.fishAccount.forget();
      return json({connected: false});
    }),
    route('owner', 'GET', '/v1/provider-capabilities', async ({url}) =>
      json(await tasks.capabilities(url.searchParams.get('provider') || 'fish')),
    ),
    // Fish's account is read (bounded by FISH_ACCOUNT_TIMEOUT_MS) when its 60 s cache is stale or
    // `?refresh=fish` asks for it; a slow or failed read returns the cached value with accountError.
    // DEV-42: `?account=cached` answers from the cached Fish account without reading it, so a key check makes no
    // Fish call at all (the Fish API key itself is never sent anywhere by this route).
    route('owner', 'GET', '/v1/providers', async ({url}) => {
      if (url.searchParams.get('account') !== 'cached')
        await d.fishAccount.read({
          refresh: url.searchParams.getAll('refresh').some(v => v.split(',').includes('fish')),
        });
      return json(d.providerConfig.status());
    }),
    route('owner', 'POST', '/v1/providers/settings', async ({req, device}) =>
      json(d.providerConfig.update(await readJson(req), limitActor(device))),
    ),
    route('owner', 'GET', '/v1/agent-connections', () => json({connections: d.agentTokens.list()})),
    route('owner', 'POST', '/v1/agent-connections', async ({req}) =>
      json(d.agentTokens.issue(await readJson(req)), 201),
    ),
    // "Apply edits automatically" for one connection: {autoApply: boolean}.
    route('owner', 'POST', pattern(`/v1/agent-connections/${ID}/settings`), async ({req, params: [id]}) => {
      if (!d.agentTokens.list().some(c => c.id === id)) throw new NotFound('Agent connection was not found.');
      const input = z
        .object({autoApply: z.boolean()})
        .strict()
        .parse(await readJson(req));
      return json({connection: d.agentTokens.setAutoApply(id, input.autoApply)});
    }),
    route('owner', 'POST', pattern(`/v1/agent-connections/${ID}/revoke`), ({params: [id]}) => {
      if (!d.agentTokens.list().some(c => c.id === id)) throw new NotFound('Agent connection was not found.');
      d.agentTokens.revoke(id);
      return json({ok: true});
    }),
    // Library, shows and episodes.
    route('owner', '*', '/v1/status', ({url}) => json(d.trial.overview({jobs: url.searchParams.get('jobs') !== '0'}))),
    route('owner', 'GET', '/v1/library', ({url}) =>
      json({
        ...(url.searchParams.get('status') === '1' ? {status: d.trial.overview({jobs: false})} : {}),
        // DEV-43: apps show archive controls only when the service says it can archive.
        archiving: true,
        // DEV-44: every edit lands on one live version per episode (GET /v1/sync/episodes/:id/live, /restore).
        liveEditing: true,
        shows: production.shows(),
        // Archive prune: the deleted episodes, so every device drops its local copy (docs/archive-prune/PLAN.md).
        deleted: production.deletedIds(),
        episodes: (list => {
          // Review queue: how many of each episode's notes wait for the owner to listen (addressed).
          const toCheck = d.noteReviews.toCheck(list.map(ep => ep.id)),
            heads = d.sync.versions.episodesWithHead();
          return list.map(ep => ({
            ...ep,
            status: heads.has(ep.id) ? 'ready_for_review' : ep.status,
            toCheck: toCheck[ep.id] ?? 0,
          }));
        })(production.list()),
      }),
    ),
    route('owner', 'POST', '/v1/shows', async ({req}) => json(production.saveShow(await readJson(req)))),
    // R3: show settings without resending the cast (adPolicy, agentsMaySelectPronunciations, musicReuseWindow).
    route('owner', 'POST', pattern(`/v1/shows/${ID}/settings`), async ({req, params: [id]}) => {
      requireShow(id);
      return json(production.saveShowSettings(id, await readJson(req)));
    }),
    // A show's optional Fish credit limit, applied in addition to the global one. Owner only: no
    // MCP tool writes it. `cap: null` removes it.
    route('owner', 'GET', pattern(`/v1/shows/${ID}/fish-limit`), ({params: [id]}) => {
      requireShow(id);
      return json(fishCreditView(d.store, d.fishAccount.snapshot(), id).show);
    }),
    route('owner', 'POST', pattern(`/v1/shows/${ID}/fish-limit`), async ({req, params: [id], device}) => {
      const input = z
        .object({cap: z.number().int().min(0).max(FISH_CREDIT_LIMIT_MAX).nullable()})
        .strict()
        .parse(await readJson(req));
      requireShow(id);
      d.store.setShowFishLimit(id, input.cap, limitActor(device));
      return json(fishCreditView(d.store, d.fishAccount.snapshot(), id).show);
    }),
    route('owner', 'POST', '/v1/episodes', async ({req}) => json(production.submitDraft(await readJson(req)), 201)),
    // Round 4: update a draft in place (prepare_episode with episodeId); refused once generation started.
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/draft`), async ({req, params: [id]}) =>
      json(production.updateDraft({...(await readJson(req)), episodeId: id})),
    ),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/feedback/resolve`), async ({req, params: [id]}) =>
      json(production.reconcileDelivery(id, await readJson(req))),
    ),
    // Review notes as every device should show them, and the hand-off of where the person was listening.
    // The review queue rides along (`reviews`, `reviewSeq`): older apps ignore both keys.
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/notes`), ({url, params: [id]}) => {
      const feedback = production.episodeNotes(id, {
          commentedOnly: /^(1|true)$/.test(url.searchParams.get('commentedOnly') ?? ''),
        }),
        reviews = d.noteReviews.forDevices(id),
        states = new Map(reviews.reviews.map(r => [r.entityId, r])),
        // Older clients cannot validate a service revision against their local history.
        lineAnchors = url.searchParams.get('lineAnchors') === '1';
      return json({
        ...feedback,
        ...reviews,
        notes: feedback.notes.map(n => {
          const review = states.get(n.entityId),
            line = review?.targetLines?.[0];
          return {
            ...n,
            state: review?.state ?? 'open',
            ...(line
              ? {
                  lineId: String(line),
                  lines: review?.targetLines,
                  ...heardFields(n.anchor),
                  anchor: lineAnchors ? n.anchor : null,
                }
              : {}),
          };
        }),
      });
    }),
    // Review queue: the owner's notes with their review state, and the owner's verdict (Fixed, Needs review again,
    // or Undo back to the queue). Idempotent by requestKey.
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/note-reviews`), ({params: [id]}) => json(d.noteReviews.list(id))),
    ...['GET', 'HEAD'].map(method =>
      route('owner', method, pattern(`/v1/episodes/${ID}/note-reviews/${ID}/audio`), ({req, params: [id, entity]}) =>
        reviewAudio(req, d.noteReviews, d.renders, id, entity),
      ),
    ),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/note-reviews/verdict`), async ({req, params: [id], device}) => {
      const body = (await readJson(req)) as Record<string, unknown>;
      return json(
        d.noteReviews.verdict({...body, episodeId: id}, device ? {kind: 'owner', device: device.id} : {kind: 'owner'}),
      );
    }),
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/listening`), ({params: [id]}) => json(production.listening(id))),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/listening`), async ({req, params: [id]}) =>
      json(production.setListening(id, await readJson(req))),
    ),
    route('owner', 'GET', pattern(`/v1/episodes/${ID}`), async ({params: [id]}) => {
      // The app lays the generated episode out from this reply: measure line and music loudness first, but
      // never hold the read for long (R4): what is still measuring shows up on the next read.
      const measured = await production.measureLoudness(id, {waitMs: READ_MEASURE_WAIT_MS}).catch(() => undefined),
        episode = measured?.episode ?? production.episode(id);
      return json({...episode, feedback: d.noteReviews.withStates(id, episode.feedback)});
    }),
    // W11: soft-delete an episode (tombstone; receipts and activity are kept), and the audit list.
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/delete`), async ({req, params: [id]}) => {
      const input = z
        .object({expectedRevision: z.number().int().positive().optional()})
        .strict()
        .parse(await readJson(req));
      return json(production.deleteEpisode(id, {expectedRevision: input.expectedRevision, actor: {owner: true}}));
    }),
    route('owner', 'GET', '/v1/episodes/deleted', () => json({items: production.deletedEpisodes()})),
    // DEV-43: archive and unarchive (organizational, reversible; nothing is deleted). Idempotent target states.
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/archive`), async ({req, params: [id]}) => {
      z.object({})
        .strict()
        .parse(await readJson(req));
      return json(production.archives.archive(id, {owner: true}));
    }),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/unarchive`), async ({req, params: [id]}) => {
      z.object({})
        .strict()
        .parse(await readJson(req));
      return json(production.archives.unarchive(id, {owner: true}));
    }),
    // Soft-delete a show and all its episodes (owner only; refused while any of them is generating).
    route('owner', 'POST', pattern(`/v1/shows/${ID}/delete`), async ({req, params: [id]}) => {
      z.object({})
        .strict()
        .parse(await readJson(req));
      // A second delete replays the first one's result.
      if (!production.showDeleted(id)) requireShow(id);
      return json(production.deleteShow(id));
    }),
    // W11: review notes written by agent connections, and the owner's dismissal of one.
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/agent-notes`), ({url, params: [id]}) =>
      json({items: d.reviewNotes.list(id, url.searchParams.get('dismissed') === '1')}),
    ),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/agent-notes/${ID}/dismiss`), ({params: [id, note]}) =>
      json(d.reviewNotes.dismiss(id, note)),
    ),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/generate`), async ({req, params: [id]}) => {
      const input = z
        .object({
          revision: z.number().int().positive(),
          reuseTakes: z.boolean().optional(),
          lines: lineRange.optional(),
          maxCredits: z.number().int().min(0).optional(),
        })
        .strict()
        .parse(await readJson(req));
      const episode = await production.generate(id, input.revision, {
        reuseTakes: input.reuseTakes,
        lines: input.lines,
        maxCredits: input.maxCredits,
      });
      kick();
      return json(episode, 202);
    }),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/resume`), ({params: [id]}) => {
      const episode = production.resume(id);
      kick();
      return json(episode, 202);
    }),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/feedback`), async ({req, params: [id]}) => {
      const input = await readJson(req);
      try {
        return json(production.feedback(id, input));
      } catch (error) {
        // The native client recognizes this exact rejection shape and keeps the delivery for review.
        if (error instanceof DeliveryRejection || error instanceof z.ZodError)
          return json(
            {error: String(error), code: 'review_rejected', deliveryId: input?.deliveryId || '', accepted: false},
            error instanceof DeliveryRejection ? error.status : 400,
          );
        throw error;
      }
    }),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/retake/resolve`), async ({req, params: [id]}) =>
      json(production.takes.resolve(id, await readJson(req))),
    ),
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/takes`), ({url, params: [id]}) =>
      json(production.takes.list(id, url.searchParams.get('lineId') || '', Number(url.searchParams.get('limit') ?? 3))),
    ),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/retake`), async ({req, params: [id]}) => {
      const result = await production.takes.request(id, await readJson(req));
      kick();
      return json(result, 202);
    }),
    // DEV-44: with a live episode, the app's adoption lands on live like any other (its timeline is shared, and
    // live decides each line's take); the per-line guard still applies when the app sends its counter.
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/adopt`), async ({req, params: [id]}) => {
      const body = await readJson(req),
        v = z
          .object({
            lineId: z.string().min(1).max(40),
            takeId: z.string().uuid(),
            expectedAudioRevision: z.number().int().nonnegative().optional(),
          })
          .strict()
          .parse(body);
      if (!d.sync.versions.head(id)) return json(production.takes.adopt(id, v));
      if (v.expectedAudioRevision !== undefined)
        production.takes.assertLineUnchanged(id, v.lineId, v.expectedAudioRevision);
      await d.sync.adoptOnLive(id, [{lineId: v.lineId, takeId: v.takeId}], undefined, {kind: 'owner'});
      return json(production.takes.list(id, v.lineId, 0));
    }),
    // Provider tasks, Fish voices and transcriptions.
    route('owner', 'GET', '/v1/provider-tasks', ({url}) => json(tasks.listOwner(before(url)))),
    route('owner', 'POST', '/v1/provider-tasks', async ({req}) => json(tasks.queue(await readJson(req)), 202)),
    route('owner', 'GET', '/v1/fish/voice-capabilities', async () => json(await voices.capabilities())),
    route('owner', 'POST', '/v1/fish/voice-references', async ({req}) => {
      const result = await voices.prepareReference(await readJson(req));
      kick('voices');
      return json(result, 202);
    }),
    route('owner', 'GET', '/v1/fish/voice-operations', () => json(voices.list())),
    route('owner', 'POST', '/v1/fish/voice-operations', async ({req}) =>
      json(await voices.propose(await readJson(req)), 201),
    ),
    route('owner', 'GET', pattern(`/v1/fish/voice-operations/${ID}`), ({params: [id]}) => json(voices.view(id))),
    route('owner', 'POST', pattern(`/v1/fish/voice-operations/${ID}/approve`), async ({req, params: [id]}) => {
      const result = voices.approve(id, await readJson(req));
      kick('voices');
      return json(result, 202);
    }),
    route('owner', 'POST', pattern(`/v1/fish/voice-operations/${ID}/cancel`), ({params: [id]}) =>
      json(voices.cancel(id)),
    ),
    route('owner', 'POST', '/v1/transcriptions', async ({req}) => {
      const result = transcriptions.queue(await readJson(req));
      kick('provider');
      return json(result, 202);
    }),
    route('owner', 'POST', pattern(`/v1/transcriptions/${ID}/retry`), async ({req, params: [id]}) => {
      const v = z
          .object({task: z.string().uuid(), attempt: z.string().uuid()})
          .strict()
          .parse(await readJson(req)),
        result = transcriptions.retry(id, v.task, v.attempt);
      kick('provider');
      return json(result, 202);
    }),
    route('owner', 'GET', pattern(`/v1/transcriptions/${ID}`), async ({url, params: [id]}) =>
      json(
        await transcriptions.read(
          id,
          Number(url.searchParams.get('page') ?? 0),
          url.searchParams.get('all') === 'true',
        ),
      ),
    ),
    route('owner', 'POST', pattern(`/v1/provider-tasks/${ID}/retain-pronunciation`), ({params: [id]}) =>
      json(tasks.retainPronunciation(id)),
    ),
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/provider-tasks`), ({url, params: [id]}) =>
      json(tasks.list(id, before(url))),
    ),
    route('owner', 'GET', pattern(`/v1/provider-tasks/${ID}`), ({params: [id]}) => json(tasks.view(id))),
    route('owner', 'POST', pattern(`/v1/provider-tasks/${ID}/settle`), async ({req, params: [id]}) =>
      json(tasks.settle(id, await readJson(req))),
    ),
    route('owner', 'POST', pattern(`/v1/provider-tasks/${ID}/again`), async ({req, params: [id]}) => {
      tasks.view(id);
      return json(tasks.again(id, await readJson(req)), 202);
    }),
    route('owner', 'POST', pattern(`/v1/provider-tasks/${ID}/recover`), async ({params: [id]}) =>
      json(await tasks.recover(id)),
    ),
    route('owner', 'POST', pattern(`/v1/provider-tasks/${ID}/cancel`), ({params: [id]}) => json(tasks.cancel(id))),
    route(
      'owner',
      'GET',
      pattern(`/v1/provider-audio/${ID}`),
      async ({params: [id]}) => new Response(await tasks.audio(id), {headers: audioHeaders}),
    ),
    // Agent proposals, contexts and automatic approval.
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/approval`), ({params: [id]}) => json(approval.policy(id))),
    route('owner', 'POST', pattern(`/v1/episodes/${ID}/approval`), async ({req, params: [id]}) =>
      json(approval.update(id, await readJson(req))),
    ),
    route('owner', 'POST', pattern(`/v1/agent/proposals/${ID}/auto-grant`), async ({req, params: [id]}) =>
      json(approval.grant(id, await readJson(req))),
    ),
    route('owner', 'GET', pattern(`/v1/agent/proposals/${ID}/assessment`), ({params: [id]}) =>
      json(approval.assess(id)),
    ),
    route('owner', 'POST', '/v1/agent/contexts', async ({req}) => json(agents.saveContext(await readJson(req)), 201)),
    route('owner', 'GET', pattern(`/v1/agent/contexts/${ID}`), ({params: [id]}) => json(agents.context(id))),
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/contexts`), ({url, params: [id]}) => {
      const page = before(url);
      if (page === undefined) d.initialAgentContext(id);
      return json(agents.contexts(id, page));
    }),
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/proposals`), ({url, params: [id]}) =>
      json(agents.proposals(id, before(url))),
    ),
    route('owner', 'GET', pattern(`/v1/episodes/${ID}/activity`), ({url, params: [id]}) =>
      json(agents.activity(id, Number(url.searchParams.get('after') ?? 0))),
    ),
    route('owner', 'POST', '/v1/agent/proposals', async ({req}) => json(agents.propose(await readJson(req)), 201)),
    route('owner', 'GET', pattern(`/v1/agent/proposals/${ID}`), ({params: [id]}) => json(agents.proposal(id))),
    route('owner', 'POST', pattern(`/v1/agent/proposals/${ID}/decision`), async ({req, params: [id]}) =>
      json(agents.decide({...(await readJson(req)), proposal: id})),
    ),
    // The original Fish trial.
    route('owner', '*', '/v1/tools', async () => json(await d.fish.tools())),
    route('owner', 'POST', '/v1/jobs', async ({req}) => {
      const body = await readJson(req);
      return json(await d.trial.queue(body?.args, body?.requestKey), 202);
    }),
    route('owner', '*', '/v1/latest', () => json(d.trial.latest())),
    route('owner', '*', /^\/v1\/audio\/(.*)$/, ({owner, principal, params: [id]}) =>
      takeAudio(d, id, {owner, principal}),
    ),
    route('owner', 'POST', pattern(`/v1/jobs/${ID}/refetch`), ({params: [id]}) => {
      const job = d.worker.repairDownload(id);
      kick();
      return json(job, 202);
    }),
    route('owner', '*', /^\/v1\/jobs\/(.*)$/, ({params: [id]}) => {
      const job = d.store.job(id);
      if (!job) throw new NotFound('Not found');
      return json(job);
    }),
  ];
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]!);

/** A small, self-contained page for the end of the Fish sign-in in the browser. */
function callbackPage(status: number, title: string, body: string, requestId: string) {
  const ok = status < 400;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:17px/1.45 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;background:#f4f6f6;color:#14191b}main{max-width:28rem;padding:32px 24px;text-align:center}.mark{width:56px;height:56px;border-radius:50%;margin:0 auto 20px;display:grid;place-items:center;font-size:28px;color:#fff;background:${ok ? '#2f8f6f' : '#b5562f'}}h1{font-size:24px;margin:0 0 10px}p{margin:0;color:#4b5559}small{display:block;margin-top:28px;color:#8a9397;font-size:12px}@media (prefers-color-scheme:dark){body{background:#14191b;color:#eef2f2}p{color:#b6c0c3}}</style></head><body><main><div class="mark" aria-hidden="true">${ok ? '✓' : '!'}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>${ok ? '' : `<small>Reference ${escapeHtml(requestId)}</small>`}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Request-Id': requestId},
  });
}
