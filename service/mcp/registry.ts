/**
 * MCP tool registry (ARCH-1, ARCH-2, MCP-2, MCP-3). Each tool's zod schema is the single source of
 * its advertised JSON Schema, its argument validation and (with `access`) its scope check. Read
 * tools also declare an `output` schema, advertised as `outputSchema` and returned as
 * `structuredContent`.
 */
import {z} from 'zod/v4';
import {GAIN_LIMIT, MAX_MASTER_DB, MAX_SPLICE, MIN_MASTER_DB} from '../../studio/mix-controls';
import type {ZodError} from 'zod';
import {ProtocolError, ProtocolErrorCode, type CallToolResult, type Tool} from '@modelcontextprotocol/server';
import type {AgentPrincipal, AgentScope} from '../agent-tokens';
import {Forbidden, Invalid, toMcpResult} from '../errors';
import {callerScope, outOfScope, type ResourceIndex, type ScopeTarget} from '../resource-scope';
import {agentArchivedError} from '../episode-archive';

export {z};
export type ToolAccess = AgentScope | 'owner';
export type ToolContext = {owner: boolean; principal: AgentPrincipal | null; requestId: string};
/**
 * Which show a call touches, for resource-scoped agent credentials (SEC-7). Required for every
 * non-owner tool (the registry refuses to start otherwise):
 * - a resolver from the validated, canonical arguments to one or more targets (all must be in scope);
 * - `'global'` for tools not tied to a show (provider capabilities, the Fish voice library, music);
 * - `'filtered'` for list tools whose handler narrows results with `callerScope(context)`.
 */
export type ArchivedRule = 'refused' | 'allowed' | 'none';
export type ToolScope<A = any> = 'global' | 'filtered' | ((args: A) => ScopeTarget | readonly ScopeTarget[]);
type InputSchema = z.ZodObject;
type Shape = z.ZodRawShape;
/** Arguments still accepted for one release but no longer advertised (MCP-3). */
export type Deprecated<L extends Shape = Shape> = {
  /** Old argument name → canonical name. The old name is renamed before validation. */
  aliases?: Record<string, string>;
  /** Old optional parameters (for example offset pagination), validated but not advertised. */
  params?: L;
  /** Why/what instead, appended to the description, e.g. "`before` → use `cursor`". */
  notes?: string[];
};
export type ToolDefinition<S extends InputSchema = InputSchema, L extends Shape = Shape> = {
  name: string;
  description: string;
  /** `owner` tools are never listed for or callable by agent tokens; a scope must be in the token. */
  access: ToolAccess;
  /** Resource scope resolution (see `ToolScope`); owner-only tools need none. */
  scope?: ToolScope<z.output<S>>;
  /**
   * DEV-43: what an agent call does to an archived episode. Required for every `propose` and `generate`
   * tool (the registry refuses to start otherwise), so a new write tool must be classified:
   * - `'refused'`: agents get `episode_archived` when any scope target is an archived episode;
   * - `'allowed'`: stated exceptions (archive itself, delete, review notes, repairs, cancelling);
   * - `'none'`: not tied to an episode (shows, music, voices, uploads).
   * Paid work is also refused for every caller inside its enqueue transaction (episode-archive.ts).
   */
  archived?: ArchivedRule;
  input: S;
  /** Structured result of a successful call (advertised as `outputSchema`). Use loose objects. */
  output?: z.ZodObject;
  deprecated?: Deprecated<L>;
  /**
   * Text payload for clients that read only the text block, when it predates `output` (for example
   * a bare array). A non-null `nextCursor` is then added as a second text block.
   */
  legacyText?: (result: any) => unknown;
  annotations?: Tool['annotations'];
  handler: (args: z.output<S> & Partial<z.output<z.ZodObject<L>>>, context: ToolContext) => unknown;
};
/** Declares a tool; the handler receives arguments already validated by `input` (plus deprecated params). */
export function defineTool<S extends InputSchema, L extends Shape = {}>(
  definition: ToolDefinition<S, L>,
): ToolDefinition {
  return definition as unknown as ToolDefinition;
}

