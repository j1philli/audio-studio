# N3 passage workspace review — Fable

2026-11-17 · independent whole-project review at the N3 gate · read-only, no app, service or test edits

Scope inspected: all of `studio/app.contract` (routes, state, every action, every route
render, `ClipBlock`, `Inspector`, `TakeWorkbench`, `ListeningBar`), `studio/app.ts` and
every data module, the native audio stack (`StudioAudio.swift`, `AudioEngine.swift`,
`LiveAudio.swift`), the service (`server.ts`, `store.ts`, `worker.ts`, `fish.ts`,
`production.ts`, `takes.ts`), deployment files, README/VALIDATION, the roadmap, the N2
resolution, the N3 gate, the three test contracts and every `.tools/navigation-n3-*` log
and `docs/ui-audit/evidence/navigation-n3-*` capture present while I wrote this. I did
not read the other reviewers' N3 reports.

Verified: the three source hashes match `.tools/navigation-n3-source.json` and the gate
fingerprint `0c11eb50…`. `git diff` is confined to `studio/app.contract` and one
`app.test.contract` hunk; `passage.test.contract` is the only untracked source. Checks I
ran: `bun test service` (64 pass, 407 assertions) and `tsc --noEmit` (clean). I did not
drive UI, rebuild, deploy or contact providers. Nothing was spent.

## Verdict

The controller work in N3 is mostly right: one `performance` route, neighbour trips via
`replace`, source-bound drags with a scale captured at drag start, the preview ticket
race fixed, the transport measured by `resize` instead of a keyed re-measure, and the
600-passage overview no longer rendering every paragraph. Four passage tests pass on both
platforms against the frozen build and the Mac main suite is 31/0/1.

The gate is not yet met. The inline take comparison is never revealed because its
scroll call is the wrong form and the host refuses it (the gate's "animation frame"
explanation of the phone capture is mistaken). The local Arrange, which is the
centrepiece of N3, has no playhead cursor, its zoom loses the focused passage after two
steps, and the only Mac evidence of it (and both hour-settle logs) predate the frozen
build and show an unfitted timeline. The iPhone verification finished at 02:08 while I
wrote: 32 tests passed, 0 failed, with 20 verify findings, four of them refused host
calls from the app's own wiring. The remaining findings are current defects in the new
surface, test claims that are weaker than the gate text, and scope that belongs to N4–N6.

## N3 blockers

### B0. "Compare performance takes" never reveals the comparison; the scroll is refused

`revealTakes` (`studio/app.contract:538`) calls
`scrollIntoView("performance-content", "passage-takes", block="start")`. Per the
reference (`vendor/exact/docs/contract-grammar.md:2932`) two positional arguments select
the virtualized-list form, `scrollIntoView("list-id", key, …)`; `performance-content` is
a plain `scroll` (`:1581`), so the host refuses the call. The finished iPhone verify
records exactly that: "scrollIntoView performance-content refused: no virtualized list
has id performance-content" in four tests including "take comparison stays in the
passage" (`.tools/navigation-n3-verify-ios.log`, refused-at-run-time section). On the
phone the workbench is appended after the context, the full Inspector and the mute row
(`:1644-1653`), roughly two screens down. The user taps Compare and the screen does not
move. The gate's caveat that `navigation-n3-takes-iphone.png` is a scroll-animation frame
is wrong; the capture log shows the harness itself scrolling 1300 pt to reach
`close-takes` (`navigation-n3-capture-ios.log`: `scrolled={"from":[201,1756]…}`), and
the image is byte-identical in size to the untouched passage capture (54 940 bytes
each). The Mac capture was taken at 603 ms with no scroll either.

Same bug, older: `revealPlayingPassage` (`:734`) uses the two-argument form on the plain
`content` scroll, so Locate in Arrange mode never reveals the passage on native; the
verify refused it in "review range survives transport browsing Locate" and "cold
reopening restores". The N2 resolution's "Locate … reveals the relevant Arrange passage"
is therefore not true on device.

Fix: `scrollIntoView("passage-takes", block="start")` and
`scrollIntoView(`passage-${playingPassage}`, block="nearest", behavior="smooth")`
(element form). Add `expect scrolled`/offset assertions so a refused call fails a test.
`hidePopover("episode-menu")` is refused the same way in six tests (`:421`, `:798`,
`:801`, `:1125`, `:1142`); harmless today because the native menu dismisses itself, but
it is noise in every verify run and should be guarded or removed.

### B1. The local Arrange has no playhead, range or note markers

