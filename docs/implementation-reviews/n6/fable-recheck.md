# N6 cumulative recheck — Fable

Independent full cumulative review of the reviewed N6 candidate, written 2026-11-17 at about
13:45 CST while the strict iPhone run was still in progress.

## What I verified and how

- Manifest `.tools/n6-reviewed-source.json`: SHA-256 of its exact bytes is
  `8cb052d45a12c8221000e871e07c686bfc183dc834cfd6b8c1289be31cbde673`, matching the gate. All
  104 recorded hashes match the files on disk (0 missing, 0 mismatched).
- Ran `bun test service` with the pinned Bun: **108 pass, 0 fail, 1,221 assertions, 24 files,
  16.3 s**. Ran `tsc --noEmit`: clean. These agree with `.tools/n6-reviewed-final-data.log`.
- Read the whole app and data layer (`app.contract` 3,066 lines end to end, `app.ts`,
  `model.ts`, `document-codec.ts`, `document-cache.ts`, `audition.ts`, `audition-wave.ts`,
  `workspace.ts`, `takes.ts`, `navigation.ts`, `review.ts`, `listening.ts`, `arrangement.ts`,
  `production.ts`, `script.ts`, `workbench-fixture.ts`), the three Swift audio modules, the
  service (`server.ts`, `production.ts`, `takes.ts`, `store.ts`, `worker.ts`, `fish.ts`,
  `media.ts`, `delivery.ts`, `console.html`), every N6 data test, all six native test
  contracts, the deployment files, the tooling, the N6 logs listed in the gate, and the N6
  captures. I read my own initial report and the headings and defect lists of the other two
  initial reports to recheck resolution. I did not read any other `*-recheck.md`.
- Ran two throwaway Bun probes in `/tmp` against the frozen data layer using the 60-minute
  mixed fixture (650 clips, 501 states). No repository file was changed, no UI was driven, no
  native build, deploy, publish, provider call, credential read or SDK feedback took place.

## Verdict

The corrections since the initial reviews are real and substantial: the version-4
layout/delta archive, the exact-text single-flight cache with write-through install, lazy
segment materialization with a bounded expansion window, cooperative pack/decode/envelope
construction, union-aligned "around edit" history windows, in-SVG focus and cursor, the lane
cap, the wide-route toolbar, the root-visit guard on neighbor trips, the gated arrangement,
bounded service media handling and random expiring browser sessions. The service, MCP and
deployment read correctly. Every initial Fable finding (B1, D1–D5) is resolved in source and
exercised by at least one test or native log.

N6 is still not closable on this freeze:

| Item | Status |
|---|---|
| Strict iPhone full run `.tools/n6-release-verify-ios.log` | Still two header lines at 13:44; process alive. **Pending, not counted.** |
| Full Mac `.tools/n6-release-all-mac.log` | Six files, 51 pass, 0 fail, 1 iOS-only skip, last write 13:35; no Exact process alive. Appears complete and green, built at 13:25 from the frozen sources. Parent must confirm the exit status before counting it. |
| Native Send fixtures (Mac) | Normal `.tools/n6-native-send-mac.log` and lost-reply `.tools/n6-native-recovery-mac.log` each report 1 passed, 0 failed, after the freeze. The iPhone variants are not present. |
| History A/B strip at scale | **New P1 defect (F1):** the lane cap hides the edited speaker's lane in both window modes on the reviewed fixture. Source change, so a new freeze and reruns. |
| Whole-revision A/B alignment | **New P1 defect (F2):** only the "around edit" window is union-aligned. |
| "Current" Mac captures | Both reviewed captures predate the frozen `app.contract` (E1). |

## Resolution of my initial findings

- **B1 (scale decode/cache):** resolved. `readDocument` shares decodes through
  `ExactTextCache.load` (`document-cache.ts:5`), `writeDocument` installs the exact written
  text (`app.ts:33`), and the codec interns clip content, asset lists and layouts with grouped
  shifts and 49-link delta chains (`document-codec.ts:27–47`). Probe on the 650-clip/501-state
  mixed archive (2,217,298 bytes) in Bun: `unpackDocument` 76 ms, `packDocument` 216 ms, cold
  `project` answer 56 ms, cache hit after a write 1 ms. Both host scale logs show no overrun or
  retry. The remaining pack cost is F5 below.