/** Shared argument schemas. `uuid` accepts any hex 8-4-4-4-12 identifier, matching the domain validators. */
export const uuid = () => z.guid();
export const sha256 = () => z.string().regex(/^[a-f0-9]{64}$/);
/** A JSON object with arbitrary members (`{type:'object'}`). */
export const anyObject = () => z.record(z.string(), z.unknown());
/** Gain, timing, remove, automation, duck, master and crossfade operations shared by agent proposals and cloud branches. */
const sharedEditOperations = () =>
  [
    z
      .object({
        kind: z.literal('gain'),
        clip: z.string(),
        gain: z.number().min(0).max(GAIN_LIMIT).describe('Linear clip gain: 0 to 3.981 (+12 dB); 1 is unity.'),
      })
      .strict(),
    z
      .object({
        kind: z.literal('timing'),
        clip: z.string(),
        start: z.number().min(0),
        sourceStart: z.number().min(0),
        sourceEnd: z.number().min(0),
      })
      .strict(),
    z.object({kind: z.literal('remove'), clip: z.string()}).strict(),
    z
      .object({
        kind: z.literal('automation'),
        clip: z.string(),
        automation: z
          .array(
            z
              .object({
                at: z
                  .number()
                  .min(0)
                  .max(7200)
                  .describe(
                    'Seconds from where this clip starts on the timeline (0 = its start), also for split and loop pieces and after timing moves. Stored on the clip’s mix clock as at + mix.clock.offset; do not add the offset yourself.',
                  ),
                gainDb: z.number().min(-60).max(12).describe('Level to reach, in dB relative to the clip gain.'),
                ramp: z.number().min(0).max(60).describe('Seconds to ramp there, linear in dB.'),
              })
              .strict(),
          )
          .max(256)
          .describe('Replaces the clip’s volume moves (swells and dips), in time order; [] clears them.'),
      })
      .strict(),
    z
      .object({
        kind: z.literal('duck'),
        clip: z
          .string()
          .optional()
          .describe(
            'One placed music clip (role music). An un-ducked clip starts from floor 0.25, attack 0.2, release 0.6.',
          ),
        lane: z
          .string()
          .min(1)
          .max(160)
          .optional()
          .describe(
            'Instead of clip: every ducked music clip on this lane (the clips’ speaker, e.g. "Music"; case-insensitive).',
          ),
        floor: z.number().min(0).max(1).optional().describe('Ducked level, 0–1 (0.12 ≈ −18 dB).'),
        attack: z.number().min(0).max(5).optional().describe('Seconds to duck before speech.'),
        release: z.number().min(0).max(10).optional().describe('Seconds to recover after speech.'),
        hold: z
          .number()
          .min(0)
          .max(30)
          .optional()
          .describe('Speech gaps shorter than this stay ducked (no pumping between lines); 0 removes hold.'),
      })
      .strict()
      .refine(v => (v.clip === undefined) !== (v.lane === undefined), 'Pass clip or lane, not both.')
      .refine(
        v => v.floor !== undefined || v.attack !== undefined || v.release !== undefined || v.hold !== undefined,
        'Set at least one of floor, attack, release or hold.',
      ),
    z
      .object({
        kind: z.literal('master'),
        gainDb: z
          .number()
          .min(MIN_MASTER_DB)
          .max(MAX_MASTER_DB)
          .describe(
            'Master (bus) gain in dB, −24 to +12, on the whole summed mix before the soft-clip guard and any render loudness normalization; 0 removes it. One operation replaces per-clip headroom cuts (e.g. −6).',
          ),
      })
      .strict(),
    z
      .object({
        kind: z.literal('crossfade'),
        from: z.string().describe('The outgoing music clip (it starts first).'),
        to: z.string().describe('The incoming music clip; it keeps its start. The two must touch or overlap.'),
        seconds: z
          .number()
          .gt(0)
          .max(MAX_SPLICE)
          .describe(
            'Equal-power crossfade length, as the script’s crossfade N: to fades in over seconds from its start; from plays on (extended from its source, or trimmed) to seconds past that start, fading out.',
          ),
      })
      .strict(),
  ] as const;
