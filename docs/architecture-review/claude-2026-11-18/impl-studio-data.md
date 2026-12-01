# Studio Stage 6 (data module cleanup): implementation notes

Scope: `studio.md` F7, F8 and Stage 6 (6a formatter, 6b helpers, 6c handler split), TypeScript only.
No `.contract` file was edited, and nor was `biome.jsonc`. The generated `app.contract.d.ts` is
byte-identical before and after (`cmp`), so the contract seam did not move.

## Result

| | Before | After |
|---|---|---|
| `studio/app.ts` | 149,151 B, 1,055 lines, longest line 4,939 chars, 147 handlers inline | 2,537 B, 68 lines: imports, `grants`, composition, `answer` |
| Handler modules | — | 17 `sources-*.ts`, each `export const xSources = {…} satisfies Partial<Sources>` |
| Shared data-module internals | in `app.ts` | 8 `app-*.ts` |
| Shared helpers (6b) | copy-pasted | `service-url.ts`, `hash.ts`, `reply.ts`, `demo.ts` |
| Formatting | none | every `studio/*.ts` (86 files) formatted with Biome using the repo's `biome.jsonc` settings |

Files stay flat in `studio/` because `Dockerfile` copies `studio/*.ts` only (F8). `app.ts` keeps its
exports (`answer`, `grants`, `repairEpisodeMedia`, `unreachable`; the last two are re-exported), so the
28 `service/` importers of `../studio/app` are unchanged.

### How `app.ts` composes

```ts
const sources: Sources = {...voiceSources, ...pronunciationSources, /* … 17 parts */};
const parts = [voiceSources, pronunciationSources, /* … */];
if (parts.reduce((n, part) => n + Object.keys(part).length, 0) !== Object.keys(sources).length)
  throw new Error('A data source is defined by two modules.');
export const answer: Answer = (source, args, store, storage, native) => sources[source](args, store, storage, native);
```

- **Typing.** Each part is `satisfies Partial<Sources>`, so handler parameters are typed contextually
  from the generated `.d.ts`, as they were under the old single `const sources: Sources`. A wrong
  name or a wrong return shape is an error in the part. The annotation on the composed object makes
  the compiler check that all 147 sources are present.
- **Duplicates.** A spread silently keeps the later of two handlers with the same name, and TypeScript
  does not report it. The load-time guard throws instead. Every test that imports `app` would hit
  it at once.
- **The one self-reference.** `activateRoute` called `sources.openProduction(…)`. It now calls
  `productionSources.openProduction(…)`, which is the same function object.

## Module map

Handler modules: 147 handlers, listed in their original order.

