# Service architecture, security and repo hygiene review — 2026-11-18

Reviewer: Claude (Opus 5.5), read-only. Scope: `service/` (plus the `studio/*.ts` modules
it imports), deployment (`Dockerfile`, `deploy/`, `tools/bootstrap.sh`), tooling and repo
hygiene. I edited no source files, changed nothing in the git index, made no provider or
network deployment calls and launched no simulators. Line numbers refer to the working
tree on 2026-11-18. Most files have very long lines, so a `file:line` reference points
at a line that can hold many statements.

## Executive summary

The service is **functionally careful and well-tested**. The safety-critical paths are
well designed: idempotent request keys, a durable provider journal, a fenced
single-worker lease, "uncertain ⇒ needs_review, never auto-resubmit", AES-GCM sealing of
OpenAI/xAI keys, SHA-256-digested agent tokens and a DNS-pinned SSRF guard. I found **no
critical or high security vulnerability**. Each security control I checked by reading
the code is listed under "Verified-good".

The main risks are **structural and operational**, not exploits:

1. **`service/server.ts` is a 54 KB god-module.** It holds the composition root, about
   60 regex HTTP routes, a 51-tool MCP registry with a roughly 45-branch `if/else`
   dispatcher, and domain logic. Each tool's JSON Schema is written by hand, separately
   from its zod validator, so the two can drift.
2. **Errors.** The HTTP layer maps every error to 400. MCP tool failures become
   JSON-RPC `-32603` errors carrying raw messages, which skips the redaction the HTTP
   layer applies. The service logs nothing, even though the user-facing error text
   tells operators to "check the service log".
3. **Persistence.** About 44 tables are created ad hoc in 15 constructors. There are no
   schema versions or migrations, only one hand-written `ALTER TABLE`.
4. **Credentials at rest are inconsistent.** Fish OAuth access and refresh tokens are
   stored in plaintext, while provider keys are sealed with a key file that sits next to
   the database.
5. **Repo state.** The git index is a **stale, partial snapshot**: 98 staged files were
   modified after staging and 145 files are untracked, including core modules the
   current `server.ts` imports. A clean clone **cannot typecheck**, because tests import
   the gitignored generated file `studio/app.contract.d.ts`. There is no check script,
   CI, linter or formatter.

**Tests:** `bun test service` with the vendored Bun 1.4.2 gave **357 pass / 0 fail, 7220
`expect()` calls, 105 files, 20.9 s wall** (16.9 s user). **Typecheck:** `tsc --noEmit`
(TypeScript 7.0.2) passes in about 1 s on this machine, but fails on a clean checkout
(finding H2).

---

## Findings (ranked; security first)

Severity scale: **High** = fix before the next deploy or commit; **Medium** = next
iteration; **Low** = hardening or nit.

### Security

#### SEC-1 (Medium) Fish OAuth tokens are plaintext; the master key sits next to the data it protects
- `service/fish.ts:55` `saveTokens: (v) => store.set("oauth.tokens", v)` stores the
  access and **refresh** token as plain JSON in the `settings` table. `oauth.verifier`
  (line 60) and `oauth.client` are stored the same way.
- OpenAI/xAI keys, by contrast, are sealed with AES-256-GCM
  (`service/providers/config.ts:24-27`). The 32-byte master key, however, is the file
  `DATA_DIR/provider-credential-key` (`config.ts:19-22`), in the same directory as
  `studio.sqlite`. Encryption therefore only protects against a leak of the database
  file alone, such as a copied SQLite backup. A volume snapshot leaks both the key and
  the data.
- The envelope has no associated data (AAD) (`config.ts:25`), so an `openai` envelope
  can be moved into the `xai` slot. This is low impact, because an attacker would
  already need write access to the database.
- **Fix:** move sealing into `service/credentials.ts` (`seal(purpose, value)` /
  `open(purpose, env)`). Prefer a key-encryption key (KEK) from
  `AUDIO_STUDIO_CREDENTIAL_KEY` (env or Docker/Coolify secret mount) and fall back to
  the key file. Write a `v:2` envelope that uses `purpose` as AAD, and keep reading
  `v:1`. Seal `oauth.tokens` and `oauth.verifier` as well, migrating them lazily on
  read: plaintext is read, re-sealed and written back.

#### SEC-2 (Medium) Error-message exposure is inconsistent across surfaces
- The HTTP catch-all redacts messages that look internal (`service/server.ts:445-448`).
- The MCP `tools/call` handler (`server.ts:187-266`) throws instead. The low-level
  `Server` turns a thrown error into a JSON-RPC error carrying `error.message` verbatim
  (`node_modules/@modelcontextprotocol/server/dist/src-DdvbAHrR.mjs:6561-6570`). Any
  SQLite or ENOENT message with an absolute `/data/...` path therefore reaches agents
  unredacted.
- `service/sync-api.ts:84` and `service/creative-api.ts:24` return raw `e.message` on
  their own HTTP routes, including to agent-token callers on `/v1/sync/*`.
- **Fix:** one error mapper (Stage 0, `service/errors.ts`) used by all three surfaces
  (see ARCH-2).

#### SEC-3 (Low–Medium) No storage quota for agent-scoped uploads and imports
- An agent with `generate` scope can call `begin_sync_audio_upload` / `POST
  /v1/sync/uploads` (`sync-api.ts:59,66`) for any number of 800 MiB manifests
  (`sync-audio.ts:8`). It can also start music imports and pronunciation-audio
  retention (`creative-api.ts`).