export const editOperations = () =>
  z
    .array(z.union([...sharedEditOperations()]))
    .min(1)
    .max(100);

/**
 * Cloud-branch operations: the shared ones plus `split`, so a branch can cut inside a clip (split at
 * both edges of a sentence, remove the middle piece, then move the tail with a timing operation).
 */
export const syncEditOperations = () =>
  z
    .array(
      z.union([
        ...sharedEditOperations(),
        z
          .object({
            kind: z.literal('split'),
            clip: z.string(),
            at: z
              .number()
              .min(0)
              .describe(
                'Timeline second inside the clip (≥ 0.05 s from either edge). The left piece keeps the clip id; later operations in the same call name the right piece 1 + the largest numeric clip id at that point. The saved branch may renumber new pieces: read it back with get_sync_version.',
              ),
          })
          .strict(),
        ...markerEditOperations(),
      ]),
    )
    .min(1)
    .max(100);

/** Where a marker goes: a timeline second, or after a spoken line (1-based, as ad-spacing seams number them). */
const markerPlace = {
  at: z.number().min(0).max(7200).optional().describe('Timeline second.'),
  afterLine: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      'Instead of at: after this spoken line (1-based, in playing order, as adSpacing suggestions number them). An ad break goes in the middle of the pause after the line, a chapter where the next line starts.',
    ),
};
const onePlace = (v: {at?: number; afterLine?: number}) => (v.at === undefined) !== (v.afterLine === undefined);
/**
 * Round 6: ad breaks and chapters as edits on a cloud branch, undone (reverted) like any other. Applied on the
 * service: only the moved markers reach the saved version, so every app build reads it.
 */
const markerEditOperations = () =>
  [
    z
      .object({
        kind: z.literal('marker'),
        id: z.string().min(1).max(64).describe('The marker id (ad-1, chapter-2, …) from get_sync_version markers.'),
        ...markerPlace,
      })
      .strict()
      .refine(onePlace, 'Pass at or afterLine, not both.'),
    z
      .object({
        kind: z.literal('add_marker'),
        type: z.enum(['ad_break', 'chapter']),
        label: z.string().max(160),
        id: z.string().min(1).max(64).optional().describe('Default: the next free ad-N or chapter-N.'),
        ...markerPlace,
      })
      .strict()
      .refine(onePlace, 'Pass at or afterLine, not both.'),
    z.object({kind: z.literal('remove_marker'), id: z.string().min(1).max(64)}).strict(),
  ] as const;

/** Uniform pagination (MCP-3): pass a previous `nextCursor` as `cursor`; `nextCursor` is null on the last page. */
export const cursorArg = () =>
  z
    .string()
    .min(1)
    .max(400)
    .describe('Opaque nextCursor from the previous page of this tool. Omit for the first page.');
export const nextCursor = () =>
  z.string().nullable().describe('Pass as cursor to fetch the next page; null when there are no more.');
