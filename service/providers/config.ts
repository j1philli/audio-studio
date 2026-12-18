import {z} from 'zod';
import type {Store, LimitActor} from '../store';
import type {TaskJournal} from './journal';
import {Credentials, isEnvelope} from '../credentials';
import {FISH_CREDIT_LIMIT_MAX} from '../limits';
import type {FishAccountSnapshot} from '../fish-account';
import {FISH_PROVIDER_SETTING, fishApiKey, fishPath, globalFishPath} from '../fish-api';
/** Providers with an owner-supplied key and a dollar limit. */
const provider = z.enum(['openai', 'xai']);
const key = z
  .string()
  .trim()
  .min(1)
  .max(8192)
  .refine(v => !/[\u0000-\u0020\u007f]/.test(v), 'The key cannot contain spaces or control characters.');
const change = z.discriminatedUnion('action', [
  z.object({action: z.literal('keep')}).strict(),
  z.object({action: z.literal('remove')}).strict(),
  z.object({action: z.literal('replace'), value: key}).strict(),
]);
const dollarInput = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    provider,
    key: change,
    cap: z.number().int().min(0).max(1000000000),
  })
  .strict();
/**
 * Fish's MCP connection signs in through OAuth; `key` is its optional HTTP API key (DEV-42), sealed like
 * the other provider keys and never returned. `cap` is the owner's credit limit. `fishProvider` sets the
 * global path (`mcp` default, or `api`); omitted keeps it.
 */
const fishInput = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    provider: z.literal('fish'),
    key: z.discriminatedUnion('action', [
      z.object({action: z.literal('keep')}).strict(),
      z.object({action: z.literal('remove')}).strict(),
      z.object({action: z.literal('replace'), value: fishApiKey}).strict(),
    ]),
    cap: z.union([z.number().int().min(0).max(FISH_CREDIT_LIMIT_MAX), z.literal('unlimited')]),
    fishProvider: fishPath.optional(),
  })
  .strict();
/** Fish settings when `provider` is "fish"; otherwise the dollar-provider schema and its errors. */
const parseUpdate = (value: unknown) =>
  (value as {provider?: unknown} | null)?.provider === 'fish' ? fishInput.parse(value) : dollarInput.parse(value);