- There is no global or per-principal byte budget, no cap on concurrent incomplete
  uploads, and no garbage collection of abandoned `parts/` directories. The result is
  disk exhaustion on the single `/data` volume.
- **Fix:** add an `AudioStore` budget: a cap on total unverified bytes, a cap on
  concurrent unready manifests, and a sweep of parts older than N days. Apply the same
  pattern in `music-library.ts` and `pronunciation-audio.ts`.

#### SEC-4 (Low) The owner token taken from the environment is not validated, and is persisted
- `server.ts:34-40` accepts any `STUDIO_TOKEN`, even `"x"`. It then always writes the
  value to `DATA_DIR/pairing-token`, so a deploy secret is copied onto the data volume.
- `writeFileSync(..., {mode:0o600})` only sets the mode when it creates the file. The
  data directory itself is forced to 0700 (`store.ts:9`), which mitigates this.
- **Fix:** require at least 32 base64url characters. When the token comes from the
  environment, do not write it to disk.

#### SEC-5 (Low) The bootstrap downloads a toolchain without a checksum
- `tools/bootstrap.sh:7-9` runs `curl` on a Bun zip and unzips it without verifying its
  SHA-256. `vendor/exact` is pinned by commit (good).
- **Fix:** pin the expected SHA-256 and verify it with `shasum -a 256 -c`.

#### SEC-6 (Low) "Read" tools perform writes
- `list_episode_contexts` (`server.ts:216`) calls `initialAgentContext`, which calls
  `agents.saveContext`.
- `get_sync_version` and `get_sync_review_note` call `SyncApi.context()`, which writes
  `agent_contexts` and `settings` rows (`sync-api.ts:31`).
- These tools are advertised with `readOnlyHint: true` and are available to `read`-only
  tokens. The writes are idempotent and bounded, so the impact is low, but the hint is
  wrong.
- **Fix:** materialize contexts when a version is published or prepared (owner/propose
  paths), or drop `readOnlyHint` on these tools.

#### SEC-7 (Info) Agent tokens are verb-scoped, not resource-scoped
- `agent-tokens.ts:4` defines the scopes `read`, `propose` and `generate` over **all**
  shows and episodes. A `generate` token can spend up to the owner's caps on any
  episode. This is by design today, but worth an explicit decision before multi-show or
  multi-user use.
- Future work: an optional `shows: string[]` restriction on the token, checked in the
  registry.

#### Verified-good (no action)
- **Agent tokens:** a 256-bit random token with an `mcp_` prefix. Only the SHA-256
  digest is stored, the token is returned only at issue time, and tokens expire (1–90
  days) and can be revoked (`agent-tokens.ts:13-22`).
- **Owner credential:** compared with `timingSafeEqual` (`server.ts:75-80`). Session
  cookies are `HttpOnly; SameSite=Lax; Secure` on https, last 8 h and are capped at 1000
  (`server.ts:87-92`).
- **Request checks:** a foreign `Origin` is refused, which blocks cross-site requests
  (`server.ts:272`). `/mcp` validates the `Host` header against DNS rebinding
  (`server.ts:441`). Every MCP request re-authenticates, and both `tools/list` and
  `tools/call` enforce scope (`server.ts:181-196`). Owner-only tools are additionally
  checked inside their modules (`sync-api.ts:61-62`, `creative-api.ts:24`,
  `server.ts:228`).
- **Path traversal:** every filesystem path is built from a zod-validated SHA-256 hash,
  a UUID matched by regex, or a job id looked up in the database (`sync-audio.ts:9-16`,
  `server.ts:390,422-427`, `worker.ts:38`). I found no case where user text reaches
  `join`/`resolve`.
- **SSRF:** HTTPS only, no userinfo or non-443 port, no IP literals, internal TLDs
  refused. Every resolved address must be public (RFC 1918, CGNAT, link-local and
  documentation ranges are blocked; for IPv6 only `2000::/3` is allowed, so
  IPv4-mapped addresses are rejected). The DNS answer is pinned through a custom
  `lookup`, redirects are re-validated (at most 3), and size and time are bounded
  (`public-audio.ts:3-5`, `public-upload.ts:4`). Openverse and provider URLs are
  constants.
- **Subprocesses:** `Bun.spawn` receives argument arrays, not a shell. Timeouts and
  output size are bounded (`media.ts:3-18`).
- **File modes:** data files are 0600 and directories 0700 (`store.ts:8-11`,
  `config.ts:20-22`).
- **Console:** `service/console.html` uses `textContent` and has no `innerHTML` sinks.
  The CSP sets `frame-ancestors 'none'`.
- **Secrets:** a scan of every tracked and untracked non-ignored file, and of `.tools`
  logs, found no API keys, `mcp_` tokens, JWTs or private keys. `.runtime/` (pairing
  token, SQLite, credential key) is ignored. `deploy/coolify.json` and
  `deploy/named-ingress.yml` hold resource IDs, a tunnel UUID, a hostname and a home LAN
  IP. These are not secrets, but scrub them before any public release.

### Architecture

#### ARCH-1 (High) `server.ts` mixes composition, routing, the tool registry and domain logic
- 470 lines and 54 KB; 40 lines are longer than 300 characters, the longest is 1348
  (`server.ts:383`).
