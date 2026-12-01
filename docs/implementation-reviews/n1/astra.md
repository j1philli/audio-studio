# Astra — independent cumulative N1 review

2026-11-16. **Recommendation: do not close N1 yet.** Four confirmed P2 defects undermine document ownership, migration or recovery. One additional existing P2 can reset an edited document. P2 here means a material correctness defect in a supported workflow; an N1 blocker need not be a P1 emergency.

## Scope and checks

Independently reviewed the cumulative first-party architecture and implementation across the Contract UI/controller, TypeScript document/review/take/production/navigation models, native mixer/live transport/import/export, service REST/MCP/OAuth/worker/SQLite persistence, test suites, deployment/tooling and validation/roadmap records. Used the staged build-8 baseline and working-tree N1 diff, including the untracked navigation module/tests. Read both requested roadmap/design documents and the targeted Mac navigation log. No other reviewer's findings were used to divide or substitute for this review.

- `bun test service`: **57 passed, 0 failed, 363 assertions** (local Bun **1.3.7**, not the pinned 1.4.2).
- `bun run typecheck`: passed.
- Additional inline, in-memory checks reproduced missing-current-audio acceptance, legacy route rejection, unqualified draft writes and same-job download reset. Download reproduction replaced `fetch` with synthetic responses; no provider calls or credits.
- No UI drives, native builds, deployments, real credential reads or app/service/test edits. The Mac/iOS suites reported as running by the parent are **not** counted as independently passed here. Vendor/generated code and binary assets were not exhaustively audited.

## Confirmed N1 blockers

### N1-1 — P2: legacy sessions are catalogued under an owner their migrated documents reject

**Evidence:** `studio/navigation.ts:8` assigns every archived session without `showId` to show `1` and the name “Signal & Sound.” `studio/model.ts:23–25` instead assigns a legacy project with any other title to `on-device`. `studio/app.ts:98–105` requires the catalog owner and migrated document owner to agree.

**Reproduction:** Place a build-8-style session `{src, title, path}` in the library, with an archived project titled “Second show” and no `showId`. The navigation index advertises it under show `1`; opening that advertised route returns `Saved episode identity does not match this link.` This happens even if “Second show” already exists in the local show list. Its `on-device` route also has no matching catalog entry.

**Consequence:** An upgrade can make existing offline episodes inaccessible from the new Shows hierarchy. The older preparation-session opener may still provide a workaround, but that does not make the advertised route valid.

**Fix:** Migrate catalog entries and all document snapshots together using one owner-resolution policy. Resolve a legacy match once, persist the result, and use an explicit stable orphan owner when ambiguous. Test a genuinely pre-N1 archive from a non-default show; the existing migration/default-library cases do not cover this.

### N1-2 — P2: missing-source validation is bypassed for the current document and older open paths

**Evidence:** `studio/app.ts:100` returns success for the current source before the file checks at line 104. `openProduction` at lines 218–220 and `openSession` at lines 243–245 also bypass those checks. In the UI, `studio/app.contract:380` defines readiness using identities only, and lines 387–393 hydrate only a different source/owner. Ordinary startup reads `project.json` directly.

**Reproduction:** Store a current document referencing `app:/data/absent.wav`, without that file. `activateRoute` returns `{ok:true}` and `setGain` successfully creates a revision. This was verified with in-memory storage whose `stat` correctly throws for missing files.

**Consequence:** Relaunching the very episode whose recording disappeared opens an editable document instead of the promised unavailable-source recovery state. The native graph can fail later, but that failure does not gate the editor. The new test checks only an *inactive* archived document, so it passes.

**Fix:** Centralize activation/validation for startup, same-source reopen, cached opening and route hydration. Expose an explicit hydration status to the view and mutation layer. Validate assets actually needed by the active arrangement; separately report missing history-only assets rather than blocking an otherwise playable arrangement merely because an unused asset remains in `assets`.

### N1-3 — P2: draft routes are qualified, but their writes and native header actions are not

**Evidence:** `studio/app.ts:175–186` takes no expected show/draft identity for draft, cast, speaker-detection or script-import writes; each operates on whichever library draft is selected when the operation executes. `prepareProduction` likewise reads global selection at lines 195–198. `studio/app.contract:1608–1613` makes only the scroll content inert on a mismatched/pending draft route; **New** and **Save** remain outside that guard. Draft hydration errors have no equivalent to the episode recovery panel.

**Reproduction:** Select show 2, change selection through `openDraft('1','1',...)`, then deliver a previously captured `draftField('script', oldText, ...)`: show 1 receives the old text successfully. No expected-owner argument exists to reject this. More directly, an invalid show/draft URL leaves the last valid draft selected and its header Save enabled when that draft contains text.

**Consequence:** A stale draft operation can write another draft. A failed draft link can upload the last active draft while the displayed route names a different one. Separate mutation queues and a filesystem lock serialize execution but do not establish ownership.

**Fix:** Carry expected show ID and draft ID from the originating screen through every draft mutation, import and prepare action, and validate them inside the library lock. Gate the entire production destination, including native header actions, until its owner matches; show an explicit failed-link recovery view. Test delayed input/import completion across draft switches and Save on an invalid draft link.

### N1-4 — P2: cloud show ownership still uses mutable, nonunique names

**Evidence:** `service/production.ts:93` omits the actual show ID from episode summaries. `studio/navigation.ts:9` resolves summaries by local ID or name and otherwise manufactures `remote:${ep.showName}`. `studio/app.ts:237` uses `find(remoteId matches OR name matches)` when downloading an episode, then the same name-based fallback. `refreshProduction` replaces the episode summaries at lines 189–192.

