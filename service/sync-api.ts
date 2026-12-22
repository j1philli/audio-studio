/** Owner sync endpoints and scoped agent binary transfer. No provider submissions. */
import {join} from 'node:path';
import {z} from 'zod';
import {CloudVersions} from './sync';
import {musicBed, replaceMusic} from './music-swap';
import {GAIN_LIMIT} from '../studio/mix-controls';
import {measureSlots} from './loudness';
import {AgentEdits, restoreInput, type Author, type LiveKind} from './sync-edits';
import {overlaps, type Overwrite} from '../studio/sync-merge';
import {snapshotRecordings, type CloudSnapshot} from '../studio/sync-format';
import {replaceTake} from '../studio/model';
import type {Adopter} from './takes';
import {AudioStore, CHUNK} from './sync-audio';
import {runMedia} from './media';
import type {Store} from './store';
import {type Production, showInput} from './production';
import type {Agents} from './agents';
import {openDocument, currentProject, type Project} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {episodeProject} from '../studio/episode-project';
import {DEFAULT_BELOW_SPEECH_LU, levelGain, speechAverage} from '../studio/music-levels';
import {contextProject} from '../studio/proposals';
import {
  anchorFor,
  applyMarkerOperation,
  isMarkerOperation,
  resolveMarkers,
  type MarkerAnchor,
  type MarkerOperation,
} from '../studio/markers';
import {MarkerAnchors} from './marker-anchors';
import {emptyReview, isEmptyNote} from '../studio/review';
import {noteLine, noteSummary} from './note-summary';
import {heardDocument} from '../studio/sync-history';
import {referencePlan} from '../studio/audition';
import {commit} from '../studio/model';
import {proposalPlan, projectIdentity, resolveLaneOperations} from '../studio/proposals';
import type {AgentPrincipal} from './agent-tokens';
import {assets} from './env';
import {Conflict, DomainError, Forbidden, Invalid, NotFound} from './errors';
import {incompleteEpisode} from './credit-plan';
import {adPolicy, versionAdSpacing} from './ad-segments';
import {log, newRequestId} from './log';
import {errorResponse, readJson} from './http/respond';
import {
  cursorArg,
  decodeCursor,
  defineTool,
  syncEditOperations,
  encodeCursor,
  nextCursor,
  out,
  outPage,
  pagePosition,
  sha256,
  uuid as uuidArg,
  withNextCursor,
  z as zv4,
  type ToolDefinition,
} from './mcp/registry';
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  uuid = z.string().uuid();
const json = (value: unknown, status = 200) => Response.json(value, {status});
/** What an agent is told about its proposal. */
function proposalMessage(state: string | null, automatic: boolean | null, overlapped: boolean) {
  if (state === 'waiting' && automatic === null && !overlapped)
    return 'Waiting: the owner applies it from Versions (or apply_sync_edits).';
  if (state === 'applied')
    return 'Applied: this is now the episode’s current version on the owner’s devices. The owner can revert it. Build your next edit on the head.';
  if (state === 'waiting')
    return overlapped
      ? 'Waiting: it overlaps edits made after your base, so the owner reviews it. Build further edits on the head (list_sync_versions).'
      : automatic
        ? 'Waiting for the owner to apply it.'
        : 'Waiting for the owner to apply it (this connection does not apply edits automatically).';
  return state ? `This edit is ${state}.` : 'Saved.';
}
export class SyncApi {
  readonly audio: AudioStore;
  readonly versions: CloudVersions;
  readonly edits: AgentEdits;
  /** Round 6: the line each marker is held to (marker-anchors.ts). */
  readonly anchors: MarkerAnchors;
  private device: string;
  constructor(
    readonly store: Store,
    private readonly production: Production,
    private readonly agents: Agents,
    private readonly origin = 'http://127.0.0.1:4318',
  ) {
    this.audio = new AudioStore(store.db, join(store.dir, 'sync'), async path =>
      JSON.parse(await runMedia(['python3', assets.audioMetadata, path], 60000)),
    );
    this.versions = new CloudVersions(
      store.db,
      id => production.assertEpisode(id),
      (hash, bytes, duration) => this.audio.assertReady(hash, bytes, duration),
    );
    this.device = store.get<string>('sync.server-device') ?? crypto.randomUUID();
    store.set('sync.server-device', this.device);
    this.anchors = new MarkerAnchors(store.db, this.versions);
    this.edits = new AgentEdits(
      this.versions,
      store.db,
      this.device,
      device => (typeof device === 'string' ? (store.get<string>('sync.device-name:' + device) ?? null) : null),
      Date.now,
      (episode, base, project) => this.anchors.settle(episode, base, project).project,
      move => this.onLive(move),
    );
    this.stampHeads();
  }
  /**
   * DEV-44: at startup, live versions without a history stamp (moved by a build from before v15, e.g. during a
   * rollback to schema 14) are stamped `legacy`. Nothing is projected: production takes stay as they are.
   */
  private stampHeads() {
    const unstamped = this.store.db
      .query(
        'SELECT h.episode,h.version FROM cloud_heads h LEFT JOIN cloud_branch_state s ON s.version=h.version WHERE s.live_at IS NULL',
      )
      .all() as {episode: string; version: string}[];
    for (const {episode, version} of unstamped)
      try {
        this.edits.recordPublication(version, true);
        this.store.db
          .query(
            "UPDATE cloud_branch_state SET live_at=?,live_previous=?,live_kind='legacy',overwrote='[]' WHERE version=? AND live_at IS NULL",
          )
          .run(Date.now(), this.versions.get(version).base, version);
      } catch (error) {
        log.warn('A live version could not be stamped at startup.', {episode, err: error});
      }
  }
  /**
   * DEV-44: every live move is stamped in history (cloud_branch_state.live_*) and the live timeline decides each
   * line's take (Takes.followLive), right after the move, in the same turn.
   */
  private onLive(move: {
    episode: string;
    version: string;
    previous: string | null;
    kind: LiveKind;
    overwrote: Overwrite[];
    by?: Adopter;
  }) {
    // Callers run this inside the transaction that moved live: a projection failure undoes the move.
    this.edits.recordPublication(move.version, true);
    this.store.db
      .query(
        'UPDATE cloud_branch_state SET live_at=?,live_previous=?,live_kind=?,overwrote=? WHERE version=? AND live_at IS NULL',
      )
      .run(Date.now(), move.previous, move.kind, JSON.stringify(move.overwrote), move.version);
    const project = (version: string) => currentProject(openDocument(this.versions.get(version).snapshot.document));
    // Only lines whose clip this move changed follow it: a take adopted in production alone (an episode
    // without live then) is not undone by an unrelated edit.
    this.production.takes.followLive(
      move.episode,
      project(move.version),
      move.by,
      move.previous ? project(move.previous) : null,
    );
  }
  context(version: string) {
    const known = this.store.get<string>('sync.context:' + version);
    if (known) return known;
    const v = this.versions.get(version),
      doc = v.snapshot.document,
      p = currentProject(openDocument(doc));
    const id = this.agents.saveContext({
      episode: v.episode,
      client: 'cloud-sync',
      requestKey: 'version:' + version,
      project: contextProject(p),
    }).id;
    this.store.set('sync.context:' + version, id);
    return id;
  }
  /** Materializes the first agent context of an episode: the published cloud head, else its generated audio. */
  initialAgentContext(id: string) {
    this.shareContext(id, undefined, false);
    return this.agents.contexts(id);
  }
  /**
   * Explicit, idempotent context materialization (SEC-6): a given cloud version, else the published
   * head, else the completed generated audio. With `required`, an episode with neither is refused.
   */
  shareContext(episode: string, version?: string, required = true) {
    const ep = this.production.episode(episode);
    if (version !== undefined) {
      if (this.versions.episodeOf(version) !== episode)
        throw new Invalid('This version belongs to another episode. Read list_sync_versions for this episode.', {
          code: 'wrong_episode',
        });
      return {contextId: this.context(version), episodeId: episode, source: 'cloud-version' as const, version};
    }
    const head = this.versions.head(episode);
    if (head)
      return {contextId: this.context(head), episodeId: episode, source: 'published-head' as const, version: head};
    if (ep.status === 'ready_for_review')
      return {
        contextId: this.agents.saveContext({
          episode,
          client: 'cloud-generation',
          requestKey: 'initial-audio-' + ep.audioRevision,
          project: contextProject(episodeProject(ep)),
        }).id,
        episodeId: episode,
        source: 'generated-audio' as const,
        version: null,
      };
    if (required)
      throw (
        incompleteEpisode(ep) ??
        new Conflict(
          'This episode has no published cloud version and no completed generated audio yet. Generate it (generate_episode, then poll get_episode until ready_for_review) or wait for the owner to publish, then call again.',
          {code: 'not_ready'},
        )
      );
    return null;
  }
  /** `deviceName`: the paired device that sent it, remembered as the author name of its sync device. */
  publish(value: unknown, owner: boolean, deviceName?: string) {
    const device = (value as {device?: unknown})?.device;
    if (deviceName && typeof device === 'string') this.store.set('sync.device-name:' + device, deviceName);
    // DEV-44: the publication, live's move, its stamp, the take projection and the markers that follow commit
    // together; a failure leaves live where it was.
    const result = this.store.db
      .transaction(() => {
        const before = this.versions.head(
            typeof (value as {episode?: unknown})?.episode === 'string' ? (value as {episode: string}).episode : '',
          ),
          published = this.versions.publish(value, owner),
          episode = this.versions.episodeOf(published.version);
        this.edits.recordPublication(published.version, published.published);
        if (!owner) this.edits.markRetained(published.version);
        if (published.published && published.head === published.version && before !== published.version) {
          this.onLive({episode, version: published.version, previous: before, kind: 'edit', overwrote: []});
          this.followMarkers(published.version);
        }
        // A publication on an older base lands on live (studio/sync-merge.ts mergeOntoLive) instead of waiting
        // beside it. `/retain` (owner=false: transcription pins a recording) never does. A merge that would break
        // the layout, or a copy that shares no version with live, stays for comparison as before.
        else if (owner && !published.published && this.versions.head(episode))
          this.edits.applyOne(episode, published.version, 'land');
        // The reply as of now: `head` is where live ended up (after markers followed, or the merge).
        return this.versions.result(published.version);
      })
      .immediate();
    return this.withContext(result);
  }
  /**
   * Round 6: a device publication's markers, made current. App builds before round 6 take a markers-only change
   * (an ad break moved through propose_sync_edits) into their history but not into the episode they edit, so
   * their next publication carries the markers from before it: a device version whose markers are exactly an
   * earlier version's, under a head that changed them since, takes the head's markers. Then every marker the
   * device did not place itself follows its line (an app's take adoption moves the lines, never the markers).
   * When that changes anything, the service publishes the version again on top of it; devices follow it like
   * any server version. Markers a device placed itself (a new layout) match no earlier version and stay.
   */
  private followMarkers(version: string) {
    const v = this.versions.get(version);
    if (!v.base || v.device === this.device) return;
    const project = (id: string) => currentProject(openDocument(this.versions.get(id).snapshot.document)),
      doc = openDocument(v.snapshot.document),
      mine = currentProject(doc),
      head = project(v.base),
      print = (p: Project) => JSON.stringify(p.markers ?? []);
    let next = mine;
    if (print(mine) !== print(head)) {
      let older: string | null = this.versions.get(v.base).base;
      for (let depth = 0; older && depth < 50; depth++) {
        if (print(project(older)) === print(mine)) break;
        older = this.versions.get(older).base;
      }
      if (older) {
        const {markers: _, ...rest} = mine;
        next = {...rest, ...(head.markers ? {markers: head.markers} : {})};
      }
    }
    // The head has already moved to this version: anchors are as of the version it built on.
    next = this.anchors.settle(v.episode, head, next, v.base).project;
    if (next === mine || print(next) === print(mine)) return;
    const label = 'Ad breaks and chapters follow their lines',
      kept = commit(doc, next, label, true);
    const result = this.versions.publish(
      {
        episode: v.episode,
        device: this.device,
        requestKey: `server-sync:markers:${version}`,
        base: version,
        label,
        snapshot: {...v.snapshot, document: packDocument(kept)},
      },
      true,
      true,
    );
    this.edits.recordPublication(result.version, result.published);
    if (result.published)
      this.onLive({episode: v.episode, version: result.version, previous: version, kind: 'markers', overwrote: []});
  }
  /**
   * Round 6: anchors for an episode's markers from its generation's layout, where the line before each marker
   * is known, and its head repaired with them (prepare_sync_episode). A head marker still at a time some
   * generation laid out was never placed by hand: it takes the line the newest generation puts before it, so
   * markers left behind by timing edits and retakes come back to their lines. A marker placed on the head keeps
   * its anchor (else the line before it now). Markers whose line the head removed keep their time: `unresolved`.
   */
  backfillMarkers(episode: string, generation: string) {
    const head = this.versions.head(episode);
    if (!head) return {markersRepaired: [] as string[], markersUnresolved: [] as string[]};
    const project = (id: string) => currentProject(openDocument(this.versions.get(id).snapshot.document)),
      h = project(head),
      g = project(generation),
      laidOut = new Map<string, number[]>();
    for (const {version} of this.versions.generations(episode))
      for (const m of project(version).markers ?? []) laidOut.set(m.id, [...(laidOut.get(m.id) ?? []), m.at]);
    const rows = this.anchors.rows(episode),
      anchors = new Map<string, MarkerAnchor>();
    for (const m of h.markers ?? []) {
      const laid = g.markers?.find(x => x.id === m.id),
        untouched = laidOut.get(m.id)?.some(at => Math.abs(at - m.at) <= 1e-3),
        row = rows.get(m.id),
        anchor =
          laid && untouched
            ? anchorFor(g, laid)
            : row
              ? {clip: row.clip, edge: row.edge, offset: row.offset}
              : anchorFor(h, m);
      if (anchor) anchors.set(m.id, anchor);
    }
    const {project: repaired, unresolved} = resolveMarkers(h, anchors),
      moved = (repaired.markers ?? []).filter(m => m.at !== h.markers?.find(x => x.id === m.id)?.at).map(m => m.id);
    return this.store.db
      .transaction(() => this.repairMarkers(episode, generation, head, h, repaired, anchors, moved, unresolved))
      .immediate();
  }
  private repairMarkers(
    episode: string,
    generation: string,
    head: string,
    h: Project,
    repaired: Project,
    anchors: Map<string, MarkerAnchor>,
    moved: string[],
    unresolved: string[],
  ) {
    let version = head;
    if (repaired !== h) {
      const v = this.versions.get(head),
        doc = openDocument(v.snapshot.document),
        label = 'Ad breaks and chapters follow their lines',
        next = commit(doc, repaired, label, true),
        result = this.versions.publish(
          {
            episode,
            device: this.device,
            requestKey: `server-sync:anchors:${head}:${generation}`,
            base: head,
            label,
            snapshot: {...v.snapshot, document: packDocument(next)},
          },
          true,
          true,
        );
      this.edits.recordPublication(result.version, result.published);
      if (result.published) {
        this.onLive({episode, version: result.version, previous: head, kind: 'markers', overwrote: []});
        version = result.version;
      }
    }
    this.anchors.write(episode, version, repaired, anchors);
    return {markersRepaired: moved, markersUnresolved: unresolved};
  }
  /**
   * DEV-44: the owner's branch choice is a restore: the chosen version becomes live on top of live (a fast-forward
   * when it already builds on live), never a jump back to an older id.
   */
  choose(value: unknown) {
    const v = z
      .object({
        episode: uuid,
        device: uuid,
        requestKey: z.string().min(1).max(160),
        wanted: hash,
        expectedHead: hash.nullable(),
      })
      .strict()
      .parse(value);
    // An episode with no live version yet: the choice seeds it, as before DEV-44.
    if (this.versions.head(v.episode) === null && !this.choiceRow(v)) {
      const chosen = this.store.db
        .transaction(() => {
          const result = this.versions.choose(value);
          if (result.head === v.wanted) {
            this.edits.recordChoice(v.wanted, null);
            this.onLive({episode: v.episode, version: v.wanted, previous: null, kind: 'restore', overwrote: []});
          }
          return result;
        })
        .immediate();
      return this.withContext(chosen);
    }
    const payload = JSON.stringify(v);
    const reply = this.store.db
      .transaction(() => {
        // A retry returns the first reply; /resolve {kind: 'choose'} finds the receipt (cloud_choices).
        const prior = this.choiceRow(v);
        if (prior) {
          if (prior.payload !== payload)
            throw new Error('This branch choice identity already names a different decision.');
          return {...this.versions.result(prior.version), version: prior.version};
        }
        if (
          this.store.db
            .query("SELECT 1 FROM cloud_retired WHERE episode=? AND device=? AND key=? AND kind='choose'")
            .get(v.episode, v.device, v.requestKey)
        )
          throw new Error('This request was retired before publication. Prepare a new snapshot.');
        // DEV-44: the owner's branch choice is a restore: the chosen version becomes live on top of live, never a
        // jump back to an older id.
        const restored = this.edits.restore(
            v.episode,
            {
              device: v.device,
              requestKey: v.requestKey,
              version: v.wanted,
              mode: 'replace',
              expectedLiveVersion: v.expectedHead,
            },
            {kind: 'owner', id: v.device, name: this.store.get<string>('sync.device-name:' + v.device) ?? null},
          ),
          live = restored.liveVersion ?? v.wanted;
        this.store.db
          .query('INSERT INTO cloud_choices VALUES(?,?,?,?,?)')
          .run(v.episode, v.device, v.requestKey, payload, live);
        return {...this.versions.result(live), ...restored, version: live};
      })
      .immediate();
    return this.withContext(reply);
  }
  private choiceRow(v: {episode: string; device: string; requestKey: string}) {
    return this.store.db
      .query('SELECT payload,version FROM cloud_choices WHERE episode=? AND device=? AND key=?')
      .get(v.episode, v.device, v.requestKey) as {payload: string; version: string} | null;
  }
  /**
   * DEV-44: restore_episode_version (owner, or an agent within its scope): always a new live version on top of
   * live (AgentEdits.restore), recorded under the restorer, live's notes kept. The input is parsed once, so a
   * retry with the same request compares equal.
   */
  restore(episode: string, input: Record<string, unknown>, by: Author) {
    return this.edits.restore(episode, restoreInput.parse(input), by);
  }
  private withContext<T extends {version: string}>(result: T) {
    try {
      return {...result, context: this.context(result.version)};
    } catch {
      return {...result, context: null, contextError: 'Archive saved. Agent context can be refreshed separately.'};
    }
  }
  /**
   * The version to build the next edit on: the episode's current version (its head) with the newest generated
   * recordings carried onto it, so an agent's edit lands on what is live, its own earlier edits included,
   * instead of meeting them as a competing change (studio/sync-rebase.ts). The generation itself stays
   * recorded on the previous one (`generation`), and a head that already holds it, or a generation that changed
   * more than retakes do, gives the generation as before.
   */
  async prepare(episode: string, owner: boolean, onHead?: (generation: string) => void) {
    const prepared = await this.prepareGeneration(episode, owner);
    if (!prepared.ready || !('version' in prepared)) return prepared;
    // DEV-43: an agent's marker backfill and rebase move the head: an archive made while it awaited wins.
    if (!owner) this.production.assertAgentMayChange(episode);
    const generation = prepared.version;
    onHead?.(generation);
    // DEV-44: adoption lands on live itself, so there is no rebased branch to build: the version to build on is
    // live. `seed` stays the generation of the current takes, which installed apps opened from generated audio
    // recognize as their first base (studio/sync-client.ts refreshSync).
    const head = this.versions.head(episode) ?? generation;
    return {
      ...this.versions.result(head),
      seed: generation,
      ready: true,
      context: this.context(head),
      generation,
      liveVersion: head,
    };
  }
  /**
   * DEV-44: the episode's live version, seeding it from the first generation when the episode is ready and has
   * none yet (anyone may: an edit or adoption right after generate_episode needs no prepare first). Null while
   * the episode is not ready (failed or partial lines).
   */
  async ensureLive(episode: string, owner: boolean) {
    const head = this.versions.head(episode);
    if (head) return head;
    if (this.production.episode(episode).status !== 'ready_for_review') return null;
    await this.prepareGeneration(episode, owner);
    return this.versions.head(episode);
  }
  private async prepareGeneration(episode: string, owner: boolean) {
    // The generated layout's music levels come from measured loudness: measure anything still missing first.
    await this.production.measureLoudness(uuid.parse(episode)).catch(() => undefined);
    const ep = this.production.episode(uuid.parse(episode)),
      requestKey = `server-sync:generation:${ep.audioRevision}:${owner ? 'owner' : 'proposal'}`;
    if (ep.status !== 'ready_for_review') return {head: this.versions.head(episode), seed: null, ready: false};
    const previous = this.versions.request(episode, this.device, requestKey);
    if (previous) return {...previous, seed: previous.version, ready: true, context: this.context(previous.version)};
    const known = this.store.get<string>(`sync.generation:${episode}:${ep.audioRevision}`);
    let snapshot;
    if (known) snapshot = this.versions.get(known).snapshot;
    else {
      const project = episodeProject(ep),
        media = [];
      for (const asset of project.assets) {
        const music = ep.music.find(m => m.id === asset.id && m.src === asset.src);
        if (music) {
          // Cued music is already verified sync audio, retained by its import.
          this.audio.assertReady(music.audio.hash, music.audio.bytes, music.audio.duration);
          media.push({
            src: asset.src,
            hash: music.audio.hash,
            bytes: music.audio.bytes,
            duration: music.audio.duration,
          });
          continue;
        }
        const match = /^app:\/data\/([a-f0-9-]{36})\.wav$/i.exec(asset.src);
        if (!match || this.store.job(match[1])?.status !== 'succeeded')
          throw new Conflict('A completed episode recording is unavailable.', {code: 'recording_unavailable'});
        const file = await this.audio.registerFile(join(this.store.dir, match[1] + '.wav'), asset.duration);
        media.push({src: asset.src, hash: file.hash, bytes: file.bytes, duration: file.duration});
      }
      snapshot = {format: 1, document: packDocument(openDocument(project)), review: emptyReview(), media};
    }
    // DEV-43: an archive made while an agent's preparation awaited wins over its publish.
    if (!owner) this.production.assertAgentMayChange(episode);
    // DEV-44: a retake adopted (or a line regenerated) while the recordings registered: this layout is stale.
    const now = this.production.episode(uuid.parse(episode));
    if (now.audioRevision !== ep.audioRevision || now.status !== 'ready_for_review')
      throw new Conflict('The episode’s takes changed while it was being prepared. Try again.', {
        code: 'episode_changed',
      });
    // A generation builds on the newest earlier recorded one (revisions skip: 1, 14, 21, 27), so a retake
    // branch shares a base with a head on an earlier generation and can merge.
    const parent =
      this.versions
        .generations(episode)
        .filter(g => g.revision < ep.audioRevision)
        .at(-1)?.version ?? null;
    const result = this.store.db
      .transaction(() => {
        const seeds = this.versions.head(episode) === null,
          published = this.versions.publish(
            {
              episode,
              device: this.device,
              requestKey,
              base: parent,
              snapshot,
              label: `Generated performances ${ep.audioRevision + 1}`,
            },
            seeds,
            true,
          );
        this.store.set(`sync.generation:${episode}:${ep.audioRevision}`, published.version);
        this.edits.recordPublication(published.version, published.published);
        if (seeds && published.published && published.head === published.version)
          this.onLive({episode, version: published.version, previous: null, kind: 'generation', overwrote: []});
        return published;
      })
      .immediate();
    // A freshly seeded live episode holds its markers to their lines from the first edit on.
    if (result.head === result.version) this.backfillMarkers(episode, result.version);
    return {...result, seed: result.version, ready: true, context: this.context(result.version)};
  }
  /** Round 6: a version's markers and its ad-break spacing, measured on that version (the head that ships). */
  private adSpacingOn(episode: string, project: Project) {
    let policy;
    try {
      policy = this.production.adPolicyFor(episode);
    } catch {
      policy = adPolicy();
    }
    return versionAdSpacing(project, policy);
  }
  /** prepare_sync_episode (MCP): `prepare` with the markers and ad spacing of the version to build on. */
  async prepareForAgent(episode: string, owner: boolean) {
    let markers: ReturnType<SyncApi['backfillMarkers']> | null = null;
    const result = await this.prepare(episode, owner, generation => {
      markers = this.backfillMarkers(episode, generation);
    });
    if (!result.seed) return result;
    return {
      ...result,
      ...(markers ?? {markersRepaired: [], markersUnresolved: []}),
      // DEV-44: measured on the version to build on (live), not the generation it was seeded from.
      ...this.adSpacingOn(episode, currentProject(openDocument(this.versions.get(result.version).snapshot.document))),
    };
  }
  /** Versions with their author (agent connection label, paired device name, or the service) and edit state. */
  listVersions(episode: string, before?: number) {
    const page = this.versions.list(episode, before);
    return {...page, items: this.edits.decorate(episode, page.head, page.items)};
  }
  versionView(v: {version: string; clipOffset: number; noteOffset: number; limit: number; commentedOnly?: boolean}) {
    const branch = this.versions.get(v.version),
      p = currentProject(openDocument(branch.snapshot.document)),
      // Round 6 #6: each note says whether it has a comment; commentedOnly pages the commented ones only, while
      // counts and emptyClusters describe the whole branch.
      allNotes = branch.snapshot.review.markers.map(m => ({
        id: m.id,
        entity: m.entityId,
        at: m.at,
        end: m.end,
        kind: m.kind,
        comment: m.comment,
        deleted: !!m.deleted,
        lineId: noteLine(m),
        empty: isEmptyNote(m),
      })),
      notes = v.commentedOnly ? allNotes.filter(n => !n.empty) : allNotes,
      clips = p.segments.slice(v.clipOffset, v.clipOffset + v.limit),
      assets = new Set(clips.map(c => c.assetId)),
      media = new Map(branch.snapshot.media.map(m => [m.src, m]));
    return {
      editorPath: `/shows/${this.production.episode(branch.episode).show.id}/episodes/${encodeURIComponent('episode:' + branch.episode)}/sync/${v.version}`,
      version: v.version,
      episode: branch.episode,
      base: branch.base,
      parents: branch.parents,
      context: this.context(v.version),
      project: {
        source: p.src,
        revision: p.revision,
        title: p.title,
        episode: p.episode,
        duration: p.duration,
        muted: p.muted,
        masterGainDb: p.master?.gainDb ?? 0,
      },
      ...this.adSpacingOn(branch.episode, p),
      clips,
      assets: p.assets
        .filter(a => assets.has(a.id))
        .map(a => ({
          ...media.get(a.src),
          id: a.id,
          url: new URL('/v1/sync/audio/' + media.get(a.src)!.hash, this.origin).href,
          fileURL: new URL('/v1/sync/audio/' + media.get(a.src)!.hash + '/file', this.origin).href,
        })),
      clipOffset: v.clipOffset,
      next: v.clipOffset + clips.length,
      hasMore: v.clipOffset + clips.length < p.segments.length,
      clipCount: p.segments.length,
      notes: notes.slice(v.noteOffset, v.noteOffset + v.limit),
      noteCount: notes.length,
      noteOffset: v.noteOffset,
      notesNext: Math.min(notes.length, v.noteOffset + v.limit),
      notesHasMore: v.noteOffset + v.limit < notes.length,
      commentedOnly: !!v.commentedOnly,
      ...noteSummary(allNotes),
    };
  }
  reviewNote(version: string, entity: string) {
    const branch = this.versions.get(version),
      note = branch.snapshot.review.markers.find(n => n.entityId === entity);
    if (!note) throw new NotFound('Review note not found in this branch.');
    const doc = openDocument(branch.snapshot.document),
      heard = note.anchor ? referencePlan(heardDocument(doc, branch.snapshot.review, note), note) : null,
      needed = new Set(heard?.plan.clips.map(c => c.src) ?? []);
    return {
      version,
      note,
      heard: heard
        ? {
            windowStart: heard.windowStart,
            focusStart: heard.focusStart,
            focusEnd: heard.focusEnd,
            plan: heard.plan,
            audio: branch.snapshot.media
              .filter(m => needed.has(m.src))
              .map(m => ({...m, url: new URL('/v1/sync/audio/' + m.hash + '/file', this.origin).href})),
          }
        : null,
    };
  }
  /** DEV-44: the episode an MCP edit targets (episodeId, baseVersion or both, which must agree). */
  targetEpisode(episodeId: string | undefined, version: string | undefined) {
    if (!episodeId && !version)
      throw new Invalid('Pass episodeId (or a version of the episode).', {code: 'missing_episode'});
    const fromVersion = version ? this.versions.episodeOf(version) : undefined;
    if (episodeId && fromVersion && episodeId !== fromVersion)
      throw new Invalid('This version belongs to another episode.', {code: 'wrong_episode'});
    return (episodeId ?? fromVersion)!;
  }
  /** DEV-44: a connection the owner set not to apply edits automatically may not change the live episode. */
  assertLiveWriter(principal: AgentPrincipal | null) {
    if (principal && principal.autoApply === false)
      throw new Forbidden(
        'This connection may not change the live episode: the owner turned off “Apply edits automatically” for it. Ask the owner to turn it on (Settings › Agents) or edit through another connection.',
        {code: 'connection_not_live_writer'},
      );
  }
  /** DEV-44: who an MCP caller is in history: its agent connection, else the owner (an owner client's device). */
  author(c: {owner: boolean; principal?: AgentPrincipal | null}, device?: string): Author & {id: string} {
    if (!c.owner && c.principal) return {kind: 'agent', id: c.principal.id, name: c.principal.label};
    return {kind: 'owner', id: device ?? this.device, name: null};
  }
  /**
   * DEV-44: an edit from explicit operations lands on the live episode at once, for every caller (agent or owner
   * MCP client). The operations are replayed on the current live version, so they set what they say even when
   * live moved after `baseVersion` (absolute values: the newer edit wins; `overwrote` lists clips someone else
   * changed since that base). An operation on a clip live no longer has is refused; nothing waits.
   * Retry-safe on requestKey (the first reply is returned).
   */
  async proposeEdits(
    v: {
      baseVersion?: string;
      episodeId?: string;
      requestKey: string;
      device?: string;
      label: string;
      operations: unknown;
    },
    principal: AgentPrincipal | null,
  ) {
    const episode = this.targetEpisode(v.episodeId, v.baseVersion),
      device = principal?.id ?? v.device;
    if (!device) throw new Invalid('Owner MCP clients must persist and provide a device UUID.');
    this.assertLiveWriter(principal);
    if (principal) this.production.assertAgentMayChange(episode);
    // A request made before DEV-44 (a version under this key, no recorded reply) reports what became of it.
    const legacy = this.versions.request(episode, device, v.requestKey);
    if (legacy && !this.edits.hasAction(episode, device, v.requestKey, 'propose')) {
      if (
        this.edits.hasAction(episode, device, v.requestKey, 'swap-music') ||
        this.versions.get(legacy.version).label !== v.label
      )
        throw new Conflict('This request key already names a different edit.', {code: 'request_key_reused'});
      return this.withContext({
        ...legacy,
        ...this.edits.view(legacy.version),
        liveVersion: legacy.head,
        overwrote: [],
        message: legacy.published
          ? 'Already applied: this request landed before, and it is part of the live episode.'
          : 'This request was saved before live editing and is not in the live episode. Send it again with a new requestKey to apply it to live.',
      });
    }
    if (!this.versions.head(episode)) await this.ensureLive(episode, !principal);
    // DEV-43: match_music_levels and the seed above await; an archive made meanwhile wins.
    if (principal) this.production.assertAgentMayChange(episode);
    const input = {episode, baseVersion: v.baseVersion ?? null, label: v.label, operations: v.operations};
    const reply = this.edits.action(episode, device, v.requestKey, 'propose', input, () =>
      this.landOperations(episode, device, v, principal),
    );
    return this.withContext(reply);
  }
  private landOperations(
    episode: string,
    device: string,
    v: {baseVersion?: string; requestKey: string; label: string; operations: unknown},
    principal: AgentPrincipal | null,
  ) {
    const head = this.versions.head(episode);
    if (!head)
      throw (
        incompleteEpisode(this.production.episode(episode)) ??
        new Conflict('This episode has no live version yet: it is not ready. Generate it first.', {code: 'not_ready'})
      );
    const branch = this.versions.get(head),
      doc = openDocument(branch.snapshot.document),
      p = currentProject(doc),
      moved = !!v.baseVersion && v.baseVersion !== head;
    let next: Project;
    try {
      next = this.applyOperations(p, v.label, v.operations);
    } catch (error) {
      if (moved && error instanceof Error && !(error instanceof DomainError))
        throw new Invalid(
          `${error.message} Live changed after your baseVersion; read the live version (list_sync_versions liveVersion) and try again.`,
          {status: 422, code: 'clip_not_in_live'},
        );
      throw error;
    }
    const settled = this.anchors.settle(episode, p, next),
      after = commit(doc, settled.project, v.label);
    if (after === doc) throw new Invalid('These operations make no change.', {status: 422, code: 'no_change'});
    const baseProject = moved
      ? currentProject(openDocument(this.versions.get(v.baseVersion!).snapshot.document))
      : null;
    // Live moved since the caller's base: operations that now put lines over each other (where neither live nor
    // the same operations on that base did) are refused rather than landed unheard.
    if (baseProject) {
      let intended = new Set<string>();
      try {
        intended = overlaps(this.applyOperations(baseProject, v.label, v.operations).segments);
      } catch {
        // The operations no longer fit that base: every new overlap is unintended.
      }
      const before = overlaps(p.segments),
        fresh = [...overlaps(settled.project.segments)].filter(pair => !before.has(pair) && !intended.has(pair));
      if (fresh.length)
        throw new Conflict(
          `Live changed after your baseVersion, and these operations would now put clips over each other (${fresh
            .slice(0, 3)
            .map(pair => pair.replace('|', ' and '))
            .join(', ')}). Read the live version (liveVersion) and try again.`,
          {code: 'overlap_on_live'},
        );
    }
    // Clips this edit changed that someone else changed after the caller's base: the newer edit (this one) wins.
    const overwrote: Overwrite[] = [];
    if (baseProject) {
      const base = new Map(baseProject.segments.map(c => [c.id, JSON.stringify(c)])),
        live = new Map(p.segments.map(c => [c.id, JSON.stringify(c)]));
      for (const c of settled.project.segments)
        if (
          live.has(c.id) &&
          live.get(c.id) !== JSON.stringify(c) &&
          base.has(c.id) &&
          base.get(c.id) !== live.get(c.id)
        )
          overwrote.push({clip: c.id, group: 'edited since your base'});
    }
    const published = this.publishEdit(
      episode,
      device,
      head,
      v.requestKey,
      v.label,
      {...branch.snapshot, document: packDocument(after)},
      overwrote,
    );
    return {
      ...published,
      head: published.version,
      liveVersion: published.version,
      published: true,
      conflict: false,
      ...this.edits.view(published.version),
      overwrote,
      ...(moved ? {rebased: true} : {}),
      message: `Applied: this is now the live episode${principal ? '' : ''}, on every device. The owner can revert it. Build your next edit on liveVersion.`,
      // Round 6: markers whose line this edit removed keep their last time.
      ...(settled.unresolved.length ? {markersUnresolved: settled.unresolved} : {}),
    };
  }
  /** The caller's edits.action transaction covers publication, history, live effects and the retry receipt. */
  private publishEdit(
    episode: string,
    device: string,
    head: string,
    requestKey: string,
    label: string,
    snapshot: CloudSnapshot,
    overwrote: Overwrite[],
  ) {
    const published = this.versions.publish({episode, device, requestKey, base: head, label, snapshot}, true);
    if (!published.published) throw new Conflict('The episode changed while this edit landed. Try again.');
    this.edits.recordPublication(published.version, true);
    this.edits.supersede(published.version);
    this.onLive({episode, version: published.version, previous: head, kind: 'edit', overwrote});
    return published;
  }

