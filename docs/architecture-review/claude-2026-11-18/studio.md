# Studio client: architecture and best-practices review

Reviewer: Claude (read-only review, 2026-11-18). Scope: `studio/` (Contract view, TypeScript data module and Swift module surface), test layout and client hygiene. `service/` is covered only where it meets the client.

What I ran: `contract build app.contract --json` (exit 0, 2 `tamber-unreachable` warnings, about 8 s), `tsc --noEmit` (clean, 1.2 s), `bun test service` (357 pass, 7,220 assertions, 22 s), `contract test` on all 18 `.test.contract` files (all parse), `contract fmt --check`, and several small probe programs compiled in `/tmp` to check what Exact allows (see the [capability matrix](#exact-capability-matrix-verified-by-compiling-probes)). I launched no simulators or apps and made no provider calls. Before running, I had to put `~/.cargo/bin` ahead of `/opt/homebrew/bin` on `PATH`, because Homebrew's cargo rejects `+1.97.0`. `tools/native.sh` already does this; a bare `bun exact.mjs contract build` does not.

---

## Executive summary

1. **Nothing is committed.** `git log` reports no commits. Core files are untracked: `app.contract:1-2` imports `library-ui.contract` and `workflow-ui.contract`, and `app.ts` imports 21 `sync-*`/`stable-json`/… modules, all untracked. The staged index alone does not build. Old versions are kept as copies in `.tools/` (`n1-app.contract`, `n2-app.ts`, …) and checked with `tools/source_fingerprint.py`. **Fix this first.** Parallel implementation agents (worktrees, branches, merges) depend on it.
2. **`Studio` is one root component covering 4,330 lines** (`app.contract:1002-5331`): 237 `state`, 136 `derive`, 44 `resource`, 69 `mutation`, 367 `action` and 36 `task`, with a 2,109-line `view` (`3223-5331`) that dispatches 28 route branches inside one `for e in stack(nav)`. Exact documents a 1,500-line cap and gives three supported ways to split. All three compile in probes, and two of them produce a **byte-identical compiled plan**, so they can be verified mechanically:
   - `members` files: root members moved into other files.
   - leaf `use` files: shapes and `fn`s.
   - route-screen child components: a route's `navigationKey` column may be the root node of a component in another file.
3. **The single biggest duplication is per-route chrome.** The same 1,632-character `ScreenPlayer(...)` call and the same audition-failure block are pasted 20 times (about 11% of the file's 449 KB). `KeyboardDone` is called 17 times with 5 props it never reads.
4. **Route names are unchecked magic strings.** The compiler accepts `e.name == "itme"` (probe). One 10-name list is copied 21 times in the view, and four more overlapping lists live in `fn`s and `follow`. Today there are no typos (I checked with a script), but nothing prevents one.
5. **The test guardrails are weaker than they look.** `contract test` only parses: an unknown `expect state` name passes. 404 `expect state` assertions are tied to root member names. Three `expect tree missing` assertions name testIds that no longer exist anywhere, so they always pass. `studio/tools/*.test.contract` is never discovered by `test`/`verify`. A sub-second Bun guard test closes most of these gaps.
6. **The data module is a second god-module, and nearly unreadable.** `app.ts` is 146 KB in 1,030 lines (longest line 4,939 characters), with 146 source handlers in one object literal. All of `studio/*.ts` is written one statement chain per line. Boilerplate repeats heavily:
   - endpoint normalisation: 26 copies, using two different regexes
   - `(e as Error).message`: 88 copies
   - sha256-to-hex helpers: 8 copies
   - native ops: 18, all untyped
7. **`studio/` is also the shared domain library for the service.** 14 service production files import 20 studio modules. `Dockerfile:7` copies `studio/*.ts` flat, so moving client TypeScript into subfolders would quietly break the server image. 46 of the 105 test files under `service/` test only studio code.

**Recommended order:** commit and add guardrails, then make the mechanical, plan-identical splits (shapes/fns into leaf files, then `members`) during a short freeze before UI work branches. After that, the UI rework extracts each route into a screen component before redesigning it. Data-module cleanup runs in parallel because it does not touch `app.contract`. Leave the episode-workspace branch (`3399-4042`) to the UI rework.

---

## What is in good shape

- The Contract and TypeScript seam compiles clean. `tsc --noEmit` is clean under `strict`, and every studio module is reached through service tests' imports.
- The fast data tier is genuinely fast: 357 tests in 22 s, with in-process `app.fetch` and no bound ports.
- Exact idioms are mostly followed: real `routes`, newest-wins and queued mutations with `then`, keyed children, `when`-gated resources, `persist` for settings, and native back via `navigationBack`.
- Route policies (`app.contract:989-996`) are pure, and `service/ui-policy.test.ts` evaluates them directly.
- The data module follows Exact's guidance: mutations return shaped refusals (`{ok:false,error}`), and grants are explicit (`app.ts:54`).

---

## Findings ranked by leverage

### F1. No commit; core sources untracked (blocks everything else)

- `git log` fails with "current branch 'master' does not have any commits yet".
- These files are untracked even though the app needs them to build:
  - 37 files in `studio/`: `library-ui.contract`, `workflow-ui.contract`, `stable-json.ts`, every `sync-*.ts`, `music.ts`, `quality.ts`, … and 3 Swift modules.
  - 20 files in `tools/` and 56 in `service/`.
- Many staged files were edited after staging (`AM`).
- `.tools/` holds hand-made snapshots in place of version control: `n1-app.contract`, `n2-app.ts`, `build8.contract`, `home-before-redesign.contract`, plus 51 one-off `.py` codemods (`apply-n4-astra-fixes.py`, `add-production-ui.py`, …).
- `VALIDATION.md:12` links to `.tools/releases/Audio-Studio-UI-overhaul-macOS.zip`, which is an ignored path.

**Recommendation:** make an initial commit of the full working tree now (gitignore already excludes `.tools/`, `vendor/`, `target/` and `.exact/`). Afterwards, `git rev-parse HEAD` plus a clean-tree check can replace `source_fingerprint.py` as the provenance record. This is a precondition for running several agents in worktrees.

### F2. `Studio` is one root component (4,330 lines)

- Member counts in `app.contract:1002-3222` are listed in summary point 2.
- The view (`3223-5331`) is one `main`, with one `for e in stack(nav)` (`3228`) and 28 `if e.name == …` branches. The largest is the episode workspace (`3399-4042`, 644 lines, 10 routes, a hand-rolled wide split with `navigationSplit="none"`).
- Shapes and `fn`s take `45-1000`. The 16 other components in the file take `5332-6108`.
- Exact's constraints shape the solution:
  - Only the root may declare `resource`, `mutation` and `task` (`vendor/exact/docs/contract-for-agents.md:711`, `contract-grammar.md:371`). All data and side-effect timing therefore stays in `Studio`. Decomposition means moving members into files and pushing view and route-local UI state into children, not distributing data ownership.
  - A root over the 1,500-line cap "keeps its members and moves them into files by feature: `members "./composer.contract"`" (`contract-for-agents.md:716`, `contract-grammar.md:351-368`).
  - A members file cannot `use` a `fn` or shape from the root file; the compiler rejects that as a cycle (probe). **Shapes and `fn`s must move to leaf files first.**
- Members are already roughly grouped by feature, in contiguous blocks in the first half:
  - voices `1203-1245`
  - provider settings and connections `1246-1313`
  - approval `1314-1388`
  - provider work, caches and retention `1389-1461`
  - transcription and assistant `1462-1556`
  - sync and agent inbox `1557-1620`
  - quality `1621-1668`
  - pronunciation and music `1669-1786`
  - clip mix `1787-1849`

  The second half (`1850-3222`: document, playback and audition, timeline editing, review, production, takes) is interleaved and needs more care.

### F3. Per-route chrome is copied 20 times

- `ScreenPlayer(...)` appears 20 times. All 20 calls are character-for-character identical: 1,632 characters, 26 props. Examples: `app.contract:3254`, `3275`, `3323`, `4042`, `5331`.
- The 6-line audition-failure block before each call (`testId=routeControl(e.id, top(nav).id, "audition-failure")`) is also repeated 20 times, and contains the 10-route magic list each time.
- `KeyboardDone` is called 17 times, in 4 variants that compute `paused`, `ready`, `stopReady`, `toggle` and `stop`. The component (`5692-5707`) declares those 5 props and **never reads them**.
- This is why every UI change to the player or failure banner touches 20 sites. It is also the easiest place for screens to drift apart.

**Recommendation:** add one `RouteFooter` component (in `workflow-ui.contract` beside `ScreenPlayer`):
- Props: `entry`, `current`, `url`, `name`, `owned` and `sameSource`.
- Everything else comes from a root `provide` of a `TransportFacts` record plus the 8 transport actions through `inject`. Provide/inject of a shape record and of an action both compile (probe).
- Pass `current=top(nav).id`, because children cannot read `nav` (probe). The footer then calls `routeControl(entry, current, …)` and **every testId stays the same**.
- Remove the 5 dead `KeyboardDone` props.

### F4. Route names are unchecked magic strings

- The compiler does not validate route-name literals: `if e.name == "itme"` and `["itme"].includes(top(nav).name)` both compile (probe).
- Lists in use today:
  - `["note","receipt","history","revision","proposal","sync","syncCompare","quality","transcription","clipMix"]` is copied 21 times (`3250 … 5327`).
  - The episode-workspace set appears at `1097` (`workspaceTop`, which is dead) and `3399`.
  - The settings set appears in `follow` (`2393`).
  - Five `fn` lists (`989-995`) overlap but differ. For example, `auditionTransportRoute` includes `pronunciation`, `music` and `voices`, but the repair list above does not. That may be intentional, but no name records the intent.
- `studio/navigation.ts:128` (`viewLocation`) re-encodes 15 route URL patterns by hand, separately from the `routes nav` block (`app.contract:4-43`).
- A script check found 0 undeclared route names in use today; the only declared name never used is `notfound`.

**Recommendation:**
- Put named predicates in a leaf `policy.contract`: `auditionRepairRoute`, `episodeWorkspaceRoute`, `settingsRoute`, and the existing 8 `fn`s.
- Replace the 21 copies with those calls.
- Add a guard test (F5) that every `.name == "…"`, list-of-names and `path("…")` literal is a declared route, and that `viewLocation`'s suffixes match route patterns.

### F5. Test guardrails don't match how tests are written

- **No semantic check before native runs.** `contract test` only parses: a test with `expect state doesNotExist == 1` compiles to JSON with exit 0 (probe).
- **Heavy white-box coupling.** Across `studio/*.test.contract` there are 404 `expect state` and 189 `expect text`/`tree` assertions. The most-asserted roots are `workspace` (101), `nav` (51), `paused` (39), `focusedClip` (25) and `auditionActive` (22). Renaming a root member therefore breaks native tests silently, until a 75-journey native run.
- **Vacuous assertions.** `experience.test.contract:44` and `:79` assert `expect tree missing "global-transport"`, and `:266` asserts `expect tree missing "keyboard-play"`. Neither testId exists in any `.contract` file, so these assertions can never fail.
- **Tests that never run by default.** `test` and `verify` discover only `*.test.contract` files beside `app.contract` (`vendor/exact/scripts/app.mjs:550-553`). The 7 files in `studio/tools/` (`n2-launch`, `n3-local-notes`, `cold-link`, …) and `tools/native-music.test.contract` therefore run only when named by hand. Fixtures also write temporary tests into `studio/tools/` (`tools/native_review_fixture.ts:21`, `native_large_download_fixture.ts:39`).
- **`ui-policy.test.ts` is coupled to file layout.** `service/ui-policy.test.ts:8-18` regex-parses one-line `fn` declarations out of `app.contract` and `eval`s them. Moving those `fn`s to another file, or running `contract fmt` if it ever wraps them, breaks the test.

**Recommendation:** add a guard test (Stage 1) with these checks:
- route literals (F4)
- `expect state` / `clock until state` roots are declared members (all valid today)
- literal testIds in `tap`, `type`, `expect text` and `expect tree` exist in some `.contract` file, with an allow-list for computed families such as `clip-`, `show-` and `background-`
- unused props and members as a warning list

Also remove or replace the 3 vacuous assertions. Then either promote `studio/tools/*.test.contract` beside `app.contract` or move them to `tools/native-tests/` with documented invocation, and name test files by feature rather than milestone.

### F6. Dead code the compiler doesn't report

I checked each of these with `grep -w` across every `.contract`, `.test.contract`, `.ts` and `tools/` file.

- **23 unreferenced `Studio` members:**
  - `routeAttempt@1079`, `workspaceTop@1097`, `setPolicyConfidence@1344`, `setPolicyRemoval@1350`, `pronunciationNotice@1672`, `playingWavePath@1921`, `takePanelReady@1923`, `fitTransport@1949`
  - `transportEditable@2192`, `fullTransport@2197`, `auditionTransport@2198`, `browsingTransport@2199`
  - `openProduce@2403`, `openEpisodeActions@2466`, `pickBin@2503`, `showPanel@2711`, `selectDraft@2987`, `newEpisodeDraft@2991`, `selectShow@2995`, `addShow@3001`, `loadCloudDraft@3005`, `openSavedSession@3044`, `failedMedia@3221`
- **Test-only derives:** `parkedReturnExact@2091` and `keyboardPlaybackAllowed@2200`. Keep them, but comment that they exist for tests.
- **Unused props:**
  - `KeyboardDone`: `paused`, `ready`, `stopReady`, `toggle`, `stop`
  - `ClipBlock`: `compact`, `cancel`
  - `Inspector`: `showText`
- **Unused component:** `WorkflowLink` is imported at `app.contract:1` and declared at `library-ui.contract:65`, but has 0 uses.
- **Unused shape:** `TakePreview`.
- **TypeScript not reachable from `app.ts`:**
  - `studio/workbench-fixture.ts` (test fixture, used only by service tests)
  - `studio/transcript-compare.ts` (used only by `service/transcription-groups.ts` and its test)

### F7. Data module (`app.ts`) is a second god-module and is not formatted

- **Size and layout.** `app.ts` is 146,266 bytes in 1,030 lines:
  - helpers at `52-502`
  - `const sources: Sources = {` at `503`, holding 146 handlers through `1029`
  - the longest line is `845`, at 4,939 characters

  Other modules use the same one-line style: `sync-client.ts` is 21 KB in 87 lines, `voice-workshop.ts` 11.7 KB in 28 lines. No formatter is configured.
- **Repeated boilerplate:**
  - `.trim().replace(/\/+$/,'')` endpoint normalisation: 26 copies in `app.ts`, plus 2 in `approval-cache.ts`. A *different* normaliser, `.replace(/\/$/,'')`, appears at `app.ts:212` and `recording-download.ts:13`, so `"https://x//"` normalises differently on different paths.
  - `(e as Error).message`: 88 copies in `app.ts`.
  - `assertSource(`: 46 copies.
  - `try{…return {ok:true,error:''}}catch(e){return {ok:false,error:…}}` wrappers: roughly 70.
  - sha256-to-hex: 8 local copies at `approval-cache.ts:7`, `cast-sync.ts:10`, `sync-client.ts:15`, `sync-workbench.ts:14`, `proposals.ts:4`, `sync-review.ts:6`, `sync-origins.ts:6` and `takes.ts:30`, besides the `hex` helper in `sync-hash.ts:4`.
- **Demo fixture special-casing in production code.** `'assets/trial.wav'` is special-cased at 7 sites: `model.ts:24`, `takes.ts:16-18`, `navigation.ts:57`, `workspace.ts:34`, `listening.ts:4`, `app.ts:246` and `app.ts:294`.
- **Untyped native boundary.** `NativeModule.later(request: Record<string, unknown>): Promise<Record<string, unknown>>` (`app.contract.d.ts:876`) is called with 18 distinct `op` strings: `live`, `syncHash`, `newId`, `import`, `cacheClock`, `verifyDownload`, `render`, `quality*`, `mediaStatus`, `exportCache*`, `export`, `deliver`, `cache*`. Results are narrowed with `as {…}` casts. The matching Swift is in `studio/modules/apple/*.swift` (976 lines).
- **Error handling is consistent with Exact.** Mutations return refusals and reads throw. However, the blanket `catch` turns programming errors (`TypeError`) into user-facing messages. A shared `refuse(e)` could log non-domain errors.

### F8. Client/service boundary: `studio/` is the shared library

- **Shared modules.** 14 service production files import from `../studio/`. The largest consumers are `sync-api.ts` (audition, document-codec, episode-project, model, proposals, review, sync-history) and `agents.ts`. Test files add 58 imports of `model`, 26 of `app` and 24 of `document-codec`.
- **Packaging.** `Dockerfile:7` (`COPY studio/*.ts studio/*.json ./studio/`) ships the whole client data module, fixtures included, into the server image, and **only flat files**.
- **Type-checking.** Root `tsconfig.json` names only `studio/model.ts`, `script.ts` and `production.ts`. The rest is checked transitively through service tests.
- **Test location.** 46 of the 105 test files under `service/` import only studio modules, for example `document-codec`, `sync-merge`, `retention`, `workspace` and `ui-policy`. `service/test-project.ts` is a test helper with a non-test name, so it ships in the image.
- **Wire shapes are defined twice.** Example: the provider-task view is an untyped object literal in `service/server.ts` and an independent zod schema in `studio/provider-tasks.ts:5`. The client uses 26 `/v1/...` path literals.

**Recommendation:**
- Keep client TypeScript flat for now; any subfolder needs a `Dockerfile` change.
- Move studio-only tests to `tests/studio/`.
- Later, together with the service reviewer, extract a `shared/` package for the modules both sides import, plus shared zod wire schemas. Exact links `file:` packages outside the app (`vendor/exact/scripts/app.mjs:1013-1014`).

### F9. `fn` placement and duplication across contract files

- Identical formatters:
  - `stamp` (`app.contract:982`) and `catalogDuration` (`library-ui.contract:16`)
  - `playerTime` (`workflow-ui.contract:3`), which differs only by clamping to ≥ 0
- Identical control-id helpers: `componentControl` (`app.contract:999`), `libraryControlId` (`library-ui.contract:14`) and `workflowControlId` (`workflow-ui.contract:1`).
- **Should these be TypeScript?** Mostly no. Views and derives need synchronous calls, and Contract cannot call TypeScript except through a resource. The route policies are deliberately in Contract and tested via `ui-policy.test.ts`. They should move to leaf files (`format.contract`, `policy.contract`), not to TypeScript.
- Two smaller candidates:
  - `clipFill` (`985`) maps palette names, which a tamber token could do.
  - The 10-way header-title ternary at `3402` could be a named `fn episodeHeading(...)`.

### F10. Route-local drafts and secrets live in the root

- **Secrets.** `providerKey`, `providerCap`, `providerName`, `providerLoaded`, `connectionLabel`, `connectionGenerate` and `issuedToken` (`1252-1258`) are root state. Two tasks manage them:
  - `loadProviderForm` (`1263`) copies the loaded record in.
  - `clearSettingsSecrets` (`1269`) wipes secrets whenever the top route is not providers or connections.
- **The same "Loaded sentinel + load task" pattern** appears at `policyLoaded` / `loadApprovalForm` (`1317`, `1331`) and `mixLoaded` / `loadClipMix` (`1783`, `1795`).
- **Exact's documented alternative** is a child component made once the record is in, with its state initialised from props and keyed by the record's revision (`contract-for-agents.md:720-787`). The state's lifetime then *is* the route's, and the clearing task disappears.
- **Test safety.** None of these names (or `newShowName`, `libraryQuery`, `outlineQuery`, `music*`, `quality*`, `pronunciation*`, `assistantPrompt`) is referenced by any test, so moving them is safe for tests.
- **Limits:**
  - Children cannot run tasks or react when a reply arrives. To clear a field after a successful save, remount the child via a key that the refreshed resource changes.
  - Drafts read by a root resource must stay in the root, for example `clipMixPreview` (`1787`), which takes all `mix*` drafts.

### F11. Hygiene affecting the client

- **`.tools/` mixes toolchain and scratch.** It is 837 MB with 3,965 entries: the pinned Bun toolchain alongside scratch evidence (`audio-engine-test` 482 MB, `n9-implementation` 104 MB, `claude-pass` 89 MB), release zips, snapshot contracts and codemods. It is ignored, but its purpose is unclear and docs link into it.

  **Recommendation:** `.tools/` should hold toolchain only. Move scratch to an ignored `.scratch/`, keep any reusable codemod in `tools/`, and upload artifacts somewhere that is not an ignored path.
- **Disk usage.** `studio/target` is 11 GB and `vendor/` 12 GB (`vendor/exact/target`); both are ignored correctly. `studio/.exact` (74 MB) holds stale scratch tests such as `n3-final-fixes.test.contract`; harmless, since it is ignored.
- **The generated type file is gitignored but required.** `studio/.gitignore:6` ignores `app.contract.d.ts`, yet `tsc` and 28 service files `import type … from '../studio/app.contract.d.ts'`. On a fresh clone, `bun test` and `tsc` fail until a `contract build` runs. `tools/bootstrap.sh` does not run one, and `package.json` `"test": "bun test service"` does not build.
- **Formatting.** `contract fmt --check` fails on all three contract files. Formatting `app.contract` today would grow it from 6,108 to 10,062 lines and touch 6,066 lines, a guaranteed conflict with any concurrent edit. New files should be born formatted, and `app.contract` formatted only once it is small.
- **`tools/` mixes concerns:** deploy (Coolify, ingress), fixture generators, native-drive fixtures, Swift audio harnesses and Python helpers. A `tools/deploy/` / `tools/native/` / `tools/audio/` split is optional, low-leverage tidying.

### F12. Leave the episode workspace to the UI rework

`app.contract:3399-4042` renders `home`, `performance`, `review`, `note`, `receipt`, `history`, `revision`, `agent`, `proposal` and `providerTask` in one route column:
- a toolbar at `3431`
- a hand-rolled wide split with editor and detail panes at `3467-3625`
- a 7-way detail switch from `3626` (`agent…`, `review`, `note`, `receipt`, `history`, `revision`)

This is the part the navigation rework is most likely to restructure. Extracting it beforehand would be wasted effort. Have the UI rework extract it as its first step instead.

---

## Exact capability matrix (verified by compiling probes)

The probe programs are in `/tmp/claude-exact-probe`; they are not part of the repo.

| Question | Result | Note |
|---|---|---|
| Route screen (`column navigationKey=…`) as the root node of a child component in another file | **Compiles.** Wrapping it in an extra element is rejected with `lower-route-place`, so the compiler does inline through the component | Not verified on native at runtime. Verify one route on macOS/iOS before scaling up |
| Route frame component using `slot` and `children`, with the `header` passed in the slot | Compiles | Not verified that native projects a header through the slot. Prefer each screen owning its `header` directly |
| `members "./x.contract"` on the root | Compiles. **The plan is byte-identical** to the inlined version (`cmp`) | Place each `members` line where the block was. Reordering members may change the plan |
| Shapes and `fn`s moved to a leaf file used from the root | Compiles. **The plan is byte-identical** | Shapes from used files appear in the generated `app.contract.d.ts` |
| A members file calling a `fn` declared in the root file | **Rejected** (`contract-use-missing`, and a `use` back to the root is `contract-use-cycle`) | Leaf files come first |
| `provide`/`inject` of a shape record and an action | Compiles | `contract-for-agents.md:788` |
| A child reading `nav` / `top(nav)` | **Rejected** (`unknown name nav`) | Pass `entry` and `current` ids; `path()` works in used files |
| A child declaring `resource`, `mutation` or `task` | Not allowed | `contract-for-agents.md:711`; device facts like `exactViewport()` are allowed |
| Route-name typos | **Not detected** | Needs the guard test |
| `contract test` validating state names or testIds | **No** (parse only) | Needs the guard test |
| `use` of `"../x.contract"` from a subfolder | Accepted by the compiler, **but the docs say paths cannot contain `..`** | Keep contract files flat in `studio/` with name prefixes |

---

## Staged refactor plan

Each stage ships on its own and has an objective check. "Plan-identical" means:

```sh
contract build app.contract -o /tmp/before.plan    # before the change
contract build app.contract -o /tmp/after.plan     # after the change
cmp /tmp/before.plan /tmp/after.plan               # must match
```

Baseline today: 766,572 bytes. When the plan is identical, a native run is optional.

### Fast default check (adopt in Stage 1)

```sh
export PATH="$HOME/.cargo/bin:$PATH"
(cd studio && ../.tools/bun/bun-darwin-aarch64/bun exact.mjs contract build app.contract --json --errors-only)  # ~8 s; refreshes app.contract.d.ts and type-checks app.ts
.tools/bun/bun-darwin-aarch64/bun x tsc --noEmit                         # ~1 s
.tools/bun/bun-darwin-aarch64/bun test service tests                     # ~22 s today (357 tests), plus the guard test (<1 s)
```

That is roughly 35 s in total, with no simulators.

- **Native checks:** run `tools/native.sh test macos` for any stage whose plan changes, and `verify ios --strict` at UI milestones.
- **Optional:** `contract test` on every `.test.contract` (about 28 s run sequentially) to catch syntax errors in test files.

### Stage 0: Commit the baseline (owner, ~30 min)

- **Do:**
  - Initial commit of the whole working tree.
  - Agree on two short "freeze windows" for Stages 2–3.
  - Optionally add `.scratch/` to `.gitignore` and start moving scratch out of `.tools/`.
- **Files:** git only, plus `.gitignore`.
- **Risk:** none.
- **UI conflict:** none.

### Stage 1: Guardrails (no `app.contract` edits)

- **Do:**
  - Add `package.json` scripts: `check` (the three commands above) and `pretest` (contract build, so the `.d.ts` exists on a fresh clone).
  - Add the guard test `service/contract-refs.test.ts` (to move with Stage 6c). It checks:
    - route literals and `viewLocation` suffixes (F4)
    - `expect state` roots
    - literal testIds, including `expect tree missing`
    - prints unused props and members
  - Fix the 3 vacuous assertions in `experience.test.contract`.
  - Decide what to do with the `studio/tools/*.test.contract` files (promote or relocate).
- **Files:** `package.json`, `service/contract-refs.test.ts` (new), `studio/experience.test.contract` (3 lines), optionally `tools/bootstrap.sh`.
- **Verify:** `bun run check`.
- **Risk:** low.
- **UI conflict:** none. Ship this before or alongside UI work.

### Stage 2: Leaf contract files and `fn` de-duplication (plan-identical, except 2b)

- **2a. Mechanical move:**
  - Move all 108 shapes (`45-977`) to `studio/shapes.contract`. Optionally split later as `shapes-sync.contract` and so on.
  - Move the policy `fn`s (`989-996`) to `studio/policy.contract`.
  - Move `stamp`, `fraction`, `precise`, `clipFill`, `routeControl`, `componentControl`, `clipControl`, `taskName`, `passageAt`, `waveAt` and `commentValue` to `studio/format.contract`.
  - Generate the `use` lines with `contract fmt --uses app.contract`.
  - Update `service/ui-policy.test.ts:8` to read `policy.contract`, keeping those `fn`s on one line, or better, parse every file.
  - **Verify:** plan-identical, then `bun run check`.
- **2b. De-duplicate:**
  - Have `library-ui.contract` and `workflow-ui.contract` `use` `stamp` and `componentControl` from `format.contract`, deleting `catalogDuration`, `libraryControlId` and `workflowControlId`. Keep `playerTime`'s clamp as `stamp(max(0, t))`.
  - Remove the `WorkflowLink` import and component, and the `TakePreview` shape.
  - **Verify:** contract build, `bun run check`, one `tools/native.sh test macos` run (the plan changes slightly).
- **Files:** `studio/app.contract` (lines 1–1000 only), `studio/shapes.contract`, `studio/policy.contract`, `studio/format.contract` (new), `studio/library-ui.contract`, `studio/workflow-ui.contract`, `service/ui-policy.test.ts`.
- **Risk:** low.
- **UI conflict:** low. It touches only the top of `app.contract`, which UI work rarely edits, but new shapes added concurrently will conflict trivially. **Do it in freeze window 1.** It takes about an hour, much of it mechanical.

### Stage 3: Split `Studio`'s members into feature files (plan-identical)

- **3a. Contiguous feature blocks**, one `members` line at each block's old position:
  - `studio/members-voices.contract` (`1203-1245`)
  - `members-settings.contract` (`1246-1313`)
  - `members-approval.contract` (`1314-1388`)
  - `members-provider-work.contract` (`1389-1461`)
  - `members-transcription.contract` (`1462-1556`)
  - `members-sync.contract` (`1557-1620`)
  - `members-quality.contract` (`1621-1668`)
  - `members-pronunciation-music.contract` (`1669-1786`)
  - `members-clip-mix.contract` (`1787-1849`)

  This moves about 650 lines. **Verify:** plan-identical.
- **3b. Delete the 23 dead members** (F6). **Verify:** contract build, then the guard test. The plan shrinks.
- **3c. The interleaved second half**, as `members-playback.contract`, `members-timeline.contract`, `members-review.contract` and `members-production-takes.contract`, grouped by name prefix. Grouping non-contiguous members changes declaration order, so the plan may differ. In that case, verify with `bun run check` plus `tools/native.sh test macos`.
  - Leave the navigation and activation core (`1002-1190`, `2374-2470`, including `follow`) in `app.contract`. The UI rework owns it.
- **Files:** `studio/app.contract` (members region) and about 13 new `studio/members-*.contract` files.
- **Result:** `app.contract` goes from 6,108 to about 3,100 lines (routes, navigation core, `view`).
- **Risk:** low semantically, **high textually.**
- **UI conflict:** high if concurrent. **Do 3a and 3b in freeze window 1, immediately after Stage 2, before UI branches are cut.** 3c can come in freeze window 2, or be skipped if the UI rework restructures playback anyway.

### Stage 4: Route chrome de-duplication

- **Do:**
  - Add `RouteFooter` (the audition-failure banner plus `ScreenPlayer`) to `workflow-ui.contract`.
  - Add a root `provide` of a `TransportFacts` record and the transport actions.
  - Replace the 20 footer copies with `RouteFooter(entry=e.id, current=top(nav).id, url=e.url, name=e.name, owned=…, sameSource=…)`.
  - Remove the 5 dead `KeyboardDone` props from the component and its 17 call sites.
  - Replace the remaining magic route lists with `policy.contract` predicates.
- **Files:** `studio/app.contract` (`view`: 20 + 17 + about 24 sites), `studio/workflow-ui.contract`, `studio/policy.contract`, `studio/shapes.contract`.
- **Verify:** contract build, `bun run check` (the guard test confirms testIds unchanged), `tools/native.sh test macos`, then `verify ios`.
- **Risk:** medium. This is the first plan change in the view.
- **UI conflict:** **touches every route branch.** Do it as the **first commit of the UI rework**, in freeze window 2, or have the UI agent do it before redesigning anything. It removes about 50 KB from the file the UI work will edit.

### Stage 5: Route screen components (one route per PR)

- **Do:**
  - For each route, move its branch body into `studio/screen-<route>.contract` as `component <Route>Screen`. Its root node is the `column navigationKey=…` itself; no wrapper element, or `lower-route-place` rejects it.
  - The screen takes `entry` and `current` (for `routeControl`) plus its data as props or `inject`.
  - The root branch becomes `if e.name == "x"` followed by the screen call.
  - First pass: move the view only. Second pass: move route-local drafts into child state where F10's limits allow.
- **Order** (fewest root dependencies and least likely redesign first): `connections`, `providers` (keyed by `providerSettings.revision`; this removes `clearSettingsSecrets` and `loadProviderForm`), `providerWork`/`providerReceipt`, `voices`, `connection`, `storage`, `export`, `actions`, `import`, `range`, `outline`, `send`, `approval`, `transcription`, `pronunciation`, `music`, `quality`, `generation`, `clipMix` (drafts stay in the root), `sync`/`syncCompare`, `production`, `produce`, `shows`/`show`/`newShow`/`launch`.
  - The episode workspace (`3399-4042`) is UI-rework-owned (F12).
- **Pilot first.** Run `connections` alone through `tools/native.sh test macos` and `verify ios` to confirm native routing and header projection through a component boundary before scaling up.
- **Files per PR:** `studio/app.contract` (one branch), `studio/screen-<route>.contract` (new), possibly `studio/members-<feature>.contract` (drafts removed).
- **Risk:** low to medium per route.
- **UI conflict:** **per route.** Split ownership: the UI agent extracts and redesigns the routes it is changing, and a refactor agent extracts the rest. Agree a route-to-owner list up front so two agents never edit the same branch.

### Stage 6: Data module cleanup (TypeScript only; no `app.contract` conflict)

- **6a. Formatter.**
  - Adopt a formatter for `studio/*.ts` (Biome or Prettier; neither is configured today) and land one formatting commit plus `.git-blame-ignore-revs`.
  - Land it in a freeze window, because UI work may touch `app.ts` sources.
  - **Verify:** `bun run check`, and plan-identical (the plan does not include TypeScript, but the `.d.ts` is unchanged).
- **6b. Helpers.** New flat files:
  - `studio/service-url.ts`: one `serviceBase(endpoint)`, which reconciles the two regexes (decide whether trimming whitespace is intended)
  - `studio/hash.ts`: `sha256Hex`, `sha256HexJSON`
  - `studio/reply.ts`: an `attempt()` / `refuse()` wrapper that logs non-domain errors
  - `studio/demo.ts`: `isDemoSource`
  - `studio/native-ops.ts`: an op-to-request/response type map for the 18 ops, with narrow runtime checks, replacing `as` casts

  **Verify:** `bun run check`, then one native run, because native ops are touched.
- **6c. Split the `sources` map.** Move the 146 handlers into `studio/sources-<feature>.ts`, each `satisfies Partial<Sources>`, and have `app.ts` compose them into a `Sources` (the compiler then checks the whole set is present).
  - Keep files flat because of `Dockerfile:7`.
  - Move the 46 studio-only tests from `service/` to `tests/studio/`. Move `workbench-fixture.ts` there too, and rename `service/test-project.ts` to make its test-only role clear.
- **Files:** `studio/*.ts`, `package.json`, the moved tests and `.dockerignore` (already excludes `**/*.test.ts`).
- **Risk:** low to medium.
- **UI conflict:** none in `app.contract`. It conflicts with UI work only if that work adds or changes data sources in `app.ts`; land 6a and 6c between UI merges.

### Stage 7 (later, with the service reviewer): a `shared/` package

Move the modules both sides import into `shared/` as a `file:` dependency of the studio app:
- `stable-json`, `model`, `document-codec`, `script`, `proposals`, `review`, `episode-project`
- `sync-format`, `sync-limits`, `sync-history`
- `creative-resources`, `mix-controls`, `pronunciation-binding`, `review-audio`, `transcript-compare`

Also move the `/v1` wire schemas there as zod, starting with provider tasks and sync. Update `Dockerfile:7` and `tsconfig.json`. **Risk:** medium; verify with a native build and the hosted-service smoke test.

---

## Sequencing with the UI and navigation rework

| Stage | Touches `app.contract`? | Conflict with UI work | When |
|---|---|---|---|
| 0 Commit | no | none | now |
| 1 Guardrails | no (one test file) | none | now, parallel |
| 2 Leaf files | lines 1–1000 | low | **freeze window 1**, before UI branches |
| 3a/3b Members split, dead code | members region | **high if concurrent** | **freeze window 1** |
| 3c Second-half members | members region | high | freeze window 2, or skip |
| 4 Route chrome | every route branch | **high** | first UI-rework commit (freeze window 2) |
| 5 Route screens | one branch per PR | per route | interleaved, route-to-owner list |
| 6 Data module | no | only via `app.ts` sources | between UI merges; 6b any time |
| 7 Shared package | no | none (service coordination) | after the rework settles |

Freeze window 1 takes a few hours of mechanical work, each step checked by plan `cmp`. It shrinks `app.contract` from 6,108 to about 3,100 lines and puts each feature's state and actions in its own file. After it, UI agents editing `view` and refactor agents editing `members-*` or `screen-*` files rarely touch the same lines.

## Not verified

- Native runtime behaviour of component-wrapped routes and headers passed through a `slot`. Both compile; pilot one route in Stage 5.
- Whether reordering members (Stage 3c) changes behaviour beyond plan bytes. Rely on the native suites.
- Swift module internals and anything in `service/` beyond the import boundary.