type Provider = z.infer<typeof provider>;
const purpose = (name: Provider) => 'provider.credential:' + name;
/** The sealed Fish HTTP API key (DEV-42). */
const FISH_API_PURPOSE = 'provider.credential:fish-api';
export class ProviderConfig {
  /** Cached Fish account (set by the service); without it Fish reports no account. */
  fishAccount?: {snapshot(): FishAccountSnapshot};
  constructor(
    private readonly store: Store,
    readonly journal: TaskJournal,
    private readonly environment: Partial<Record<Provider | 'fishApi', string>> = {},
    private readonly now: () => number = Date.now,
    private readonly credentials: Credentials = Credentials.forDir(store.dir),
  ) {
    if (store.db !== journal.db) throw new Error('Provider configuration and journal must share a database.');
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS provider_configuration_events(sequence INTEGER PRIMARY KEY,provider TEXT NOT NULL,revision INTEGER NOT NULL,cap INTEGER NOT NULL,key_action TEXT NOT NULL,created INTEGER NOT NULL)',
    );
  }
  /** Opens the saved key (v2, or legacy v1 re-sealed in place as v2 under the active key). */
  credential(name: Provider): string | undefined {
    const env = this.environment[name];
    if (env) return key.parse(env);
    const envelope = this.store.get<unknown>(purpose(name));
    if (envelope === undefined) return;
    try {
      if (!isEnvelope(envelope)) throw new Error('Invalid credential');
      const value = key.parse(this.credentials.open(purpose(name), envelope, {allowV1: true}));
      if (this.credentials.needsReseal(envelope))
        this.store.set(purpose(name), this.credentials.seal(purpose(name), value));
      return value;
    } catch {
      throw new Error(
        'The saved provider credential could not be opened. Restore the server key or replace this credential in settings.',
      );
    }
  }
  /**
   * DEV-42: Fish's HTTP API key. A key saved in settings wins; AUDIO_STUDIO_FISH_API_KEY is the fallback.
   * Never returned by any route or tool; only `apiKeyConfigured` and `apiKeySource` are reported.
   */
  fishApiKey(): string | undefined {
    const envelope = this.store.get<unknown>(FISH_API_PURPOSE);
    if (envelope !== undefined) {
      try {
        if (!isEnvelope(envelope)) throw new Error('Invalid credential');
        return fishApiKey.parse(this.credentials.open(FISH_API_PURPOSE, envelope));
      } catch {
        throw new Error(
          'The saved Fish API key could not be opened. Restore the server key or replace the Fish API key in settings.',
        );
      }
    }
    const env = this.environment.fishApi;
    if (!env) return undefined;
    const parsed = fishApiKey.safeParse(env);
    if (!parsed.success)
      throw new Error(
        'AUDIO_STUDIO_FISH_API_KEY is not a valid key (printable characters only, no spaces). Correct it on the server, or save a key in settings.',
      );
    return parsed.data;
  }
  /** Where the key in use comes from: `ui` (saved in Settings, sealed), `env` (AUDIO_STUDIO_FISH_API_KEY) or null. */
  private fishApiKeySource(): 'ui' | 'env' | null {
    if (this.store.get<unknown>(FISH_API_PURPOSE) !== undefined) return 'ui';
    return this.environment.fishApi ? 'env' : null;
  }
  revision() {
    return this.store.get<number>('provider.configuration-revision') ?? 0;
  }
  status() {
    return {
      revision: this.revision(),
      providers: [
        ...(['openai', 'xai'] as const).map(name => {
          let configured = false,
            error = '';
          try {
            configured = !!this.credential(name);
          } catch {
            error = 'Saved credential unavailable. Replace it or restore the server key.';
          }
          const cap = this.journal.limit(name),
            used = this.journal.used(name);
          return {
            provider: name,
            configured,
            error,
            managedKey: !!this.environment[name],
            ...this.journal.totals(name),
            cap,
            used,
            available: Math.max(0, cap - used),
            unit: 'microUSD' as const,
          };
        }),
        this.fishStatus(),
      ],
    };
  }
  /**
   * Fish: `cap` is the owner's credit limit; `reserved` is held by unreconciled jobs in flight or
   * uncertain, `used` by finished ones (at their actual charge once reconciled; older rows at their
   * reservation) and `charged` is the reconciled part, so `available = cap - used - reserved`.
   */
  private fishStatus() {
    const cap = this.store.fishLimit(),
      {used, reserved, charged} = this.store.fishUsage(),
      configured = this.store.get('oauth.tokens') !== undefined,
      {account, accountError} = configured
        ? (this.fishAccount?.snapshot() ?? {account: null, accountError: ''})
        : {account: null, accountError: ''},
      changed = this.store.fishLimitChange();
    let apiKeyConfigured = false,
      apiKeyError = '';
    try {
      apiKeyConfigured = !!this.fishApiKey();
    } catch (error) {
      apiKeyError = (error as Error).message;
    }
    return {
      provider: 'fish' as const,
      configured,
      error: '',
      managedKey: false,
      unit: 'credits' as const,
      cap,
      used,
      reserved,
      charged,
      available: cap === null ? null : Math.max(0, cap - used - reserved),
      /** When the credit limit last changed value (epoch ms) and who changed it; null when never. */
      limitChangedAt: changed?.at ?? null,
      limitChangedBy: changed?.by ?? null,
      account,
      accountError,
      /** DEV-42: the global Fish path (a show may override it) and whether an HTTP API key is set (never the key). */
      fishProvider: globalFishPath(this.store),
      apiKeyConfigured,
      apiKeySource: this.fishApiKeySource(),
      apiKeyError,
    };
  }
  /** Owner settings only. Never expose this method as an agent tool. `by` names the owner's device, when known. */
  update(value: unknown, by?: LimitActor) {
    const input = parseUpdate(value);
    return this.store.db
      .transaction(() => {
        const revision = this.revision();
        if (input.expectedRevision !== revision)
          throw new Error('Provider settings changed on another device. Refresh them before saving.');
        if (input.provider === 'fish') {
          if (input.key.action === 'replace')
            this.store.set(FISH_API_PURPOSE, this.credentials.seal(FISH_API_PURPOSE, input.key.value));
          else if (input.key.action === 'remove') this.store.remove(FISH_API_PURPOSE);
          if (input.fishProvider !== undefined) this.store.set(FISH_PROVIDER_SETTING, input.fishProvider);
        } else {
          if (this.environment[input.provider] && input.key.action !== 'keep')
            throw new Error('This key is managed on the server. Change its deployment setting instead.');
          if (input.key.action === 'replace')
            this.store.set(purpose(input.provider), this.credentials.seal(purpose(input.provider), input.key.value));
          else if (input.key.action === 'remove') this.store.remove(purpose(input.provider));
        }
        // Lowering the Fish credit limit below reserved work blocks only new reservations.
        const storedCap = input.provider === 'fish' ? this.store.setFishLimit(input.cap, by) : input.cap;
        if (input.provider !== 'fish') this.journal.setLimit(input.provider, input.cap);
        this.store.set('provider.configuration-revision', revision + 1);
        this.store.db
          .query(
            'INSERT INTO provider_configuration_events(provider,revision,cap,key_action,created) VALUES (?,?,?,?,?)',
          )
          .run(input.provider, revision + 1, storedCap, input.key.action, this.now());
        return this.status();
      })
      .immediate();
  }
}