  async swapMusic(v: zv4.output<typeof swapInput>, principal: AgentPrincipal | null) {
    this.assertLiveWriter(principal);
    const {episodeId: episode, requestKey, dryRun, device: ownerDevice, ...payload} = v,
      device = principal?.id ?? ownerDevice;
    if (!dryRun && !device) throw new Invalid('Owner MCP clients must persist and provide a device UUID.');
    if (principal) this.production.assertAgentMayChange(episode);
    // Look up retries before inspecting live or the library. Either may have changed after the first call.
    if (!dryRun && device && this.edits.hasAction(episode, device, requestKey, 'swap-music'))
      return this.edits.action(episode, device, requestKey, 'swap-music', payload, () => {
        throw new Error('A stored reply was expected.');
      });
    const head = this.versions.head(episode);
    if (!head) throw new Conflict('This episode has no live version to edit.', {code: 'not_ready'});
    const checkHead = (liveVersion: string | null) => {
      if (head !== liveVersion || (v.expectedLiveVersion && v.expectedLiveVersion !== liveVersion))
        throw new Conflict('Live changed. Check the music on the new version and try again.', {
          code: 'live_moved',
          details: {liveVersion},
        });
    };
    checkHead(head);
    const library = this.production.music,
      track = library?.record(v.track);
    if (!library || !track) throw new NotFound('Choose a track from list_music_library.', {code: 'track_not_found'});
    const checkVisible = () => {
      if (library.isHidden(v.track)) throw new Conflict('Choose a visible library track.', {code: 'track_hidden'});
    };
    checkVisible();
    const {snapshot} = this.versions.get(head),
      doc = openDocument(snapshot.document),
      project = currentProject(doc),
      bed = musicBed(project, v),
      first = bed[0],
      old = project.assets.find(a => a.id === first.assetId)!;
    if (old.id === track.id || old.src === track.src)
      throw new Invalid('Choose a different track.', {code: 'same_track'});
    const media = [...snapshot.media],
      retained = media.find(m => m.src === track.src),
      {hash, bytes, duration} = track.audio;
    this.audio.assertReady(hash, bytes, duration);
    if (retained && retained.hash !== hash) throw new Conflict('That recording path already has different audio.');
    if (!retained) media.push({src: track.src, hash, bytes, duration});
    const loudness = async (hash: string) => {
      if (v.gain === 'keep') return null;
      const cache = this.production.loudness,
        key = 'blob:' + hash,
        path = this.audio.path(hash);
      // A preview must not populate even the loudness cache.
      const measured = dryRun
        ? (cache.get(key) ?? (await measureSlots.run(() => cache.measure(path, 120000)).catch(() => null)))
        : await cache.ensure(key, path);
      return measured?.integrated ?? null;
    };
    const [fromLoudness, toLoudness] = await Promise.all([
      loudness(media.find(m => m.src === old.src)!.hash),
      loudness(hash),
    ]);
    const to =
      fromLoudness === null || toLoudness === null
        ? first.gain
        : Math.min(GAIN_LIMIT, first.gain * 10 ** ((fromLoudness - toLoudness) / 20));
    const apply = () => {
      // Recheck after asynchronous measurement, inside the same transaction as the write.
      if (principal) this.production.assertAgentMayChange(episode);
      checkHead(this.versions.head(episode));
      checkVisible();
      if (!dryRun && this.versions.request(episode, device!, requestKey))
        throw new Conflict('This request key already names a different edit.', {code: 'request_key_reused'});
      const {project: next, index, count, ...layout} = replaceMusic(project, bed, track, v.trackStart, to),
        label = v.label ?? ('Swap music: ' + track.credit.title).slice(0, 160),
        after = commit(doc, dryRun ? next : this.anchors.settle(episode, project, next).project, label);
      const pieces = currentProject(after)
        .segments.slice(index, index + count)
        .map(({id: clip, start, end, sourceStart, sourceEnd}) => ({clip, start, end, sourceStart, sourceEnd}));
      const result = {
        episodeId: episode,
        dryRun,
        from: {track: old.id, title: old.credit?.title ?? first.text},
        to: {track: track.id, title: track.credit.title},
        ...layout,
        pieces,
        remainingClips: next.segments.filter(s => s.assetId === old.id).map(s => s.id),
        gain: {mode: v.gain, from: first.gain, to, fromLoudness, toLoudness},
      };
      if (dryRun) return {...result, version: null, liveVersion: head, previousLiveVersion: null};
      const published = this.publishEdit(
        episode,
        device!,
        head,
        requestKey,
        label,
        {...snapshot, document: packDocument(after), media},
        [],
      );
      return {
        ...result,
        ...published,
        ...this.edits.view(published.version),
        liveVersion: published.version,
        previousLiveVersion: head,
      };
    };
    return dryRun ? apply() : this.edits.action(episode, device!, requestKey, 'swap-music', payload, apply);
  }
  /**
   * DEV-44: adopt_line_take over MCP: each take goes onto its line's clip in the live timeline (the app's own
   * replaceTake, rippling what follows; markers follow their lines), as one live version for the whole batch,
   * and the line's take follows live. An episode with no live version yet (failed or partial lines) adopts in
   * production only, as before (liveVersion null). Retry-safe on requestKey.
   */
  async adoptOnLive(
    episode: string,
    adoptions: {lineId: string; takeId: string; expectedTakeId?: string}[],
    requestKey: string | undefined,
    by: Adopter,
  ) {
    const takes = this.production.takes,
      device = by.kind === 'agent' ? by.id : this.device,
      key = requestKey ?? 'adopt:' + crypto.randomUUID(),
      input = {adoptions};
    // A retry returns the first reply before any recording is registered again.
    if (requestKey && this.edits.hasAction(episode, device, key, 'adopt'))
      return this.edits.action(episode, device, key, 'adopt', input, () => {
        throw new Error('A stored reply was expected.');
      });
    const candidates = adoptions.map(a => ({
      ...takes.liveTake(episode, a.lineId, a.takeId),
      expectedTakeId: a.expectedTakeId,
    }));
    // Live seeded on demand (an adoption right after generate_episode). A seed failure on a ready episode is
    // the caller's error; only an episode that is not ready (failed or partial lines) adopts in production.
    const head = await this.ensureLive(episode, by.kind !== 'agent');
    if (by.kind === 'agent') this.production.assertAgentMayChange(episode);
    if (!head)
      // The same batch contract as on live: every line's guard first, all lines at once, one stored reply.
      return this.edits.action(episode, device, key, 'adopt', input, () => {
        const ep = this.production.episode(episode);
        for (const c of candidates) {
          const line = ep.lines.find(l => l.id === c.lineId);
          if (c.expectedTakeId && line?.jobId !== c.expectedTakeId)
            throw new Conflict(`Line ${c.lineId} changed take since you read it. Nothing was adopted.`, {
              code: 'take_changed',
            });
        }
        const changed: string[] = [],
          unchanged: string[] = [];
        for (const c of candidates) {
          if (ep.lines.find(l => l.id === c.lineId)?.jobId === c.takeId) {
            unchanged.push(c.lineId);
            continue;
          }
          takes.adopt(episode, {lineId: c.lineId, takeId: c.takeId}, by);
          changed.push(c.lineId);
        }
        return {liveVersion: null, version: null, changed, unchanged, audioRevision: takes.revision(episode)};
      });
    // Register each take's audio as sync audio first (async hashing), outside any transaction.
    const media = new Map<string, CloudSnapshot['media'][number]>();
    for (const c of candidates) {
      const file = await this.audio.registerFile(c.path, c.asset.duration);
      media.set(c.asset.src, {src: c.asset.src, hash: file.hash, bytes: file.bytes, duration: file.duration});
    }
    if (by.kind === 'agent') this.production.assertAgentMayChange(episode);
    return this.edits.action(episode, device, key, 'adopt', input, () => {
      const live = this.versions.head(episode)!,
        branch = this.versions.get(live),
        doc = openDocument(branch.snapshot.document);
      let project = currentProject(doc);
      const changed: string[] = [],
        unchanged: string[] = [];
      for (const c of candidates) {
        const clip = project.segments.find(s => s.id === c.lineId);
        if (!clip)
          throw new Invalid(`Line ${c.lineId} is not in the live episode (it was removed). Nothing was adopted.`, {
            status: 422,
            code: 'line_not_in_live',
          });
        const playing = project.assets.find(a => a.id === clip.assetId)?.src;
        if (c.expectedTakeId && playing !== `app:/data/${c.expectedTakeId}.wav`)
          throw new Conflict(`Line ${c.lineId} changed take since you read it. Nothing was adopted.`, {
            code: 'take_changed',
          });
        if (playing === c.asset.src) {
          unchanged.push(c.lineId);
          continue;
        }
        try {
          project = replaceTake(project, c.lineId, c.asset, 0, c.asset.duration, c.text, true);
        } catch (error) {
          throw new Invalid(`Line ${c.lineId}: ${(error as Error).message} Nothing was adopted.`, {
            status: 422,
            code: 'line_split',
          });
        }
        changed.push(c.lineId);
      }
      if (!changed.length)
        return {liveVersion: live, version: null, changed, unchanged, audioRevision: takes.revision(episode)};
      const label = (changed.length === 1 ? `Adopt take on line ${changed[0]}` : `Adopt ${changed.length} takes`).slice(
          0,
          160,
        ),
        settled = this.anchors.settle(episode, currentProject(doc), project),
        after = commit(doc, settled.project, label),
        all = new Map([...branch.snapshot.media.map(m => [m.src, m] as const), ...media]),
        review = branch.snapshot.review,
        snapshot = {
          ...branch.snapshot,
          document: packDocument(after),
          media: snapshotRecordings(after, review).map(n => {
            const m = all.get(n.src);
            if (!m) throw new Error('A recording needed by the adopted version is missing.');
            return m;
          }),
        },
        published = this.versions.publish(
          {episode, device, requestKey: 'adopt:' + key, base: live, label, snapshot},
          true,
          true,
        );
      if (!published.published) throw new Conflict('The episode changed while adopting. Try again.');
      this.edits.recordPublication(published.version, true);
      this.onLive({episode, version: published.version, previous: live, kind: 'adopt', overwrote: [], by});
      return {
        liveVersion: published.version,
        version: published.version,
        changed,
        unchanged,
        audioRevision: takes.revision(episode),
        ...(settled.unresolved.length ? {markersUnresolved: settled.unresolved} : {}),
      };
    });
  }
  /** DEV-44: get_episode / list_episodes fields: the live version, its last change, and versions not in live. */
  liveSummary(episode: string) {
    // The caller already resolved the episode; read the head directly (versions.head builds the whole episode).
    const head =
      (this.store.db.query('SELECT version FROM cloud_heads WHERE episode=?').get(episode) as {version: string} | null)
        ?.version ?? null;
    if (!head) return {liveVersion: null, liveUpdatedAt: null, liveUpdatedBy: null, asideVersions: 0};
    const row = this.store.db
        .query('SELECT author_kind,author_name,live_at FROM cloud_branch_state WHERE version=?')
        .get(head) as {author_kind: string; author_name: string | null; live_at: number | null} | null,
      graph = this.versions.graph(episode),
      inLive = this.versions.ancestors(head, graph),
      generations = new Set(this.versions.generations(episode).map(g => g.version)),
      retained = new Set(
        (
          this.store.db.query('SELECT version FROM cloud_branch_state WHERE episode=? AND retained=1').all(episode) as {
            version: string;
          }[]
        ).map(r => r.version),
      ),
      aside = [...graph.keys()].filter(v => !inLive.has(v) && !generations.has(v) && !retained.has(v)).length;
    return {
      liveVersion: head,
      liveUpdatedAt: row?.live_at ?? this.versions.get(head).created,
      liveUpdatedBy: row ? {kind: row.author_kind, name: row.author_name} : null,
      asideVersions: aside,
    };
  }
  /**
   * DEV-44: an episode's live history: every version that was live, newest first, with how it became live
   * (edit, merge, adopt, restore, revert, …), who and what it overwrote; versions live before history was kept
   * come from ancestry (kind null). `aside` lists versions not in live (device copies kept for comparison,
   * legacy waiting edits), excluding the service's generation records.
   */
  liveHistory(episode: string, before = Number.MAX_SAFE_INTEGER) {
    this.production.assertEpisode(episode);
    // A read: nothing is stamped or projected here (unstamped heads are stamped at startup).
    const live =
      (this.store.db.query('SELECT version FROM cloud_heads WHERE episode=?').get(episode) as {version: string} | null)
        ?.version ?? null;
    this.edits.ensure(episode);
    const graph = this.versions.graph(episode),
      inLive = live ? this.versions.ancestors(live, graph) : new Set<string>(),
      rows = this.store.db
        .query(
          `SELECT v.rowid AS sequence,v.id,v.device,v.base,v.created,v.label,s.author_kind,s.author_name,s.state,s.applied_as,s.retained,s.live_at,s.live_previous,s.live_kind,s.overwrote
           FROM cloud_versions v LEFT JOIN cloud_branch_state s ON s.version=v.id WHERE v.episode=? ORDER BY v.rowid DESC`,
        )
        .all(episode) as {
        sequence: number;
        id: string;
        base: string | null;
        created: number;
        label: string;
        author_kind: string | null;
        author_name: string | null;
        state: string | null;
        applied_as: string | null;
        retained: number | null;
        live_at: number | null;
        live_previous: string | null;
        live_kind: string | null;
        overwrote: string | null;
      }[],
      generations = new Set(this.versions.generations(episode).map(g => g.version));
    const entry = (r: (typeof rows)[number]) => ({
      version: r.id,
      label: r.label,
      created: r.created,
      author: {kind: r.author_kind ?? 'owner', name: r.author_name},
      kind: r.live_kind,
      liveAt: r.live_at,
      previous: r.live_previous ?? r.base,
      overwrote: r.overwrote ? (JSON.parse(r.overwrote) as Overwrite[]) : [],
      isLive: r.id === live,
    });
    const history = rows
        .filter(
          r =>
            inLive.has(r.id) &&
            r.retained !== 1 &&
            // An edit a merge carried into live is listed as that merge, not twice.
            !(r.live_at === null && r.state === 'applied' && r.applied_as !== null && r.applied_as !== r.id) &&
            (r.live_at !== null || r.state === 'applied' || !generations.has(r.id) || r.id === live),
        )
        .sort((a, b) => (b.live_at ?? b.created) - (a.live_at ?? a.created) || b.sequence - a.sequence),
      start = before === Number.MAX_SAFE_INTEGER ? 0 : Math.max(0, history.findIndex(r => r.sequence === before) + 1),
      page = history.slice(start, start + 100);
    return {
      episodeId: episode,
      liveVersion: live,
      liveEditing: true,
      items: page.map(entry),
      hasMore: start + 100 < history.length,
      next: page.at(-1)?.sequence ?? null,
      aside: rows
        .filter(r => !inLive.has(r.id) && !generations.has(r.id) && r.retained !== 1)
        .slice(0, 100)
        .map(r => ({...entry(r), state: r.state})),
    };
  }
  /**
   * The operations of one proposal, in order: clip edits through the app's proposal kernel, marker edits
   * (round 6: move, add or remove an ad break or chapter) on the service. Marker operations never reach an app:
   * the saved version holds only the markers they leave.
   */
  private applyOperations(project: Project, label: string, operations: unknown): Project {
    const list = Array.isArray(operations) ? operations : [operations];
    let current = project;
    for (let i = 0; i < list.length; ) {
      if (isMarkerOperation(list[i])) {
        try {
          current = applyMarkerOperation(current, list[i] as MarkerOperation);
        } catch (error) {
          throw new Invalid((error as Error).message, {status: 422, code: 'invalid_marker'});
        }
        i++;
        continue;
      }
      let end = i;
      while (end < list.length && !isMarkerOperation(list[end])) end++;
      const run = list.slice(i, end);
      current = proposalPlan(current, {
        id: crypto.randomUUID(),
        source: current.src,
        revision: current.revision,
        base: projectIdentity(current),
        label,
        explanation: 'Cloud branch proposed through MCP.',
        operations: resolveLaneOperations(current, run),
      }).after;
      i = end;
    }
    return current;
  }
  /**
   * Round 3: matches already-placed music to the voices on a cloud branch. Measures every audible clip's source
   * (by content, cached), takes the duration-weighted speech average (each voice clip's source loudness plus its
   * gain), and computes each music clip's gain so it sits `belowSpeechLU` under that average as heard under
   * speech (its duck floor included), clamped to +12 dB. Proposes the changed gains as a retained branch through
   * the same `gain` operations as propose_sync_edits; returns the measurements either way.
   */
  async matchMusicLevels(
    v: {
      versionId?: string;
      episodeId?: string;
      requestKey: string;
      belowSpeechLU?: number;
      device?: string;
      label?: string;
    },
    principal: AgentPrincipal | null,
  ) {
    const episode = this.targetEpisode(v.episodeId, v.versionId);
    this.assertLiveWriter(principal);
    const device = principal?.id ?? v.device,
      payload = {
        episode,
        versionId: v.versionId ?? null,
        belowSpeechLU: v.belowSpeechLU ?? null,
        label: v.label ?? null,
      };
    // A retry returns the first reply, measured on the version live was then (DEV-44: live may have moved since).
    if (device && this.edits.hasAction(episode, device, v.requestKey, 'match-music')) {
      const {replayed: _, ...prior} = this.edits.action<Record<string, unknown>>(
        episode,
        device,
        v.requestKey,
        'match-music',
        payload,
        () => {
          throw new Error('A stored reply was expected.');
        },
      );
      return prior as typeof prior & {versionId: string};
    }
    const versionId = v.versionId ?? (await this.ensureLive(episode, !principal));
    if (!versionId) throw new Conflict('This episode has no live version yet: it is not ready.', {code: 'not_ready'});
    const branch = this.versions.get(versionId),
      p = currentProject(openDocument(branch.snapshot.document)),
      ep = this.production.episode(branch.episode),
      below =
        v.belowSpeechLU ?? ep.musicLevel?.belowSpeechLU ?? ep.show.musicLevel?.belowSpeechLU ?? DEFAULT_BELOW_SPEECH_LU,
      media = new Map(branch.snapshot.media.map(m => [m.src, m.hash])),
      sources = new Map(p.assets.map(a => [a.id, a.src])),
      measured = new Map<string, number | null | undefined>();
    const loudnessOf = async (assetId: string) => {
      const hash = media.get(sources.get(assetId) ?? '');
      if (!hash) return undefined;
      if (!measured.has(hash)) {
        let value: number | null | undefined;
        try {
          value = (await this.production.loudness.ensure('blob:' + hash, this.audio.path(hash)))?.integrated;
        } catch {
          value = undefined;
        }
        measured.set(hash, value === undefined ? undefined : value);
      }
      return measured.get(hash);
    };
    const audible = p.segments.filter(s => s.gain > 0 && !p.muted.includes(s.speaker)),
      voices = audible.filter(s => s.role === undefined || s.role === 'speech'),
      speechLines: {duration: number; integrated: number | null | undefined}[] = [];
    for (const s of voices) {
      const integrated = await loudnessOf(s.assetId);
      speechLines.push({
        duration: s.end - s.start,
        integrated: integrated === null || integrated === undefined ? integrated : integrated + 20 * Math.log10(s.gain),
      });
    }
    const speech = speechAverage(speechLines);
    if (speech === null)
      throw new Conflict(
        'The speech loudness of this version could not be measured (a voice recording is missing on the service or silent). Repair its cloud audio, then try again.',
        {code: 'loudness_unavailable'},
      );
    const clips: {
        clip: string;
        title: string;
        trackLoudness: number | null;
        from: number;
        gain: number;
        gainDb: number | null;
        target: number | null;
        clamped: boolean;
        status: 'auto' | 'unmeasured' | 'silent';
      }[] = [],
      operations: {kind: 'gain'; clip: string; gain: number}[] = [];
    for (const s of p.segments.filter(c => c.role === 'music')) {
      const track = await loudnessOf(s.assetId);
      if (track === undefined || track === null) {
        clips.push({
          clip: s.id,
          title: s.text,
          trackLoudness: null,
          from: s.gain,
          gain: s.gain,
          gainDb: null,
          target: null,
          clamped: false,
          status: track === null ? 'silent' : 'unmeasured',
        });
        continue;
      }
      const level = levelGain({speech, track, relativeLU: -below, duckFloor: s.mix?.duck?.floor});
      clips.push({
        clip: s.id,
        title: s.text,
        trackLoudness: track,
        from: s.gain,
        gain: level.gain,
        gainDb: level.gainDb,
        target: level.target,
        clamped: level.clamped,
        status: 'auto',
      });
      if (Math.abs(level.gain - s.gain) > 1e-4) operations.push({kind: 'gain', clip: s.id, gain: level.gain});
    }
    const proposal = operations.length
      ? await this.proposeEdits(
          {
            episodeId: episode,
            baseVersion: versionId,
            requestKey: v.requestKey,
            ...(v.device ? {device: v.device} : {}),
            label: v.label ?? `Match music ${below} LU under speech`,
            operations,
          },
          principal,
        )
      : null;
    const reply = {versionId, speechLoudness: speech, belowSpeechLU: below, clips, operations, proposal};
    if (!device) return reply;
    const {replayed: _, ...stored} = this.edits.action(
      episode,
      device,
      v.requestKey,
      'match-music',
      payload,
      () => reply,
    );
    return stored;
  }
  async fetch(
    req: Request,
    owner: boolean,
    scopes: readonly string[] = [],
    requestId: string = newRequestId(),
    principalId?: string,
    deviceName?: string,
  ): Promise<Response> {
    const url = new URL(req.url),
      path = url.pathname,
      read = owner || scopes.includes('read'),
      upload = owner || scopes.includes('generate');
    try {
      if (path === '/v1/sync/uploads' && req.method === 'POST') {
        if (!upload) throw new Forbidden('Generation scope or owner access is required.');
        return json(await this.audio.begin(await readJson(req), owner, owner ? null : (principalId ?? null)));
      }
      const part = /^\/v1\/sync\/uploads\/([a-f0-9]{64})\/(\d+)\/parts\/(\d+)$/.exec(path);
      if (part && req.method === 'PUT') {
        if (!upload) throw new Forbidden('Generation scope or owner access is required.');
        if (Number(req.headers.get('content-length')) > CHUNK)
          throw new DomainError('too_large', 413, 'Audio part exceeds its bound.');
        const body = new Uint8Array(await req.arrayBuffer());
        if (body.length > CHUNK) throw new DomainError('too_large', 413, 'Audio part exceeds its bound.');
        return json(
          await this.audio.part(
            part[1],
            Number(part[3]),
            req.headers.get('x-part-sha256') ?? '',
            body,
            Number(part[2]),
          ),
        );
      }
      const finish = /^\/v1\/sync\/uploads\/([a-f0-9]{64})\/(\d+)\/finish$/.exec(path);
      if (finish && req.method === 'POST') {
        if (!upload) throw new Forbidden('Generation scope or owner access is required.');
        return json(await this.audio.finish(finish[1], Number(finish[2])));
      }
      const media = /^\/v1\/sync\/audio\/([a-f0-9]{64})(?:\/(file)|\/parts\/(\d+))?$/.exec(path);
      if (media && ['GET', 'HEAD'].includes(req.method)) {
        if (!read) throw new Forbidden('Read scope is required.');
        const info =
          media[2] || media[3] !== undefined ? this.audio.downloadInfo(media[1]) : this.audio.status(media[1]);
        if (!info.ready)
          throw new Conflict('This cloud audio is not available yet. Restore its verified pieces or upload it again.', {
            code: 'not_ready',
          });
        if (media[2] === 'file') {
          const range = req.headers.get('range'),
            match = range ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
          if (range && !match)
            return new Response(null, {status: 416, headers: {'Content-Range': `bytes */${info.bytes}`}});
          const start = match ? Number(match[1]) : 0,
            end = match && match[2] ? Math.min(info.bytes - 1, Number(match[2])) : info.bytes - 1;
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            start > end ||
            start >= info.bytes
          )
            return new Response(null, {status: 416, headers: {'Content-Range': `bytes */${info.bytes}`}});
          return new Response(
            req.method === 'HEAD' ? null : Bun.file(this.audio.path(media[1])).slice(start, end + 1),
            {
              status: range ? 206 : 200,
              headers: {
                'Content-Type': 'audio/wav',
                'Content-Length': String(end - start + 1),
                'Accept-Ranges': 'bytes',
                ETag: '"' + media[1] + '"',
                ...(range ? {'Content-Range': `bytes ${start}-${end}/${info.bytes}`} : {}),
              },
            },
          );
        }
        if (media[3] === undefined)
          return json({...info, url: new URL('/v1/sync/audio/' + media[1] + '/file', this.origin).href});
        const index = Number(media[3]);
        if (!Number.isSafeInteger(index) || index < 0 || index >= info.parts)
          throw new NotFound('Audio part not found.');
        const start = index * CHUNK,
          end = Math.min(info.bytes, start + CHUNK);
        return new Response(req.method === 'HEAD' ? null : Bun.file(this.audio.path(media[1])).slice(start, end), {
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(end - start),
            'Cache-Control': 'private, max-age=31536000',
            'X-Part-SHA256': info.chunks[index],
          },
        });
      }
      const repair = /^\/v1\/sync\/audio\/([a-f0-9]{64})\/repair$/.exec(path);
      if (repair && req.method === 'POST') {
        if (!owner) throw new Forbidden('Only the owner can repair cloud audio.');
        return json(await this.audio.repair(repair[1]));
      }
      if (!owner) throw new Forbidden('Use your scoped MCP tools for episode sync decisions.');
      if (path === '/v1/sync/audio/manifests' && req.method === 'POST') {
        const input = z
          .object({hashes: z.array(hash).min(1).max(500)})
          .strict()
          .parse(await readJson(req));
        const manifests = this.audio.downloadManifests(input.hashes),
          items: Record<string, ReturnType<AudioStore['downloadInfo']> & {url?: string}> = {};
        for (const [id, info] of Object.entries(manifests))
          items[id] = info.ready ? {...info, url: new URL('/v1/sync/audio/' + id + '/file', this.origin).href} : info;
        return json({items});
      }
      const draft = /^\/v1\/sync\/drafts\/([a-f0-9-]{36})$/.exec(path);
      if (draft && req.method === 'GET') {
        const ep = this.production.episode(uuid.parse(draft[1]));
        return json({
          id: ep.id,
          show: ep.show,
          title: ep.title,
          script: ep.script,
          pause: ep.pause,
          revision: ep.revision,
        });
      }
      if (path === '/v1/sync/sessions' && req.method === 'POST') {
        const input = z
          .object({
            requestKey: z.string().min(1).max(128),
            show: showInput,
            title: z.string().trim().min(1).max(160),
            script: z.string().min(1).max(1000000),
          })
          .strict()
          .parse(await readJson(req));
        const ep = this.production.submitDraft({...input, pause: 0.35});
        return json({episode: ep.id, show: ep.show.id, revision: ep.show.revision, generated: false});
      }
      const episode =
        /^\/v1\/sync\/episodes\/([a-f0-9-]{36})(?:\/(prepare|publish|retain|choose|ancestor|resolve|history|pending|apply|revert|dismiss|live|restore))?$/.exec(
          path,
        );
      if (episode) {
        const id = uuid.parse(episode[1]);
        if (!episode[2] && req.method === 'GET')
          return json(
            this.versions.list(id, url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined),
          );
        // The same page with author, state, appliedAs and inHead (the plain list stays as installed apps parse it).
        if (episode[2] === 'history' && req.method === 'GET')
          return json(
            this.listVersions(id, url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined),
          );
        if (episode[2] === 'pending' && req.method === 'GET') return json(this.edits.pending(id));
        // DEV-44: live history on its own route; /history keeps its exact shape (installed apps parse it strictly).
        if (episode[2] === 'live' && req.method === 'GET')
          return json(
            this.liveHistory(id, url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined),
          );
        if (episode[2] === 'restore' && req.method === 'POST') {
          const body = (await readJson(req)) as Record<string, unknown>;
          const device = typeof body.device === 'string' ? body.device : '';
          return json(
            this.restore(id, body, {
              kind: 'owner',
              id: device,
              name: deviceName ?? this.store.get<string>('sync.device-name:' + device) ?? null,
            }),
          );
        }
        if (episode[2] === 'apply' && req.method === 'POST') return json(this.edits.apply(id, await readJson(req)));
        if (episode[2] === 'revert' && req.method === 'POST')
          return json(this.edits.revert(id, await readJson(req), deviceName ?? null));
        if (episode[2] === 'dismiss' && req.method === 'POST') return json(this.edits.dismiss(id, await readJson(req)));
        if (episode[2] === 'prepare' && req.method === 'POST') return json(await this.prepare(id, true));
        if (episode[2] === 'publish' && req.method === 'POST')
          return json(this.publish({...(await readJson(req)), episode: id}, true, deviceName));
        if (episode[2] === 'retain' && req.method === 'POST')
          return json(this.publish({...(await readJson(req)), episode: id}, false, deviceName));
        if (episode[2] === 'resolve' && req.method === 'POST')
          return json(this.versions.resolve({...(await readJson(req)), episode: id}));
        if (episode[2] === 'choose' && req.method === 'POST')
          return json(this.choose({...(await readJson(req)), episode: id}));
        if (episode[2] === 'ancestor' && req.method === 'POST') {
          const v = z
            .object({local: z.union([hash, z.array(hash).min(1).max(65)]), remote: hash})
            .strict()
            .parse(await readJson(req));
          if (
            (typeof v.local === 'string' ? [v.local] : v.local).some(local => this.versions.episodeOf(local) !== id) ||
            this.versions.episodeOf(v.remote) !== id
          )
            throw new Invalid('Choose two branches of this episode.');
          return json({version: this.versions.commonAncestor(v.local, v.remote)});
        }
      }
      const version = /^\/v1\/sync\/versions\/([a-f0-9]{64})$/.exec(path);
      if (version && req.method === 'GET') {
        const v = this.versions.get(version[1]);
        return json({...v, context: this.context(v.version)});
      }
      throw new NotFound('Sync action not found.');
    } catch (error) {
      return errorResponse(error, requestId, {fallbackCode: 'sync_rejected'});
    }
  }
}