- **Composition plus setter injection to break cycles:** `server.ts:49-55` mutates
  `production.pronunciationSnapshot`, `agents.verifyAutomatic`, `readAuthorization`,
  `declineAuthorization`, `production.providers` and `provider.worker.onRecovered`
  after construction. The module graph is cyclic: Production ↔ Creative/Providers and
  Agents ↔ Approval.
- **Domain logic in the root:**
  - `taskView` (`:70`) runs raw SQL against `provider_activity`.
  - `queueProviderTask` and `requestProviderAgain` are defined at `:71-72`.
  - `/v1/latest` runs raw SQL (`:411`).
  - The `retain-pronunciation` route (`:382-384`) is a whole use case inside a route.
- **MCP registry:** 51 tools in total: 36 in `server.ts:116`, 8 in
  `sync-api.ts:21` and 7 in `creative-api.ts`.
  - There are three parallel sources of truth: the `access` map (`:116`), the
    hand-written JSON Schemas (`:119-178`) and a separate zod parse in each dispatch
    branch (`:199-264`). The runtime guard at `:180` exists only because these can
    drift.
  - Concrete drift:
    - `create_edit_proposal` advertises `contextId: {type:'string'}` (`:138`) while
      the handler requires `z.string().uuid()` (`:218`).
    - `generate_trial` lacks `additionalProperties:false` and its zod schema is not
      `.strict()` (`:166-177`, `:257-262`).
    - `trial_status` and `fish_generation_schema` have no annotations (`:155-165`).
    - `approve_fish_voice_operation` passes `args as any` (`:209`).
- **Fix:** add `service/mcp/registry.ts` with
  `defineTool({name, access, input: zodSchema, annotations, description, handler})`.
  - Generate the JSON Schema from zod. Zod 3.25 ships `zod/v4` with `z.toJSONSchema`,
    or use `zod-to-json-schema`.
  - Derive the `access` map and `tools/list` from the registry. Dispatch through a
    `Map`.
  - Split the HTTP routes into a small route table (`{method, pattern, owner|agent,
    handler}`) under `service/http/`.
  - Move `taskView` and friends into `service/provider-tasks.ts`.
  - Before refactoring, take a byte-for-byte snapshot test of `tools/list`, so the
    change is provably schema-preserving apart from the intended drift fixes.

#### ARCH-2 (High) The error model is flat: every error becomes 400, and there is no machine-readable code
- `server.ts:448` returns **400 for everything**: not-found (`taskView` throws
  "Provider task was not found."), revision conflicts (`providers/config.ts:40`), state
  conflicts and internal faults. Codes appear only ad hoc: `pairing_required`
  (`:318`), `review_rejected` (`:357`), `sync_rejected` (`sync-api.ts:84`).
- Clients and agents have to match on prose to decide whether to retry, refresh or give
  up. That is fragile given how much the design relies on retries and idempotency.
- MCP tool failures are thrown, so they surface as JSON-RPC protocol errors (`-32603`)
  rather than tool results with `isError: true`. Unknown tools also return `-32603`
  instead of `-32602`. Model clients treat protocol errors as transport failures rather
  than recoverable tool feedback.
- **Fix:** add `service/errors.ts` with `DomainError(code, status, message,
  {expose})`, plus subclasses `NotFound` (404), `Conflict` (409, for every
  `expectedRevision`/`expectedHead` mismatch), `Invalid` (400/422, mapped from
  `ZodError` with an issue list) and `Forbidden` (403). Anything else becomes a 500
  with a generic message, is logged with a request id, and the id is returned.
  - HTTP responses use `{error, code, requestId}`.
  - MCP `tools/call` returns `{isError:true, content:[{type:'text',text}],
    structuredContent:{code,...}}` for domain errors.

#### ARCH-3 (Medium) The service is effectively unobservable
- The only `console.*` calls in `service/` are `server.ts:66` and `server.ts:467`. The
  first prints a fixed string ("Background task retained for inspection.") and discards
  the error.
- `server.ts` has 18 `.catch(()=>{})`, and `service/` has 44 swallowed catches in total.
- The redacted 400 message tells the user to "check the service log", which contains
  nothing.
- **Fix:** add `service/log.ts` (JSON lines on stderr: `level`, `msg`, `requestId`,
  `task`, `err.name`, `err.message` with redaction). Log at every swallowed catch on
  background paths and on 500s. Replace the ~10 repeated
  `void worker.tick().catch(()=>{});void provider.worker.tick().catch(()=>{})` with a
  single `kick()` that logs failures.

#### ARCH-4 (Medium) No schema versioning or migrations
- `CREATE TABLE IF NOT EXISTS` runs in 15 module constructors (about 44 tables). The
  only evolution mechanism is the ad-hoc `PRAGMA table_info` / `ALTER TABLE` in
  `store.ts:17-18`. There is no `PRAGMA user_version`. Changing a column type,
  constraint or index, or backfilling data, has no safe home.
- `PRAGMA busy_timeout=5000` is set as a side effect of constructing `TaskJournal`
  (`providers/journal.ts:21`), so the connection's lock behaviour depends on
  construction order.
- The `settings` key-value table doubles as entity storage with unbounded per-entity
  keys: `sync.context:<version>`, `sync.generation:<ep>:<rev>`, `approval-grant:<id>`,
  `approval-pending:<id>`, `job.provider-receipt:<id>`.