`studio/app.contract:1614-1628` renders the local timeline as ruler ticks, lanes and
`ClipBlock`s only. The main Arrange draws the playhead at `:1534`, the review range at
`:1529` and note diamonds at `:1531`; none of those exist in the local view. The
"At playhead" control (`:1609`) centres a window on a point the user cannot see, "Play
passage" plays a range the user cannot see advancing, and a trim-by-ear workflow (play,
watch the cursor cross the breath, drag the edge there) is impossible. In the gate's
own phone capture (`navigation-n3-trim-before.png`, `navigation-n3-back-ready.png`) the
transport reads 0:00 and nothing in the plot shows where 0:00 is.

Fix: add the three absolute overlays from the main Arrange to the local column, keyed on
`detailArrangement.start/span/detailWidth`. About twelve lines; no data change.

### B2. Zoom in anchors on the window's left edge and drops the focused passage

`resetDetail` (`:509-513`) places the window at `focusedStart - 3`. `detailZoomBy`
(`:529-530`) changes `detailZoom` and nothing else, so `detailSpan` shrinks from the left
edge. Worked example with bundled passage 2 (start 5.436, length 5.82): base span
`min(30, max(8, 11.82)) = 11.82`, window 2.436–14.256; one zoom in → 2.436–8.346, still
fine; a second → 2.436–5.391, which ends 45 ms before the passage starts. The focused
clip, its handles and its lane are all off-window after two taps of "+" from the default
view. Passage 1 only survives because `max(0, …)` clamps its start to 0, which is why
the phone capture looks right.

Fix: centre on the focused clip (or on `at` when it is inside the window) the way
`zoomBy` (`:951-956`) already does for the overview, and re-clamp `detailStart`.

### B3. Hour-scale and Mac local-Arrange evidence predate the frozen build

Timestamps: `navigation-n3-hour-mac.png` 01:32:04, `navigation-n3-hour-settled-mac.log`
01:33:19, `navigation-n3-hour-bounded-ios.log` 01:33:23. The resize/fit change compiled
at 01:36:37 (`navigation-n3-resize-compile.log`) and the frozen hashes were written at
01:56. The gate lists the hour capture under "fresh native captures" and says the
synthetic hour "settles on both platforms" with the local plot "resized to the actual
plot"; both claims come from a pre-freeze build.

The pre-freeze Mac capture also shows the fit not holding there: ruler labels 51:46,
51:48 and 51:50 sit 144 px apart for a 12.5 s window, so the timeline content is about
900 px wide inside a plot whose visible span is about 530 px (x 488–1016). The right
42 % of the window, including Speaker 8's in-window clip (the lane is rendered because
`lanes.filter(l => l.clips.length > 0)` kept it, yet it is empty) and the selected
clip's trim-out handle, is off-screen behind `overflow-x="auto"`. No log prints
`detailWidth` on Mac; the only fit assertion anywhere is the phone test's
`detailWidth <= 360`.

Fix: rerun the hour settle on both platforms and a Mac local-Arrange capture against the
frozen build, print `detailWidth` and assert it against the plot's visible width on Mac
(≤ 48 rem − 5 rem gutter − padding) in `passage.test.contract` at 1440×960.

## iPhone verification result (reported 02:08)

`navigation-n3-verify-ios.log`: 32 passed, 0 failed, 684 s; relaunch restores the stored
project. The same report lists 20 findings, which the gate text did not anticipate:

- 4 refused host calls (B0 above: two `scrollIntoView` forms and `hidePopover`).
- 10 "covered": the whole transport (`transport-target`, `locate`, `back`, `play`,
  `stop`, `forward`, `add-marker`, `praise-marker`, `undo`) sits under the software
  keyboard while a field has focus in two tests. This is the N2 product note made
  measurable; it recurs in every verify until the transport either lifts with the
  keyboard or the gate accepts it explicitly. Also `time-0` under `timeline-note-1`: a
  note diamond at 0:00 covers the first ruler tick in the overview Arrange (`:1531`).
- 1 target under 44 pt: `library-assets/trial.wav` at 108×35 in the Shows list (`:1365`).
- 4 overlaps at the largest text size: the Listen/Arrange radio row collides with the
  transport label on the home route, and in the new local ruler "Seek to 0:00.000"
  overlaps "Seek to 0:06.000" (`:1622-1624`), so `largeTicks` is not sparse enough for
  a phone-width plot at 53-pt body. `.exact/verify/ios-largest-3.png` also shows the
  transport taking about three quarters of the passage screen at that size; N6 owns
  accessibility layout, but the local ruler overlap is N3 code.