const syncKey = () => zv4.string().min(1).max(160);
const readOnly = {readOnlyHint: true},
  idempotent = {idempotentHint: true};
const versionItem = out({
  version: zv4.string(),
  device: zv4.string(),
  base: zv4.string().nullable(),
  parents: zv4.array(zv4.string()),
  label: zv4.string().nullable(),
  created: zv4.number(),
  published: zv4.boolean(),
  author: out({kind: zv4.enum(['agent', 'owner', 'server']), name: zv4.string().nullable()}),
  state: zv4.enum(['applied', 'waiting', 'replaced', 'reverted', 'dismissed']).nullable(),
  appliedAs: zv4.string().nullable(),
  inHead: zv4.boolean(),
});
/** What became of a proposed edit (propose_sync_edits, match_music_levels). */
const proposalOutput = {
  version: zv4.string(),
  head: zv4.string().nullable(),
  state: zv4.enum(['applied', 'waiting', 'replaced', 'reverted', 'dismissed']).nullable(),
  appliedAs: zv4.string().nullable(),
  message: zv4.string(),
};
const swapInput = zv4
  .object({
    episodeId: uuidArg(),
    clip: zv4
      .string()
      .min(1)
      .max(160)
      .optional()
      .describe('Music clip id from get_sync_version, including any piece of a looping bed.'),
    at: zv4
      .number()
      .min(0)
      .max(7200)
      .optional()
      .describe('Instead of clip, a timeline second with exactly one music cue.'),
    fromTrack: uuidArg().optional().describe('Refuse unless the current asset has this id.'),
    track: uuidArg().describe('Replacement id from list_music_library.'),
    trackStart: zv4.number().min(0).max(7200).default(0),
    gain: zv4.enum(['match', 'keep']).default('match'),
    expectedLiveVersion: sha256().optional(),
    requestKey: syncKey(),
    label: zv4.string().min(1).max(160).optional(),
    device: uuidArg().optional().describe('Owner MCP clients must supply their persisted device UUID when applying.'),
    dryRun: zv4.boolean().default(false),
  })
  .strict();
