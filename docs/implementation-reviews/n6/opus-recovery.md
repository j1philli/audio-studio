# N6 recovery3 candidate — Opus cumulative review

Candidate: `.tools/n6-recovery3-source.json`, 120 first-party files, manifest file
SHA-256 `a5b63f2844fbaff793b280e5a8251ca1b8c5d17854213f194f28c3b0f8bf467a`.
At the start I hashed the manifest file and every listed file. All 120 matched. I
checked again at the end; see "Rehash".

Scope: the whole project. I read the roadmap, `recovery-gate.md` and my earlier
`opus-workspace.md`. Following the brief, I did not read any other reviewer's report
for this candidate. Against the 693d workspace manifest, these files changed: `app.ts`,
`app.contract`, `workbench-fixture.ts`, `native_structural_stress.ts`, two service tests,
plus the new `activation-repair.test.ts`, `navigation-guards.test.contract`,
`studio/tools/media-repair.test.contract` and `tools/native_media_repair_fixture.ts`.
Against fb8c, only `tools/native_media_repair_fixture.ts` differs. I verified that by
comparing the manifests directly. I read all of `app.ts`, the changed contract regions
(activation/repair screen, Outline, deletion focus, shortcuts, the stack render gate,
the 1,000-change notice), `takes.ts`, `recording-download.ts`, the import path in
`StudioAudio.swift`, both new native tests, both drivers and the evidence below.

## Verdict

**No P1 found.** Each of my three workspace-review defects is fixed:
- **F1/F2 (Outline stack growth):** fixed and measured.
- **F4 (shortcuts):** delivered.
- **F5 (focus after deletion):** fixed.

The activation, repair and missing-media corrections are correct in code, in the data
tests, and in the current-manifest native repair runs on both hosts.

I found **one plausible P2 introduced by the stack fix**. On wide layouts, a modal sheet
now sits over an unmounted workspace. There is **one test-adequacy P2** about the
unmodified Space shortcut. There are several P3s. Native gates that are still pending
are listed separately below and are not claimed as green.

## Findings

### R1 — P2 (plausible; confirm with a current Mac capture): on wide layouts, every sheet unmounts the workspace beneath it, and dismissing the sheet remounts it

- **Code:** `studio/app.contract:1837` mounts heavy workspace content only when
  `(not wide or e.id == top(nav).id)`. On wide, Outline, Send, Range, Import, Export and
  Actions are pushed as stack entries with `navigationPresentation="modal"` (`:2300`,
  `:2336`, `:2351`, `:2371`, `:2496`, `:2517`). While one of them is on top, the episode
  entry beneath it fails the gate and renders no node at all.
- **Expected behaviour:** the vendor grammar says a sheet leaves the route beneath it
  live (`vendor/exact/docs/agent-pitfalls.md:489-491`).
- **Effect on a Mac:** opening Outline, Export, Send or the precise range sheet shows the
  sheet over an empty canvas instead of over the score. Closing the sheet rebuilds the
  whole three-column workspace. At 1,950 clips that is the expensive full view build that
  R4 measures, and the score scroll position depends on restoration rather than on a live
  view. The structural driver opens Outline 20 times per run, so this cost is also inside
  its 4.3 s figures. Phone parents are unaffected because the gate is wide-only.
- **Why it is not proven:** no current capture shows a wide sheet. All
  `navigation-n6-*` images predate this manifest. The guard test asserts only stack depth,
  not what is visible under the sheet.
- **Fix:** gate on the topmost *workspace* entry rather than the top entry. Derive
  `workspaceTop`, the id of the last stack entry whose name is in
  `["home","performance","review","note","receipt","history","revision"]`, and mount when
  `not wide or e.id == workspaceTop`. Buried workspaces still unmount, and a sheet keeps
  its live parent.
- **Regression:** on wide, open Outline, then `expect tree has` a score element (for
  example `listen-view`) beneath it. Add a Mac capture of the open Outline and Export
  sheets to the queued capture set.

### R2 — P2 (test adequacy / keyboard accessibility): unmodified Space is a global chord that is only suppressed for `edit-*` text fields