/** Encodes a tool-specific page position as an opaque string. */
export function encodeCursor(tool: string, position: unknown): string {
  return Buffer.from(JSON.stringify([tool, position])).toString('base64url');
}
/** Decodes a cursor issued by `tool`, refusing cursors from other tools or tampered values with `invalid_cursor`. */
export function decodeCursor<T extends z.ZodType>(tool: string, cursor: string, position: T): z.output<T> {
  const refuse = () =>
    new Invalid(
      `This cursor was not issued by ${tool}. Pass the nextCursor from the previous ${tool} result, or omit cursor to start at the first page.`,
      {code: 'invalid_cursor', issues: [{path: 'cursor', message: 'Unrecognized cursor.', code: 'invalid_cursor'}]},
    );
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw refuse();
  }
  if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== tool) throw refuse();
  const parsed = position.safeParse(decoded[1]);
  if (!parsed.success) throw refuse();
  return parsed.data;
}
/** Chooses `cursor` or one deprecated position parameter; supplying both is refused. */
export function pagePosition<T extends z.ZodType>(
  tool: string,
  cursor: string | undefined,
  position: T,
  legacy: {name: string; value: z.output<T> | undefined},
): z.output<T> | undefined {
  if (cursor !== undefined && legacy.value !== undefined)
    throw new Invalid(`Pass cursor or the deprecated ${legacy.name}, not both.`, {code: 'conflicting_arguments'});
  return cursor !== undefined ? decodeCursor(tool, cursor, position) : legacy.value;
}
/** Adds `nextCursor` to a `{hasMore,next}` page of a `before`-style list. */
export function withNextCursor<T extends {hasMore: boolean; next: number}>(
  tool: string,
  page: T,
): T & {nextCursor: string | null} {
  return {...page, nextCursor: page.hasMore ? encodeCursor(tool, page.next) : null};
}
/** A loose object for output schemas: listed members are checked, others pass through. */
export const out = <T extends Shape>(shape: T) => z.looseObject(shape);
/** A `{hasMore,next,nextCursor}` page of `items` from a `before`-style list. */
export const outPage = (item: z.ZodType) =>
  out({items: z.array(item), hasMore: z.boolean(), next: z.number().int(), nextCursor: nextCursor()});

type JSONSchema = Record<string, unknown>;
/** Removes generator noise so the advertised schema states only what the tool enforces. */
function tidy(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(tidy);
  if (!node || typeof node !== 'object') return node;
  const out: JSONSchema = {};
  for (const [key, value] of Object.entries(node)) out[key] = tidy(value);
  if (out.format === 'guid' || out.format === 'uuid') {
    out.format = 'uuid';
    delete out.pattern;
  }
  if (out.type === 'integer') {
    if (out.minimum === Number.MIN_SAFE_INTEGER) delete out.minimum;
    if (out.maximum === Number.MAX_SAFE_INTEGER) delete out.maximum;
  }
  if (out.type === 'object') {
    const names = out.propertyNames as JSONSchema | undefined;
    if (names && Object.keys(names).length === 1 && names.type === 'string') delete out.propertyNames;
    const extra = out.additionalProperties;
    if (extra && typeof extra === 'object' && !Object.keys(extra).length) delete out.additionalProperties;
  }
  return out;
}
/** JSON Schema (draft-07 vocabulary) generated from a tool's zod input. */
export function inputJsonSchema(schema: InputSchema): Tool['inputSchema'] {
  const {$schema: _, ...generated} = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    unrepresentable: 'throw',
  }) as JSONSchema;
  return tidy(generated) as Tool['inputSchema'];
}
/** The `isError` result shape (see `toMcpResult`; `requestId`, `issues` and details may also appear). */
const toolError = {
  type: 'object',
  properties: {error: {type: 'string'}, code: {type: 'string'}},
  required: ['error', 'code'],
};
/**
 * `outputSchema` generated from a tool's zod output. It also admits the error shape: MCP SDK 1.x
 * clients validate `structuredContent` even on `isError` results, so a success-only schema would
 * turn every actionable tool error into a client-side validation failure.
 */
export function outputJsonSchema(schema: z.ZodObject): NonNullable<Tool['outputSchema']> {
  const {$schema: _, ...generated} = z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'output',
    unrepresentable: 'any',
  }) as JSONSchema;
  return {type: 'object', anyOf: [tidy(generated), toolError]} as NonNullable<Tool['outputSchema']>;
}
function describe(definition: ToolDefinition) {
  const d = definition.deprecated;
  if (!d) return definition.description;
  const notes = [
    ...Object.entries(d.aliases ?? {}).map(([old, canonical]) => `\`${old}\` → use \`${canonical}\``),
    ...(d.notes ?? []),
  ];
  return notes.length
    ? `${definition.description} Deprecated but still accepted: ${notes.join('; ')}.`
    : definition.description;
}