| File | Handlers |
|---|---|
| `sources-voice.ts` | voiceWorkshop, voiceRefresh, voiceEdit, voiceSelect, voiceImport, voiceUpload, voiceDraft, voiceRetry, voiceDecision, modelControls, refreshModelControls, castModelControl |
| `sources-pronunciation.ts` | preparePronunciationAudio, attachPronunciationAudio, pronunciations, refreshPronunciations, choosePronunciation, sharePronunciation, requestPronunciationResearch, retainPronunciationResearch |
| `sources-music.ts` | musicLibrary, searchMusic, prepareMusic, newMusicPlacement, placeMusic (plus a private `prepareMusic` helper) |
| `sources-mix.ts` | clipMixPreview, clipMix, setClipMix |
| `sources-quality.ts` | qualityWave, qualityProgress, qualityStatus, measureQuality, cancelQuality |
| `sources-storage.ts` | exportCache, pruneExportCache, audioCacheStatus, pruneAudioCache, retentionStatus, pruneTakeDownloads |
| `sources-sync.ts` | enableEpisodeSync, syncStatus, syncAction, syncChoice, castSyncStatus, castSyncChoose, castSyncAdopt (plus private `mergeAncestry`, `buildComparison`) |
| `sources-agent.ts` | acknowledgeAgentProposal, approvalPolicy, saveApprovalPolicy, applyAutomaticProposal, assistantDraft, saveAssistantDraft, assistantInbox, askAssistant, agentConnections, issueAgentConnection, revokeAgentConnection, agentInbox, syncAgentInbox, decideAgentProposal (plus private `proposalOrigin`) |
| `sources-provider.ts` | requestProviderAgain, settleProviderTask, providerWork, refreshProviderWork, providerTask, refreshProviderTask, refreshServiceSettings, providerSettings, saveProviderSettings |
| `sources-transcription.ts` | transcriptionRecordings, transcriptionStatus, retryTranscription, refreshTranscription, requestTranscription |
| `sources-navigation.ts` | repairMedia, navigation, validateEpisode, activationScope, activateRoute, openDraft, createDraft, createShow, listeningState, saveListening, openSession |
| `sources-takes.ts` | focusedWave, quoteRetake, takePanel, refreshTakes, requestRetake, requestUncertainRetake, passageControls, passageControl, refreshPassageControls, adoptLocalTake, publishTake (plus private `requestRetakeWork`) |
| `sources-production.ts` | production, draftField, castField, detectSpeakers, chooseShow, chooseDraft, newShow, cloudDraft, copyCatalogDraft, cloudCast, importScript, refreshProduction, prepareProduction, generateProduction, fishConnection, openProduction |
| `sources-review.ts` | prepareReview, discardReview, resolveReview, sendPreparedReview, captureNote, deleteNote, undoNoteDelete, setDirection, setMarkerKind, setMarkerComment |
| `sources-audition.ts` | buildAudition, auditionWave, momentWave |
| `sources-editing.ts` | project, workspace, setMuted, setGain, setTimingAtRevision, setTiming, split, duplicate, remove, historyStep, historyRestore, importRecording, arrangement |
| `sources-playback.ts` | preparePlayback, parkPlayback, controlPlayback, pollPlayback, previewGain, renderMix, exportMix, deliverExport, download |

Shared internals, moved from the `app.ts` helper region. A helper is exported only when another
module uses it.

| File | Contents |
|---|---|
| `app-document.ts` | The document store and its singletons: `FILE`, `documentReads`/`documentFlights`, `readDocument`, `read`, `writeDocument`, `withProject`, `withSyncProject`. Media validation: `MissingRecording`, `localMediaAvailable`, `validateMediaPaths`, `validateAssets`, `validateAudioFiles`, `validateDocument`. Also `registeredDocument`, `archiveSession`, `edit`. |
| `app-activation.ts` | `ActivationScope`/`ActivationGuard`, the `activationScopes` WeakMap, `observe`/`begin`/`completeActivation`, `activationReply`, `activateDocument`, `repairEpisodeMedia`, `openOrRepairDocument`, `openPublishedEpisode` |
| `app-review.ts` | `REVIEW`, `reviewDocument`, `read`/`write`/`change`/`guardedReview`, `stageReview`, `acknowledgeReview`, `send`/`resolveReviewPackage` |
| `app-service.ts` | `api`, `unreachable`, `reviewConnection`, `syncHttp`, `saveProviderAvailability` |
| `app-audition.ts` | `auditionAssets`, `savedAudition`, `wavesFor`, `candidateFor`, and their WeakMap caches |
| `app-agent.ts` | `shareAgentContext`, `refreshAgentInbox`, `decide`/`acknowledgeAgentProposal`, `applyAutomaticProposal` |
| `app-sync.ts` | `readSnapshotPair`, `syncPair`, `selectedSync` |
| `app-native.ts` | `unavailable`, `liveBlank` |

Every module-level cache and singleton (`documentReads`, `documentFlights`, `activationScopes`,
`assetIndexes`, `preparedAuditionProjects`, `waveformWindows`) is still defined exactly once. The
ambient `declare const scheduler` is repeated in the three modules that use it.