const ownerAction = {episodeId: uuidArg(), device: uuidArg(), requestKey: syncKey()};
/** Clip and note offsets of get_sync_version, paged together by one cursor. */
const offsets = zv4
  .object({clips: zv4.number().int().min(0), notes: zv4.number().int().min(0), commentedOnly: zv4.boolean().optional()})
  .strict();
/** Cloud-sync MCP tools. Only an owner publishes or chooses the head; agents retain branches. */
export function syncTools(sync: SyncApi): ToolDefinition[] {
  return [
    defineTool({
      name: 'list_sync_versions',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'List an episode’s cloud versions, newest first (100 per page). head (also liveVersion) is the live episode: what every device plays and every edit lands on (DEV-44: there are no unpublished working versions; get_episode_history has who changed what and when, with restore). Each item has author {kind: agent|owner|server, name}, state (applied: in the head, appliedAs is the version that carried it; waiting: the owner has not applied it, e.g. it overlaps newer edits; replaced: an older attempt superseded by a newer one from the same author; reverted: applied, then reverted by the owner; dismissed: declined; null: neither, e.g. a generation not in use) and inHead. Build new edits on head. Next: read one with get_sync_version. Follow nextCursor for older versions.',
      annotations: readOnly,
      input: zv4.object({episodeId: uuidArg(), cursor: cursorArg().optional()}).strict(),
      deprecated: {
        aliases: {episode: 'episodeId'},
        params: {before: zv4.number().int().min(1).optional()},
        notes: ['`before` → use `cursor`'],
      },
      output: out({head: zv4.string().nullable(), liveVersion: zv4.string().nullable(), ...outPage(versionItem).shape}),
      handler: v => {
        const page = sync.listVersions(
          v.episodeId,
          pagePosition('list_sync_versions', v.cursor, zv4.number().int().min(1), {name: 'before', value: v.before}),
        );
        return withNextCursor('list_sync_versions', {...page, liveVersion: page.head});
      },
    }),
    defineTool({
      name: 'get_episode_history',
      access: 'read',
      scope: v => ({episode: v.episodeId}),
      description:
        'DEV-44: the live episode’s history, newest first: every version that was live, with how it became live (kind: edit, merge, adopt, generation, restore, revert, markers; legacy or null for versions live before history was kept), who (author {kind, name}), when (liveAt), the live version it replaced (previous) and what an arriving edit overwrote ([{clip, group}]: where two edits changed the same item, the newer one wins). isLive marks the current one. aside lists versions that are not in live (a device copy kept for comparison, an older waiting edit) — bring one in with restore_episode_version. Every past version can be heard (render_episode_mix versionId) and restored. Follow nextCursor for older entries.',
      annotations: readOnly,
      input: zv4.object({episodeId: uuidArg(), cursor: cursorArg().optional()}).strict(),
      output: out({
        liveVersion: zv4.string().nullable(),
        items: zv4.array(out({version: zv4.string()})),
        nextCursor: nextCursor(),
      }),
      handler: v => {
        const at =
          v.cursor === undefined
            ? undefined
            : decodeCursor('get_episode_history', v.cursor, zv4.object({before: zv4.number().int()}));
        const page = sync.liveHistory(v.episodeId, at?.before);
        return {
          ...page,
          nextCursor:
            page.hasMore && page.next !== null ? encodeCursor('get_episode_history', {before: page.next}) : null,
        };
      },
    }),
    defineTool({
      name: 'get_sync_version',
      access: 'read',
      scope: v => ({version: v.version}),
      description:
        'Read one immutable cloud branch as an ordinary timeline: project (masterGainDb: the master gain, 0 = none), clips with their audio assets, and both fix and keep review notes saved in this version. Use list_review_notes for all shared notes, their authors and current review state. A clip’s stored mix.automation is on its mix.clock: subtract mix.clock.offset for times from the clip’s start (what automation operations take). Clips and notes are paged together (limit each); follow nextCursor until null. Each note has lineId (the clip it was marked on) and empty (no comment: a bare Fix or Praise tap). counts {total, commented, empty} (notes not deleted) and emptyClusters [{lineId, at, end, count, ids}] (two or more empty notes on one line, each within 3 s of the one before: often “something’s off here”) cover the whole branch on every page. commentedOnly: true pages only the notes with a comment (noteCount counts those); the cursor keeps it. Asset url/fileURL need your bearer credential. Use the returned context as contextId for proposals or provider work. markers lists the version’s ad breaks, chapters and gaps ({id, kind, at, label}); adSpacing {adPolicy, adSegments, warnings} measures ad-break spacing on this version, each warning’s suggestion carrying the ready-to-send propose_sync_edits operation (moving a break is the owner’s call). Deprecated side effect: if this branch has no context yet, reading records one; call create_episode_context with the version instead.',
      annotations: readOnly,
      input: zv4
        .object({
          version: sha256(),
          cursor: cursorArg().optional(),
          limit: zv4
            .number()
            .int()
            .min(1)
            .max(100)
            .default(50)
            .describe('Maximum clips and maximum notes per page (default 50).'),
          commentedOnly: zv4
            .boolean()
            .optional()
            .describe('Only notes with a comment (default false). counts and emptyClusters still cover every note.'),
        })
        .strict(),
      deprecated: {
        params: {
          clipOffset: zv4.number().int().min(0).max(2000).optional(),
          noteOffset: zv4.number().int().min(0).max(10000).optional(),
        },
        notes: ['`clipOffset`/`noteOffset` → use `cursor`'],
      },
      output: out({
        version: zv4.string(),
        episode: zv4.string(),
        base: zv4.string().nullable(),
        parents: zv4.array(zv4.string()),
        context: zv4.string(),
        editorPath: zv4.string(),
        project: out({}),
        clips: zv4.array(out({id: zv4.string()})),
        assets: zv4.array(out({id: zv4.string()})),
        clipCount: zv4.number().int(),
        hasMore: zv4.boolean(),
        notes: zv4.array(out({id: zv4.string(), entity: zv4.string()})),
        noteCount: zv4.number().int(),
        notesHasMore: zv4.boolean(),
        counts: out({total: zv4.number().int(), commented: zv4.number().int(), empty: zv4.number().int()}),
        emptyClusters: zv4.array(
          out({
            lineId: zv4.string(),
            at: zv4.number(),
            end: zv4.number(),
            count: zv4.number().int(),
            ids: zv4.array(zv4.string()),
          }),
        ),
        nextCursor: nextCursor(),
      }),
      handler: v => {
        if (v.cursor !== undefined && (v.clipOffset !== undefined || v.noteOffset !== undefined))
          throw new Invalid('Pass cursor or the deprecated clipOffset/noteOffset, not both.', {
            code: 'conflicting_arguments',
          });
        const at =
          v.cursor !== undefined
            ? decodeCursor('get_sync_version', v.cursor, offsets.extend({version: zv4.literal(v.version)}))
            : {clips: v.clipOffset ?? 0, notes: v.noteOffset ?? 0};
        // A cursor's note offset counts the notes its first page listed, so it keeps that page's filter (a cursor
        // without one, from before commentedOnly, read every note).
        const cursored = v.cursor !== undefined ? 'commentedOnly' in at && !!at.commentedOnly : undefined;
        if (cursored !== undefined && v.commentedOnly !== undefined && v.commentedOnly !== cursored)
          throw new Invalid('This cursor was made with a different commentedOnly. Start again without the cursor.', {
            code: 'conflicting_arguments',
          });
        const commentedOnly = cursored ?? v.commentedOnly ?? false,
          view = sync.versionView({
            version: v.version,
            clipOffset: at.clips,
            noteOffset: at.notes,
            limit: v.limit,
            commentedOnly,
          }),
          more = view.hasMore || view.notesHasMore;
        return {
          ...view,
          nextCursor: more
            ? encodeCursor('get_sync_version', {
                version: v.version,
                clips: view.next,
                notes: view.notesNext,
                ...(commentedOnly ? {commentedOnly} : {}),
              })
            : null,
        };
      },
    }),
    defineTool({
      name: 'get_sync_review_note',
      access: 'read',
      scope: v => ({version: v.version}),
      description:
        'Read one saved critique or praise note (by entity from get_sync_version notes) with the exact audio the reviewer heard. Note entity ids are stable across devices, unlike displayed numbering.',
      annotations: readOnly,
      input: zv4.object({version: sha256(), entity: zv4.string().min(1).max(160)}).strict(),
      output: out({version: zv4.string(), note: out({}), heard: out({}).nullable()}),
      handler: v => sync.reviewNote(v.version, v.entity),
    }),
    defineTool({
      name: 'create_episode_context',
      access: 'read',
      scope: v => (v.version === undefined ? {episode: v.episodeId} : [{episode: v.episodeId}, {version: v.version}]),
      description:
        'Record (idempotently) an immutable shared context for an episode and return its contextId: the given cloud version, else the published head, else the completed generated audio. This only snapshots state you can already read; it never edits, publishes or spends. Call before queue_provider_task, queue_recording_transcription or create_edit_proposal when list_episode_contexts has nothing suitable.',
      annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true},
      input: zv4
        .object({
          episodeId: uuidArg(),
          version: sha256()
            .optional()
            .describe('A cloud branch from list_sync_versions; omit for the published head or generated audio.'),
        })
        .strict(),
      output: out({
        contextId: zv4.string(),
        episodeId: zv4.string(),
        source: zv4.enum(['cloud-version', 'published-head', 'generated-audio']),
        version: zv4.string().nullable(),
      }),
      handler: v => sync.shareContext(v.episodeId, v.version),
    }),
    defineTool({
      name: 'prepare_sync_episode',
      access: 'propose',
      archived: 'refused',
      scope: v => ({episode: v.episodeId}),
      description:
        'Deprecated (DEV-44): edits and adoptions land on the live episode by themselves and seed it when needed, so this is no longer required. Registers an episode’s completed generated recordings as verified cloud audio, without generating anything, and returns version = liveVersion, the live episode (with no live version yet, its first generation becomes live), and its context; generation names the bare generation of the current takes. It creates no side branch. Ad breaks, chapters and gaps are held to their lines: this call anchors the head’s markers from the generation’s layout and repairs any a timing edit or retake left behind (markersRepaired: their ids; markersUnresolved: markers whose line the head removed, kept at their last time); from then on every edit, merge and rebase moves them with their lines. Returns markers and adSpacing measured on version (as get_sync_version).',
      annotations: idempotent,
      input: zv4.object({episodeId: uuidArg()}).strict(),
      deprecated: {aliases: {episode: 'episodeId'}},
      handler: (v, c) => {
        // DEV-44: preparing can seed live and repair its markers: a live writer's call.
        sync.assertLiveWriter(c.owner ? null : (c.principal ?? null));
        return sync.prepareForAgent(v.episodeId, c.owner);
      },
    }),
    defineTool({
      name: 'propose_sync_edits',
      access: 'propose',
      archived: 'refused',
      scope: v => [
        ...(v.episodeId === undefined ? [] : [{episode: v.episodeId}]),
        ...(v.baseVersion === undefined ? [] : [{version: v.baseVersion}]),
      ],
      description:
        'Edit the live episode (DEV-44: every edit lands on the version everyone plays, at once). Pass episodeId; baseVersion (optional) is the version you read: your operations are replayed on the current live version, so they set what they say even if live moved since (where someone else changed the same clip since your base, your newer edit wins and overwrote lists it). The edit becomes the live version (liveVersion), every owner device follows, and the owner (or you) can revert it. An operation on a clip live no longer has is refused (clip_not_in_live); nothing waits. A connection the owner set not to apply edits automatically is refused (connection_not_live_writer). Operations: with gain (up to +12 dB)/timing/remove/split/automation (swells and dips)/duck/master/crossfade/marker operations. duck changes placed music’s ducking without regenerating anything: {kind: "duck", clip, floor?, attack?, release?, hold?}, or lane: "Music" instead of clip for every ducked music clip on that lane; fields left out keep each clip’s values (e.g. {kind: "duck", lane: "Music", hold: 2, attack: 0.3, release: 1} stops pumping in pauses under 2 s). automation times are seconds from where that clip starts (0 = its start), also on split or moved loop pieces. {kind: "master", gainDb} sets the whole mix’s master gain (−24 to +12 dB, before the soft-clip guard and loudness normalization), e.g. −6 for headroom in one operation. {kind: "crossfade", from, to, seconds} joins two touching or overlapping music clips with an equal-power crossfade, exactly as the script’s crossfade N. Ad breaks and chapters: {kind: "marker", id, at | afterLine} moves one (ids from get_sync_version markers; afterLine N puts an ad break in the middle of the pause after spoken line N, a chapter where line N+1 starts), {kind: "add_marker", type: "ad_break"|"chapter", label, at | afterLine, id?} adds one, {kind: "remove_marker", id} removes one; moving a break leaves the audio as it is. Markers you do not move follow their lines (a timing edit on the line before a break moves the break); markersUnresolved names any whose line your edit removed (they keep their time). render_episode_mix renders the branch at no Fish cost. To cut a sentence inside a clip: split at its start and end, remove the middle piece, then move the following clips earlier with timing operations. Spends no credits. Persist requestKey before calling and reuse it after a lost reply (the first reply is returned). It does not update the owner’s review notes: when the change answers one, call address_review_note with the version it returned.',
      annotations: idempotent,
      input: zv4
        .object({
          episodeId: uuidArg().optional().describe('The episode to edit (required when baseVersion is omitted).'),
          baseVersion: sha256().optional().describe('The version you read (optional); edits always land on live.'),
          requestKey: syncKey(),
          device: uuidArg().optional(),
          label: zv4.string().min(1).max(160),
          operations: syncEditOperations(),
        })
        .strict(),
      output: out(proposalOutput),
      handler: (v, c) => sync.proposeEdits(v, c.principal),
    }),
    defineTool({
      name: 'swap_music_clip',
      access: 'propose',
      archived: 'refused',
      scope: v => ({episode: v.episodeId}),
      annotations: idempotent,
      description:
        'Replace a live music clip (the whole looping bed) with a visible library track. Pass clip or at. Trims or loops from trackStart in seconds, preserving position, duration, fades, ducking and automation. Match adjusts gain by whole-track LUFS up to +12 dB, keeping gain when unmeasured. Use keep for unchanged gain. Preview with dryRun, then supply expectedLiveVersion and fromTrack and persist requestKey before applying. Saves a new live edit on the same episode. Retry identical arguments after a lost reply. Address any review note separately with the returned version.',
      input: swapInput,
      output: out({
        episodeId: uuidArg(),
        dryRun: zv4.boolean(),
        version: sha256().nullable(),
        liveVersion: sha256(),
        previousLiveVersion: sha256().nullable(),
        from: out({track: zv4.string(), title: zv4.string()}),
        to: out({track: uuidArg(), title: zv4.string()}),
        gain: out({
          mode: zv4.enum(['keep', 'match']),
          from: zv4.number(),
          to: zv4.number(),
          fromLoudness: zv4.number().nullable(),
          toLoudness: zv4.number().nullable(),
        }),
        remainingClips: zv4.array(zv4.string()).describe('Other clips still using the old asset in this timeline.'),
        span: out({start: zv4.number(), end: zv4.number(), seconds: zv4.number()}),
        looped: zv4.boolean(),
        trimmed: zv4.boolean(),
        pieces: zv4.array(
          out({
            clip: zv4.string(),
            start: zv4.number(),
            end: zv4.number(),
            sourceStart: zv4.number(),
            sourceEnd: zv4.number(),
          }),
        ),
      }),
      handler: (v, c) => sync.swapMusic(v, c.principal),
    }),
    defineTool({
      name: 'match_music_levels',
      access: 'propose',
      archived: 'refused',
      scope: v => [
        ...(v.episodeId === undefined ? [] : [{episode: v.episodeId}]),
        ...(v.versionId === undefined ? [] : [{version: v.versionId}]),
      ],
      description:
        'DEV-44: measures the live episode (or versionId) and lands the changed gains on live like propose_sync_edits (pass episodeId). Match a cloud branch’s placed music to its voices from measured loudness (ffmpeg EBU R128, cached per recording): the speech average is the duration-weighted loudness of every audible voice clip (with its gain), and each music clip’s gain is set so it sits belowSpeechLU (default: the episode’s musicLevel, else the show’s, else 18) under that average as heard under speech, its duck floor included; gains are clamped to +12 dB. Changed gains are proposed as gain operations exactly as propose_sync_edits (applied at once when the owner allows it, else waiting; the owner can revert; proposal.state says which). Returns speechLoudness, each music clip’s trackLoudness, old and new gain, and proposal (null when nothing changes). Persist requestKey first and reuse it after a lost reply. Spends no credits.',
      annotations: idempotent,
      input: zv4
        .object({
          episodeId: uuidArg().optional(),
          versionId: sha256().optional().describe('The version to measure (default: live).'),
          requestKey: syncKey(),
          belowSpeechLU: zv4.number().min(0).max(60).optional().describe('LU under the speech average (default 18).'),
          label: zv4.string().min(1).max(160).optional(),
          device: uuidArg().optional().describe('Owner MCP clients: your persisted device UUID.'),
        })
        .strict(),
      handler: (v, c) => sync.matchMusicLevels(v, c.principal),
    }),
    defineTool({
      name: 'begin_sync_audio_upload',
      access: 'generate',
      archived: 'none',
      scope: 'global',
      description:
        'Start a resumable upload of audio you already have (not a paid generation). Supply SHA-256 for the file and each 4 MiB part, then PUT parts to /v1/sync/uploads/HASH/GENERATION/parts/INDEX with X-Part-SHA256 and your bearer credential, and POST .../finish. duration is PCM frames ÷ sample rate; begin and finish accept it within ±0.001 s (or one 44.1 kHz frame, whichever is larger) and store the measured value. Before finish succeeds, calling again with corrected metadata replaces your pending manifest: a duration-only fix keeps uploaded parts; otherwise upload parts at the returned generation. Finished audio is immutable; registering the identical file again returns its status. Uploading cannot publish a branch.',
      annotations: idempotent,
      input: zv4
        .object({
          hash: sha256(),
          bytes: zv4.number().int().min(45).max(838860800),
          duration: zv4
            .number()
            .gt(0)
            .max(7200)
            .describe('Seconds = PCM frames ÷ sample rate (±0.001 s); the measured duration is stored.'),
          chunks: zv4.array(sha256()).min(1).max(200),
        })
        .strict(),
      handler: (v, c) => sync.audio.begin(v, c.owner, c.owner ? null : (c.principal?.id ?? null)),
    }),
    defineTool({
      name: 'publish_sync_archive',
      access: 'owner',
      description:
        'Owner-only publication of a complete verified archive. Scoped agents use propose_sync_edits. A stale parent retains the submitted branch instead of overwriting the head.',
      annotations: idempotent,
      input: zv4
        .object({
          episodeId: uuidArg(),
          device: uuidArg(),
          requestKey: syncKey(),
          base: sha256().nullable(),
          label: zv4.string().max(160).optional(),
          parents: zv4.array(sha256()).max(64).optional(),
          snapshot: zv4.record(zv4.string(), zv4.unknown()),
        })
        .strict(),
      deprecated: {aliases: {episode: 'episodeId'}},
      handler: ({episodeId, ...rest}, c) => {
        if (!c.owner) throw new Forbidden('Only an owner can publish the chosen episode.');
        return sync.publish({...rest, episode: episodeId}, true);
      },
    }),
    defineTool({
      name: 'choose_sync_branch',
      access: 'owner',
      description:
        'Owner-only. Deprecated alias of restore_episode_version (mode replace): makes wanted the live episode as a new history entry on top of live (a fast-forward when wanted already builds on live). expectedHead must be the current live version. Persist the requestKey before sending; an exact retry never overwrites newer work.',
      annotations: idempotent,
      input: zv4
        .object({
          episodeId: uuidArg(),
          device: uuidArg(),
          requestKey: syncKey(),
          wanted: sha256(),
          expectedHead: sha256().nullable(),
        })
        .strict(),
      deprecated: {aliases: {episode: 'episodeId'}},
      handler: ({episodeId, ...rest}, c) => {
        if (!c.owner) throw new Forbidden('Only an owner can publish the chosen episode.');
        return sync.choose({...rest, episode: episodeId});
      },
    }),
    defineTool({
      name: 'list_pending_sync_edits',
      access: 'owner',
      description:
        'Owner-only. Edits waiting for the owner on one episode (they overlap newer edits, or their connection does not apply automatically), grouped by author, each with a plain summary and applies: fast-forward | clean | conflict (judged against the current head alone).',
      annotations: readOnly,
      input: zv4.object({episodeId: uuidArg()}).strict(),
      output: out({head: zv4.string().nullable(), count: zv4.number().int(), groups: zv4.array(out({}))}),
      handler: (v, c) => {
        if (!c.owner) throw new Forbidden('Only the owner can review waiting edits.');
        return sync.edits.pending(v.episodeId);
      },
    }),
    defineTool({
      name: 'apply_sync_edits',
      access: 'owner',
      description:
        'Owner-only. Apply waiting edits (versions, or all of them), oldest first: each moves the head or merges cleanly over it; stops at the first overlap (stopped) and leaves the rest. expectedHead must be the current head. Persist requestKey before sending; a retry returns the first reply.',
      annotations: idempotent,
      input: zv4
        .object({
          ...ownerAction,
          expectedHead: sha256().nullable(),
          versions: zv4.array(sha256()).min(1).max(100).optional(),
        })
        .strict(),
      handler: ({episodeId, ...rest}, c) => {
        if (!c.owner) throw new Forbidden('Only the owner can apply edits.');
        return sync.edits.apply(episodeId, rest);
      },
    }),
    defineTool({
      name: 'revert_sync_change',
      access: 'propose',
      archived: 'refused',
      scope: v => [{episode: v.episodeId}, {version: v.version}],
      description:
        'Revert one change in the live episode (an agent edit, an adoption or any version in live) by an inverse three-way merge onto live: later edits stay. Lands on live when clean (reverted: true); when later edits changed the same clips, returns them in conflicts and changes nothing (restore_episode_version is the forced path). DEV-44: the owner and agents (propose scope, within their shows) may revert; expectedHead must be the current live version. Persist requestKey before sending; a retry returns the first reply. It does not update the owner’s review notes: when the change answers one, call address_review_note with the version it returned.',
      annotations: idempotent,
      input: zv4
        .object({
          episodeId: uuidArg(),
          device: uuidArg().optional().describe('Owner MCP clients: your persisted device UUID (agents: omit).'),
          requestKey: syncKey(),
          expectedHead: sha256().nullable(),
          version: sha256(),
        })
        .strict(),
      handler: ({episodeId, ...rest}, c) => {
        const by = sync.author(c, rest.device);
        sync.assertLiveWriter(c.principal ?? null);
        return sync.edits.revert(episodeId, {...rest, device: by.id}, null, by);
      },
    }),
    defineTool({
      name: 'restore_episode_version',
      access: 'propose',
      archived: 'refused',
      scope: v => [{episode: v.episodeId}, {version: v.version}],
      description:
        'DEV-44: make a past version (get_episode_history) or a version not in live (aside) the live episode again, as a new history entry on top of live — nothing is lost, and the version it replaces stays restorable. mode replace (default): that version’s timeline exactly (live’s review notes stay); a version that already builds on live (e.g. a newer generation) becomes live as is. mode merge: that version’s changes merged onto live as an arriving edit (where both changed the same item it wins; overwrote lists those; refused with no_shared_base when it shares no earlier version with live). expectedLiveVersion (required for agents) must be the current live version. changed: false when live already is that. The owner and agents (propose scope, within their shows) may restore. Persist requestKey before sending; a retry returns the first reply. It does not update the owner’s review notes: when the change answers one, call address_review_note with the version it returned.',
      annotations: idempotent,
      input: zv4
        .object({
          episodeId: uuidArg(),
          version: sha256(),
          mode: zv4.enum(['replace', 'merge']).optional(),
          requestKey: syncKey(),
          expectedLiveVersion: sha256().nullable().optional(),
          device: uuidArg().optional().describe('Owner MCP clients: your persisted device UUID (agents: omit).'),
        })
        .strict(),
      handler: ({episodeId, ...rest}, c) => {
        const by = sync.author(c, rest.device);
        sync.assertLiveWriter(c.principal ?? null);
        if (!c.owner && rest.expectedLiveVersion === undefined)
          throw new Invalid('Agents pass expectedLiveVersion (get_episode_history liveVersion).', {
            code: 'expected_live_required',
          });
        return sync.restore(episodeId, {...rest, device: by.id}, by);
      },
    }),
    defineTool({
      name: 'dismiss_sync_edits',
      access: 'owner',
      description:
        'Owner-only. Decline waiting edits; they stay in history as dismissed and their agents see that state. Persist requestKey before sending; a retry returns the first reply.',
      annotations: idempotent,
      input: zv4.object({...ownerAction, versions: zv4.array(sha256()).min(1).max(100)}).strict(),
      handler: ({episodeId, ...rest}, c) => {
        if (!c.owner) throw new Forbidden('Only the owner can dismiss edits.');
        return sync.edits.dismiss(episodeId, rest);
      },
    }),
  ];
}
