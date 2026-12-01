# Architecture review resolution (2026-11-19)

This record follows up the two architecture reviews of 2026-11-18:
- [service, security and repo hygiene](service-and-repo.md);
- [studio client](studio.md).

It lists what was implemented, how, and what remains. The UI pass that ran alongside this
work is recorded in the [UI resolution](../../ui-audit/claude-2026-11-18/resolution.md).

No separate implementation records were written for the service stages. The states
below come from the source and from the review's stage list. Line numbers in the
reviews are now stale: `service/server.ts` went from 54 KB to 267 lines.

## Service: stages

| Stage | Status | What landed |
|---|---|---|
| 0 Foundation | Done | `service/errors.ts`: `DomainError` plus `NotFound`, `Conflict`, `Invalid` and `Forbidden`; `toHttp` with redaction and the ZodError issue list; `toMcpResult`. `log.ts`: JSON-lines stderr logging with token and path redaction. `env.ts`: the environment parsed once with zod, with asset paths from `import.meta.dir`. `limits.ts`: `FISH_CREDIT_CAP`. `schema-cache.ts`: an LRU of compiled Ajv validators. Covered by `foundation.test.ts`. |
| 1 Decomposition and error model | Done | `server.ts` is now the composition root. HTTP routes are tables in `service/http/routes.ts` and `owner-routes.ts`, with auth in `http/auth.ts` and responses in `http/respond.ts`. MCP has one registry, `service/mcp/registry.ts`, where zod is the single source and JSON Schema is generated, plus `tools.ts` and `endpoint.ts`. Domain helpers moved to `service/provider-tasks.ts`. HTTP errors are typed, `{error, code, requestId}`, with an `X-Request-Id` header. MCP failures are `isError` results with a stable `code`. `STUDIO_TOKEN` must be at least 32 base64url characters and is never persisted. There is one `kick()`. Snapshot and mapping tests: `mcp-registry.test.ts` (+ `__snapshots__`), `http-errors.test.ts`. |
| 2 Credentials and Fish client | Done | `service/credentials.ts`: AES-256-GCM v2 envelopes bound to their purpose by AAD, using the KEK from `AUDIO_STUDIO_CREDENTIAL_KEY` with a fallback to the key file. v1 envelopes are still read. Fish `oauth.tokens`, `oauth.verifier` and `oauth.client` are sealed, and plaintext is migrated on read. Fish uses `@modelcontextprotocol/client` 2.4.0 with a 5-minute tool-list cache (`FISH_TOOLS_TTL_MS`). The MCP endpoint uses `@modelcontextprotocol/server` 2.4.0. Dependencies are pinned exactly, and `@modelcontextprotocol/sdk` 1.32.2 is a dev dependency. Covered by `credentials.test.ts`. |
| 3 Migrations | Done | `service/migrations.ts` with ordered migrations tracked by `PRAGMA user_version`. v1 is the baseline union of the unversioned module schemas; the test fails if a module's `CREATE TABLE` drifts from it. v2 adds `agent_connections.resources` (SEC-7). Covered by `migrations.test.ts`. |
| 4 Production and job hygiene | Done, one residue | `FISH_CREDIT_CAP` replaces the `10000` literals. `production.list({limit, before})` is one summary query (`production-list.test.ts`). Validators are cached in `takes.ts`, `production.ts` and `fish-voice.ts`. Background errors are logged. **Residue:** `provider-tasks.ts` still compiles the live Fish schema with `new Ajv` on every `queue` and `searchVoices` call. |
| 5 Repo hygiene | Done, decisions pending | `tools/check.sh` is the single entry point: contract build, Biome, typecheck of service and tools (`tsconfig.tools.json`), and `bun test service`. `pretest` and `pretypecheck` regenerate `studio/app.contract.d.ts`, which resolves H2 by documented regeneration rather than committing it. Also: `.gitattributes` (LF scripts, binary fixtures, LFS lines commented out), defensive `.gitignore` and `.dockerignore` patterns, and a Dockerfile with a digest-pinned base, `NODE_ENV=production`, `COPY --chown` and a Bun health check. `tools/bootstrap.sh` verifies Bun's SHA-256. Docs are indexed in [`docs/README.md`](../../README.md), and `OPUS-REVIEW.md` moved to [`docs/history/`](../../history/OPUS-REVIEW.md). There is no CI configuration (`.github/` does not exist). |
| 6 Agent upload quotas | Done | `service/quotas.ts`: per-principal and total caps on unverified upload bytes and on concurrent unready manifests, retained-storage bounds, and a stale-parts sweep. Owner flows are not metered. Refusals are `quota_exceeded` (sync-audio, music-library and pronunciation-audio tests). |
| 7 MCP surface v-next | Done | Canonical `episodeId` and `taskId`, with old names accepted as deprecated aliases (passing both is refused). Uniform `cursor` / `nextCursor` paging. `outputSchema` for read tools. The legacy trial tools are owner-only. SEC-6: read tools are pure, and contexts are created explicitly with `create_episode_context`. Covered by `mcp-surface.test.ts`. |
| 8 Formatting, linting, test relocation | Done | Biome (`biome.jsonc`, `bun run lint` / `format`, part of `tools/check.sh`) formats and lints `service/**`, `studio/*.ts`, `studio/tests/**` and `tools/**/*.ts` (291 files, 0 errors; warnings listed by `bun run lint`). Contracts use `contract fmt`. 47 studio-only tests moved to `studio/tests/`; the test command is `bun test service studio/tests`. |