## Other current defects (N3 surface)

### D1. The local timeline unmounts on every edit

The whole `local-arrange` column is gated on `current(detailArrangement)` (`:1594`).
(The overview's row is at `:1495`.)
Per the Exact reference (`vendor/exact/docs/contract-grammar.md:1233`), `current` is
false whenever the resource's call arguments change, and `project.revision` is an
argument (`:497`). So every drag release, Apply, nudge, volume commit and undo removes
the plot, shows the "Preparing local timeline" spinner (`:1648`), then re-inserts it;
the Inspector below jumps up and back on each edit. The overview Arrange keeps its row
mounted and uses `inert=(not current(arrangement) or pending(saved))` (`:1495`). Use the
same pattern here: render while a prior answer exists, `inert` while refreshing.

### D2. Selecting a clip in the local timeline re-routes and re-centres

`ClipBlock` `choose` is wired to `chooseLocalClip` → `visitPassage` (`:523-524`,
`:518-522`), and `resetDetail` is keyed on `focusedClip` (`:507`). Tapping the neighbour
you can see in the window (to tighten a gap, or just to inspect it) replaces the route,
resets zoom to 1, moves the window to that clip's start − 3 s, and closes an open take
comparison (`takesExpanded = false`). In the overview the same tap is a plain selection
(`pickLine`). Keep selection and navigation separate: select on tap, and offer the
"Before/After" buttons (or a long press) as the trip. If navigation on tap is wanted,
skip the window reset when the new clip is already inside the window.

### D3. `press` fires after a drag on the move handle

The move handle (`:1936`) carries both `press=choose` and the pointer handlers. The
reference says a `pointerdown`/`pointerup` pair "leaves the click's `press` alone"
(`contract-grammar.md:1784-1785`), so a completed move drag also runs `choose`. In the
overview that is `pickLine` (harmless). In the local Arrange it is `visitPassage` for the
same id: `replace(nav, sameURL)` plus `takesExpanded = false`. Consequence confirmed from
code: moving the focused clip closes an open comparison. Unconfirmed and worth one
drive: whether `replace` with an identical URL issues a new entry id and remounts the
screen through `navigationKey`. Drop `press` from the handle or make `choose` a no-op
when `id == focusedClip`.

### D4. The clip label hides under the trim-in handle when selected

`ClipBlock` draws `${speaker} · ${precise(start)}` at `left=8` (`:1934`) and the
selected clip's trim-in handle at `left=0 width=44` (`:1939`). Both gate captures show
the result: "0:00.000" with no speaker on the phone, "r 7 · 51:47.750" on Mac. Offset
the label by 52 px when `selected`, or move it above the handles.

### D5. "One passage surface" holds only on the phone's Listen tab

On narrow screens the home Arrange still renders a second `Inspector` whenever
`panel == "performance"` (`:1552-1553`), and `editPassage` sets that panel (`:861-863`)
with nothing resetting it on Back. After any trip to a passage, the iPhone Arrange shows
an inline inspector under the overview as well as the one on the passage route. On Mac
the 21 rem sidebar `Inspector` on the home route (`:1565-1568`) is a third copy of the
same controls, and the passage route sits in a 48 rem column (`:1584`) that leaves two
thirds of a 1440-point window empty (`navigation-n3-passage-mac.png`). N6 owns the wide
composition, but the narrow duplicate is current N3 behaviour; drop the
`panel == "performance"` inline inspector now that the route exists.

### D6. The Listen passage view repeats itself and its context cards are half-tappable

`navigation-n3-passage-iphone.png`: the context block says "This passage · Maya ·
0:00.000 – 0:04.936" and four rows later the Inspector says "PERFORMANCE / Maya /
0:00 – 0:04". The "Before"/"After" cards (`:1589-1593`, `:1637-1642`) are a button on
the header line only (`:1591`, `:1640`); the quoted text below is inert, which is where
a thumb lands.
The Inspector's "Compare performance takes" renders as bare text with no border on iOS.
These are the visible signs that the surface is still a stacked form rather than the
distinctive passage workbench the user asked for.

### D7. Small controller leftovers

- `TakeWorkbench` disables Preview on `busyPreview or busyPreview` (`:2331`); harmless typo.
- `visitPassage` sets `previewPlaying = false` without clearing `previewId`/`previewOwner`
  or bumping the ticket (`:518-522`), so the `leavePreview` task never fires for a trip
  taken during a preview; the stale `<audio>` element stays mounted. Call `leavePreview()`.
- `revealPassageTakes` (`:489`) is gated on `current(takePanel)`, and `saved` refreshes
  `takePanel`; if Exact re-runs a task whose gate toggles false→true with an unchanged
  key, every edit made while the comparison is open scrolls the page back to the takes
  heading. Worth one drive; if it does, key the task on the request counter only.
- Persisted `…/passage/:clip/takes` locations from N2 devices no longer match a route
  (`:1-13`; `studio/navigation.ts:23` still accepts the prefix). Pre-GA, so no migration
  is owed, but `follow` of an unroutable URL should fall back to `episodeURL` rather than
  whatever `go` does with it.

## Test and evidence claims, challenged

- "Full script stays in the virtualized Listen score" for the hour fixture is not
  evidenced. `studio/listening.ts:4` defaults `synthetic:` sources to `arrange`, and the
  hour drives only read `scoreRows.length`, open passage 519 and tap `passage-arrange`.
  No N3 log scrolls a 600-row Listen.
- No automated check covers local zoom, pan or "At playhead" (B2 would have failed one).
- No automated local drag exists; the gesture logs are manual and, as the gate notes,
  predate the final buttons and base span. `navigation-n3-gesture-ios.log` does confirm
  one trim produced one history state (history length 2, revision 1 → 0 after Undo).
- `tap "compare-takes"` is ambiguous: the home `Passage` card (`:2177`) and the
  `Inspector` (`:1986`) both use that testId and both screens are mounted while the
  passage route is on top. Tests pass because `go` treats the same URL as the top, but
  the assertions do not say which button they exercised. Give the card's button its own id.
- The amended app test swapped `back` for `tap "close-takes"` (`app.test.contract:321-322`);
  the Back-to-score path is now covered only by `passage.test.contract:60-61`, which does
  not open the comparison first through the Inspector. Fine, but note it.
- Gate claim "handle targets sit beyond a label gutter rather than on the native Back
  edge": confirmed by layout (`column width="5rem"` at `:1615` precedes the plot) and by
  the cancelled 55-px edge pan keeping the trim, and the completed 360-px pan popping to
  the score (`navigation-n3-back-ios.log`, `-back2-ios.log`).

## Confirmed sound

- Drag scale is captured at `beginClipDrag`/`beginLocalDrag` and reused in
  `moveClipDrag` (`:969-997`), so a window change mid-drag cannot rescale the gesture;
  `endClipDrag` commits against `dragSource`, not the current project (`:1001`).
- `beginPreview` now sends the ticket it stored (`:902-904`), closing the N2 off-by-one.
- `fitTransport` (`:458-459`) replaces the keyed `measure` loop; screens reserve
  `transportHeight` and the Mac transport in the captures is a single 1440-point strip.
- `Request retake` is additionally gated on `quoteReady` (`:2357`).
- Native audio, service and deployment are byte-identical to N2 and were not re-reviewed
  for new defects; the 64-test service suite and typecheck are green on this tree. The
  service still creates a fresh MCP `Server` per request with JSON responses, which is
  adequate for a single-user trial.

## Known future scope (not N3 defects)

- N4: the take preview is still an HTML `<audio>` element (`:1322`) beside the native
  engine; parked return and original/current/candidate A-B are not here.
- N5: notes, receipts and history panels are unchanged from N2.
- N6: the Mac passage route is a centred 48 rem column; the local timeline has no
  keyboard handler (the overview has `key=timelineKey` at `:1495`); the home sidebar
  inspector and the overview Arrange's 1.5-px clips at zoom 1 on an hour episode await
  the wide composition.
- Providers, sync, pronunciation and music: untouched since N2.

## Summary

| Area | State |
|---|---|
| Fingerprint and slice | Match the gate; diff confined to the three named files |
| Unit / types | 64 pass, 407 assertions; tsc clean |
| Mac main suite | 31 passed, 0 failed, 1 iOS-only skip (frozen) |
| Passage tests | 4/4 Mac and iPhone (frozen) |
| iPhone verify | 32 passed, 0 failed (02:08); 20 verify findings, 4 of them refused app calls |
| Hour settle, Mac local capture | Pre-freeze (01:32–01:33 vs 01:36 resize change, 01:56 freeze) |
| N3 blockers | B0 take reveal and Arrange Locate scrolls refused; B1 no playhead/range/notes in local Arrange; B2 zoom drops the passage; B3 stale hour/Mac evidence and unasserted Mac fit |
| Current defects | D1–D7 above |
