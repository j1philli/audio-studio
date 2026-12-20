/** Service configuration parsed from the environment (ARCH-7, SEC-4). Parsing is lazy: call `loadEnv()`. */
import {join, resolve} from 'node:path';
import {z} from 'zod';

/** Bundled files resolved from this module, independent of the working directory. */
export const assets = {
  console: join(import.meta.dir, 'console.html'),
  audioMetadata: join(import.meta.dir, '..', 'tools', 'audio_metadata.py'),
} as const;

/** Empty strings count as unset, matching the previous `process.env.X || default` reads. */
const unset = (v: unknown) => (v === '' ? undefined : v);
const optional = z.preprocess(unset, z.string().optional());
const schema = z.object({
  HOST: z.preprocess(unset, z.string().default('127.0.0.1')),
  PORT: z.preprocess(unset, z.coerce.number().int().min(0).max(65535).default(4318)),
  PUBLIC_ORIGIN: z.preprocess(unset, z.string().url().optional()),
  DATA_DIR: z.preprocess(unset, z.string().default('.runtime')),
  STUDIO_TOKEN: z.preprocess(
    unset,
    z
      .string()
      .regex(/^[A-Za-z0-9_-]{32,}$/, 'must be at least 32 base64url characters')
      .optional(),
  ),
  TRUST_PROXY: z.preprocess(unset, z.coerce.number().int().min(0).max(10).default(0)),
  AUDIO_STUDIO_OPENAI_KEY: optional,
  AUDIO_STUDIO_XAI_KEY: optional,
  /** DEV-42: Fish's HTTP API key (optional). A key saved in the owner's settings wins over it. */
  AUDIO_STUDIO_FISH_API_KEY: optional,
  AUDIO_STUDIO_CREDENTIAL_KEY: optional,
  AADD_PYTHON: optional,
  AADD_MODEL_DIR: optional,
  AADD_THREADS: z.preprocess(unset, z.coerce.number().int().min(1).max(16).default(2)),
  ASR_WHISPER_BIN: optional,
  ASR_WHISPER_MODEL: optional,
  ASR_THREADS: z.preprocess(unset, z.coerce.number().int().min(1).max(16).default(2)),
  ASR_PARALLEL: z.preprocess(unset, z.coerce.number().int().min(1).max(8).default(2)),
});

export type Env = {
  host: string;
  port: number;
  /** PUBLIC_ORIGIN as configured, if any. */
  publicOrigin?: string;
  /** PUBLIC_ORIGIN or the local default `http://127.0.0.1:4318`. */
  origin: string;
  /** DATA_DIR (default `.runtime`) resolved against the working directory, as `Store` does. */
  dataDir: string;
  /** Owner token from STUDIO_TOKEN; never persist an environment-supplied value. */
  studioToken?: string;
  /** TRUST_PROXY: reverse proxies in front of the service whose X-Forwarded-For is trusted (default 0 = none). */
  trustProxy: number;
  /** `fishApi`: AUDIO_STUDIO_FISH_API_KEY, the fallback when no Fish API key is saved in settings. */
  providerKeys: {openai?: string; xai?: string; fishApi?: string};
  /** Raw AUDIO_STUDIO_CREDENTIAL_KEY; decoding belongs to the credentials module. */
  credentialKey?: string;
  /**
   * Local speech recognizer for line checks (W12): whisper.cpp binary and model, set by the image. R4: `parallel`
   * lines are recognized at once with `threads` threads each (default 2 × 2, the four production cores).
   */
  asr: {bin?: string; model?: string; threads: number; parallel: number};
  aadd?: {python: string; dir: string; threads: number};
  assets: typeof assets;
};

/** Parses `source` (default `process.env`). Throws one message naming invalid variables, never their values. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success)
    throw new Error(
      'Invalid environment: ' +
        parsed.error.issues
          .map(i => `${i.path.join('.')} ${i.message.startsWith('must ') ? i.message : 'is invalid'}`)
          .join('; ') +
        '.',
    );
  const e = parsed.data;
  if (Boolean(e.AADD_PYTHON) !== Boolean(e.AADD_MODEL_DIR))
    throw new Error('Set AADD_PYTHON and AADD_MODEL_DIR together.');
  if (e.HOST === '0.0.0.0' && !e.PUBLIC_ORIGIN) throw new Error('PUBLIC_ORIGIN is required when listening publicly.');
  return {
    host: e.HOST,
    port: e.PORT,
    publicOrigin: e.PUBLIC_ORIGIN,
    origin: e.PUBLIC_ORIGIN ?? 'http://127.0.0.1:4318',
    dataDir: resolve(e.DATA_DIR),
    studioToken: e.STUDIO_TOKEN,
    trustProxy: e.TRUST_PROXY,
    providerKeys: {
      openai: e.AUDIO_STUDIO_OPENAI_KEY,
      xai: e.AUDIO_STUDIO_XAI_KEY,
      fishApi: e.AUDIO_STUDIO_FISH_API_KEY,
    },
    credentialKey: e.AUDIO_STUDIO_CREDENTIAL_KEY,
    ...(e.AADD_PYTHON && e.AADD_MODEL_DIR
      ? {aadd: {python: e.AADD_PYTHON, dir: resolve(e.AADD_MODEL_DIR), threads: e.AADD_THREADS}}
      : {}),
    asr: {bin: e.ASR_WHISPER_BIN, model: e.ASR_WHISPER_MODEL, threads: e.ASR_THREADS, parallel: e.ASR_PARALLEL},
    assets,
  };
}
