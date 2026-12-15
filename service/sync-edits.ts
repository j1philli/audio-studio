/**
 * Agent edits land like a collaborator's (docs/implementation-reviews/agent-edits/resolution.md).
 *
 * Every cloud version gets an author and, when it is an edit, a state:
 * - `applied`: it is in the published head (it became the head, or a server merge carried it: `appliedAs`);
 * - `waiting`: an agent edit the owner has not applied (it overlaps newer edits, or its connection does not
 *   apply automatically);
 * - `replaced`: an older attempt by the same author that was never applied (a newer attempt arrived);
 * - `reverted`: applied, then reverted (`revertedBy`);
 * - `dismissed`: the owner declined it.
 * A version that is none of these (a generation not in use, a device's conflict branch) has state null.
 *
 * Applying moves the head: a fast-forward when the edit descends from the head, else a server-side three-way
 * merge (`mergeTimeline`, the app's own merge) published with parents [head, edit]. Devices follow the head
 * through their automatic fast-forward (studio/sync-auto.ts). Snapshots are complete, so applying an attempt
 * gives its values, never a doubled change.
 */
import type {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {commit, currentProject, openDocument, type Document, type Project} from '../studio/model';
import {packDocument} from '../studio/document-codec';
import {mergeOntoLive, mergeTimeline, type Overwrite} from '../studio/sync-merge';
import {mergeReview} from '../studio/sync-review';
import {importBranchHistory} from '../studio/sync-history';
import {historyContent} from '../studio/sync-origins';
import {stableJSON} from '../studio/stable-json';
import {rebaseGeneration} from '../studio/sync-rebase';
import {snapshotRecordings, type CloudSnapshot} from '../studio/sync-format';
import type {CloudVersions} from './sync';
import {changeSummary, conflictLabel} from './sync-summary';
import {Conflict, Invalid} from './errors';

export type AuthorKind = 'agent' | 'owner' | 'server';
export type Author = {kind: AuthorKind; id: string | null; name: string | null};
export type EditState = 'applied' | 'waiting' | 'replaced' | 'reverted' | 'dismissed';
type StateRow = {
  version: string;
  episode: string;
  author_kind: AuthorKind;
  author_id: string | null;
  author_name: string | null;
  state: EditState | null;
  applied_as: string | null;
  previous: string | null;
  applies: string | null;
  replaced_by: string | null;
  reverted_by: string | null;
  updated: number;
};
export type MergeConflict = {clip: string; what: string; label: string};
type Loaded = {version: string; label: string; snapshot: CloudSnapshot; document: Document; project: Project};
export type MergePolicy = 'land' | 'strict';
type Assessment =
  | {kind: 'already'; appliedAs: string}
  | {kind: 'fast-forward'}
  | {kind: 'merge'; base: string; snapshot: CloudSnapshot; summaryBase: Project; tip: Project; overwrote: Overwrite[]}
  | {kind: 'conflict'; reason: string; message: string; conflicts: MergeConflict[]};

const hash = z.string().regex(/^[a-f0-9]{64}$/),
  key = z.string().min(1).max(160),
  device = z.string().uuid();
export const applyInput = z
  .object({
    device,
    requestKey: key,
    expectedHead: hash.nullable(),
    /** Waiting edits to apply (oldest first); omitted = every waiting edit of the episode. */
    versions: z.array(hash).min(1).max(100).optional(),
  })
  .strict();
export const revertInput = z.object({device, requestKey: key, expectedHead: hash.nullable(), version: hash}).strict();
/** DEV-44: make a past (or not-in-live) version live again, as a new version on top of live. */
export const restoreInput = z
  .object({
    device,
    requestKey: key,
    version: hash,
    mode: z.enum(['replace', 'merge']).default('replace'),
    expectedLiveVersion: hash.nullable().optional(),
  })
  .strict();
/** DEV-44: what each live move records (cloud_branch_state live_* columns). */
export type LiveKind = 'edit' | 'merge' | 'adopt' | 'generation' | 'restore' | 'revert' | 'markers' | 'legacy';
export type LiveHook = (move: {
  episode: string;
  version: string;
  previous: string | null;
  kind: LiveKind;
  overwrote: Overwrite[];
}) => void;
export const dismissInput = z.object({device, requestKey: key, versions: z.array(hash).min(1).max(100)}).strict();

const short = (value: string) => createHash('sha256').update(value).digest('hex');
const SERVER_NAME = 'Audio Studio';

export class AgentEdits {
  constructor(
    private readonly versions: CloudVersions,
    private readonly db: Database,
    private readonly serverDevice: string,
    /** The paired device name last seen publishing as this sync device, if any. */
    private readonly deviceName: (device: string) => string | null,
    private readonly now: () => number = Date.now,
    /** Round 6: a new version's markers at the times their lines give (marker-anchors.ts), built on `base`. */
    private readonly settle: (episode: string, base: Project | null, project: Project) => Project = (_e, _b, p) => p,
    /** DEV-44: told of every live move this class makes (history stamp, line→take projection). */
    private readonly onLive: LiveHook = () => {},
  ) {}
  /** DEV-44: records a live move made elsewhere (device fast-forward, generation seed, marker follow-up). */
  liveMoved(episode: string, version: string, previous: string | null, kind: LiveKind, overwrote: Overwrite[] = []) {
    this.onLive({episode, version, previous, kind, overwrote});
  }

  // ---- authors and states -------------------------------------------------------------------------------
  private agentLabel(id: string) {
    try {
      return (
        (this.db.query('SELECT label FROM agent_connections WHERE id=?').get(id) as {label: string} | null)?.label ??
        null
      );
    } catch {
      return null;
    }
  }
  /** Who a sync device is: an agent connection, the service itself, or one of the owner's devices. */
  authorFor(device: string): Author {
    if (device === this.serverDevice) return {kind: 'server', id: null, name: SERVER_NAME};
    const label = this.agentLabel(device);
    if (label !== null) return {kind: 'agent', id: device, name: label};
    return {kind: 'owner', id: device, name: this.deviceName(device)};
  }
  private row(version: string) {
    return this.db.query('SELECT * FROM cloud_branch_state WHERE version=?').get(version) as StateRow | null;
  }
  private insert(
    version: string,
    episode: string,
    author: Author,
    state: EditState | null,
    extra: Partial<StateRow> = {},
  ) {
    this.db
      .query(
        'INSERT OR IGNORE INTO cloud_branch_state(version,episode,author_kind,author_id,author_name,state,applied_as,previous,applies,replaced_by,reverted_by,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        version,
        episode,
        author.kind,
        author.id,
        author.name,
        state,
        extra.applied_as ?? null,
        extra.previous ?? null,
        extra.applies ?? null,
        extra.replaced_by ?? null,
        extra.reverted_by ?? null,
        this.now(),
      );
  }
  private set(version: string, fields: Partial<Omit<StateRow, 'version' | 'episode' | 'updated'>>) {
    const entries = Object.entries(fields);
    if (!entries.length) return;
    this.db
      .query(`UPDATE cloud_branch_state SET ${entries.map(([k]) => k + '=?').join(',')},updated=? WHERE version=?`)
      .run(...(entries.map(([, v]) => v) as (string | null)[]), this.now(), version);
  }
  /** States for versions recorded before this table (or by paths that do not record): derived once from the graph. */
  ensure(episode: string, skip?: string) {
    const missing = (
      this.db
        .query(
          'SELECT v.rowid AS sequence,v.id,v.device,v.base FROM cloud_versions v LEFT JOIN cloud_branch_state s ON s.version=v.id WHERE v.episode=? AND s.version IS NULL ORDER BY v.rowid',
        )
        .all(episode) as {sequence: number; id: string; device: string; base: string | null}[]
    ).filter(m => m.id !== skip);
    if (!missing.length) return;
    const head = this.versions.head(episode),
      graph = this.versions.graph(episode),
      inHead = head ? this.versions.ancestors(head, graph) : new Set<string>(),
      newest = new Map<string, string>();
    for (const m of missing) {
      const author = this.authorFor(m.device);
      if (author.kind === 'agent' && !inHead.has(m.id)) newest.set(author.id!, m.id);
    }
    this.db
      .transaction(() => {
        for (const m of missing) {
          const author = this.authorFor(m.device);
          if (inHead.has(m.id)) this.insert(m.id, episode, author, 'applied', {applied_as: m.id, previous: m.base});
          else if (author.kind !== 'agent') this.insert(m.id, episode, author, null);
          else {
            const tip = newest.get(author.id!)!;
            this.insert(m.id, episode, author, tip === m.id ? 'waiting' : 'replaced', {
              replaced_by: tip === m.id ? null : tip,
            });
          }
        }
      })
      .immediate();
  }
  /** A publication by a device or the service: applied when it became the head. */
  recordPublication(version: string, published: boolean) {
    const v = this.versions.get(version);
    this.ensure(v.episode, version);
    if (this.row(version)) return;
    this.insert(
      version,
      v.episode,
      this.authorFor(v.device),
      published ? 'applied' : null,
      published ? {applied_as: version, previous: v.base} : {},
    );
  }
  /** DEV-44: a source archive a device pinned with `/retain`: not an edit, so never listed in History. */
  markRetained(version: string) {
    this.db.query('UPDATE cloud_branch_state SET retained=1 WHERE version=? AND state IS NULL').run(version);
  }
  /** The owner chose a version as the head (Compare → choose). */
  recordChoice(version: string, previous: string | null) {
    const episode = this.versions.episodeOf(version);
    this.ensure(episode);
    if (this.versions.head(episode) !== version) return;
    const row = this.row(version);
    if (row?.state === 'applied' && row.applied_as) return;
    this.markApplied(episode, version, version, previous);
  }
  view(version: string) {
    const row = this.row(version);
    return {
      author: row
        ? {kind: row.author_kind, name: row.author_name}
        : {kind: this.authorFor(this.versions.get(version).device).kind, name: null},
      state: row?.state ?? null,
      appliedAs: row?.applied_as ?? null,
      replacedBy: row?.replaced_by ?? null,
      revertedBy: row?.reverted_by ?? null,
      applies: row?.applies ?? null,
    };
  }
  /** list() items with author, state and whether each is part of the current head. */
  decorate<T extends {version: string}>(episode: string, head: string | null, items: T[]) {
    this.ensure(episode);
    const inHead = head ? this.versions.ancestors(head) : new Set<string>();
    return items.map(item => ({...item, ...this.view(item.version), inHead: inHead.has(item.version)}));
  }

  // ---- applying ------------------------------------------------------------------------------------------
  private load(version: string): Loaded {
    const v = this.versions.get(version),
      document = openDocument(v.snapshot.document);
    return {version, label: v.label, snapshot: v.snapshot, document, project: currentProject(document)};
  }
  private conflictsOf(list: {clip: string; group: string}[], ...projects: Project[]): MergeConflict[] {
    return list.map(c => ({clip: c.clip, what: c.group, label: conflictLabel(c.group, c.clip, ...projects)}));
  }
  /**
   * A merged snapshot on top of `local`'s document: its notes, plus every recording the result needs.
   * `base`: markers equal to it follow their lines (null: every anchored marker; `false`: none, the merged times
   * stay). `review` + `from`: notes merged with `from`'s, whose heard history is imported (studio/sync-history.ts)
   * so every note still names a revision the archive holds.
   */
  private snapshotFor(
    local: Loaded,
    merged: Project,
    label: string,
    sources: Loaded[],
    base: Project | null | false = local.project,
    mergedReview: CloudSnapshot['review'] = local.snapshot.review,
    from?: Loaded,
  ) {
    const settled = base === false ? merged : this.settle(this.versions.episodeOf(local.version), base, merged);
    let onto = local.document,
      review = mergedReview;
    if (from && stableJSON(review) !== stableJSON(local.snapshot.review)) {
      const imported = importBranchHistory(
        local.document,
        from.document,
        review,
        local.snapshot.review,
        from.snapshot.review,
        this.serverDevice,
      );
      onto = imported.document;
      review = imported.review as CloudSnapshot['review'];
    }
    const document = commit(onto, {...settled, showId: local.project.showId}, label, true);
    if (document === local.document && stableJSON(review) === stableJSON(local.snapshot.review)) return null;
    const media = new Map<string, CloudSnapshot['media'][number]>();
    for (const s of sources) for (const m of s.snapshot.media) if (!media.has(m.src)) media.set(m.src, m);
    const needed = snapshotRecordings(document, review);
    return {
      format: 1 as const,
      document: packDocument(document),
      review,
      media: needed.map(n => {
        const m = media.get(n.src);
        if (!m) throw new Error('A recording needed by the merged version is missing.');
        return m;
      }),
    };
  }
  /**
   * The head with `generation`'s re-recorded lines carried onto it (studio/sync-rebase.ts), as a snapshot to
   * publish on the head; `unchanged` when the head already holds them; null when the generation changed more
   * than retakes do, or has no earlier generation to compare with.
   */
  rebasedOnHead(head: string, generation: string): {snapshot: CloudSnapshot; label: string} | 'unchanged' | null {
    const parent = this.versions.get(generation).base;
    if (!parent) return null;
    const p = this.load(parent),
      g = this.load(generation),
      h = this.load(head),
      project = rebaseGeneration(p.project, g.project, h.project);
    if (!project) return null;
    // A retake places no marker: every anchored one follows its line on the rebased clips.
    const snapshot = this.snapshotFor(h, project, g.label, [h, g, p], null);
    return snapshot ? {snapshot, label: g.label} : 'unchanged';
  }
  /**
   * How `tip` would land on `head` right now. `land` (DEV-44, a device's stale publication): the arriving edit
   * lands on live (mergeOntoLive, newer wins). `strict` (legacy Apply and pending): any edit both sides made to
   * one item stops it for the owner to choose, as before DEV-44.
   */
  private assess(episode: string, head: string | null, tip: string, policy: MergePolicy = 'strict'): Assessment {
    if (head === null) return {kind: 'fast-forward'};
    const graph = this.versions.graph(episode);
    if (this.versions.isAncestor(tip, head, graph)) return {kind: 'already', appliedAs: head};
    if (this.versions.isAncestor(head, tip, graph)) return {kind: 'fast-forward'};
    // DEV-44: the version the arriving edit was built on, when it is in live, is the merge base (after
    // criss-cross server merges the lowest common ancestor may not be unique).
    const declared = this.versions.get(tip).base,
      base =
        declared && this.versions.isAncestor(declared, head, graph)
          ? declared
          : this.versions.commonAncestor(head, tip);
    if (!base)
      return {
        kind: 'conflict',
        reason: 'no_shared_base',
        message: 'This edit shares no earlier version with the current one. Compare them to choose.',
        conflicts: [],
      };
    const b = this.load(base),
      h = this.load(head),
      t = this.load(tip);
    try {
      // A late device mix or trim targets the old recording. Its loop clock can silence a
      // replacement piece, so keep the device version for comparison instead of combining them.
      const live = new Map(h.project.segments.map(s => [s.id, s])),
        arriving = new Map(t.project.segments.map(s => [s.id, s]));
      for (const old of b.project.segments) {
        if (old.role !== 'music') continue;
        const now = live.get(old.id),
          edit = arriving.get(old.id);
        if (now && now.assetId !== old.assetId && edit?.assetId !== now.assetId && stableJSON(edit) !== stableJSON(old))
          throw new Error(
            'This edit changes a music clip whose recording was replaced. Compare the versions to choose.',
          );
      }
      if (policy === 'strict') {
        const timeline = mergeTimeline(b.project, h.project, t.project);
        if (!timeline.ready)
          return {
            kind: 'conflict',
            reason: 'overlap',
            message: 'This edit overlaps newer edits. Review it to choose.',
            conflicts: this.conflictsOf(timeline.unresolved, h.project, t.project),
          };
        const snapshot = this.snapshotFor(h, timeline.project, t.label, [h, t, b]);
        if (!snapshot) return {kind: 'already', appliedAs: head};
        return {kind: 'merge', base, snapshot, summaryBase: b.project, tip: t.project, overwrote: []};
      }
      // DEV-44: the arriving edit lands (studio/sync-merge.ts mergeOntoLive); notes merge the same way. Markers
      // live holds where live put them follow their lines; markers the arriving edit moved keep its times.
      const landed = mergeOntoLive(b.project, h.project, t.project),
        review = landReview(b.snapshot.review, h.snapshot.review, t.snapshot.review),
        snapshot = this.snapshotFor(h, landed.project, t.label, [h, t, b], h.project, review, t);
      // Nothing to change (the same edit already reached live another way): still merged, so the arriving
      // version is in live and its device does not open Compare for work that is already live.
      return {
        kind: 'merge',
        base,
        snapshot: snapshot ?? h.snapshot,
        summaryBase: b.project,
        tip: t.project,
        overwrote: landed.overwrote,
      };
    } catch (error) {
      return {kind: 'conflict', reason: 'unmergeable', message: (error as Error).message, conflicts: []};
    }
  }
  /** `tip` (and the same-author attempts it builds on) went into the head as `appliedAs`. */
  private markApplied(episode: string, tip: string, appliedAs: string, previous: string | null) {
    const graph = this.versions.graph(episode),
      ancestors = this.versions.ancestors(tip, graph),
      rows = this.db
        .query("SELECT version FROM cloud_branch_state WHERE episode=? AND state IN ('waiting','replaced','dismissed')")
        .all(episode) as {version: string}[];
    this.db
      .transaction(() => {
        const row = this.row(tip);
        if (!row) this.insert(tip, episode, this.authorFor(this.versions.get(tip).device), 'applied');
        this.set(tip, {state: 'applied', applied_as: appliedAs, previous});
        for (const r of rows)
          if (r.version !== tip && ancestors.has(r.version))
            this.set(r.version, {state: 'applied', applied_as: appliedAs});
      })
      .immediate();
  }
  /**
   * Applies one edit to the current head: a fast-forward, or a clean server merge published with parents
   * [head, tip]. Leaves the head unchanged on a conflict.
   */
  applyOne(episode: string, tip: string, policy: MergePolicy = 'strict') {
    // DEV-44: the head move, its history stamp and the take projection commit together.
    return this.db.transaction(() => this.applyNow(episode, tip, policy)).immediate();
  }
  private applyNow(episode: string, tip: string, policy: MergePolicy) {
    const head = this.versions.head(episode),
      a = this.assess(episode, head, tip, policy),
      label = this.versions.get(tip).label;
    if (a.kind === 'conflict') return {version: tip, label, outcome: 'conflict' as const, ...a, head};
    if (a.kind === 'already') {
      this.markApplied(episode, tip, a.appliedAs, this.row(tip)?.previous ?? null);
      return {version: tip, label, outcome: 'already' as const, appliedAs: a.appliedAs, head};
    }
    if (a.kind === 'fast-forward') {
      if (!this.versions.moveHead(episode, head, tip)) throw new Conflict('The episode changed. Try again.');
      this.markApplied(episode, tip, tip, head);
      this.onLive({episode, version: tip, previous: head, kind: 'edit', overwrote: []});
      return {version: tip, label, outcome: 'fast-forward' as const, appliedAs: tip, head: tip};
    }
    const author = this.authorOf(tip),
      merged = this.versions.publish(
        {
          episode,
          device: this.serverDevice,
          requestKey: `server-sync:apply:${tip}:${head}`,
          base: head,
          parents: [tip],
          label,
          snapshot: a.snapshot,
        },
        true,
        true,
      );
    if (!merged.published) throw new Conflict('The episode changed while this edit merged. Try again.');
    this.insert(merged.version, episode, author, 'applied', {
      applied_as: merged.version,
      previous: head,
      applies: tip,
    });
    this.markApplied(episode, tip, merged.version, head);
    this.onLive({episode, version: merged.version, previous: head, kind: 'merge', overwrote: a.overwrote});
    return {
      version: tip,
      label,
      outcome: 'merged' as const,
      appliedAs: merged.version,
      head: merged.version,
      overwrote: a.overwrote,
    };
  }
  private authorOf(version: string): Author {
    const row = this.row(version);
    return row
      ? {kind: row.author_kind, id: row.author_id, name: row.author_name}
      : this.authorFor(this.versions.get(version).device);
  }

  /**
   * An edit proposed through MCP: recorded as waiting (the author's older never-applied attempts become
   * replaced), then applied at once when `automatic`. A replayed proposal reports its state as it is now.
   */
  propose(version: string, automatic: boolean) {
    const v = this.versions.get(version);
    this.ensure(v.episode, version);
    if (!this.row(version)) {
      const author = this.authorFor(v.device);
      this.db
        .transaction(() => {
          const older = this.db
            .query("SELECT version FROM cloud_branch_state WHERE episode=? AND author_id=? AND state='waiting'")
            .all(v.episode, author.id) as {version: string}[];
          for (const o of older) this.set(o.version, {state: 'replaced', replaced_by: version});
          this.insert(version, v.episode, author, 'waiting');
        })
        .immediate();
      if (automatic) {
        // The edit is saved either way: a failed apply leaves it waiting for the owner, never a lost proposal.
        let result;
        try {
          result = this.applyOne(v.episode, version);
        } catch (error) {
          return {...this.view(version), reason: 'apply_failed', overlaps: [], message: (error as Error).message};
        }
        if (result.outcome === 'conflict')
          return {...this.view(version), reason: result.reason, overlaps: result.conflicts, message: result.message};
      }
    }
    return this.view(version);
  }

  /** DEV-44: whether a retry-safe action (`action`) already has a stored reply under this key. */
  hasAction(episode: string, deviceId: string, requestKey: string, kind: string) {
    return !!this.db
      .query('SELECT 1 FROM cloud_actions WHERE episode=? AND device=? AND key=? AND kind=?')
      .get(episode, deviceId, requestKey, kind);
  }
  /** DEV-44: an author's newer edit landed: its older attempts that never landed are replaced by it. */
  supersede(version: string) {
    const v = this.versions.get(version),
      author = this.authorFor(v.device);
    if (author.kind !== 'agent') return;
    for (const o of this.db
      .query(
        "SELECT version FROM cloud_branch_state WHERE episode=? AND author_id=? AND state='waiting' AND version<>?",
      )
      .all(v.episode, author.id, version) as {version: string}[])
      this.set(o.version, {state: 'replaced', replaced_by: version});
  }

  // ---- owner actions -------------------------------------------------------------------------------------
  action<T>(episode: string, deviceId: string, requestKey: string, kind: string, payload: unknown, run: () => T) {
    const body = JSON.stringify(payload),
      prior = this.db
        .query('SELECT payload,result FROM cloud_actions WHERE episode=? AND device=? AND key=? AND kind=?')
        .get(episode, deviceId, requestKey, kind) as {payload: string; result: string} | null;
    if (prior) {
      if (prior.payload !== body)
        throw new Conflict('This request key already names a different decision.', {code: 'request_key_reused'});
      return {...(JSON.parse(prior.result) as T), replayed: true};
    }
    // DEV-44: what the action changes (live, its stamp, the takes) and its stored reply commit together.
    return this.db
      .transaction(() => {
        const result = run();
        this.db
          .query('INSERT INTO cloud_actions VALUES(?,?,?,?,?,?)')
          .run(episode, deviceId, requestKey, kind, body, JSON.stringify(result));
        return {...result, replayed: false};
      })
      .immediate();
  }
  private expect(episode: string, expected: string | null) {
    if (this.versions.head(episode) !== expected)
      throw new Conflict('The episode changed since you looked. Refresh and try again.', {code: 'stale_head'});
  }
  private waiting(episode: string) {
    return this.db
      .query(
        "SELECT s.version FROM cloud_branch_state s JOIN cloud_versions v ON v.id=s.version WHERE s.episode=? AND s.state='waiting' ORDER BY v.rowid",
      )
      .all(episode)
      .map(r => (r as {version: string}).version);
  }
  private sequence(version: string) {
    return (this.db.query('SELECT rowid AS n FROM cloud_versions WHERE id=?').get(version) as {n: number}).n;
  }

  /** Waiting edits grouped by author, each with a plain summary and whether it applies cleanly right now. */
  pending(episode: string) {
    this.ensure(episode);
    const head = this.versions.head(episode),
      waiting = this.waiting(episode),
      current = head && waiting.length ? this.load(head).project : null,
      groups = new Map<
        string,
        {author: {kind: AuthorKind; name: string | null}; earlierAttempts: number; items: unknown[]}
      >();
    for (const version of waiting) {
      const row = this.row(version)!,
        v = this.versions.get(version),
        a = this.assess(episode, head, version),
        tip = this.load(version).project;
      let summary: string;
      if (a.kind === 'merge') summary = changeSummary(a.summaryBase, a.tip);
      else if (a.kind === 'already') summary = 'Already in the current version';
      else if (a.kind === 'fast-forward' && current) summary = changeSummary(current, tip);
      else {
        const base = v.base ? currentProject(openDocument(this.versions.get(v.base).snapshot.document)) : current;
        summary = base ? changeSummary(base, tip) : 'New episode version';
      }
      const groupKey = row.author_kind + ':' + (row.author_id ?? ''),
        group = groups.get(groupKey) ?? {
          author: {kind: row.author_kind, name: row.author_name},
          earlierAttempts: (
            this.db
              .query(
                "SELECT COUNT(*) AS n FROM cloud_branch_state WHERE episode=? AND author_id IS ? AND state='replaced'",
              )
              .get(episode, row.author_id) as {n: number}
          ).n,
          items: [],
        };
      group.items.push({
        version,
        label: v.label,
        created: v.created,
        summary,
        applies: a.kind === 'conflict' ? 'conflict' : a.kind === 'merge' ? 'clean' : a.kind,
        reason: a.kind === 'conflict' ? a.reason : null,
        conflicts: a.kind === 'conflict' ? a.conflicts : [],
      });
      groups.set(groupKey, group);
    }
    const list = [...groups.values()];
    return {head, count: list.reduce((n, g) => n + g.items.length, 0), groups: list};
  }

  /** Applies listed (or all) waiting edits, oldest first, stopping at the first that overlaps. */
  apply(episode: string, value: unknown) {
    const v = applyInput.parse(value);
    this.ensure(episode);
    return this.action(episode, v.device, v.requestKey, 'apply', v, () => {
      this.expect(episode, v.expectedHead);
      const wanted = v.versions ?? this.waiting(episode);
      for (const version of wanted)
        if (this.versions.episodeOf(version) !== episode)
          throw new Invalid('A listed edit belongs to another episode.', {code: 'wrong_episode'});
      const order = [...new Set(wanted)].sort((a, b) => this.sequence(a) - this.sequence(b)),
        applied: {version: string; label: string; appliedAs: string; how: string}[] = [];
      let stopped: {
        version: string;
        label: string;
        reason: string;
        message: string;
        conflicts: MergeConflict[];
      } | null = null;
      for (const version of order) {
        if (this.row(version)?.state === 'applied') {
          applied.push({
            version,
            label: this.versions.get(version).label,
            appliedAs: this.row(version)!.applied_as ?? version,
            how: 'already',
          });
          continue;
        }
        const result = this.applyOne(episode, version);
        if (result.outcome === 'conflict') {
          stopped = {
            version,
            label: result.label,
            reason: result.reason,
            message: result.message,
            conflicts: result.conflicts,
          };
          break;
        }
        applied.push({version, label: result.label, appliedAs: result.appliedAs, how: result.outcome});
      }
      const done = new Set([...applied.map(a => a.version), ...(stopped ? [stopped.version] : [])]);
      return {
        head: this.versions.head(episode),
        applied: applied.map(a => ({...a, author: this.view(a.version).author})),
        stopped: stopped && {...stopped, author: this.view(stopped.version).author},
        remaining: order.filter(version => !done.has(version)),
      };
    });
  }

  /**
   * Reverts one applied change by an inverse three-way merge onto the current head: base = the change,
   * local = the head, remote = what came before the change. Published when clean; else the overlap is returned.
   */
  revert(episode: string, value: unknown, ownerName: string | null, by?: Author) {
    const v = revertInput.parse(value);
    this.ensure(episode);
    return this.action(episode, v.device, v.requestKey, 'revert', v, () => {
      this.expect(episode, v.expectedHead);
      if (this.versions.episodeOf(v.version) !== episode)
        throw new Invalid('This change belongs to another episode.', {code: 'wrong_episode'});
      const head = this.versions.head(episode),
        row = this.row(v.version),
        change = row?.applied_as ?? v.version;
      if (!head || !this.versions.isAncestor(change, head) || row?.state === 'reverted')
        throw new Invalid('This change is not part of the current version.', {code: 'not_applied', status: 422});
      const meta = this.versions.get(change),
        before = this.row(change)?.previous ?? meta.base ?? meta.parents[0] ?? null;
      if (!before) throw new Invalid('Nothing came before this change.', {code: 'nothing_before', status: 422});
      const c = this.load(change),
        h = this.load(head),
        p = this.load(before),
        label = `Revert: ${this.versions.get(v.version).label}`.slice(0, 160);
      let timeline;
      try {
        timeline = mergeTimeline(c.project, h.project, p.project);
      } catch (error) {
        return {
          reverted: false,
          head,
          version: null,
          reason: 'unmergeable',
          message: (error as Error).message,
          conflicts: [],
        };
      }
      if (!timeline.ready)
        return {
          reverted: false,
          head,
          version: null,
          reason: 'overlap',
          message: 'Later edits changed the same clips. Compare to choose.',
          conflicts: this.conflictsOf(timeline.unresolved, h.project, p.project),
        };
      const snapshot = this.snapshotFor(h, timeline.project, label, [h, p, c]);
      if (!snapshot)
        throw new Invalid('The current version already has this change undone.', {code: 'no_change', status: 422});
      const published = this.versions.publish(
        {
          episode,
          device: this.serverDevice,
          requestKey: 'server-sync:revert:' + short(v.device + ':' + v.requestKey),
          base: head,
          label,
          snapshot,
        },
        true,
        true,
      );
      if (!published.published) throw new Conflict('The episode changed while reverting. Try again.');
      this.insert(published.version, episode, by ?? {kind: 'owner', id: v.device, name: ownerName}, 'applied', {
        applied_as: published.version,
        previous: head,
        applies: change,
      });
      const carried = this.db
        .query('SELECT version FROM cloud_branch_state WHERE episode=? AND (applied_as=? OR version=?)')
        .all(episode, change, change) as {version: string}[];
      for (const r of carried) this.set(r.version, {state: 'reverted', reverted_by: published.version});
      this.onLive({episode, version: published.version, previous: head, kind: 'revert', overwrote: []});
      return {
        reverted: true,
        head: published.version,
        version: published.version,
        reason: null,
        message: '',
        conflicts: [],
      };
    });
  }

  /**
   * DEV-44: makes a past or not-in-live version live again as a new version on top of live (live never jumps
   * back, so devices only fast-forward). replace: that version's timeline, keeping live's notes; merge: that
   * version's changes merged onto live as an arriving edit. A result equal to live is `changed: false`.
   */
  restore(episode: string, value: unknown, by: Author) {
    const v = restoreInput.parse(value);
    this.ensure(episode);
    return this.action(episode, v.device, v.requestKey, 'restore', v, () => {
      if (v.expectedLiveVersion !== undefined) this.expect(episode, v.expectedLiveVersion);
      if (this.versions.episodeOf(v.version) !== episode)
        throw new Invalid('This version belongs to another episode.', {code: 'wrong_episode'});
      const head = this.versions.head(episode),
        wanted = this.load(v.version),
        label = `Restore: ${wanted.label}`.slice(0, 160);
      if (!head) throw new Conflict('This episode has no live version yet.', {code: 'not_ready'});
      const h = this.load(head);
      let snapshot: CloudSnapshot | null,
        overwrote: Overwrite[] = [];
      // Live already plays that timeline (restoring live itself, or a copy of it): nothing to do.
      if (v.mode === 'replace' && historyContent(wanted.project) === historyContent(h.project))
        return {changed: false, liveVersion: head, version: null, overwrote: []};
      // Replace plays that version as it was, its marker times included; live's notes stay.
      if (v.mode === 'replace') snapshot = this.snapshotFor(h, wanted.project, label, [h, wanted], false);
      else {
        const base = this.versions.commonAncestor(head, v.version);
        if (!base)
          throw new Invalid('This version shares no earlier version with live. Restore it with mode replace.', {
            code: 'no_shared_base',
            status: 422,
          });
        const b = this.load(base);
        let landed;
        try {
          landed = mergeOntoLive(b.project, h.project, wanted.project);
        } catch (error) {
          throw new Invalid((error as Error).message + ' Restore it with mode replace instead.', {
            code: 'unmergeable',
            status: 422,
          });
        }
        overwrote = landed.overwrote;
        // That version's notes merge too (one note changed on both sides: the restored version's).
        const review = landReview(b.snapshot.review, h.snapshot.review, wanted.snapshot.review);
        snapshot = this.snapshotFor(h, landed.project, label, [h, wanted, b], h.project, review, wanted);
      }
      if (!snapshot) return {changed: false, liveVersion: head, version: null, overwrote: []};
      const published = this.versions.publish(
        {
          episode,
          device: this.serverDevice,
          requestKey: 'server-sync:restore:' + short(v.device + ':' + v.requestKey),
          base: head,
          // A version not in live becomes part of it (its device's copy is then published, not set aside).
          parents: this.versions.isAncestor(v.version, head) ? [] : [v.version],
          label,
          snapshot,
        },
        true,
        true,
      );
      if (!published.published) throw new Conflict('The episode changed while restoring. Try again.');
      this.insert(published.version, episode, by, 'applied', {
        applied_as: published.version,
        previous: head,
        applies: v.version,
      });
      this.onLive({episode, version: published.version, previous: head, kind: 'restore', overwrote});
      return {changed: true, liveVersion: published.version, version: published.version, overwrote};
    });
  }

  /** The owner declines waiting (or replaced) edits; they stay in history. */
  dismiss(episode: string, value: unknown) {
    const v = dismissInput.parse(value);
    this.ensure(episode);
    return this.action(episode, v.device, v.requestKey, 'dismiss', v, () => {
      const dismissed: string[] = [];
      for (const version of v.versions) {
        if (this.versions.episodeOf(version) !== episode)
          throw new Invalid('A listed edit belongs to another episode.', {code: 'wrong_episode'});
        const state = this.row(version)?.state;
        if (state === 'waiting' || state === 'replaced') {
          this.set(version, {state: 'dismissed'});
          dismissed.push(version);
        }
      }
      return {head: this.versions.head(episode), dismissed};
    });
  }
}

/** DEV-44: notes of an arriving edit merged onto live's: the arriving side wins where both changed one note. */
function landReview(base: CloudSnapshot['review'], live: CloudSnapshot['review'], tip: CloudSnapshot['review']) {
  const first = mergeReview(base, live, tip);
  if (first.ready) return first.review;
  const choices: Record<string, 'remote' | 'both'> = {};
  // One note edited on both sides is one note: the arriving edit's (never two copies of it).
  for (const c of first.conflicts) choices[c.id] = 'remote';
  return mergeReview(base, live, tip, choices).review;
}