- **D1 (occluded strip):** resolved. Focus tint, envelope, focus cursor and playback cursor
  are successive paths inside one SVG (`app.contract:3054–3060`).
  `navigation-n6-reviewed-history-mac.png` shows strokes, and the drive log prints a real path.
- **D2 (root visit replaced on wide):** resolved. `visitPassage` and `chooseLocalClip` only
  replace when the top visit is `performance` (`app.contract:640, 649`); the wide passage test
  asserts `stack.2.name == "home"` and length 3, passing on Mac.
- **D3 (wide Edit pushes an identical screen):** resolved. `editPassage`/`comparePassage` use
  `go(nav, episodeURL)` when wide (`app.contract:1111–1115, 1123–1127`) and the score button is
  relabelled "Timing" inline (`app.contract:2808`).
- **D4 (wide review/note/history toolbar):** resolved. The header renders Review, More and the
  segments for `e.name == "home" or wide` (`app.contract:1781`); `actions.test.contract` covers
  notes and history, passing on Mac.
- **D5 (codec hard-coded 2000, undo/redo malformed cases, ownerless cache, takePanel
  memoization):** `MAX_CLIPS` is imported (`document-codec.ts:72`); undo ids are validated
  (`:58`) and tested; the ownerless-cache and take memoization items are explicitly deferred by
  the recheck gate, which I accept.

## Findings requiring a source change (new freeze and reruns)

### F1 — P1: the history A/B strip hides the lane that changed

**Evidence.** Probe on the reviewed mixed fixture, after a 60% → 75% volume edit on clip `2`
(Speaker 2, 18.17–23.67 s), which is exactly the edit in `.tools/n6-lazy-history-mac.log` and
`navigation-n6-reviewed-history-mac.png`:

| Window | Lanes | First 8 lanes | Index of "Speaker 2" |
|---|---|---|---|
| Around edit (9.5 s) | 53 | Import 9, 19, 29, 39, 49, 59, 69, 79 | 51 |
| Whole revision (3,605.92 s) | 58 | Speaker 1, Import 9, 19, 29, 39, 49, 59, 69 | 52 |

With the 8-lane cap (4 on phone) the user sees imports that merely overlap the window and must
press "Show all 53 recordings" and scroll past about 50 lanes to find the edited speaker. In
the gate's own capture the visible strip never shows the lane the revision changed. The
"Around edit" case is worse than the whole-revision case the capture leads with: the imports
sort first because `paddedWindow` clamps their start to 0 and `ordered()` sorts by start then
id (`audition-wave.ts:31`), and `collector.add` opens lanes in that order (`:16–17`).

**Cause.** Lane order is first-clip order; nothing prefers lanes intersecting the focus
interval, and `AuditionStrip` slices the first `laneLimit` (`app.contract:3049`).

**Fix.** Give `auditionWaves`/`auditionWavesAsync` an optional `focus:{start,end}` and sort
lanes in `finish()` by: (1) any clip overlapping the focus interval, (2) total audible duration
inside the window, descending, (3) first clip start. `wavesFor` already receives the plan and
the audition carries `focusStart/focusEnd`; pass them from `momentWave` and `auditionWave`
(`app.ts:446, 456`). Keep the cap. Add to `service/audition-wave.test.ts` a case with 20
overlapping imports and one focused speaker asserting the focused lane is index 0, and to
`service/audition-history.test.ts` an app-answer check that `lanes[0].label` is the edited
speaker for the mixed fixture. Recapture the reviewed Mac history strip.

### F2 — P1: whole-revision Before/After windows are not union-aligned

**Evidence.** Probe: delete the last clip of the mixed fixture, then
`historyPlan(doc, id, before=true, context=false)` has duration 3,605.92 s and
`before=false` has 3,599.42 s. `historyPlan` only uses the union `extent` when `context` is
true; the whole window ends at `snapshot.project.duration` (`audition.ts:68`). The gate's
"union-timeline history windows align Before/After" is therefore true for "Around edit" only.
`service/audition-history.test.ts:17` checks a clip position for the whole window but never
compares A and B durations.

**Consequence.** On the Whole revision tab, A and B strips use different scales and the
A/B position hand-off (`switchingHistory`, `app.contract:1212`) lands at a different absolute
time when the shorter side is selected; a trailing deletion is heard as "B ends earlier"
rather than as silence where the audio was.