- **Code:** `app.contract:2920` sets
  `aria-keyshortcuts=(textEditing ? "" : "Space Meta+Shift+Space")`, and `textEditing`
  is true only when the focused id starts with `edit-` (`:416-420`). I checked every text
  input and textarea in the contract (`:2376` through `:3097`). All of them have `edit-`
  ids, so typing is safe, and the Mac guard proves it natively.
- **Why it matters:** the grammar says an `aria-keyshortcuts` button "hears its chord
  before any `key` handler, and takes the key" (`contract-grammar.md:2690`). The paragraph
  that gives Space to a focused control is worded under the modal case. So with Full
  Keyboard Access on the Mac, or a hardware keyboard on iPad, Space on a focused button
  (Remove, Compare, Ripple checkbox, the volume slider) may toggle playback instead of
  activating the control.
- **Timeline:** the timeline's own `timelineKey` Space branch (`:1376`) is now unreachable
  in the same way. That is harmless because it calls the same `toggle`.
- **Test gap:** the guard types Space only on `root`
  (`navigation-guards.test.contract:63-68`), so this path is untested.
- **Fix:** either (a) also suppress Space while a focusable control other than the
  timeline has focus (track `e.target` in `fieldEntered`, not just the `edit-` prefix),
  or (b) drop plain `Space` from the chord list and handle it in `main`'s `key` handler.
  Option (b) hears it only when nothing more specific consumes it. Keep
  `Meta+Shift+Space` as the menu chord.
- **Regression:** on Mac, focus `ripple-take` or another button, type Space, and assert
  that the control activated and `paused` did not change.

### R3 — P3s

1. **Narrow Outline replacement is not natively tested.** The narrow branch
   (`app.contract:1056-1057`) replaces an existing passage when Outline is reached from a
   passage through the Actions sheet. The guard test runs at 1320x900 on both hosts, and
   the reviewflow narrow test enters Outline from Home (stack 4). Add an iPhone test:
   Passage 1, then Actions, Outline and passage 2. Stack length should be unchanged, and
   one Back should reach Home.
2. **A registered archive whose file is missing turns a late open into a raw ENOENT.**
   `registeredDocument` (`app.ts:68-72`) reads `saved.path` without a fallback. Before
   this change the fresh download would have activated. Throw an honest "saved edit file
   missing; restore from backup" message instead of silently using the fallback, since
   the fallback would lose the edits.
3. **A late open still switches the active episode** if the user moved elsewhere while
   it ran. It now activates the newer saved edits rather than overwriting them, and
   `afterEpisodeOpen` follows to it. I consider this acceptable because most
   episode-switch controls are disabled while it is pending, but it is a design choice
   worth stating.
4. **`candidateFor`'s repair branch reads a typed token but does not persist it**
   (`app.ts:160`). The other paths call `store.set`. This is an inconsistency, not a
   failure.
5. **Notice wording.** The 1,000-change notice (`:2312`) also appears when the outbox
   holds exactly 1,000 changes and nothing remains. Change it to "up to 1,000 changes per
   package".

## Corrections independently verified

- **Authoritative activation.** `activateDocument` (`app.ts:73-82`) selects
  current → registered archive → fallback while holding `project.lock`. The fresh
  manifest is only a fallback. `openProduction` downloads without the lock, then calls
  `activateDocument(identity, fallback)`. The lock order is project, then library, in
  every path I read, so it cannot deadlock. `activation-repair.test.ts` covers the
  active and archived late-download cases, including a durable reopen.
- **Repair.** It takes its snapshot under the lock, collects every history asset with
  `seen` de-duplication, and downloads only `app:/data/<uuid>.wav` job recordings.
  Imports live under `app:/data/recordings/<UUID>.wav` (`StudioAudio.swift:53-58`), so
  they never match the download regex. A missing *required* import raises the honest
  backup message, and a history-only import is skipped. The repair then re-resolves
  through `activateDocument`, so edits made during the download win. The project and
  review files are not rewritten.
- **Missing candidate and original media.** `candidateFor` re-downloads an existing
  take's immutable file. `takePanel.cached` stats the real file. The panel refreshes
  after audition preparation; the native repair plan checks `takes.1.cached`
  false → true.
