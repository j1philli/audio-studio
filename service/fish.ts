import {
  Client,
  StreamableHTTPClientTransport,
  auth,
  type CallToolResult,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type OAuthTokens,
  SdkError,
  SdkErrorCode,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/client';
import {Store} from './store';
import {Credentials} from './credentials';
import {log} from './log';
const FISH = new URL('https://api.fish.audio/mcp');
/** How long a discovered Fish tool list is reused before `tools/list` is called again (ARCH-8). */
export const FISH_TOOLS_TTL_MS = 5 * 60 * 1000;
const MAX_TOOL_PAGES = 20;
/** OAuth settings sealed with `Credentials` (SEC-1); plaintext from older releases is migrated on read. */
const SEALED = ['oauth.tokens', 'oauth.verifier', 'oauth.client'] as const;
type Sealed = (typeof SEALED)[number];
export type FishOptions = {
  credentials?: Credentials;
  /** Builds the MCP transport; tests inject an in-memory transport here. */
  transport?: (url: URL, provider: OAuthClientProvider) => Transport;
  toolsTtlMs?: number;
  now?: () => number;
};
export class Fish {
  provider: OAuthClientProvider;
  redirect = '';
  readonly credentials: Credentials;
  private toolCache?: {tools: Tool[]; expires: number};
  /** The last successfully discovered tool list; kept after expiry or invalidation for offline validation. */
  private lastTools?: Tool[];
  private toolFlight?: Promise<Tool[]>;
  constructor(
    public store: Store,
    public origin: string,
    private readonly options: FishOptions = {},
  ) {
    const credentials = (this.credentials = options.credentials ?? Credentials.forDir(store.dir));
    const read = <T>(key: Sealed): T | undefined => {
      try {
        return credentials.readSetting<T>(store, key, {plaintext: true});
      } catch (err) {
        log.warn('Fish credential could not be opened; reconnect Fish', {
          key,
          err,
        });
        return undefined;
      }
    };
    const write = (key: Sealed, value: unknown) => credentials.writeSetting(store, key, value);
    const registeredForOrigin = () => {
      const client = read<OAuthClientInformationMixed>('oauth.client');
      return store.get<string>('oauth.clientOrigin') === origin ||
        (client && 'redirect_uris' in client && client.redirect_uris.includes(`${origin}/oauth/callback`))
        ? client
        : undefined;
    };
    this.provider = {
      redirectUrl: `${origin}/oauth/callback`,
      clientMetadata: {
        client_name: 'Audio Studio milestone trial',
        redirect_uris: [`${origin}/oauth/callback`],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'mcp',
      } as OAuthClientMetadata,
      state: () => {
        const state = crypto.randomUUID();
        store.set('oauth.state', {state, expires: Date.now() + 600000});
        return state;
      },
      clientInformation: registeredForOrigin,
      saveClientInformation: v => {
        if (!registeredForOrigin()) store.remove('oauth.tokens');
        write('oauth.client', v);
        store.set('oauth.clientOrigin', origin);
      },
      tokens: () => (registeredForOrigin() ? read<OAuthTokens>('oauth.tokens') : undefined),
      saveTokens: v => {
        write('oauth.tokens', v);
        this.invalidateTools();
      },
      redirectToAuthorization: url => {
        this.redirect = url.toString();
      },
      saveCodeVerifier: v => write('oauth.verifier', v),
      codeVerifier: () => {
        const v = read<string>('oauth.verifier');
        if (!v) throw new Error('No pending authorization.');
        return v;
      },
      // Persisting discovery binds the callback leg to the authorization server that started the
      // sign-in (SEP-2352); it is public metadata, so it is stored unsealed.
      saveDiscoveryState: v => store.set('oauth.discovery', v),
      discoveryState: () => store.get<OAuthDiscoveryState>('oauth.discovery'),
      invalidateCredentials: scope => {
        if (scope === 'all' || scope === 'discovery') store.remove('oauth.discovery');
        if (scope === 'all' || scope === 'tokens') store.remove('oauth.tokens');
        if (scope === 'all' || scope === 'client') store.remove('oauth.client');
        if (scope === 'all' || scope === 'verifier') store.remove('oauth.verifier');
        this.invalidateTools();
      },
    };
  }
  /** True when OAuth tokens are saved (sealed or legacy plaintext); does not contact Fish. */
  connected() {
    return this.store.get('oauth.tokens') !== undefined;
  }
  /**
   * Forgets the Fish connection: OAuth tokens, client registration, PKCE verifier, pending state and
   * discovery metadata. Jobs, receipts and the credit limit are kept.
   */
  disconnect() {
    this.store.db.transaction(() => {
      for (const key of [...SEALED, 'oauth.clientOrigin', 'oauth.discovery', 'oauth.state']) this.store.remove(key);
    })();
    this.redirect = '';
    this.invalidateTools();
  }
  async begin() {
    await auth(this.provider, {serverUrl: FISH, scope: 'mcp'});
    return this.redirect;
  }
  async finish(code: string, state: string, issuer: string | null) {
    const saved = this.store.get<{state: string; expires: number}>('oauth.state');
    if (
      !saved ||
      saved.state !== state ||
      saved.expires < Date.now() ||
      (issuer && issuer !== 'https://api.fish.audio')
    )
      throw new Error('Authorization expired or invalid. Start again.');
    this.store.remove('oauth.state');
    await auth(this.provider, {
      serverUrl: FISH,
      authorizationCode: code,
      ...(issuer ? {iss: issuer} : {}),
      scope: 'mcp',
    });
    this.store.remove('oauth.verifier');
    this.invalidateTools();
  }
  async use<T>(fn: (client: Client) => Promise<T>) {
    const client = new Client({name: 'audio-studio-trial', version: '0.1.0'}, {listMaxPages: MAX_TOOL_PAGES});
    const transport = this.options.transport
      ? this.options.transport(FISH, this.provider)
      : new StreamableHTTPClientTransport(FISH, {
          authProvider: this.provider,
        });
    try {
      await client.connect(transport);
      return await fn(client);
    } finally {
      await client.close();
    }
  }
  /** The most recently discovered Fish tools without a network call, or undefined before any discovery. */
  knownTools(): Tool[] | undefined {
    return this.toolCache?.tools ?? this.lastTools;
  }
  /** Drops the cached tool list; the next `tools()` asks Fish again. */
  invalidateTools() {
    this.toolCache = undefined;
  }
  /** Live Fish tools, cached for `FISH_TOOLS_TTL_MS`; concurrent callers share one discovery. */
  async tools(): Promise<Tool[]> {
    const now = (this.options.now ?? Date.now)();
    if (this.toolCache && this.toolCache.expires > now) return this.toolCache.tools;
    if (this.toolFlight) return this.toolFlight;
    const flight = this.use(async c => {
      try {
        return (await c.listTools()).tools;
      } catch (error) {
        if (error instanceof SdkError && error.code === SdkErrorCode.ListPaginationExceeded)
          throw new Error(`Fish tool discovery exceeded ${MAX_TOOL_PAGES} pages.`, {cause: error});
        throw error;
      }
    })
      .then(tools => {
        this.lastTools = tools;
        if (this.toolFlight === flight)
          this.toolCache = {
            tools,
            expires: (this.options.now ?? Date.now)() + (this.options.toolsTtlMs ?? FISH_TOOLS_TTL_MS),
          };
        return tools;
      })
      .finally(() => {
        if (this.toolFlight === flight) this.toolFlight = undefined;
      });
    this.toolFlight = flight;
    return flight;
  }
  /**
   * Calls a Fish tool. A protocol failure or tool error invalidates the cached tool list, since a
   * changed remote schema is the likely cause; the next validation reads the live schema.
   */
  async call(name: string, args: Record<string, unknown>, options: {timeoutMs?: number} = {}): Promise<CallToolResult> {
    const definition = this.toolCache?.tools.find(t => t.name === name);
    try {
      const result = await this.use(c =>
        c.callTool(
          {name, arguments: args},
          {
            timeout: options.timeoutMs ?? 120000,
            ...(definition ? {toolDefinition: definition} : {}),
          },
        ),
      );
      if (result.isError) this.invalidateTools();
      return result;
    } catch (error) {
      this.invalidateTools();
      throw error;
    }
  }
}
export function unpack(result: unknown): Record<string, any> {
  const value = result as any;
  if (value?.isError) throw new Error('Fish returned a tool error; inspect the job result before retrying.');
  if (value?.structuredContent) return value.structuredContent;
  for (const item of value?.content || [])
    if (item.type === 'text') {
      try {
        return JSON.parse(item.text);
      } catch {}
    }
  throw new Error('Fish response format is not recognized. The result is retained for inspection.');
}