/**
 * Text plus structured content. With an `output` schema the result object is both (or `legacyText`
 * plus a continuation block); without one, arrays become `{items}` and scalars `{value}`.
 */
export function toolResult(value: unknown, definition?: Pick<ToolDefinition, 'output' | 'legacyText'>): CallToolResult {
  if (definition?.output && value && typeof value === 'object' && !Array.isArray(value)) {
    const structured = value as Record<string, unknown>;
    if (!definition.legacyText)
      return {content: [{type: 'text', text: JSON.stringify(structured)}], structuredContent: structured};
    const more =
      typeof structured.nextCursor === 'string'
        ? [
            {
              type: 'text' as const,
              text: JSON.stringify({
                nextCursor: structured.nextCursor,
                note: 'More results: call again with this cursor.',
              }),
            },
          ]
        : [];
    return {
      content: [{type: 'text', text: JSON.stringify(definition.legacyText(structured))}, ...more],
      structuredContent: structured,
    };
  }
  return {
    content: [{type: 'text', text: JSON.stringify(value)}],
    structuredContent: Array.isArray(value)
      ? {items: value}
      : value && typeof value === 'object'
        ? (value as Record<string, unknown>)
        : {value},
  };
}

type Entry = {definition: ToolDefinition; tool: Tool; validate: InputSchema};
export class ToolRegistry {
  private readonly byName = new Map<string, Entry>();
  /** `resources` resolves scope targets; without it, resource-scoped credentials are refused every show-bound tool. */
  constructor(
    definitions: readonly ToolDefinition[],
    private readonly resources?: ResourceIndex,
  ) {
    for (const definition of definitions) {
      if (this.byName.has(definition.name)) throw new Error(`Duplicate MCP tool ${definition.name}.`);
      if (definition.access !== 'owner' && !definition.scope)
        throw new Error(
          `MCP tool ${definition.name} must declare scope: a resolver from its arguments to a show, 'filtered' or 'global' (SEC-7).`,
        );
      if ((definition.access === 'propose' || definition.access === 'generate') && !definition.archived)
        throw new Error(
          `MCP tool ${definition.name} must declare archived: 'refused', 'allowed' or 'none' (DEV-43 archived episodes).`,
        );
      if (definition.archived === 'refused' && typeof definition.scope !== 'function')
        throw new Error(`MCP tool ${definition.name} refuses archived episodes, so its scope must name them.`);
      const tool: Tool = {
        name: definition.name,
        description: describe(definition),
        ...(definition.annotations ? {annotations: definition.annotations} : {}),
        inputSchema: inputJsonSchema(definition.input),
        ...(definition.output ? {outputSchema: outputJsonSchema(definition.output)} : {}),
      };
      const params = definition.deprecated?.params;
      this.byName.set(definition.name, {
        definition,
        tool,
        validate: params ? definition.input.extend(params) : definition.input,
      });
    }
  }
  get names() {
    return [...this.byName.keys()].sort((a, b) => a.localeCompare(b));
  }
  access(name: string): ToolAccess | undefined {
    return this.byName.get(name)?.definition.access;
  }
  /** DEV-43: the tool's archived-episode rule (`read` and owner tools: undefined). */
  archivedRule(name: string): ArchivedRule | undefined {
    return this.byName.get(name)?.definition.archived;
  }
  /** How `name` resolves resource scope: `resolver`, `filtered`, `global`, or `owner` for owner-only tools. */
  scopeKind(name: string): 'resolver' | 'filtered' | 'global' | 'owner' | undefined {
    const definition = this.byName.get(name)?.definition;
    if (!definition) return undefined;
    if (definition.access === 'owner') return 'owner';
    return typeof definition.scope === 'function' ? 'resolver' : definition.scope;
  }
  /** True when the caller may see and call `name`. */
  allows(name: string, owner: boolean, principal: AgentPrincipal | null) {
    const access = this.access(name);
    if (!access) return false;
    if (owner) return true;
    return !!principal && access !== 'owner' && principal.scopes.includes(access);
  }
  /** `tools/list` for one caller, sorted by name. */
  list(owner: boolean, principal: AgentPrincipal | null): Tool[] {
    return this.names.filter(name => this.allows(name, owner, principal)).map(name => this.byName.get(name)!.tool);
  }
  /**
   * `tools/call`. Unknown tools are a protocol error (-32602); every other failure, including scope
   * refusals and invalid arguments, is an `isError` tool result with a stable `code`.
   */
  async call(name: string, args: unknown, context: ToolContext): Promise<CallToolResult> {
    const entry = this.byName.get(name);
    if (!entry) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown tool: ${name}.`);
    try {
      if (!this.allows(name, context.owner, context.principal))
        throw new Forbidden(
          entry.definition.access === 'owner'
            ? 'Only the owner can call this tool; agent credentials cannot.'
            : `This tool requires the ${entry.definition.access} scope, which this agent credential lacks. Ask the owner for a credential with that scope.`,
        );
      const parsed = entry.validate.safeParse(renameAliases(args ?? {}, entry.definition.deprecated?.aliases));
      if (!parsed.success) throw Invalid.fromZod(parsed.error as unknown as ZodError);
      this.checkScope(entry.definition, parsed.data, context);
      this.checkArchived(entry.definition, parsed.data, context);
      return toolResult(await entry.definition.handler(parsed.data, context), entry.definition);
    } catch (error) {
      return toMcpResult(error, context.requestId, {exposeUnknown: true}) as CallToolResult;
    }
  }
  /** DEV-43: agents may not change, or start work on, an archived episode (owner calls pass through). */
  private checkArchived(definition: ToolDefinition, args: unknown, context: ToolContext) {
    if (context.owner || definition.archived !== 'refused' || typeof definition.scope !== 'function') return;
    // Fail closed, like the scope check: without the index an agent's change cannot be checked.
    if (!this.resources)
      throw new Forbidden(
        'This service cannot check whether the episode is archived, so agents cannot change it. Ask the owner.',
      );
    const targets = definition.scope(args as Record<string, unknown>);
    for (const target of Array.isArray(targets) ? targets : [targets]) {
      const archived = this.resources.archivedTarget(target as ScopeTarget);
      if (archived) throw agentArchivedError(archived.title, archived.state);
    }
  }
  /** Refuses a resource-scoped credential whose call targets anything outside its shows (`out_of_scope`). */
  private checkScope(definition: ToolDefinition, args: unknown, context: ToolContext) {
    const scope = callerScope(context),
      resolve = definition.scope;
    if (!scope || typeof resolve !== 'function') return;
    if (!this.resources)
      throw outOfScope(
        'This agent credential is limited to specific shows, and this service cannot check them. Ask the owner.',
        scope,
      );
    const targets = resolve(args as Record<string, unknown>);
    for (const target of Array.isArray(targets) ? targets : [targets])
      this.resources.assert(scope, target as ScopeTarget);
  }
}
/** Renames deprecated argument names to canonical ones; both together is refused. */
function renameAliases(args: unknown, aliases?: Record<string, string>): unknown {
  if (!aliases || !args || typeof args !== 'object' || Array.isArray(args)) return args;
  const out = {...(args as Record<string, unknown>)};
  for (const [old, canonical] of Object.entries(aliases)) {
    if (!Object.hasOwn(out, old)) continue;
    if (Object.hasOwn(out, canonical))
      throw new Invalid(`Pass ${canonical} only; ${old} is its deprecated alias.`, {
        code: 'conflicting_arguments',
        issues: [{path: old, message: `Deprecated alias of ${canonical}.`, code: 'conflicting_arguments'}],
      });
    out[canonical] = out[old];
    delete out[old];
  }
  return out;
}
