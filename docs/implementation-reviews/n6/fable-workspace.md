# Fable · N6 workspace refresh candidate · independent cumulative review

Candidate: `.tools/n6-workspace-source.json`, SHA-256
`693d69395aac440af4d59a2049b6cf1111f47267ecc73290677e0b09ec37b02a`, 116 files.
Verified by me before reading (16:5x) and again after my probes and before writing this
report; both matched. This report is the only file I wrote inside the repository. All
probes ran from `/tmp/fable-n6-probe` importing the repository modules read-only.
No native build, UI drive, deploy, provider or secret access. Prior Fable reports and
other reviewers' reports for this candidate were not consulted.

Verdict: **not closable on this candidate.** The data layer correction (content-identity
clip reuse, bounded waveform memo, compact score rows, write-then-error invalidation)
is sound in my own measurements. The native settlement problem it was meant to reduce is
not reduced, and the driver that measures it is contaminated by a real wide-Mac
navigation defect (B1) that makes every iteration slower than the last. iOS structural
timing had not landed at my cutoff. Strict iPhone, full suites, delivery fixtures,
captures and the separate-workspace build on this manifest are still open, as the gate
itself says.

## What I independently ran

- `bun test service` on the candidate: 136 pass, 0 fail, 1,440 assertions. `tsc --noEmit`
  clean. Matches the gate's numbers.
- Codec/model probes (branch-after-restore splits, 300 random trim roundtrips, 50 ripple
  adoptions, float shift grouping, undo/redo across saves, sibling-save content reuse):
  all roundtrip exactly through `packDocument`/`unpackDocument` and the production
  `prepareEditingSave` path. One early "failure" was my own fixture misuse (see D5).
- Sustained-save probe on the 1,950-clip/451-state split fixture, 150 further
  remove/gain/trim edits with a save and a full `buildWorkspaceAsync` after each:

  | measure | value |
  | --- | --- |
  | `prepareEditingSave` p50 / max | 9–11 ms / 61 ms |
  | `buildWorkspaceAsync` after save p50 / max | 1–2 ms / 39 ms |
  | heap after forced GC at load / +50 / +100 / +150 saves | 4 / 11 / 11 / 11 MB |
  | undo save / redo save | 10 ms / 9 ms |
  | cold `unpackDocumentForEditingAsync` of the 601-state body | 339 ms |
  | expanding every state's segments after cold decode | 250 ms |
  | `workspaceView` JSON per refresh | 2.17 MB |

  So the claims "old reader closures do not accumulate", "bounded waveform memo" and
  "reference reuse after abandoned sibling prepares" hold in Bun. The codec is not where
  the native seconds go.
- Read every studio, service, Swift, tools and deploy file in the manifest, the N6
  contracts' changed tests, the Exact navigation grammar, the small-control and
  structural Mac agent logs, and the N6 captures.

## Blockers (implemented scope)

### B1. Wide Mac: Outline → passage pushes a duplicate full-workspace screen every time; the stack and every later refresh grow without bound

`studio/app.contract:1028` `outlinePassage` always does
`nav = go(back(nav), path("performance", …, id))`. Exact's `go` is "the top, a pop to it
on the selected stack, … or else a push" (`vendor/exact/docs/contract-grammar.md:1163`),
so a different clip id is a new URL and pushes. On the wide layout a `performance` entry
is rendered exactly like `home` (`studio/app.contract:1791` and the `e.name == "home" or
wide` branches that follow), i.e. library + 1,950-row score + detail, inside
`for e in stack(nav)`. Each Outline pick therefore leaves another complete workspace
screen mounted underneath. `editPassage` (`:1115`) and `comparePassage` (`:1128`)
already avoid this on wide by `go(nav, episodeURL)`; `outlinePassage` does not, and on
narrow it should `replace` when the entry under the outline is already a passage.

Why I am confident without driving the UI:
- `studio/reviewflow.test.contract:118-123` asserts `nav.tabs.0.stack.length == 4`
  after one outline pick on iPhone, confirming the push.
- The small-control driver (`tools/native_structural_stress.ts`) issues `back` only on
  iOS. On macOS the agent log's `tapped` value for the same `workspace-menu` toolbar item
  rises monotonically 61 → 989 → 1,528 → … → 30,581 ms across the 20 iterations
  (`.tools/n6-workspace-small-control-macos.log`), and 6,513 → 36,105 ms in the
  structural run, while the commit `epoch` delta per iteration stays constant (~16).
  Constant work per commit, linearly growing cost per commit, is a growing view tree.
- Both result files show the same monotonic growth in `settledMs` (611 → 2,883 ms on a
  100-clip, 21-state project; 4,092 → 6,590 ms on the structural one) and in
  `publishedMs` (106 → 292 ms; 383 → 697 ms). Codec work for the 100-clip control is
  under a millisecond; nothing in the data layer explains a 5× rise.