- **Fix:** add `service/migrations.ts` with an ordered `[{version, up(db)}]` list run
  inside `Store`'s constructor in one immediate transaction.
  - Baseline v1 is the current union of tables; it is idempotent because of
    `IF NOT EXISTS`.
  - Later migrations move the per-entity settings keys into real tables.
  - Set connection PRAGMAs (WAL, `busy_timeout`, `foreign_keys`) in `Store`.

#### ARCH-5 (Medium) Three background job systems joined by a bridge
- The systems are:
  1. legacy Fish `jobs` with `service/worker.ts`;
  2. the `provider_tasks` journal with `TaskWorker` (`providers/worker.ts`), bridged
     back into `jobs` through `provider_jobs` and `ProviderJobs.sync`
     (`providers/jobs.ts:43-54`);
  3. `fish_voice_tasks` with its own `voices.tick`.
- A 1 s interval drives all three (`server.ts:66`), plus ad-hoc kicks after mutations.
  The lease and journal core is sound: generation-fenced lease, synchronous guarded
  transactions, standby takeover, a late outcome sent to `retainOrphan`, `submitting`
  turned into `needs_review` on recovery (`lease.ts:9-28`, `providers/worker.ts:35-63`).
  But recovery semantics are implemented three times, as are the legacy and new status
  vocabularies (`queued/submitting/waiting/downloading/succeeded` versus
  `queued/submitting/completed/needs_review`).
- **Fix (design, not staged here):** make Fish a `TaskAdapter` in the journal
  (operation `synthesis`, unit `credits`) and turn `jobs` into a read model. Until then,
  keep the bridge, but put all ticks behind one scheduler with the logging from ARCH-3.

#### ARCH-6 (Medium) The service depends on the native client's source tree
- `service/` imports more than 20 modules from `studio/`: `stable-json`, `proposals`,
  `model`, `script`, `episode-project`, `creative-resources`, `sync-*`,
  `document-codec`, `mix-controls`, `review`, `pronunciation-binding`, and others.
- The Docker image copies `studio/*.ts` (`Dockerfile:7`).
- The canonical JSON serializer is duplicated: `canonical` in `providers/journal.ts:12-16`
  and `studio/stable-json`.
- **Fix:** coordinate with the native reviewer to move pure, shared modules to
  `shared/` and have both trees import from it. That is a boundary change, so it is
  listed as future work rather than as a stage.

#### ARCH-7 (Medium) Configuration is scattered and assumes the working directory
- Environment reads are spread across `server.ts:32,36,51,454,458-459` and
  `store.ts:7`.
- The Fish credit cap `10000` is a literal in 14 places: `server.ts:106,145,152,158,
  251,335`, `store.ts:43-44`, `takes.ts:29,67`, `production.ts:93,107,123` and
  `providers/transcription.ts:30`.
- The Fish URL is hard-coded (`fish.ts:13`).
- Asset paths are relative to the working directory: `Bun.file("service/console.html")`
  (`server.ts:276`), `'tools/audio_metadata.py'` (`worker.ts:9`, `sync-api.ts:27`). The
  service works only when started from the repo root or from Docker's `WORKDIR /app`.
- **Fix:** add `service/env.ts`, which parses the environment once with zod (HOST,
  PORT, PUBLIC_ORIGIN, DATA_DIR, STUDIO_TOKEN, the provider keys and the credential KEK)
  and exports asset paths resolved from `import.meta.dir`. Add `service/limits.ts` with
  `FISH_CREDIT_CAP`.

#### ARCH-8 (Low–Medium) Hot-path inefficiencies
- **Fish connections:** every Fish operation opens a new MCP client, performs the
  `initialize` handshake (and possibly an OAuth refresh) and then closes it
  (`fish.ts:94-103`).
- **Schema fetching:** `fish.tools()` (paginated `tools/list`) is fetched again, and the
  schema recompiled with Ajv, on each request: `server.ts:98-101,242-247,253`,
  `takes.ts:53,62`, `production.ts:109,111`, `fish-voice.ts:14-16`. Ajv compiles each
  schema into generated code, so recompiling remote schemas per call is also the main
  ReDoS and CPU surface. Fish is trusted, so the risk is low.
- **Episode list:** `production.list()` (`production.ts:101`) loads every full episode,
  with all of its lines, to build a summary. It is unbounded and N+1, and `/v1/library`
  calls it and then makes a sync-head query per episode (`server.ts:339`).
- **Unbounded lists:** `store.list()` returns every job (`store.ts` `list()`), used by
  `trial_status` and `/v1/status` (`server.ts:251,337`). `production.shows()`
  (`production.ts:34`) is unbounded too.
- **Fix:** cache Fish tools with a TTL (for example 5 min, invalidated when a call
  fails because the schema has changed) and cache compiled validators by stable-JSON
  hash. Add a summary SQL query and cursor pagination to the list operations.

### MCP server quality

#### MCP-1 (Medium) Two MCP SDK generations, and production depends on the old one
- **What uses which:**
  - `@modelcontextprotocol/server@2.4.0` serves `/mcp` (`server.ts:22`).
  - `@modelcontextprotocol/client@2.4.0` is used by the newer tests
    (`agent-api.test.ts`, `sync-api.test.ts`, `server-modern.test.ts`,
    `creative-api.test.ts`) and by `tools/native_agent_fixture.ts`.
  - `@modelcontextprotocol/sdk ^1.0.0` (locked at 1.32.2) is used by
    **`service/fish.ts:1-11`, the production Fish OAuth client**, by legacy-client
    compatibility tests (`production.test.ts`, `integration.test.ts`,
    `recovery.test.ts`) and by `tools/check_service.ts` / `tools/check_production.ts`.