**Fix.** `audition.ts:68`: use `extent` for the whole-revision end too
(`end = context && revision.focus ? … : extent`). `paddedWindow` already yields silence past
the shorter project. Add duration-equality assertions for `context=false` to the history test.

### F3 — P2: "Original performance" scans history synchronously at scale

`buildAudition` kind `original` for non-episode sources walks `doc.states` and touches
`s.project.segments` on every state until the clip is found (`app.ts:420`). With lazy layouts
each access materializes a layout, synchronously, with no `scheduler.yield`. Probe: for the
last imported clip of the mixed fixture this takes 36 ms in Bun (1 ms for clip `1`). At the
roughly 4× native ratio measured in N6 that is about 150 ms in one turn, over the host's
100 ms budget, for a button the user presses while a take comparison is open.

**Fix.** Either resolve the original from the clip's `assetId` without scanning (the original
asset is the one whose id is the clip's own line id or the first asset the clip ever used,
which `commit` never rewrites), or yield every 16 states like `auditionAssets` does
(`app.ts:117`). Add a Bun timing guard or at least a yield assertion to
`service/audition-owner.test.ts`.

### F4 — P2: every direction/comment keystroke persists and rebuilds the workspace

`direction(id, v)` and `editRetakeDirection` send `saved = setDirection(...)` per input event
(`app.contract:1242–1244, 1628–1630`), and `saved` refreshes `project`, `workspace`,
`takePanel` and `navigation` (`:533`). Probe: a workspace rebuild after one direction
keystroke is 28 ms in Bun on the mixed fixture (about 110 ms native, cooperative, so no
overrun) plus the review-file write and three further resource answers, per character. The
`comment` path (`:1399–1406`) is lighter (workspace only) but also writes `review.json` per
keystroke. On the bundled fixture this is invisible; on the reviewed scale fixture typing
lags and the whole score re-answers per character.

**Fix.** Keep direction text in state (it already is in `retakeDirection`) and send
`setDirection` from a debounced task (`after(400)`) and on blur/Escape, with a dedicated
mutation that refreshes only `takePanel` and `workspace`. Same debounce for `comment`.
Cover with a native test that types 20 characters and asserts one saved revision of the
direction and at most a few saves.

### F5 — P2: edit latency at scale is pack-bound, and activation packs twice

`setGain` on the mixed fixture costs 251 ms in Bun (`packDocumentAsync` over 501 states plus a
2.2 MB stringify and write; `app.ts:31–32`). Cooperative yields keep turns short, but the user
waits roughly a second per volume commit at scale, and `archiveSession` packs the same document
again on every activation (`app.ts:92`). Because `commit` only appends a state and never edits
earlier ones, the encoder's per-state output for states 0…n-1 is reusable.

**Fix.** Cache the encoder result per `Document` identity (`WeakMap<Document, {states:
StoredState[], pools}>`) and extend it by the new state on commit; `restore`/`stepHistory`
only change `cursor/undo/redo`. Reuse the body string written by `writeDocument` for
`archiveSession` when the document is unchanged. Not required for closure; it is the next
cost after F1–F4.

### F6 — P2 security: `download` trusts the service's job id in a local path

`download` builds `app:/data/${data.id}.wav` from the service response without the UUID check
that `openProduction` (`app.ts:350`) and `mergeRemote` (`takes.ts:49`) apply (`app.ts:574`).
A hostile or buggy service can direct the write to an arbitrary name under `app:/data`,
including a path with `..`, and that name is then persisted as the project `src`. The native
engine's `resolve` rejects `..` for audio, but the storage write and the library entry do not.

**Fix.** Reject `data.id` unless it matches `/^[a-f0-9-]{36}$/` before any write. Add the case
to `service/listening.test.ts` or `navigation.test.ts` with a fake endpoint returning
`{id:"../x"}` and assert no file is written.

### F7 — P2 service hygiene: raw provider downloads are never removed

`worker.ts:75–96` writes `<job>.download`, converts it to `<job>.wav`, marks the job succeeded
and leaves the raw file. With the new 512 MiB download cap each job can retain up to 512 MiB
in `/data` forever. Delete the raw file after a successful conversion and after a terminal
`failed`; keep it only while `downloading` so resume stays free.

### F8 — P2 design/accessibility: cards without borders are indistinguishable from their panel