### 6b helpers

| Helper | Replaces |
|---|---|
| `service-url.ts` `serviceBase(endpoint)` = `trim()` then strip every trailing `/` | 28 identical `.trim().replace(/\/+$/,'')` copies (26 in the data module, 2 in `approval-cache.ts`), plus the 4 divergent `.replace(/\/$/,'')` sites (see *Behaviour changes*) |
| `hash.ts` `hex`, `sha256Hex`, `sha256HexJSON` | 8 local sha256-to-hex copies in `approval-cache`, `cast-sync`, `proposals`, `sync-client`, `sync-origins`, `sync-review`, `sync-workbench` and `takes`, plus `sync-hash.ts`'s private `hex` |
| `reply.ts` `refuse(e)`, `errorMessage(e)` | 50 `return {ok:false,error:(e as Error).message}` and 42 other `(e as Error).message` in the data module. Same semantics, so non-domain errors are **not** logged yet; `refuse` is now the single place to add that. |
| `demo.ts` `DEMO_SOURCE`, `isDemoSource` | 9 `'assets/trial.wav'` literals: `model`, `takes`, `navigation`, `workspace`, `listening` and `app-audition` |

Not done: `native-ops.ts`, the typed map of the 18 native `op`s. It needs reply shapes cross-checked
against `studio/modules/apple/*.swift`, and adding runtime checks would change behaviour on malformed
native replies. It is better as its own change with a native run.

## Behaviour-preservation evidence

The scripts are outside the clone, in `/tmp/as-data-tools/`: `compare.ts`, `analyze.ts`, `split.ts`,
`verify-split.ts`, `helpers.py` and `hashcheck.ts`. They use TypeScript 5.9's compiler API, installed
there, because the repo's TypeScript 7 has no JS API.

1. **Formatting (6a), all 57 pre-existing `studio/*.ts`.** Originals were snapshotted, then formatted.
   - *Transpile comparison* (`Bun.Transpiler`, types stripped, whitespace-minified): 56 of 57 files
     are byte-identical. `navigation.ts` differs only in `viewLocation`, where Biome dropped redundant
     parentheses in `a || (b || c) || d`. `||` is associative in both value and short-circuit order,
     so the two are equivalent.
   - *Token comparison* (TypeScript scanner, types included): all 57 files are identical after
     normalising string and number literal spelling (`.35` vs `0.35`) and dropping `;`, parentheses,
     leading union `|` and trailing commas. Parenthesisation is covered by the transpile check.
2. **Split (6c).** `verify-split.ts` extracts every top-level unit and every `sources` property from
   the formatted original and from the new modules. All 217 units (147 handlers and 70 helpers)
   appear exactly once with identical token streams, apart from the added `export` and the one
   `sources.` → `productionSources.` rewrite. A negative control that changed one number was
   caught. Imports were generated from the type checker's symbol resolution, not by text.
   - The only module dropped from `app.ts`'s direct imports is `./sync-format`. That import was
     unused, and the module is still loaded through `sync-client`, `sync-apply` and `sync-backup`.
3. **Helpers (6b).** The codemod made exact-expression substitutions. `hashcheck.ts` confirms that
   `sha256Hex`, `sha256HexJSON` and `serviceBase` equal the inline expressions they replace on
   sample inputs, including multibyte text, nested objects and whitespace. After that come the
   type-check, the contract build and the test suites below.
4. **Lint autofix.** Only `noUnusedImports` was applied, removing 4 unused named imports. Every
   affected module is still imported by the same file. Biome also deleted a doc comment attached to
   a removed import in `sync-origins.ts`; it was restored by hand.

### Behaviour changes (intentional, 1)

- **Endpoint normalisation is reconciled (F7).** `api()` in `app-service.ts` (request URL),
  `recording-download.ts` (request URL), `approvalPolicy` and `saveApprovalPolicy` used
  `.replace(/\/$/,'')`, which strips one trailing slash and no whitespace. They now use `serviceBase`.