- **What is intentional:** testing that a v1 client can still use the v2 server's
  `legacy:'stateless'` mode (`docs/implementation-reviews/n7/in-progress.md:11`).
- **What is not:** production running on v1. It pulls express, hono, cors and similar
  packages into the `--production` image. The `^1.0.0` range is effectively unpinned
  apart from the lockfile. There are two copies of zod: the root uses `^3.25`, the MCP
  v2 packages bundle 4.6.7.
- **Fix:** port `fish.ts` to `@modelcontextprotocol/client` 2.4.0, which exports
  `OAuthClientProvider`, `auth` and `StreamableHTTPClientTransport`. Move `sdk` to
  `devDependencies`, pinned exactly at `1.32.2`, for the compatibility tests. Pin
  `ajv`, `zod` and `@types/bun` exactly. Consider moving to zod 4 later to share one
  copy.

#### MCP-2 (Medium) Error shape
See ARCH-2: tool failures should be `isError` results with a stable `code`.

#### MCP-3 (Low–Medium) Inconsistent surface conventions
- **Identifier names:** `episodeId` (most tools) versus `episode` (all sync tools);
  `taskId` versus `id` (`get_fish_voice_operation`, `get_recording_transcription`)
  versus `proposalId`; `contextId` versus `context` (`queue_provider_task`).
- **Pagination:** four styles. `before` integer cursor (`list_*`), `after`+`limit`
  (`get_agent_activity`), `clipOffset`/`noteOffset`+`limit` (`get_sync_version`) and
  `page` (`get_recording_transcription`). `list_episodes`, `list_shows` and
  `trial_status` are unbounded.
- **Output:** no `outputSchema`. `structuredContent` wraps arrays as `{items}` and
  scalars as `{value}` (`server.ts:265`), so the shape is unpredictable.
- **Tool count:** 51 tools is a lot for model tool selection. The legacy trial tools
  (`generate_trial`, `trial_status`, `fish_generation_schema`, `fish_voice_schema`)
  overlap `get_provider_capabilities` and `generate_episode`.
- **Fix (after the registry stage):**
  - Adopt `episodeId` / `taskId` / `cursor` / `nextCursor` everywhere, accepting the old
    names as deprecated aliases for one release.
  - Declare `outputSchema` for the read tools.
  - Hide the legacy trial tools from agent principals (owner-only), then remove them.
- **Good already:** descriptions state cost, side effects and idempotency. Annotations
  are used widely (18 `readOnlyHint` in `server.ts`, plus idempotency hints).
  `requestKey`-based idempotency is consistent. Scope filtering on `tools/list` hides
  tools a principal cannot call.

### Tests

- **Result:** 357 pass, 0 fail, 7220 expects, 105 files, 20.88 s (vendored Bun 1.4.2,
  macOS arm64).
- **Slowest tests (JUnit):** `workspace-rows` compact rows 1.39 s, `common-ownership`
  standby handoff 1.21 s, `workspace-rows` memo 1.19 s, `document-incremental` 1.10 s,
  `artifact-commit` 0.92 s. Slowest files: `workspace-rows` 2.6 s, `document-codec`
  1.9 s, `takes` 1.5 s. Nothing is pathological, and the suite is fast enough for
  pre-commit.
- **TEST-1 (Low) Organization.**
  - 48 of the roughly 95 `service/*.test.ts` files import no `./` service module: they
    test `studio/` logic (document codec, sync merge, navigation, mix, retention and
    so on). `bun test service` is in effect the whole TypeScript suite, and
    `service/` is 71% test files (105 tests against 42 sources).
  - Several tests print benchmark noise to stdout (`workbench`, `document-codec`,
    `workspace-rows`).
  - The tests need `ffmpeg`, `ffprobe` and `python3` on the host
    (`sync-audio.test.ts` and others), which is undocumented as a CI prerequisite.
  - **Fix:** move studio-only tests to `studio/tests/` (coordinate with the native
    owner) and update the `test` script. Gate the benchmark output behind
    `BENCH=1`.
- **TEST-2 (Low) Coverage gaps worth adding with the refactors:**
  - a byte-for-byte snapshot of `tools/list`, for both owner and each scope set;
  - HTTP status and code mapping;
  - migration from the current, unversioned schema;
  - credential v1 → v2 envelope migration and Fish token sealing;
  - the upload quota.

### Repo hygiene and best practices

#### H1 (High) The git index is a stale, inconsistent snapshot; do not commit it as-is
- 388 files are staged. **98 of them (`AM`) changed after staging, and 145 files are
  untracked**, among them `service/sync-api.ts`, `creative-api.ts`, `fish-voice.ts`,
  `transcription-groups.ts`, `music-*.ts`, `public-audio.ts`, `public-upload.ts`,
  `show-resources.ts`, `providers/pronunciation-research.ts` and roughly 50 tests and
  `studio/` modules.
- The staged `server.ts` (42 KB) is an older N6/N7 version whose imports do not include
  `sync-api`, `creative-api` and others. A commit made from the index would describe a
  tree that was never tested.
