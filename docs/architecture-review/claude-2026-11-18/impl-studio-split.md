# Studio split: leaf contract files and members files (Stages 2–3, F4)

Implements Stage 2 (2a mechanical move, 2b de-duplication), the F4 route-name policies, the
F6 dead members and Stage 3 (Studio's members in feature files) from
[`studio.md`](studio.md). All line numbers in `studio.md` predate the UI rework; everything
here was re-located by content.

`studio/app.contract`: **6,505 → 3,330 lines** (routes, the navigation and activation core,
`provide`, the `view` and the 16 child components). Studio's body before its `view` went
from 2,476 lines to 279, including 32 `members` lines.

## File map

Leaf files (no members; anything may `use` them):

| File | Owns | Lines |
|---|---|---|
| `studio/shapes.contract` (new) | All 110 record shapes the root and its members read (was 111; `TakePreview` removed) | 957 |
| `studio/format.contract` (new) | Pure display and id helpers: `stamp`, `precise`, `tenths`, `clipSpan`, `fraction`, `clipFill`, `componentControl`, `clipControl`, `passageAt`, `waveAt`, `taskName`, `markerNumber`, `clipMatches`, `commentValue` | 19 |
| `studio/policy.contract` (extended, 28 → 53) | Every named route set and route policy: the existing transport and section policies, the new F4 predicates (`episodeSectionRoute`, `editorRoute`, `scorePaneRoute`, `clipPaneRoute`, `episodeWorkspaceRoute`, `providerTaskRoute`, `settingsPushRoute`), and the policies moved out of `app.contract` (`markComposerRoute`, `clipIdentity`, `needsRouteParent`, `navigationDisposition`) | 53 |
| `studio/library-ui.contract` (124 → 108) | Library rows; now uses `stamp` and `componentControl`, and `WorkflowLink` is gone | 108 |
| `studio/workflow-ui.contract` | `playerTime` is now `stamp(max(0,seconds))`; `workflowControlId` was replaced by `componentControl` | 295 |
| `studio/review-ui.contract` (219 → 218) | `reviewControlId` was replaced by `componentControl` | 218 |

Members files (`members Studio`). Each is one contiguous run of the root's former body, listed
by one `members "./…"` line at the run's old position:

| File | Owns | Lines |
|---|---|---|
| `members-library.contract` | Library and show catalog: open, copy and create drafts and shows; library and show search; draft hydration | 64 |
| `members-voices.contract` | Voice workshop (references, consent, verification) and a clip's generation controls | 56 |
| `members-settings.contract` | Speech provider form; agent connections (labels, scopes, issued credentials) | 102 |
| `members-approval.contract` | Agent approval rules; automatic acceptance of verified proposals | 75 |
| `members-provider-work.contract` | Settings' provider work list, billing settlement, task paging | 35 |
| `members-storage.contract` | Audio cache budget, export copies kept, unused take downloads | 44 |
| `members-transcription.contract` | Transcript status, pages, reference text, provider | 31 |
| `members-provider-tasks.contract` | A provider task's detail: record, retry, cancel, recordings | 49 |
| `members-assistant.contract` | Assistant inbox thread, saved prompt draft, asking | 42 |
| `members-sync.contract` | Episode sync (compare, choose, back up) and the agent inbox it brings down | 64 |
| `members-quality.contract` | Quality thresholds, findings and their pages, progress, listening | 56 |
| `members-pronunciation.contract` | Lexicon, research, reference audio, shared resolutions | 51 |
| `members-music.contract` | Music search, preparing a track, placing it | 63 |
| `members-clip-mix.contract` | A clip's Mix tab: fade, ducking and role drafts, preview, save | 88 |
| `members-episode-data.contract` | The open episode's resources and mutations: document, production, review delivery, import, export, takes, audition, mix | 103 |
| `members-transport-state.contract` | Native playback readiness, live meters, gain, view mode, follow, Mark intent, timing fields, the clip tab | 35 |
| `members-clip.contract` | Clip screen: previous/next, tabs, take visibility, the detail pane's window, zoom and drags | 112 |
| `members-audition-state.contract` | Take settings, the audition player's state, and the `active*` facts | 47 |
| `members-episode-state.contract` | Script editor drafts, export bookkeeping, playhead, selection, service address, timeline mode, zoom, drag | 44 |
| `members-mark.contract` | Mark composer: comment drafts, kind, save, prune | 37 |
| `members-view-facts.contract` | Derived facts the view reads: send results and errors, viewport layout, transport presentation, timeline geometry, export state | 87 |
| `members-playback.contract` | Scheduled work: range and draft-editor field sync; native playback prepare, update and poll; place restore and remember; follow | 176 |
| `members-proposals.contract` | Opening and deciding proposals; hearing before and after | 35 |
| `members-score.contract` | Find in script, play/pause, seek, a line's tap, play/edit/compare a clip, the editor view | 163 |
| `members-review.contract` | Showing and locating marks, removing and restoring notes, delivered packages | 34 |
| `members-audition.contract` | Starting an audition and planning its audio | 73 |
| `members-timeline.contract` | Gain, mute and solo, zoom and pan, clip and selection drags, range editor, marks and comments | 183 |
| `members-clip-edits.contract` | Timing, split, duplicate, remove, undo, redo, restore | 39 |
| `members-import-export.contract` | Import a recording, export and deliver the mix, offline download | 50 |
| `members-production.contract` | Script and cast drafts, cloud drafts, prepare and generate, open an episode | 101 |
| `members-delivery.contract` | Sending a review package: prepare, confirm, cancel, discard, resolve | 43 |
| `members-takes.contract` | Retake settings and requests, leaving a preview, hearing takes and history, using a take | 110 |

These parts stay inline in `app.contract` (the UI rework owns them, per `studio.md` Stage 3):
- focus tracking, `navigation`/activation, `locationOpened`, `mediaRepaired` and `episodeStatus`
- bootstrap and route hydration, `owner`, `documentReady`, `focusedClip`, repair, and the browse/choose actions
- `listeningState`
- `follow`, `visit`, `openSection`, the Settings menus and `openPairing`
- history navigation
- three service-address actions (`setEndpoint`, `setToken`, `checkService`)
- three Fish actions

**Why some files mix concerns.** Exact puts a members file's members at its `members` line, and
member order is part of the plan. A probe that moved one `state` to an earlier spot changed the
plan, at byte 6904. Plan identity therefore requires contiguous runs. The second half of the old
body was declared by kind (resources and mutations, then states, then derives, then tasks, then
actions), which is why `episode-data`, `view-facts` and `playback` are kind-shaped rather than
feature-shaped. Regrouping them by feature is `studio.md`'s Stage 3c, which changes the plan and
must be verified natively.

## Plan-identity evidence

Every plan below came from `(cd studio && bun exact.mjs contract build app.contract -o <plan> --json)`.
Each build exited 0 with only the 2 baseline warnings: `tamber-unreachable` at `app.tamber:13`
and at `workflow-ui.contract:26`.

| Step | Plan | Bytes | sha256 (prefix) | vs |
|---|---|---|---|---|
| Baseline (before any change) | `split-before.plan` | 1,135,483 | `0840b099…` | — |
| 2a (shapes/fns moved) | `split-2a.plan` | 1,135,483 | `0840b099…` | **identical** to baseline |
| 2a + 3, replayed on the original sources | `split-replay.plan` | 1,135,483 | `0840b099…` | **identical** to baseline |
| 2b + F4 + dead members | `split-dead.plan` | 1,128,068 | `d95589e6…` | changed (expected), so native run |
| …then Stage 3 | `split-s3.plan` | 1,128,068 | `d95589e6…` | **identical** to previous |
| Final (plus the `app.contract` header comment) | `split-hdr.plan` | 1,128,068 | `d95589e6…` | **identical** |

- 2a first produced a different plan: the type table lists the root's own shapes before those of
  used files. Making `use … from "./shapes.contract"` the **first** line of `app.contract`
  restored byte identity.
- The replay row reran the 2a and Stage 3 scripts on untouched copies of the original contracts,
  without 2b, F4 or the dead-member removal. This shows the move steps are plan-neutral on their
  own.

Other gates:
- `bun test service` (no `studio/tests` in this clone): 438 pass. One unrelated test failed once in
  the first of four runs and did not recur.
- `tsc --noEmit`: clean.
- Native results are under "Native runs" below.

## Dead code removed

Each item was proven by `grep -w` over every `studio/*.contract`, `studio/tools/*`,
`studio/*.ts`, `service/**/*.ts` and `tools/**`. The declaration was its only occurrence.

- **20 Studio members:**
  - `routeAttempt`, `workspaceTop`, `setPolicyConfidence`, `setPolicyRemoval`, `pronunciationNotice`
  - `locateMixEnvelope`, `playingWavePath`, `takePanelReady`, `fitTransport`, `visitPassage`
  - `toggleTakes`, `transportEditable`, `openProduce`, `hearWholeProposal`, `pickBin`
  - `showPanel`, `newEpisodeDraft`, `openTakes`, `failedMedia`
  - the resource `playingWave`, read only by `playingWavePath`
- **Second-order** (dead once the above were gone): `passageDataReady`, `transportHeight`, `choosingEnd`.
- **Component** `WorkflowLink` (`library-ui.contract`) and **shape** `TakePreview`.
- **Duplicate helpers:** `libraryControlId`, `reviewControlId` and `workflowControlId` became
  `componentControl`; `catalogDuration` became `stamp`; `playerTime` is now `stamp(max(0,seconds))`.

**Kept, though unreferenced:** `selectDraft`, `selectShow`, `loadCloudDraft` and `openSavedSession`.
They are the only senders of the `chooseDraft`, `chooseShow`, `cloudDraft` and `openSession` sources.
Deleting them drops those sources from the generated `Sources` type, so `app.ts` would have to drop
its handlers in the same change. That belongs to the data-module owner. The test-only derives
`parkedReturnExact` and `keyboardPlaybackAllowed` are also kept.

## Tests touched

- `service/ui-policy.test.ts`:
  - reads every non-test `studio/*.contract`, not just `policy.contract` plus `app.contract`
  - evaluates the 7 new predicates and `markComposerRoute`
  - gains a test for the named route sets
- `service/contract-refs.test.ts`:
  - checks `route == "x"` literals (policy parameters) and `entry.name`
  - new: route-name lists of two or more names may appear only in `policy.contract`
  - new: every `members-*.contract` is listed by exactly one `members` line and begins with
    `// header`, `use` lines and `members Studio`

## Rules for adding features from now on

1. **New members go in the feature's `members-<feature>.contract`.** Create a file only for a new
   feature:
   - `// one-line header`, its `use` lines, a blank line, then `members Studio`
   - members indented two spaces
   - a `members "./members-<feature>.contract"` line in `Studio`'s body

   Only the root may declare `resource`, `mutation` and `task`. That still holds in members files,
   which belong to the root.
2. **Shapes go in `shapes.contract`; pure helpers in `format.contract`; route sets and route
   policies in `policy.contract`.** A members file can't `use` from `app.contract` (that is a
   cycle). Run `bun exact.mjs contract fmt --uses app.contract` to write the `use` lines for every
   file.
