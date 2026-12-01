import {z} from 'zod';
import {Store, type LimitActor} from '../store';
import {TaskJournal} from './journal';
import {Credentials, isEnvelope} from '../credentials';
import {FISH_CREDIT_LIMIT_MAX} from '../limits';
import type {FishAccountSnapshot} from '../fish-account';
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
/** Fish connects through OAuth, so its settings carry no key; `cap` is the owner's credit limit. */
const fishInput = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    provider: z.literal('fish'),
    key: z
      .object({action: z.literal('keep')}, {message: 'Fish connects through Fish Audio sign-in; its key must be kept.'})
      .strict(),
    cap: z.number().int().min(0).max(FISH_CREDIT_LIMIT_MAX),
  })
  .strict();
/** Fish settings when `provider` is "fish"; otherwise the dollar-provider schema and its errors. */
const parseUpdate = (value: unknown) =>
  (value as {provider?: unknown} | null)?.provider === 'fish' ? fishInput.parse(value) : dollarInput.parse(value);
type Provider = z.infer<typeof provider>;
const purpose = (name: Provider) => 'provider.credential:' + name;
export class ProviderConfig {
  /** Cached Fish account (set by the service); without it Fish reports no account. */
  fishAccount?: {snapshot(): FishAccountSnapshot};
  constructor(
    private readonly store: Store,
    readonly journal: TaskJournal,
    private readonly environment: Partial<Record<Provider, string>> = {},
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
      available: Math.max(0, cap - used - reserved),
      /** When the credit limit last changed value (epoch ms) and who changed it; null when never. */
      limitChangedAt: changed?.at ?? null,
      limitChangedBy: changed?.by ?? null,
      account,
      accountError,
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
        if (input.provider !== 'fish') {
          if (this.environment[input.provider] && input.key.action !== 'keep')
            throw new Error('This key is managed on the server. Change its deployment setting instead.');
          if (input.key.action === 'replace')
            this.store.set(purpose(input.provider), this.credentials.seal(purpose(input.provider), input.key.value));
          else if (input.key.action === 'remove') this.store.remove(purpose(input.provider));
        }
        // Lowering the Fish credit limit below reserved work blocks only new reservations.
        if (input.provider === 'fish') this.store.setFishLimit(input.cap, by);
        else this.journal.setLimit(input.provider, input.cap);
        this.store.set('provider.configuration-revision', revision + 1);
        this.store.db
          .query(
            'INSERT INTO provider_configuration_events(provider,revision,cap,key_action,created) VALUES (?,?,?,?,?)',
          )
          .run(input.provider, revision + 1, input.cap, input.key.action, this.now());
        return this.status();
      })
      .immediate();
  }
}