- The current branch is `master`, while the expected main branch is `main`.
- **Fix:** see the first-commit plan below.

#### H2 (High) A clean clone cannot typecheck
- `studio/app.contract.d.ts` is gitignored (`.gitignore`). It is generated by the
  `vendor/exact` toolchain (12 GB, Rust, set up by `tools/bootstrap.sh`), yet
  `service/test-project.ts:2` and at least 10 tests import it as a type
  (`workbench.test.ts:3` and others).
- Verified: copying `service/`, `studio/*.ts` and the configs into a temporary directory
  without that file makes `tsc --noEmit` fail with `TS2307 Cannot find module
  '../studio/app.contract.d.ts'`. Bun erases type-only imports, so `bun test` still
  passes.
- **Fix:** either commit the generated `.d.ts` (76 KB; add a check that it matches
  regeneration in native CI), or split the service typecheck so it does not depend on
  native contract typings, for example by moving those test helpers next to the studio
  tests (TEST-1).

#### H3 (Medium) No single check entry point, CI, linter or formatter
- The scripts are `test` and `typecheck` only. There is no `.github/` and no
  Biome/ESLint/Prettier/editorconfig.
- Code density is extreme: across `service/*.ts` and `service/providers/*.ts`, 807 of
  6428 lines exceed 200 characters and 208 exceed 500. Review diffs are therefore close
  to unreadable, which directly limits the value of review processes the repo
  otherwise invests in heavily.
- The 23 `tools/*.ts` files are not typechecked at all (the `tsconfig.json` include
  covers only `service/**` plus three studio entry points, which pull in all 57
  `studio/*.ts` transitively).
- **Fix:**
  - Add `tools/check.sh`: frozen install, typecheck (service and tools), `bun test
    service`, a host-tool presence check for ffmpeg, ffprobe and python3, and
    `git diff --exit-code -- bun.lock`.
  - Add `tsconfig.tools.json`.
  - Adopt Biome (a single binary for format and lint) last, as one mechanical
    reformatting commit.

#### H4 (Medium) Media and docs sprawl
- **Media:** `docs/ui-audit/evidence` is 14 MB, with 114 staged PNGs and more untracked.
  `docs/ui-audit/overhaul-2026-11-18` holds an MP4 of 1.3 MB. In total the staged blobs
  are about 17 MB. Image history in git grows forever.
- **Docs:** 281 doc files and 1.37 MB of Markdown. 65 files are review records in
  `docs/implementation-reviews/`. `VALIDATION.md` (36 KB) and `OPUS-REVIEW.md` (21 KB)
  sit at the root.
- **Fix:**
  - Track `docs/ui-audit/**/*.{png,mp4}` with Git LFS (`.gitattributes`), or keep only
    current evidence and archive the rest outside git.
  - Add `docs/README.md` as an index: current architecture, operations, validation
    and history.
  - Move point-in-time reviews (`OPUS-REVIEW.md`, `implementation-reviews/`) under
    `docs/history/`.

#### H5 (Low) Dependency pinning
- `@modelcontextprotocol/sdk ^1.0.0`, `ajv ^8.20.0`, `zod ^3.25.0` and
  `@types/bun ^1.4.4` are ranges. `bun.lock` plus `--frozen-lockfile` (Dockerfile,
  bootstrap) mitigate this, but the `package.json` ranges are misleading.
- **Fix:** pin exact versions (part of MCP-1).

#### H6 (Low) Dockerfile: good baseline, small improvements
- **Good:** non-root `USER bun`, a frozen production install layered before the source,
  a minimal `COPY` set, `.dockerignore` excludes tests, `HEALTHCHECK`, and the exec-form
  `CMD`, so SIGTERM reaches Bun's shutdown handler (`server.ts:465-466`).
- **Improve:**
  - Pin the base image by digest (`oven/bun:1.4.2-debian@sha256:...`).
  - Replace `curl` (installed only for the health check) with
    `bun -e "fetch('http://127.0.0.1:4318/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"`.
  - Set `ENV NODE_ENV=production`.
  - Use `COPY --chown=bun:bun` instead of a recursive `chown`.
  - Add `.env*` to `.dockerignore` (a defensive measure; the `COPY` set is already
    selective).
- Note that production deploys do **not** use this Dockerfile.
  `tools/deploy_coolify.py` ships a hash-verified source archive plus a bootstrap
  (`README.md:115-131`). That gives two deploy paths to keep equivalent; document which
  one is canonical.

#### H7 (Low) `.gitignore` gaps
- The core coverage is right: `.tools/` (838 MB), `vendor/` (12 GB), `studio/target/`
  (11 GB), `studio/.exact/`, `node_modules/` and `.runtime/` are all ignored.
- Add defensive patterns so that a misplaced `DATA_DIR` can never be committed:
  `*.sqlite`, `*.sqlite-*`, `pairing-token`, `provider-credential-key`,
  `*.receipt-*.json`, `.env*`, `studio/.gen/` (present in `.dockerignore` but missing
  from `.gitignore`) and `**/.DS_Store`.

---

## First-commit plan

1. Land Stage 5 (`.gitignore`, `.gitattributes`/LFS decision, `tools/check.sh`) first,
   or at least its `.gitignore` and `.gitattributes`.
