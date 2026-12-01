import {Database} from 'bun:sqlite';
import {createHash, randomBytes} from 'node:crypto';
import {z} from 'zod';
import {addAgentConnectionAutoApply, addAgentConnectionResources} from './migrations';
import {ResourceIndex, resourceScopeInput, storedResourceScope, viewScope, type ResourceScope} from './resource-scope';
export const agentScope = z.enum(['read', 'propose', 'generate']);
export type AgentScope = z.infer<typeof agentScope>;
/** `resources` absent or null = every show (SEC-7). */
const input = z
  .object({
    label: z.string().trim().min(1).max(100),
    scopes: z.array(agentScope).min(1).max(3),
    days: z.number().int().min(1).max(90).default(30),
    resources: resourceScopeInput.nullable().optional(),
    /** "Apply edits automatically": the connection's cloud edits move the published head (default on). */
    autoApply: z.boolean().default(true),
  })
  .strict();
type Row = {
  id: string;
  label: string;
  digest: string;
  scopes: string;
  created: number;
  expires: number;
  revoked: number;
  resources: string | null;
  auto_apply?: number;
};
/** `resources` is null (or absent, for principals built elsewhere) when the credential may use every show. */
export type AgentPrincipal = {
  kind: 'agent';
  id: string;
  label: string;
  scopes: AgentScope[];
  resources?: ResourceScope | null;
  /** "Apply edits automatically"; absent (principals built elsewhere) counts as on, the default. */
  autoApply?: boolean;
};
export class AgentTokens {
  private readonly index: ResourceIndex;
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
    index?: ResourceIndex,
  ) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS agent_connections(id TEXT PRIMARY KEY,label TEXT NOT NULL,digest TEXT UNIQUE NOT NULL,scopes TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL)',
    );
    addAgentConnectionResources(db);
    addAgentConnectionAutoApply(db);
    this.index = index ?? new ResourceIndex(db);
  }
  private resources(row: Row): ResourceScope | null {
    return row.resources === null ? null : storedResourceScope.parse(JSON.parse(row.resources));
  }
  private view(row: Row) {
    const resources = this.resources(row);
    return {
      id: row.id,
      label: row.label,
      scopes: JSON.parse(row.scopes) as AgentScope[],
      resources: resources && viewScope(resources),
      created: row.created,
      expires: row.expires,
      revoked: !!row.revoked,
      autoApply: row.auto_apply !== 0,
    };
  }
  /** The credential is returned only from this owner operation, never from list/status. Resource ids must exist. */
  issue(value: unknown) {
    const v = input.parse(value),
      id = crypto.randomUUID(),
      token = 'mcp_' + randomBytes(32).toString('base64url'),
      digest = createHash('sha256').update(token).digest('hex'),
      created = this.now(),
      scopes = [...new Set(['read' as const, ...v.scopes])].sort();
    const resources = v.resources ? this.index.normalize(v.resources) : null;
    this.db
      .query(
        'INSERT INTO agent_connections(id,label,digest,scopes,created,expires,revoked,resources,auto_apply) VALUES (?,?,?,?,?,?,0,?,?)',
      )
      .run(
        id,
        v.label,
        digest,
        JSON.stringify(scopes),
        created,
        created + v.days * 86400000,
        resources && JSON.stringify(resources),
        v.autoApply ? 1 : 0,
      );
    return {connection: this.view(this.db.query('SELECT * FROM agent_connections WHERE id=?').get(id) as Row), token};
  }
  list() {
    return (this.db.query('SELECT * FROM agent_connections ORDER BY created DESC,rowid DESC').all() as Row[]).map(row =>
      this.view(row),
    );
  }
  revoke(id: string) {
    z.string().uuid().parse(id);
    const result = this.db.query('UPDATE agent_connections SET revoked=1 WHERE id=?').run(id);
    if (!result.changes) throw new Error('Agent connection was not found.');
  }
  /** The owner's "Apply edits automatically" switch for one connection. */
  setAutoApply(id: string, on: boolean) {
    z.string().uuid().parse(id);
    const result = this.db.query('UPDATE agent_connections SET auto_apply=? WHERE id=?').run(on ? 1 : 0, id);
    if (!result.changes) throw new Error('Agent connection was not found.');
    return this.view(this.db.query('SELECT * FROM agent_connections WHERE id=?').get(id) as Row);
  }
  verify(token: string): AgentPrincipal | null {
    if (!/^mcp_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const digest = createHash('sha256').update(token).digest('hex'),
      row = this.db.query('SELECT * FROM agent_connections WHERE digest=?').get(digest) as Row | null;
    if (!row || row.revoked || row.expires <= this.now()) return null;
    const scopes = z.array(agentScope).parse(JSON.parse(row.scopes));
    return {
      kind: 'agent',
      id: row.id,
      label: row.label,
      scopes,
      resources: this.resources(row),
      autoApply: row.auto_apply !== 0,
    };
  }
}
