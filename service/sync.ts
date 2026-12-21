import {SYNC_ARCHIVE_BYTES, syncArchiveLimitMessage} from '../studio/sync-limits';
/** Immutable episode branches with explicit publication and retry-safe head decisions. */
import {Database} from 'bun:sqlite';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {stableJSON} from '../studio/stable-json';
import {cloudHash, validateCloudSnapshot, type CloudSnapshot} from '../studio/sync-format';
import {addAgentEditTables} from './migrations';
const id = z.string().uuid(),
  key = z.string().min(1).max(160);
export const syncPublication = z
  .object({
    episode: id,
    device: id,
    requestKey: key,
    label: z.string().min(1).max(160).default('Saved episode'),
    base: cloudHash.nullable(),
    parents: z.array(cloudHash).max(64).default([]),
    snapshot: z.unknown(),
  })
  .strict();
const selection = z
  .object({episode: id, device: id, requestKey: key, wanted: cloudHash, expectedHead: cloudHash.nullable()})
  .strict();
type Row = {
  id: string;
  episode: string;
  device: string;
  base: string | null;
  parents: string;
  body: string;
  created: number;
  label: string;
  sequence?: number;
};
const digest = (body: string) => createHash('sha256').update(body).digest('hex');
export class CloudVersions {
  constructor(
    readonly db: Database,
    private readonly assertEpisode: (episode: string) => void,
    private readonly assertAudio: (hash: string, bytes: number, duration: number) => void,
    private readonly now: () => number = Date.now,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS cloud_versions(id TEXT PRIMARY KEY,episode TEXT NOT NULL,device TEXT NOT NULL,base TEXT,parents TEXT NOT NULL,body TEXT NOT NULL,created INTEGER NOT NULL,label TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS cloud_heads(episode TEXT PRIMARY KEY,version TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS cloud_requests(episode TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(episode,device,key));
  CREATE TABLE IF NOT EXISTS cloud_retired(episode TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,kind TEXT NOT NULL,PRIMARY KEY(episode,device,key,kind));
  CREATE TABLE IF NOT EXISTS cloud_choices(episode TEXT NOT NULL,device TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(episode,device,key));`);
    addAgentEditTables(db);
  }
  /** For the owner library, which already filters deleted episodes in Production.list(). */
  episodesWithHead() {
    const rows = this.db.query('SELECT episode FROM cloud_heads').all() as {episode: string}[];
    return new Set(rows.map(row => row.episode));
  }
  head(episode: string) {
    this.assertEpisode(id.parse(episode));
    return (
      (this.db.query('SELECT version FROM cloud_heads WHERE episode=?').get(episode) as {version: string} | null)
        ?.version ?? null
    );
  }
  private meta(version: string) {
    const row = this.db
      .query('SELECT id,episode,device,base,parents,created,label FROM cloud_versions WHERE id=?')
      .get(cloudHash.parse(version)) as Omit<Row, 'body'> | null;
    if (!row) throw new Error('Cloud version not found. Both existing branches are unchanged.');
    this.assertEpisode(row.episode);
    return row;
  }
  private row(version: string) {
    const row = this.db
      .query('SELECT rowid AS sequence,* FROM cloud_versions WHERE id=?')
      .get(cloudHash.parse(version)) as Row | null;
    if (!row) throw new Error('Cloud version not found. Both existing branches are unchanged.');
    this.assertEpisode(row.episode);
    return row;
  }
  get(version: string) {
    const row = this.row(version);
    return {
      version: row.id,
      episode: row.episode,
      device: row.device,
      base: row.base,
      parents: JSON.parse(row.parents) as string[],
      label: row.label,
      created: row.created,
      snapshot: JSON.parse(row.body) as CloudSnapshot,
    };
  }
  list(episode: string, before = Number.MAX_SAFE_INTEGER) {
    this.assertEpisode(id.parse(episode));
    if (!Number.isSafeInteger(before) || before < 1) throw new Error('Invalid cloud version page.');
    const head = this.head(episode),
      rows = this.db
        .query(
          'SELECT rowid AS sequence,id,episode,device,base,parents,created,label FROM cloud_versions WHERE episode=? AND rowid<? ORDER BY rowid DESC LIMIT 101',
        )
        .all(episode, before) as Row[];
    return {
      head,
      items: rows.slice(0, 100).map(row => ({
        version: row.id,
        device: row.device,
        base: row.base,
        parents: JSON.parse(row.parents) as string[],
        label: row.label,
        created: row.created,
        published: head === row.id,
      })),
      hasMore: rows.length > 100,
      next: rows.slice(0, 100).at(-1)?.sequence ?? before,
    };
  }
  /** `internal` (server) publications may also seed an episode that has no head yet, whatever their base. */
  publish(value: unknown, mayPublish: boolean, internal = false) {
    const v = syncPublication.parse(value);
    if (v.requestKey.startsWith('server-sync:') && !internal)
      throw new Error('Server sync request identities are reserved.');
    this.assertEpisode(v.episode);
    const body = stableJSON(v.snapshot);
    if (Buffer.byteLength(body, 'utf8') > SYNC_ARCHIVE_BYTES) throw new Error(syncArchiveLimitMessage);
    const parents = [...new Set([...(v.base ? [v.base] : []), ...v.parents])].sort(),
      payload = JSON.stringify([v.episode, v.device, v.base, parents, body, v.label, mayPublish]),
      version = digest(JSON.stringify([v.episode, v.device, v.base, parents, body, v.label]));
    const prior = this.db
      .query('SELECT payload,version FROM cloud_requests WHERE episode=? AND device=? AND key=?')
      .get(v.episode, v.device, v.requestKey) as {payload: string; version: string} | null;
    if (prior) {
      if (prior.payload !== payload) throw new Error('This publication identity already names different work.');
      return this.result(prior.version);
    }
    const {snapshot} = validateCloudSnapshot(v.snapshot, v.episode);
    for (const audio of snapshot.media) this.assertAudio(audio.hash, audio.bytes, audio.duration);
    return this.db
      .transaction(() => {
        const previous = this.db
          .query('SELECT payload,version FROM cloud_requests WHERE episode=? AND device=? AND key=?')
          .get(v.episode, v.device, v.requestKey) as {payload: string; version: string} | null;
        if (previous) {
          if (previous.payload !== payload) throw new Error('This publication identity already names different work.');
          return this.result(previous.version);
        }
        this.assertNotRetired(v.episode, v.device, v.requestKey, 'publish');
        for (const parent of parents)
          if (this.meta(parent).episode !== v.episode) throw new Error('A cloud parent belongs to another episode.');
        const collision = this.db.query('SELECT * FROM cloud_versions WHERE id=?').get(version) as Row | null;
        if (collision && (collision.body !== body || collision.parents !== JSON.stringify(parents)))
          throw new Error('Cloud version identity collision.');
        this.db
          .query('INSERT OR IGNORE INTO cloud_versions VALUES(?,?,?,?,?,?,?,?)')
          .run(version, v.episode, v.device, v.base, JSON.stringify(parents), body, this.now(), v.label);
        this.db
          .query('INSERT INTO cloud_requests VALUES(?,?,?,?,?)')
          .run(v.episode, v.device, v.requestKey, payload, version);
        const head = this.head(v.episode);
        if (mayPublish && (head === v.base || (internal && head === null)))
          this.db.query('INSERT OR REPLACE INTO cloud_heads VALUES(?,?)').run(v.episode, version);
        return this.result(version);
      })
      .immediate();
  }
  request(episode: string, device: string, key: string) {
    this.assertEpisode(id.parse(episode));
    const row = this.db
      .query('SELECT version FROM cloud_requests WHERE episode=? AND device=? AND key=?')
      .get(episode, device, key) as {version: string} | null;
    return row ? this.result(row.version) : null;
  }
  private assertNotRetired(episode: string, device: string, key: string, kind: string) {
    if (
      this.db
        .query('SELECT 1 FROM cloud_retired WHERE episode=? AND device=? AND key=? AND kind=?')
        .get(episode, device, key, kind)
    )
      throw new Error('This request was retired before publication. Prepare a new snapshot.');
  }
  /** An absent request is fenced in the same transaction as the lookup. A delayed original can never publish afterward. */
  resolve(value: unknown) {
    const v = z
      .object({episode: id, device: id, requestKey: key, kind: z.enum(['publish', 'choose'])})
      .strict()
      .parse(value);
    this.assertEpisode(v.episode);
    return this.db
      .transaction(() => {
        const table = v.kind === 'publish' ? 'cloud_requests' : 'cloud_choices',
          row = this.db
            .query(`SELECT version FROM ${table} WHERE episode=? AND device=? AND key=?`)
            .get(v.episode, v.device, v.requestKey) as {version: string} | null;
        if (row) return {...this.result(row.version), arrived: true, retired: false};
        this.db
          .query('INSERT OR IGNORE INTO cloud_retired VALUES(?,?,?,?)')
          .run(v.episode, v.device, v.requestKey, v.kind);
        return {arrived: false, retired: true, head: this.head(v.episode)};
      })
      .immediate();
  }
  /**
   * DEV-44: `published` means "in the live episode": live itself or one of its ancestors (an edit the service
   * merged onto live, then live moved on). Installed apps read it after publish, a same-key retry and /resolve;
   * a false would open Compare for work that is already live.
   */
  result(version: string) {
    const row = this.meta(version),
      head = this.head(row.episode),
      inLive = head === version || (head !== null && this.isAncestor(version, head));
    return {
      version,
      head,
      published: inLive,
      conflict: !inLive,
      retained: true,
      created: row.created,
    };
  }
  choose(value: unknown) {
    const v = selection.parse(value);
    this.assertEpisode(v.episode);
    const payload = JSON.stringify(v);
    return this.db
      .transaction(() => {
        const previous = this.db
          .query('SELECT payload,version FROM cloud_choices WHERE episode=? AND device=? AND key=?')
          .get(v.episode, v.device, v.requestKey) as {payload: string; version: string} | null;
        if (previous) {
          if (previous.payload !== payload)
            throw new Error('This branch choice identity already names a different decision.');
          return this.result(previous.version);
        }
        this.assertNotRetired(v.episode, v.device, v.requestKey, 'choose');
        if (this.meta(v.wanted).episode !== v.episode)
          throw new Error('The selected cloud branch belongs to another episode.');
        if (this.head(v.episode) !== v.expectedHead)
          throw new Error('Cloud changed again. Compare the new branch before publishing.');
        this.db.query('INSERT OR REPLACE INTO cloud_heads VALUES(?,?)').run(v.episode, v.wanted);
        this.db
          .query('INSERT INTO cloud_choices VALUES(?,?,?,?,?)')
          .run(v.episode, v.device, v.requestKey, payload, v.wanted);
        return this.result(v.wanted);
      })
      .immediate();
  }
  episodeOf(version: string) {
    return this.meta(version).episode;
  }
  /**
   * Server-recorded generations of an episode (request keys `server-sync:generation:REVISION:…`), oldest first.
   * Only the service can use that reserved prefix, so these are exactly the generated-performance versions.
   */
  generations(episode: string) {
    const rows = this.db
        .query("SELECT key,version FROM cloud_requests WHERE episode=? AND key LIKE 'server-sync:generation:%'")
        .all(episode) as {key: string; version: string}[],
      byVersion = new Map<string, number>();
    for (const row of rows) {
      const revision = Number(row.key.split(':')[2]);
      if (!Number.isSafeInteger(revision)) continue;
      byVersion.set(row.version, Math.min(revision, byVersion.get(row.version) ?? revision));
    }
    return [...byVersion].map(([version, revision]) => ({version, revision})).sort((a, b) => a.revision - b.revision);
  }
  /**
   * Parents of every version of an episode. A generation recorded without a parent (before generations were
   * linked) gets the newest earlier generation as its parent, so retakes share a base with the head.
   */
  graph(episode: string) {
    const parents = new Map<string, string[]>();
    for (const row of this.db.query('SELECT id,parents FROM cloud_versions WHERE episode=?').all(episode) as {
      id: string;
      parents: string;
    }[])
      parents.set(row.id, JSON.parse(row.parents) as string[]);
    const generations = this.generations(episode);
    generations.forEach((g, i) => {
      const earlier = generations
        .slice(0, i)
        .reverse()
        .find(e => e.version !== g.version);
      if (earlier && parents.get(g.version)?.length === 0) parents.set(g.version, [earlier.version]);
    });
    return parents;
  }
  /** Every ancestor of `roots` (themselves included). */
  ancestors(roots: string | string[], graph?: Map<string, string[]>) {
    const list = typeof roots === 'string' ? [roots] : roots;
    if (!list.length) return new Set<string>();
    const parents = graph ?? this.graph(this.meta(list[0]).episode),
      seen = new Set<string>(),
      queue = [...list];
    for (let i = 0; i < queue.length; i++) {
      const next = queue[i];
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(parents.get(next) ?? []));
    }
    return seen;
  }
  /** Whether `older` is `newer` or one of its ancestors. */
  isAncestor(older: string, newer: string, graph?: Map<string, string[]>) {
    return this.ancestors(newer, graph).has(older);
  }
  /** Moves the head only if it is still `expected`. */
  moveHead(episode: string, expected: string | null, to: string) {
    return this.db
      .transaction(() => {
        if (this.meta(to).episode !== episode) throw new Error('The selected cloud branch belongs to another episode.');
        if (this.head(episode) !== expected) return false;
        this.db.query('INSERT OR REPLACE INTO cloud_heads VALUES(?,?)').run(episode, to);
        return true;
      })
      .immediate();
  }
  commonAncestor(a: string | string[], b: string) {
    const roots = typeof a === 'string' ? [cloudHash.parse(a)] : z.array(cloudHash).min(1).max(65).parse(a),
      first = this.meta(roots[0]),
      second = this.meta(b);
    if (first.episode !== second.episode || roots.some(root => this.meta(root).episode !== first.episode))
      throw new Error('Only branches of the same episode can merge.');
    const graph = this.graph(first.episode),
      get = (id: string) => graph.get(id) ?? [],
      left = this.ancestors(roots, graph),
      right = this.ancestors(b, graph),
      common = new Set([...left].filter(id => right.has(id))),
      older = new Set<string>(),
      visited = new Set<string>(),
      queue = [...common].flatMap(get);
    for (let i = 0; i < queue.length; i++) {
      const next = queue[i];
      if (visited.has(next)) continue;
      visited.add(next);
      if (common.has(next)) older.add(next);
      queue.push(...get(next));
    }
    const lowest = [...common].filter(id => !older.has(id));
    return lowest.length === 1 ? lowest[0] : null;
  }
}