2. Create the intended default branch: `git switch -c main` (the repo has no commits,
   so this only renames the unborn branch).
3. Rebuild the index from the working tree, not from the stale snapshot:
   `git add -A`, then review `git status --short | awk '{print $2}' | xargs du -k | sort -rn | head`.
4. **Include:** `service/**`, `studio/**` sources, contracts and assets (fixtures of
   about 1.5 MB), `tools/**` (scripts and fixtures, without `__pycache__`), `deploy/**`
   (decide whether the LAN IP and hostnames may stay), `docs/**` Markdown, media in
   `docs/ui-audit` **only if** tracked with LFS, `package.json`, `bun.lock`,
   `tsconfig*.json`, `Dockerfile`, `.dockerignore`, `.gitignore`, `.gitattributes`,
   `README.md` and `VALIDATION.md`.
5. **Exclude** (verify they are ignored): `.tools/`, `vendor/`, `studio/target/`,
   `studio/.exact/`, `node_modules/`, `.runtime/` and any `*.sqlite*`, pairing token,
   credential key or receipt. Either commit `studio/app.contract.d.ts` or resolve H2
   first.
6. Prove the commit is self-contained:
   `git clone . /tmp/as-verify && cd /tmp/as-verify`, then
   `bun install --frozen-lockfile && tools/check.sh`. The clone has no `.tools/`, so
   point `PATH` at the original repo's `.tools/bun/bun-darwin-aarch64/` (or any Bun
   1.4.2 or later) first. This must pass before the commit is pushed anywhere.
7. Commit message: an "Initial import" summary that lists the excluded artifact
   locations.

---

## Staged implementation plan

Rules: every stage must keep `bun test service` green and `tsc --noEmit` clean, and must
keep MCP tool names and HTTP paths backward-compatible unless the stage says otherwise.
Each file appears in **exactly one** stage, so stages 1–6 can run in parallel after
Stage 0. Stages 7–8 are sequential.

### Stage 0 — Foundation leaf modules (prerequisite; small; merge first)
New files only; no existing file changes.
- `service/errors.ts`: `DomainError`, `NotFound`, `Conflict`, `Invalid`, `Forbidden`;
  `toHttp(error, requestId) → Response` (with redaction of internal messages and a
  ZodError issue list); `toMcpResult(error) → {isError, content, structuredContent}`.
- `service/log.ts`: a JSON-lines stderr logger with redaction of bearer tokens, `mcp_`
  tokens and absolute paths.
- `service/env.ts`: a zod-parsed environment (HOST, PORT, PUBLIC_ORIGIN, DATA_DIR,
  STUDIO_TOKEN with at least 32 characters, AUDIO_STUDIO_OPENAI_KEY,
  AUDIO_STUDIO_XAI_KEY, AUDIO_STUDIO_CREDENTIAL_KEY), plus `assets.console` and
  `assets.audioMetadata` resolved from `import.meta.dir`.
- `service/limits.ts`: `FISH_CREDIT_CAP = 10000` and the existing media and sync limits
  re-exported for discoverability.
- `service/schema-cache.ts`: `compiledValidator(schema)` with an LRU of Ajv validators
  keyed by stable-JSON SHA-256.
- Tests: `service/foundation.test.ts`.
- Verify: `bun test service && tsc --noEmit`.

### Stage 1 — HTTP/MCP decomposition and error model (ARCH-1, ARCH-2, ARCH-3, SEC-2, SEC-4, ARCH-7 for server)
- Files: `service/server.ts`, new `service/http/routes.ts`, new
  `service/http/owner-routes.ts`, new `service/mcp/registry.ts`, new
  `service/mcp/tools.ts`, new `service/provider-tasks.ts`, `service/sync-api.ts`,
  `service/creative-api.ts`, `service/server-modern.test.ts`,
  `service/agent-api.test.ts`, new `service/mcp-registry.test.ts`, new
  `service/http-errors.test.ts`.
- Steps:
  1. Add a snapshot test of `tools/list` (owner, plus each scope combination) and of the
     HTTP route inventory.
  2. Introduce the registry (zod is the single source; JSON Schema is generated; access
     comes from the registry). Fix the documented drift (`create_edit_proposal`,
     `generate_trial`, `trial_status`, `approve_fish_voice_operation`) and update the
     snapshot deliberately.
  3. Move the routes to a table and the domain helpers to `provider-tasks.ts`.
  4. Map errors through `errors.ts` on HTTP (including in `sync-api.ts` and
     `creative-api.ts`) and as MCP `isError` results.
  5. Add a `kick()` helper and logging; use `env.ts` and `limits.ts`; resolve
     `console.html` and `audio_metadata.py` via `env.assets`; validate `STUDIO_TOKEN`
     and do not persist an environment-supplied token.
- Verify: `bun test service`, typecheck, and a snapshot diff limited to the intended
  drift fixes.

### Stage 2 — Credentials and Fish client (SEC-1, MCP-1, ARCH-8 Fish part, H5)
- Files: `service/fish.ts`, `service/providers/config.ts`, new
  `service/credentials.ts`, `package.json`, `bun.lock`, `service/fish.test.ts`,
  `service/providers/config.test.ts`, new `service/credentials.test.ts`.