User impact on Mac: after picking passages from Outline a few times, Back walks through
every previously picked passage instead of returning to the score, each pick is slower
than the last, and memory grows with retained screens. Fix: in `outlinePassage`, when
`wide`, do what `editPassage` does (`nav = go(back(nav), episodeURL)`, set `selected`
and `passageView`); when narrow, `let base = back(nav)` and use `replace(base, …)` if
`top(base).name == "performance"`, else `go`. Then add to the driver a final
`state nav.tabs.0.stack.length` expectation, and re-run both timings.

### B2. Evidence objection: structural settlement is not reduced, and the published numbers cannot be attributed

`.tools/n6-workspace-structural-macos.result.json` (this manifest): median settle
5.61 s, max 6.65 s, publication 0.38–0.70 s, 20/20 edits, undo 469 / redo 470 correct,
no diagnostics. The prior candidate was described as sub-second publication with 5–9 s
settlement. This is the same band. Because of B1 each iteration includes one more
retained workspace screen, so neither the trend nor the median says anything about the
"fewer resource refreshes" change. The iOS structural result was absent at my cutoff
(`.tools/n6-workspace-structural-ios.result.json` missing; stderr dated 16:57 shows only
the keyboard-minimization and popover notes). Treat native timing as unmeasured until the
driver is rerun with B1 fixed and a stack-depth assertion.

Where the seconds actually go, from the source: the `workspace` resource
(`studio/app.contract:505`, `studio/app.ts:464`) is refreshed by every `saved` mutation
and carries every clip's SVG path. Their own test logs 2,178,916 bytes per refresh for
1,950 clips (`.tools/n6-workspace-data.log:188`); my probe measured 2.17 MB. That body is
serialized, crossed over IPC, parsed and diffed against a 1,950-row virtualized list on
every remove, undo and redo, and in wide mode against each retained duplicate (B1). The
compact score rows removed the second copy of the clip array; they did not remove the
first. See D1 for the fix direction.

### B3. All current native captures predate this manifest

Every `docs/ui-audit/evidence/navigation-n6-*.png` is timestamped 12:18–14:58; the
manifest was frozen at 16:48. The gate states captures are pending; I note it so nobody
counts them. The captures I inspected (final arrange, final hour history, final takes,
keyboard timing on iPhone) look correct for the behaviour they show, including the
"mix peaks above 0 dBFS" warning on the 52-import synthetic fixture.

## Other defects in delivered scope

### D1. Per-edit workspace payload scales with every clip's envelope (performance)

`studio/workspace.ts:72` `workspaceView` keeps `clips[].path` for all clips. The score
list is virtualized (`studio/app.contract:1855`), so most paths are never drawn, yet all
are shipped on every edit. Practical fix without redesign: split the resource into a
small `workspace` (rows, tracks, markers, counts, no `path`) refreshed by `saved`, and a
`clipWave(source, revision, id)` per visible row (the `focusedWave` source at
`studio/app.ts:248` already does exactly this and hits the frozen geometry memo), or
batch `clipWaves(source, revision, firstVisibleKey, count)` driven from `scoreMoved`.
With that, a remove on 1,950 clips should settle in the tens of milliseconds the data
layer already achieves.

### D2. Asset validation is sequential per asset and runs on every edit, undo, restore and audition (realistic-workflow performance)

`studio/app.ts:48` `validateAssets` awaits one `stat` per referenced `app:/data/` asset,
serially, inside the project lock, on every `edit`, `historyStep`, `historyRestore`,
`importRecording` and `activateDocument`; `validateAudioFiles` (`:155`) does the same per
plan source in `buildAudition` and `preparePlayback`. A generated 600-line episode has
600 assets under `app:/data/`, so a single volume change performs 600 sequential native
IPC stats before the write, and playback preparation repeats them. The synthetic
fixtures use the bundled `assets/trial.wav`, which skips this path entirely, so none of
the published timings exercise it. Fix: `Promise.all` the stats and memoize per
document generation (`WeakMap<Document, Map<src, Promise<void>>>`), or only re-check
sources referenced by clips in `changedClipIds`.

### D3. Rendered mixes, normalized sources and exports are never evicted (retention)

`studio/modules/apple/AudioEngine.swift:186` `render` writes a complete 44.1 kHz stereo
16-bit WAV per spec digest into `mixes/` and keeps it; the `renderMix` resource fires for
every revision/solo combination while the Export sheet is open. A 60-minute episode is
about 635 MB per render. `normalized/` (`:66`) and `exports/` (`:235`) are also append
only. On an iPhone, a few export attempts on a long episode will exhaust storage with no
UI to recover it. Fix: before writing a new mix, delete other `mixes/*.wav` for the same
source (keep the current one), prune `normalized/` entries not referenced by any
`library.sessions` archive at activation, and delete an export after a successful
deliver or on the next export.

### D4. Playback-time derives filter every clip at 10 Hz (performance, wide and narrow)

`studio/app.contract:807-810` `playingPassage`, `audibleClips`, `listeningNow` each
filter `workspace.clips` (and `playingPassage` filters and sorts twice) on every
`pollPlayback` tick. With 1,950 clips that is several thousand predicate evaluations
every 100 ms during playback, in the same runtime that renders. Fix: have the
`workspace` source return clips sorted by start, keep a `playingIndex` state advanced
from the poll, or move the lookup into a small `nowPlaying(source, revision, at)`
source keyed on `floor(at * 10)`.