- **Cache keys are unchanged**, because `approval-cache.ts` already re-normalised with the trimming
  form.
- **Request URLs change only for degenerate input:**
  - `"https://x//"` used to request `https://x//v1/...` and now requests `https://x/v1/...`.
  - `" https://x/ "` used to build `" https://x/ /v1"` and now builds `https://x/v1`.
- **Trimming is intended.** `unreachable()` already validates `endpoint.trim()`, and the other 28
  sites trim.

### Test change (1)

`service/contract-refs.test.ts` located `viewLocation` with a regex that assumed the function sat on
one line. It now matches through the closing `\n}`, so it works on both the old and the new layout.
The assertions are unchanged.

## Lint review (Biome recommended, `studio/*.ts`)

There are 71 warnings and no errors. None is a real bug, so none was "fixed" beyond the unused
imports:

- `noUnusedFunctionParameters`:
  - `saveApprovalPolicy`'s `allowRemoval` is unused and `minimumConfidence` is pinned to `1`.
    This is deliberate: the service pins the same values (`service/approval.ts:18-21`).
  - `musicLibrary`'s `source` is unused.
  - `prepareSync`'s `http` is unused; the function is local-only.
- `noUnusedVariables`: the `saveApprovalPolicy` `rule` binding, and the `Decoded` type in
  `sync-client`.
- 41 `noExplicitAny`, 7 `useOptionalChain`, 5 `noImplicitAnyLet`, 2 `noPrototypeBuiltins` (these are
  already the safe `Object.prototype.hasOwnProperty.call`), and 1 deliberate assignment in
  `retention.ts`. These are left for when the lead widens `biome.jsonc`.

## Gates

| Gate | Result |
|---|---|
| `contract build app.contract --json` (type-checks `app.ts` against the contract) | clean, with the 2 baseline `tamber-unreachable` warnings (`app.tamber`, `workflow-ui.contract`); `.d.ts` unchanged |
| `bun x tsc --noEmit` (and `-p tsconfig.tools.json`) | pass |
| `bun test service` | 435 pass / 0 fail (baseline 435); there is no `studio/tests` in this clone |
| `bun x biome format` with `studio/*.ts` included | 86 files, no changes pending |
| `tools/native.sh test macos` (under the lock) | Full run: 90 passed, 1 failed, 3 skipped. The failure was `app.test` "timing, overlap and undo history survive reopening" at `tap history-0` while the `workspace` request was still in flight. This is the same known flake recorded in `docs/ui-audit/claude-2026-11-18/impl-pc-polish.md`. `app.test.contract` rerun alone: **25/25**. Net: **91 passed / 3 skipped**, which is the baseline. The first attempt needed the stale `studio/target` deleted. |
| iOS run, simulator `2EBD2DEE-C97E-4C9C-9F92-7A1F19D0D832` | `tools/native.sh test ios --sim 2EBD2DEE-…`, full run: **89 passed, 0 failed, 5 skipped** |

## Notes for the lead

- **Biome includes.** `biome.jsonc` still covers only `service/**`. Widen it to `studio/*.ts`
  (excluding `*.d.ts`); everything there is already formatted.
- **Temporary config.** The temporary config used for formatting has been deleted from the clone.
- **`.git-blame-ignore-revs`.** The clone has no git, so it was not added. Land the formatting
  together with the split, or format first (6a) and record that commit.
- **Concurrent work.** Handler edits to `app.ts` that land in the main repo meanwhile will conflict
  with the split. Port each changed handler into its `sources-*.ts` file (the module map above). A
  new source goes in the matching part, and `satisfies Partial<Sources>` plus the `Sources`
  annotation catch a missing or misspelt one.
- **Test relocation.** It only needs the one `contract-refs.test.ts` regex change above carried over.