- Steps:
  1. Extract seal/open into `credentials.ts`, using the KEK from
     `AUDIO_STUDIO_CREDENTIAL_KEY` and falling back to the key file. Write v2 envelopes
     with AAD; keep reading v1.
  2. Seal `oauth.tokens` and `oauth.verifier`, migrating plaintext lazily.
  3. Port `Fish` to `@modelcontextprotocol/client` 2.4.0. Add a tool-list cache with a
     TTL and optionally reuse the connection.
  4. Pin dependencies exactly. Move `@modelcontextprotocol/sdk@1.32.2` to
     `devDependencies`.
- Verify: `bun test service`, typecheck, `bun install --frozen-lockfile --production`
  in a temporary copy, and `bun -e "await import('./service/server.ts')"`, which must
  succeed without the dev dependencies. The `import.meta.main` guard prevents the
  server from listening.

### Stage 3 — Persistence migrations (ARCH-4, ARCH-8 job list)
- Files: `service/store.ts`, new `service/migrations.ts`,
  `service/providers/journal.ts` (remove the PRAGMA side effect),
  `service/store.test.ts`, new `service/migrations.test.ts`.
- Steps:
  1. Set connection PRAGMAs in `Store`.
  2. Make `user_version` baseline v1 equal the current union of `CREATE TABLE`
     statements, with the existing `ALTER` folded in.
  3. Add a test that opens a database built from today's unversioned schema with data,
     then asserts it upgrades to v1 losslessly.
  4. Add `store.list({limit, before})` with defaults that keep today's output.
- Leave the module-level `IF NOT EXISTS` calls for now; they are idempotent.

### Stage 4 — Production and job domain hygiene (ARCH-7, ARCH-8)
- Files: `service/production.ts`, `service/takes.ts`, `service/worker.ts`,
  `service/fish-voice.ts`, `service/providers/transcription.ts`,
  `service/production.test.ts`, `service/takes.test.ts`, new
  `service/production-list.test.ts`.
- Steps:
  1. Replace the `10000` literals with `FISH_CREDIT_CAP`.
  2. Replace the per-call `new Ajv().compile` with `compiledValidator`.
  3. Implement `production.list()` as a single summary query with an optional cursor.
     Results must be identical for existing callers, which the new test asserts.
  4. Resolve the `worker.ts:9` script path via `env.assets`. Log the swallowed
     background errors in `worker.ts` and `fish-voice.ts`.

### Stage 5 — Repo hygiene and CI entry point (H1–H7, SEC-5)
- Files: `.gitignore`, `.dockerignore`, new `.gitattributes`, `Dockerfile`,
  `tools/bootstrap.sh`, new `tools/check.sh`, new `tsconfig.tools.json`, `tools/*.ts`
  (only type fixes surfaced by the new config; excludes nothing that other stages
  touch), new `docs/README.md`, `README.md`, and moving `OPUS-REVIEW.md` to
  `docs/history/OPUS-REVIEW.md`.
- Resolve H2 here as well: either un-ignore and commit `studio/app.contract.d.ts`, or
  document regeneration as part of `check.sh`. The final choice belongs with the native
  owner.
- Verify: `tools/check.sh` passes locally and from a fresh `git clone` of the working
  tree; `docker build .` (optional, local only).

### Stage 6 — Agent resource quotas (SEC-3)
- Files: `service/sync-audio.ts`, `service/music-library.ts`,
  `service/pronunciation-audio.ts`, `service/sync-audio.test.ts`,
  `service/music-library.test.ts`, `service/pronunciation-audio.test.ts`.
- Steps: add a total cap on unverified bytes and a cap on concurrent unready manifests
  in `AudioStore.begin`, a stale-parts sweep method (called from the existing
  background tick in a later stage), and equivalent bounds for imports.
- Verify: tests assert that a refusal is a `DomainError` with code `quota_exceeded`
  (via Stage 0) and that existing flows are unchanged.

### Stage 7 — MCP surface v-next (MCP-3; sequential after Stage 1)
- Files: `service/mcp/registry.ts`, `service/mcp/tools.ts`, `service/sync-api.ts` (tool
  definitions only), `service/creative-api.ts` (tool definitions only), and the related
  tests.
- Steps:
  1. Canonical `episodeId` / `taskId`, with the old names as deprecated aliases.
  2. Uniform `cursor` / `nextCursor`, with defaults for the unbounded lists.
  3. `outputSchema` for the read tools.
  4. Hide the legacy trial tools from agent principals.
  5. Make the read tools pure (SEC-6) by materializing contexts on publish or prepare.

### Stage 8 — Formatting, linting and test relocation (sequential, last)
- Files: new `biome.json`, `package.json` (scripts `check`, `lint`, `format`; adding the
  Biome dev dependency), `bun.lock`, mechanical reformatting of `service/**` and
  `tools/**`, and moving the 48 studio-only tests to `studio/tests/` (coordinated with
  the native owner, who also owns `studio/` formatting).
- Verify: `tools/check.sh` plus `biome check`. A formatting-only commit should produce
  an empty `git diff -w --ignore-blank-lines` apart from line breaks; spot-check with
  the test suite.

### Future work (design needed; not staged)
- Fold the legacy Fish `jobs`/`Worker` and `fish_voice_tasks` into the provider journal
  as adapters (ARCH-5).
- Extract the pure modules shared between `studio/` and `service/` into `shared/`
  (ARCH-6).
- Restrict agent tokens to particular shows or episodes (SEC-7).
- Move the per-entity keys out of `settings` into tables (follows Stage 3).