### D5. Synthetic fixture generator can emit archives the decoder rejects (tooling)

`studio/workbench-fixture.ts:3` sizes passages as `duration/passages * 11/12` on the
22.286 s bundled asset; `tools/make_workbench_fixture.ts:5` accepts `passages >= 2`.
Any combination with a passage longer than the asset (for example 10 minutes, 10
passages → 55 s clips) produces `sourceEnd > asset.duration`, which
`unpackDocument` refuses with "This history archive is incomplete". I hit this in my
first probe. Add a guard that the step fits the asset, so a scale run cannot silently
test an invalid archive.

### D6. Legacy documents without `showId` re-decode on every read (minor, pre-GA)

`studio/app.ts:24-36`: when any state lacks `showId`, `readDocument` forgets the text
cache and returns an un-registered copy, so each resource read decodes the whole archive
again and the incremental encoder loses its seed on the next save. Only legacy files hit
this; since pre-GA compatibility is not required, either normalize once and write back
under the lock, or drop the branch.

### D7. Send preflight silently truncates to 1,000 notes (minor)

`studio/app.ts` `stageReview` slices included notes at 1,000 without telling the
reviewer; the remainder stay "Unsent" and only go in a later package. Show the count in
the preflight summary or refuse with a message.

## Evidence I checked and accept

- Data: 136/1,440 reproduced; the six N6 data test files cover sibling content reuse,
  foreign-certificate rejection, write-lands-then-errors invalidation, equal-size cache
  replacement, memoized geometry under review typing, compact rows, and bounded chains.
- Builds: `.tools/n6-workspace-{mac,ios}-build.log` complete on this fingerprint.
- Small control (`.tools/n6-workspace-small-control-macos.result.json`): correct
  revisions, undo 19 / redo 20, 80 clips / 21 states, no diagnostics. Timing values are
  contaminated by B1 as explained.
- Backend unchanged byte for byte; I did not re-run the public smoke and did not need to.
- Swift audio: `LiveAudio.swift` ring and transport logic are unchanged from N4/N5 in
  substance; I re-read them and found no new race. `verifyDownload` reads head and tail
  frames and enforces 24 kHz mono 16-bit, which matches `service/media.ts` output.
- Delivery: `sendReviewPackage` keeps `attempted` on any post-send uncertainty, only
  clears it for a definite 4xx rejection that was not previously uncertain, and
  `resolveReviewPackage` fences absent IDs server-side (`service/production.ts`
  `reconcileDelivery`). `acknowledgeReview` rejects a mismatched `deliveryId`. Exact
  note delivery is correct.
- Audition: `referencePlan` validates every captured reference against the heard
  revision's clip and asset before building a window; `historyPlan` uses the union of
  parent and revision extents; `validatePlan` bounds plan sources to known assets.
  Exact audition is correct.

## Design improvements (not blockers)

1. `openProduction` downloads every line serially with a single spinner; a 600-line
   episode is minutes with no progress or cancel. Show `n/total`, download in bounded
   parallel, and make the activation resumable. (Touches N8 durable sync; the UI part is
   N6.)
2. `buildAudition` "original" for local sources walks every state's `segments` until the
   clip appears. With the 4-entry layout LRU in non-editing decoders that can re-expand
   up to 49 layouts per state. Index first-appearance per clip once per document.
3. The `momentWave` and `activeWave` resources both run on note/revision routes during an
   audition; they share `waveformWindows` by key so the work is not doubled, but the
   view still receives two 8-lane bundles. One resource keyed on the committed kind
   would be simpler.
4. `rememberPlace` saves every 5 s of playback through `read + readLibrary +
   navigationIndex + flock + write`; a direct cached `source` check would do.
5. MP3 export marshals 1,152-sample arrays through JavaScriptCore per block; an hour of
   stereo audio is roughly 140k bridge calls with no progress or cancel. Acceptable
   pre-GA, but worth a progress line on the Export sheet.

## Future scope, correctly not in this candidate

N7 providers/assistant/proposals, N8 cloud sync and conflict audition, N9 pronunciation/
music/evaluation remain authorized and unimplemented. I did not count their absence as
defects. Nothing in this candidate pre-empts them, except that D3 (retention) should be
fixed before N8 adds synced media.

## Verified / unverified

Independently verified: manifest hash before and after; data suite and TypeScript;
codec, model, workspace and save behaviour under the probes above; source reading of all
first-party files; the Mac structural and small-control results and logs as recorded.

Not verified by me: any native workflow suite, strict iPhone accessibility/layout, the
four delivery/recovery fixtures, captures on this manifest, the separate-workspace build,
AppDrop, iOS structural timing (absent at cutoff), and the live effect of B1 (inferred
from the Exact grammar, the iPhone test expectation and the agent logs, not from a drive).