## Service: findings

| Finding | Status |
|---|---|
| SEC-1 plaintext Fish tokens; key beside data | Resolved (Stage 2). The KEK can now come from the environment. If it does not, the key file is still on the data volume. |
| SEC-2 inconsistent error exposure | Resolved (Stage 1): one redacting mapper for HTTP and MCP |
| SEC-3 no upload quota | Resolved (Stage 6) |
| SEC-4 unvalidated, persisted owner token | Resolved (Stage 1, `env.ts`) |
| SEC-5 unchecked bootstrap download | Resolved (Stage 5) |
| SEC-6 "read" tools write | Resolved (Stage 7) |
| SEC-7 verb-scoped tokens | Resolved, beyond the review's plan. `service/resource-scope.ts` resolves every id a tool or route names to its show. Credentials can carry `resources: {shows, episodes?}` (migration v2). Out-of-scope calls fail with `out_of_scope`, and bad ids at creation fail with `invalid_resources`. Settings › Agent connections creates scoped credentials ([impl-tok-scopes.md](../../ui-audit/claude-2026-11-18/impl-tok-scopes.md)). Covered by `resource-scope.test.ts`. |
| ARCH-1 god-module | Resolved (Stage 1) |
| ARCH-2 flat errors | Resolved (Stage 1) |
| ARCH-3 unobservable | Resolved (`log.ts`, used by the engine, quotas and the error mappers) |
| ARCH-4 no migrations | Resolved (Stage 3) |
| ARCH-5 three job systems | **Partial**, see below |
| ARCH-6 service depends on `studio/` | **Open**, see below |
| ARCH-7 scattered configuration | Resolved (`env.ts`, `limits.ts`, `env.assets`) |
| ARCH-8 hot paths | Mostly resolved: the validator cache, the list summary query and the Fish tool cache. The `provider-tasks.ts` Ajv residue remains (Stage 4). |
| MCP-1 two SDK generations | Resolved (Stage 2) |
| MCP-2 error shape | Resolved (Stage 1) |
| MCP-3 surface conventions | Resolved (Stage 7) |
| TEST-1 organization | Done: studio-only tests are in `studio/tests/`. Gating benchmark output behind `BENCH=1` is not done. |
| TEST-2 coverage gaps | Resolved. Tests now cover the `tools/list` snapshot, HTTP mapping, migration from the unversioned schema, credential v1→v2 and Fish sealing, and quotas. |
| H1 stale index; no commit | **Open**: owner decision (see below) |
| H2 clean clone cannot typecheck | Resolved by regeneration in `pretest` / `pretypecheck` / `tools/check.sh` |
| H3 no check entry point, linter or formatter | Resolved except CI, and Biome covers service source only |
| H4 media and docs sprawl | Docs index and `docs/history/` done. LFS pending (owner). |
| H5 dependency ranges | Resolved (Stage 2) |
| H6 Dockerfile | Resolved. The review's question remains: is the Dockerfile or `tools/deploy_coolify.py` the canonical deploy path? |
| H7 `.gitignore` gaps | Resolved |