**Trigger/consequence:** Two remote shows with the same name collapse into one parent; the service permits such shows. A same-name local show can win before a later local show with the correct remote ID, assigning the downloaded episode to the wrong parent/cast context. A rename or refresh can also change the inferred owner. Source-qualified episode IDs prevent overwriting those episodes, but do not establish the stable Show → Episode relationship N1 promises.

**Fix:** Return immutable remote show IDs in library summaries. Use a persisted remote-ID-to-local-ID mapping, prefer exact identity matches, and namespace unmatched remote owners by ID rather than display name. Restrict name matching to an explicit one-time legacy migration. Cover duplicate names, renamed shows and multiple local copies of a cloud cast.

## Other confirmed current defect

### C-1 — P2: downloading the same latest job resets local edits and accessible history

**Evidence:** `studio/app.ts:374–376` unconditionally activates `openDocument(makeProject(...))`, even when the job/source is already active or archived. `activateDocument`/`archiveSession` at lines 31 and 69–74 archive the previous state under the same identity. `openSession` returns early for the now-current identity at line 243.

**Reproduction:** Mock the same latest job twice. Download, set clip 1 gain to 0.5, then download again. Gain changes from **0.5 to 1**, and accessible history changes from **two snapshots to one**. Calling `openSession` for the source reports success but leaves gain at 1. The old archive temporarily exists, but a later archive of the reset document can overwrite it.

**Consequence:** The visible “Download latest Fish take” action silently resets an edited session with no ordinary undo path. This predates the new hierarchy and is not a request to implement cloud synchronization early.

**Fix:** Treat an existing immutable source as an idempotent reopen of its saved document. If replacement/reset is desired, make it explicit and preserve a separately addressable branch. Add a repeated-download test with gain, timing, history and notes already present.

## Architecture and test objections requiring follow-up

- **Cold incoming links are not demonstrated by the current tests.** `studio/app.contract:384–386` and `622–628` can restore a saved location/selection without checking whether the initial route is an explicit incoming destination. The new tests at `app.test.contract:582–628` navigate only after bootstrap or reload the same saved passage. Test a fresh launch with saved episode A but requested passage B, then a different passage within A. Verify parent reconstruction and that bookmark restoration cannot overwrite route focus. I have not driven this startup interleaving, so it is a risk, not an additional confirmed defect.
- **Identity belongs in requests and snapshots, not only visible-route guards.** Most episode write guards now run under `project.lock`, which is a meaningful improvement. But controller callbacks commonly supply global `project.src`, not captured origin identity (`app.contract:822–839`, `886–889`), and `workspace` reads the document and review through separate reads (`app.ts:43–44`, `285–288`). Exercise delayed callbacks and cross-source resource refreshes. A mock lock that always succeeds immediately cannot prove ordering safety; `navigation.test.ts:8` uses exactly that mock.
- **Native normalization has a concurrency risk.** Live configuration and rendering use different queues (`StudioAudio.swift:10–19`, `LiveAudio.swift:57`), while `AudioEngine.swift:34–61` uses the same deterministic temporary/output paths and an existence-check-then-convert sequence. The signal tests validate the shared kernel well but do not stress simultaneous first-time normalization from those queues. Add that stress check before claiming race-free playback/export; no native reproduction was attempted here.
- **The N1 tests overrepresent the bundled fixture.** The advertised two-episode offline gate needs a controller-level test with two real cached manifests and audio, differing passage IDs/bookmarks, restart, missing active audio and a pre-N1 archive. Source guards tested by directly supplying the wrong source prove the data check, not that stale UI events carry the wrong source correctly.
- The service's transaction boundaries, retained uncertain submissions, bounded polling retries, optimistic adoption revisions and exact delivery snapshots have meaningful coverage. Passing simulated-provider tests establishes none of live billing, real provider schema stability, public ingress reachability or physical-device audio behavior.

## Known later roadmap gaps — not N1 defect findings

- N2 owns a single root transport, uninterrupted library browsing, completed/cancelled Back semantics and full viewport restoration. The current page-level transports and pause paths are not treated as surprise N1 regressions.
- N3/N4 own unified passage editing, edge-gesture behavior, one audition owner, exact parked return, contextual A/B and honest cached-reference handling. The unused `ClipBlock.cancel` hook deserves an explicit gesture test there.
- N5 owns addressable note/receipt/history presentation, replace-in-place traversal and Send preflight. Routes for these are declared at `app.contract:9–18`, but destination views are not implemented; merely accepting their URL is not completion. Until implemented, return an explicit unsupported/recovery destination instead of treating declaration as evidence. The N1 design gate's phrase “reopen a passage/note” conflicts with the later N5 allocation: record that note-specific presentation is deferred rather than claiming this gate passed unchanged.
- N6 owns final wide/narrow desktop composition, menus, keyboard/accessibility and native parity gates. Existing captures and prior build validation do not certify this milestone.
- Provider/agent expansion, cloud/offline conflict reconciliation, pronunciation, music discovery and production-scale completion remain planned. The supplied observation that public `/health` returns Cloudflare **403/1010** is a recorded connectivity issue for the agent milestone, not a newly verified application-auth defect. I made no public connectivity request.

Only this report was written. Preserve the staged build-8 work and the untracked N1 sources when applying fixes.