The recheck gate says "distinct bordered cards", but only `MarkerEditor` gained a border
(`app.contract:2663`). Take cards use `studio.panel` on the `studio.panel` detail column
(`:2982` on `:1985`), production episode cards use `studio.panel` on `studio.canvas`
(`:2404`), and the "Candidate" card in `navigation-n6-takes-iphone.png` has no visible edge.
Measured ratios: panel vs canvas 1.13:1, raised vs panel 1.20:1. The previous strict iPhone
run reported six indistinct cards; expect them again unless the pending run says otherwise.

**Fix.** Add `border-width=1 border-style="solid" border-color="studio.line"` to the take and
episode cards, or use `studio.raised` plus a border. Text contrast is otherwise sound: ink,
muted, accent and warning are all above 4.5:1 on canvas, panel and raised; muted on selection
is 4.76:1; ink on the filled accent is 4.87:1; every track tint is above 5.3:1 on its clip fill.

## Minor defects and hardening (no freeze needed on their own)

- `historyPlan` whole-revision focus is 0.15 % of the strip width for the reviewed edit
  (probe), so the capture's "Whole revision" view carries no visible focus. Draw a minimum
  0.5 % wide focus marker, and lead the evidence with the "Around edit" view.
- Decoder: `header.title/episode/provenance/showId` and `label` are not type-checked
  (`document-codec.ts:85–89`); a non-string label renders as `undefined`. Cheap to add.
- Decoder expansion cache is FIFO, not LRU (`document-codec.ts:80`); a probe alternating five
  states costs 90 ms per 200 accesses in Bun, so thrash is bounded but real on wide branches.
  Touch-on-read would make it LRU with one line.
- `openProduction` does not validate `ep.pause` as finite or `line.project.peaks` as an array
  (`app.ts:357, 362`); a NaN pause produces a document the decoder later refuses with the
  "preserved" error. The service validates pause, but the app should not depend on it.
- `resource workspace = workspace(history?)` refetches and rebuilds the whole score when
  entering History just to add entries (`app.contract:498`); a separate `history` resource
  would avoid a 650-clip rebuild per visit.
- `Passage` exposes two focus stops per passage with the same action (`app.contract:2798,
  2800`); on a 650-passage score that is 1,300 VoiceOver stops. Make the waveform button
  `aria-hidden` or fold both into one control.
- `production.list()` calls `episode()` per episode (`service/production.ts:95`), re-parsing
  each script; fine for a trial, quadratic later.

## Evidence objections

1. **E1 — the two "reviewed" Mac captures predate the frozen UI.**
   `navigation-n6-reviewed-mixed-mac.png` (13:17) and `navigation-n6-reviewed-history-mac.png`
   (13:19) were taken before `app.contract` and `app.ts` were last modified (13:24:02) and
   before the manifest was frozen (13:29). The mixed capture shows the transport speaker line
   as "Speaker 1 + Import 9 + Import 19 + … + Import 499", which the frozen contract summarizes
   to two names plus "N more" (`app.contract:799`); the 11:40 contract copy in
   `.tools/n6-codec-app.contract:766` has the old join, confirming the capture is from an
   earlier build. No capture evidences the summarized transport. Recapture both on the frozen
   build (the drive is cheap and already scripted).
2. **E2 — scale logs predate the final UI polish.** `.tools/n6-lazy-scale-{mac,ios}.log`,
   `n6-lazy-edit-mac.log`, `n6-lazy-history-mac.log` and `n6-lazy-real-edit-ios.log` (13:17–
   13:21) are after the data-layer freeze (`document-codec.ts` 13:16, `audition-wave.ts`
   13:04) but before the 13:24 `app.contract`/`app.ts` change. They remain valid evidence
   for cold open, edit and undo at scale; they are not evidence for the final toolbar/strip
   contract. One rerun of the scale drive on the frozen build closes this.
3. **E3 — pending and partially read runs.** Strict iPhone had not produced a report when I
   finished at 13:47 (process still alive); it is not counted. The Mac full log reads
   complete and green (51/0/1) and was built after the last source change, but I did not see
   its exit status. Both Mac native Send fixtures passed after the freeze; no iPhone Send
   fixture log exists for this freeze.
4. **E4 — test gaps behind F1/F2.** No test asserts lane order relative to the focus or that
   the edited lane is inside the visible cap; no test compares whole-revision A/B durations;
   the only wide history strip evidence is a manual drive log, not an authored contract test.