### ARCH-5: what landed and what remains
There is now one execution engine:
- `service/providers/execution.ts` is the journal's fenced one-shot execution. It is
  shared by `TaskWorker` (OpenAI/xAI provider tasks) and by Fish voice operations.
- `service/providers/engine.ts` (`BackgroundEngine`) is the only tick entry point. It
  runs three lanes, `jobs`, `provider` and `voices`, under the provider journal's single
  generation-fenced lease. All lanes are recovered on adoption and log their failures.

**Remaining.** Fish speech's post-submission phases have no journal equivalent yet:
polling with a retained Fish task id, bounded download retries and the 30-minute window.
So `jobs` still runs its own state machine under the shared lease, and is still bridged
to `provider_tasks` by `ProviderJobs.sync`. Two steps remain:
1. Fold Fish speech in as a journal adapter, with operation `synthesis` and unit
   `credits`.
2. Make `jobs` a read model, so there is one status vocabulary.

### ARCH-6: shared package
This is not started, and there is no `shared/` directory. `service/` still imports the
pure modules from `studio/`, and `Dockerfile` copies `studio/*.ts` flat. The canonical
JSON serializer is still duplicated (`providers/journal.ts` `canonical` and
`studio/stable-json`). This is the same work as the studio review's Stage 7.

## Studio client: stages and findings

| Stage / finding | Status |
|---|---|
| Stage 0 / F1: commit the baseline | **Open**: owner decision (see below) |
| Stage 1: guardrails (F4, F5) | Done. The guard `contract-refs.test.ts` (now in `studio/tests/`) checks route literals, `viewLocation` suffixes, `expect state` roots and `expect tree missing` testIds. Its `knownVacuous` list is empty. The three vacuous assertions were fixed in U1. `package.json` has `check` and `pretest`. |
| Stage 2: leaf contract files, `fn` de-duplication (F9) | Done ([impl-studio-split.md](impl-studio-split.md)). `shapes.contract`, `format.contract`, an extended `policy.contract` with named route predicates (F4); duplicate helpers, `WorkflowLink` and `TakePreview` removed. Plan byte-identical for 2a. |
| Stage 3: split `Studio` members (F2, F6) | Done ([impl-studio-split.md](impl-studio-split.md)). `app.contract` 6,505 → 3,331 lines; 32 `members-*.contract` feature files; 23 dead members removed. Plan byte-identical; guarded by `studio/tests/contract-refs.test.ts`. |
| Stage 4: route chrome (F3) | Done by the UI pass (U2). The 18 pasted footers are now one `RouteFooter` call each, with a root `provide` of `TransportFacts`. The dead `KeyboardDone` props are gone, and route lists became `policy.contract` predicates. |
| Stage 5: route screen components | Not started. U4 moved presentational parts into `review-ui.contract`, but no route branch has become a `screen-*.contract` component. |
| Stage 6: data module cleanup (F7, F10) | Done for F7 ([impl-studio-data.md](impl-studio-data.md)). `app.ts` 149 KB → 2.5 KB composing 17 typed `sources-*.ts` feature modules and 8 `app-*.ts` internals; shared helpers replace copy-paste; Biome-formatted. F10 (route-local drafts in root state) remains. |
| Stage 7: `shared/` package (F8) | Not started (ARCH-6) |
| F11 hygiene | Open. `.tools/` still mixes the toolchain with scratch evidence. `studio/exact.mjs` hard-codes an absolute Bun path (see the owner decisions below). |
| F12 leave the workspace to the UI rework | Done. The UI pass restructured the episode shell (U1–U3). |
| Test relocation (TEST-1, Stage 6c) | Done (47 files to `studio/tests/`). |

## Decisions for the owner