3. **Keep `use … from "./shapes.contract"` as `app.contract`'s first line, naming every shape.** The
   plan's type table follows it.
4. **Never write a list of route names, or a two-name `or` chain, outside `policy.contract`.** Add a
   one-line named `fn` there and call it. `contract-refs.test.ts` fails on a stray list or an
   undeclared name. A policy that calls another policy must come after it in `ui-policy.test.ts`'s
   `names`.
5. **Keep policy `fn`s on one line.** `ui-policy.test.ts` evaluates them directly.
6. **Pure moves must be plan-identical.** Build to `-o /tmp/before.plan` and `/tmp/after.plan` and
   `cmp` them. Moving a member to a different position, even within one file, changes the plan.
   Such a change, and any deletion, needs `tools/native.sh test macos`.
7. **Removing a member requires both of these:**
   - `grep -w` finds no use anywhere in `studio/`, `service/` or `tools/`
   - it is not the only sender of a source (otherwise `app.ts` must change with it)
8. **The view and the navigation core stay in `app.contract`** until the UI rework moves routes
   into `screen-<route>.contract` components (`studio.md` Stage 5).

## Native runs

Both runs used the final sources (plan `d95589e6…`).

- **macOS** (`tools/native.sh test macos`, under `/tmp/audio-studio-mac.lock`): **91 passed, 0 failed,
  3 skipped**, exit 0. This matches the 91/3 baseline. The lock was held 08:33–08:46 and released.
- **iOS** (`tools/native.sh test ios --sim 60B88DF6-4332-487A-9731-6447CADD4985`): **89 passed,
  0 failed, 5 skipped** (the macOS-only tests), exit 0.
  - The first attempt failed before any test ran: `studio/target` held stale paths from the clone's
    source tree.
  - Deleting `studio/target` fixed it, as expected.