5. **E5 — codec negative cases.** `service/document-codec.test.ts:55–66` is a good set but
   does not include a layout `base` cycle, a `set`/`shift` index collision, `parent >= id`, or
   a duplicate asset id in an asset list. The decoder handles all four; assert them.
6. **E6 — README** still advertises "Install the iPhone trial · build 8"; the gate correctly
   lists AppDrop publication as outstanding, so the resolution should say the link is N0.
7. **E7 — `n6-lazy-edit-mac.log` ends on a drive error** (`history-revision-501` is not a
   target); the gate discloses this and the continuation log completes the check. Fine, but
   do not cite the first log alone.

## Usability and design feedback

- The wide composition (library, score or arrangement, detail) and the native toolbar
  segments are right, and the keyboard-accessory Play/Done is a genuine phone improvement.
  Both keyboard captures show a full keyboard with working controls.
- History A/B at scale needs lane prioritization (F1) and a visible focus marker in the
  whole window. Consider a one-line summary above the lanes: "Edited: Speaker 2 · 18.170 –
  23.670" so the user knows what to listen for before expanding lanes.
- The Arrange view at 58 lanes (124 pt each) is a 7,000 pt tall canvas with mostly empty
  import lanes; the capture scrolls to Import 459–499. Collapse lanes whose clips lie outside
  the visible window, or add a lane filter, before N9's long-form work.
- Phone transport during an audition stacks five rows (controls, Return, label, parked notice,
  Locate) and takes roughly 190 pt; fold "Return to episode · paused" and the parked notice
  into one line.
- Keyboard shortcuts are still undiscoverable on Mac; list them once in the More pull-down.
- "succeeded" in take cards is job vocabulary; "Ready" reads better.

## Native audio, service, MCP, storage, security and deployment

- **Native audio** (`AudioEngine.swift`, `LiveAudio.swift`, `StudioAudio.swift`) is unchanged
  from N4/N5. The render callback only consumes the preallocated ring; the 5 ms producer fills
  at most 2,048 frames ahead; gains ramp over 256 frames; export and playback share `Mix.fill`;
  normalization is locked per source. `Mix.init` still normalizes every distinct source
  serially inside `configure`; the reviewed fixture repeats one source, so hundreds of distinct
  provider files remain unmeasured. Consumed-frame counts are not acoustic latency.
- **Storage.** Version 4 retains all states, parents, branches, undo/redo and assets; delta
  chains are bounded at 49 links in the encoder and 50 in the decoder; shifts are exact by
  construction (`document-codec.ts:37`). Decode still validates every distinct layout, so
  decode CPU is O(states × clips) but cooperative; memory is bounded by the four-entry window.
  `ExactTextCache` compares exact text and survives equal-length rewrites and stale-completion
  races, tested.
- **Service and MCP.** Reservations are transactional and capped; uncertain submissions are
  never resubmitted; retained task/download retries use bounded backoff; downloads are capped
  at 512 MiB with a 120 s deadline; ffprobe preflight bounds duration, channels and sample
  rate; ffmpeg and the peak script run with kill-on-timeout and bounded output; feedback
  schemas bound notes, references and timeline sizes. Take limits are validated in
  `takes.ts:23`. Browser sessions are 32 random bytes, 8 h, HttpOnly, SameSite=Lax, Secure on
  https, capped at 1,000; the pairing token never becomes a cookie. Cross-origin POSTs are
  refused by the Origin check. Fish stays disconnected; nothing here spends.
- **Deployment.** Dockerfile copies only the service, the shared script module and the peak
  script, installs ffmpeg and python3, pins Bun 1.4.2 and runs as a single worker against
  `/data`; the named tunnel serves only `audio.j1philli.gg`. Nothing in N6 changes the hosted
  service; the deployed smoke remains to be done per the gate.

## Future scope (not N6 defects)

- **N7:** provider adapters, capability discovery, supplied keys, in-app assistant, proposals
  with accept/reject and thresholds, activity trail; take-envelope memoization and the
  serial per-source normalization cost belong here.
- **N8:** durable project/audio sync, offline edits, conflict audition with both branches
  retained, uncertain-paid-work recovery across devices.
- **N9:** pronunciation research and memory, audio evaluation, music discovery with
  provenance, cloning by capability, cache policy, 30–60-minute multi-speaker workflows with
  independent recordings, additional formats. The synthetic 650-clip fixture proves structure
  and UI scale only.
- Packaging: a new AppDrop share and README refresh once the gate closes.