1. **Git LFS for docs media (H4).** About 17 MB of PNG and MP4 evidence in `docs/ui-audit/`.
   The LFS lines in `.gitattributes` are written but commented out. Enabling them requires
   `git lfs install` and `git add --renormalize docs/` before the first commit, and every
   clone and runner then needs git-lfs. The alternative is to keep only current evidence in
   git.
2. **LAN IP in `deploy/`.** `deploy/named-ingress.yml`, `named-ingress.Dockerfile` and
   `trial-ingress.Dockerfile` contain `http://192.168.1.88:43180`, and so does the
   README's Deployment section. Decide whether they may be committed or should be
   parameterized.
3. **Branch rename.** The unborn branch is `master`, but the intended default is `main`.
   `git switch -c main` before the first commit only renames the unborn branch.
4. **First commit (H1, F1).** The index is still a stale partial snapshot, and there are no
   commits. Follow the review's [first-commit plan](service-and-repo.md#first-commit-plan):
   rebuild the index from the working tree, exclude `.tools/`, `vendor/`, build outputs and
   any data files, then prove a fresh clone passes `tools/check.sh`. Do this after the
   in-progress studio stages land, so the first commit is a tested tree.
5. **Hard-coded Bun path in `studio/exact.mjs`.** Line 2 tries `$BUN`, then
   `~/.bun-1.4.2/bin/bun`, then falls back to this checkout's absolute
   `.tools/bun/bun-darwin-aarch64/bun` path. A clone elsewhere works only if `$BUN` is
   set (`tools/check.sh` sets it). The file is generated by `exact new` and rewritten by
   `bun exact.mjs update`, so a hand edit may not survive. Decide whether to commit it
   as is, patch it after each update, or ask for an Exact option.
6. **Canonical deploy path (H6).** Decide whether production uses the Dockerfile or
   `tools/deploy_coolify.py`, so that only one has to be kept equivalent.

## Verification

Final merged tree: `tools/check.sh` → `check: ok` (438 Bun tests, Biome 0 errors, both typechecks, contract build clean). Native: macOS 91 passed / 0 failed / 3 skipped; iOS 89 passed / 0 failed / 5 skipped.

Stage gates were `tools/check.sh` (contract build, Biome, both typechecks and the Bun
tests). Native suites ran on the merged tree; see the
[UI resolution's validation](../../ui-audit/claude-2026-11-18/resolution.md#validation).
No provider requests or deployments were made.

## Device pairing and production deploy (2026-11-19)

- **Pairing:** devices now pair with codes instead of a copied server secret ([API](../../pairing/API.md)). The first device uses the setup code printed in the service log ("Pair your first device"); afterwards a paired device (Settings › Pair another device) or the web console creates one-time codes. Each device has its own revocable owner credential (migration v3); `STUDIO_TOKEN` still works as a fallback. Local end-to-end evidence: `.tools/claude-pass/pairing-e2e/e2e.log` (setup code → pair → second device → MCP credential → `tools/list` with 31 tools → revocation).
- **Deployed** source `376a7374…` to audio.j1philli.gg after a fresh online database backup at `/data/backups/pre-376a7374fc13.sqlite` (the deploy script now takes a per-deploy backup and checks it is non-empty).
- **Incident:** the first container crash-looped for about 13 minutes (10:23–10:36 CST) with `Permission denied: '/app/service'`. The Stage 5 Dockerfile hardening had narrowed `chown -R bun:bun /data /app` to `/data`, but the Coolify launcher writes the verified source into `/app` at start as the `bun` user. Restored `/app` ownership and redeployed; the service started cleanly and migrations ran. Lesson: smoke-test the bundle through `tools/start_coolify.py` in the built image, not only the bundle directly.
- **Physical-iPhone fetch failure (fixed):** on the iPhone 16 Pro every request failed with "didn't answer in time". The underlying error, now kept as a "Details" suffix on network errors, was Exact's `fetch: a request timeout must be 1 to 3600000 ms`. On a physical device the host derives an out-of-range deadline from `AbortSignal.timeout(…)`; simulator and Mac drives under the agent clock accept it, so no automated run caught it. All app fetches now use the host's `exactTimeout`, and `studio/tests/fetch-deadline.test.ts` forbids `AbortSignal.timeout` in app sources. The iPhone then paired with the live service using the setup code.