- **Bounded validation.** `validateMediaPaths` runs 16-wide `allSettled` chunks and waits
  for each chunk before it throws. It never caches results. The 600-asset test checks a
  maximum of 16 in flight, zero left active, and that a deletion is detected on the next
  edit.
- **Focus after deletion** (`:1738-1743`): on wide, selection moves to the next clip by
  start time, or to the last clip when the removed clip was final. Native guard: removing
  "2" selects "3".
- **Outline** (`:1047-1057`): on wide it uses `go(back(nav), episodeURL)`, so the stack
  stays at 3 across five trips (native guard) and 20 trips (structural driver).
- **Codec, cache and incremental-history fixes** are unchanged since my workspace review.
  I re-ran their tests (below).
- **Data and types:** in an isolated copy outside the repo, `bun test service` gave
  143 pass, 0 fail, 1,491 expects, and `tsc --noEmit` exited 0.

## Native evidence, read once at about 17:55

| Evidence | Manifest | Status |
|---|---|---|
| Guard suites: Mac 2/2, iPhone 1/1 + 1 Mac-only skip; Mac and iOS builds | fb8c (logs show it) | Pass. Carries forward because only the fixture runner changed. |
| `n6-recovery3-media-{macos,ios}` | a5b6 (init and drive stderr) | Pass: 2 requests, project and notes byte-identical, `errors: []` |
| `n6-recovery3-small-control-macos` | a5b6 | Pass: 20 removes, depth 3 on every edit, median 615 ms / max 649 ms, undo 19 / redo 20 |
| `n6-recovery3-structural-macos` | a5b6 | Pass: 1,950 clips / 451 states, depth 3 on every edit and at the end, revisions 451–470, undo 469 / redo 470, median 4,370 ms / max 4,497 ms settled, about 365 ms published |
| `n6-recovery3-structural-ios` | — | **Pending.** No result file at read time; init only. |
| Full suites, typing, strict iPhone, four Send/recovery variants, current captures (including the addressed note), separate-workspace build, AppDrop | — | **Pending.** Not claimed. |

How I read the repair runner:
- **Sound:** it parses the permanent plan, rejects any instruction it does not support,
  compares every state and tree check, scans diagnostics, and confirms that requests stay
  on 127.0.0.1 with the fixture-only bearer.
- **Limitation:** it covers repairing the *current* episode only. Repairing an archived
  episode is covered by reasoning and by the data path, not natively.

### R4 — performance (tracked N9, not an N6 defect)

With stack growth gone, the macOS structural run is the first valid at-scale edit-cost
measurement. It is flat at about 4.3 s settled per removal on 1,950 clips, against about
0.6 s for the 100-clip control. Both include automation and IPC, so the scale-dependent
part is roughly 3.7 s, of which about 0.3 s comes before publication. That is noticeable
in real editing.

It matches the payload analysis in my workspace review:
- The `project` resource is about 500 KB of unused `segments`.
- About 1.2 MB of waveform paths are re-sent on every edit.
- Arrangement data is duplicated (`clips` and `lanes[].clips`).

This is correctly recorded as N9 follow-through. Two of those fixes are cheap and should
not wait for long-form acceptance: return the header only from `project()`, and make
arrangement lanes carry clip indices. R1's remounts after each sheet add to this cost.

## Authorized and unfinished (not defects)

The following remain N7–N9 as the roadmap states:
- Per-visible payloads, 10 Hz lookup profiling, real many-recording native timing, and
  bounded derived caches with progress.
- Providers and agents, cloud sync and conflicts, pronunciation and music, cache policy,
  and import/export breadth.

No provider or credit use was observed or needed.

## What I did and did not do

- **Did:** hashed the manifest and the live tree at start and end, compared the 693d,
  fb8c and a5b6 manifests, read the code and tests, re-ran the data tests and TypeScript
  in `/tmp/opus-n6r3-copy`, and checked manifest provenance in the native logs.
- **Did not:** run any native builds or drives, deploys, network or provider calls, or
  SDK edits or feedback. I wrote nothing except this report.

## Rehash

At 17:58 the manifest file hashed to
`a5b63f2844fbaff793b280e5a8251ca1b8c5d17854213f194f28c3b0f8bf467a`. All 120 listed files
matched their manifest hashes (no mismatches). The source did not change during this
review.
