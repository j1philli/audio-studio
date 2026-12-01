# N2 continuous-listening review — Fable

2026-11-17 · independent whole-project review at the N2 gate · read-only, no app, service or test edits

Scope inspected: the full `studio/app.contract` (routes, hydration, transport state, every
route render, `ListeningBar`), `studio/app.ts` and every data module, the native audio
stack (`AudioEngine.swift`, `LiveAudio.swift`, `StudioAudio.swift`, `tools/audio-test`),
the service (`server.ts`, `store.ts`, `worker.ts`, `fish.ts`, `production.ts`, `takes.ts`),
deployment files, the N1 resolution, the N2 gate, the three N1 reviews, the combined
navigation plan, the N2 evidence captures and every `.tools/navigation-n2-*` log present
while I wrote this. The staged tree is byte-identical to `.tools/n1-app.contract` and
`.tools/n1-app.ts`, so the N2 slice is exactly `git diff` plus `continuity.test.contract`,
the gate document and two captures.

Checks I ran: `bun test service` (62 pass, 395 assertions, Bun 1.4.2) and
`bun run typecheck` (clean). I did not drive UI, rebuild native targets, deploy or
contact providers. Nothing was spent.

## Verdict

The data-layer and native-audio parts of N2 are sound: the normalization lock closes
the race Astra flagged at N1, playback survives every route change the gate names, and
the N1 guard behaviour is intact. The shell is not yet at the gate. Three things block
it: the iPhone main suite is red on the record (22/23), the cold-link check has not been
rerun against N2 sources, and N2 itself reintroduced a second audible stream on the
Takes and Review pages by removing their pause paths without claiming the preview. The
Mac evidence capture also shows a layout that contradicts "one accessible transport".
The remaining findings are usability defects in the new root transport, plus a test
whose assertions are weaker than the gate text.

## N2 blockers

### B1. iPhone main suite is 22/23 on the record; the fix in progress is to the test

Evidence: `.tools/navigation-n2-main-ios-tests.log` (00:26) ends `22 passed, 1 failed`.
The failure is `local timeline zoom and precise review ranges…` at the `add-marker`
tap: "tap #36 at (254.0, 930.0): its middle is under the software keyboard". Mac is
23/23 (`navigation-n2-main-mac-tests.log`). The gate says the suites "are being rerun";
the only recorded iPhone result is red.

Root cause: Fix now lives in the root transport pinned to the window bottom
(`studio/app.contract:1777`), and the test types into `range-start`/`range-end` without
dismissing the keyboard, so the transport is under the keys. At N1 the same bar was the
last child of the home column and the test passed on iOS
(`navigation-n1-pure-ios-tests.log:22`). While I wrote this the working tree gained
`type "range-end" key "Enter"` (`studio/app.test.contract:548`) and
`navigation-n2-keyboard-ios-build.log` appeared, so a rerun is under way. That is the
right fix for the test. Record the green iPhone log before closing the gate.

Product note, not a defect: on iPhone the transport is hidden whenever a text field has
focus (range editor, direction, retake text, draft script). That matches a native bottom
toolbar. If the team wants Play reachable while typing, Exact exposes
`viewport.keyboardHeight` (`vendor/exact/docs/contract-for-agents.md:4274`) and a
`toolbarPlacement="keyboard"` row; neither is required for N2.

### B2. The cold-link check has not been rerun on N2 sources

The N1 resolution says the independent `cold-link.test.contract` must be run with
`--url …/passage/4`. The N2 combined runs include it without `--url` and it fails on
both platforms for the harness reason N1 already explained
(`navigation-n2-main-{mac,ios}-tests.log`, "focusedClip is 1, expected 4"). The only
`--url` runs on disk (`navigation-n1-cold-{mac,ios}-tests.log`, 00:11–00:12) predate the
N2 build (00:15) and used the N1 sources. The gate claims "All N1 current-source
recovery/guard checks remain applicable"; for cold links that is asserted, not shown.
Rerun `cold-link.test.contract --url …` on both platforms against the N2 build and log it.

### B3. N2 removed the Takes/Review pause paths without claiming the preview element

At N1, `comparePassage`, `openTakes` and `openExport` paused the episode, so the HTML
`audio` preview (`studio/app.contract:1223`) was always the only audible stream on
Takes. N2 deletes those pauses (diff hunks at `:802`, `:1146`, `:1032`) and puts the
root transport on every route, but `previewCandidate` (`:1166`) still does not pause
the episode and Play is never disabled while a preview runs (only Fix/Praise are, via
`reviewReady`). Result: on Takes, a playing episode plus "Preview" gives two
simultaneous audio streams at full volume; on Review, `hearReference` (`:828`) pauses
first, so Review is fine until the user taps Play in the transport, which resumes the
episode under the running reference preview (`toggle` only clears `previewPlaying`
state at `:734-738`; the element keeps playing until its next render).

The gate defers "completed audition semantics" to N4, and single audition ownership is
N4 work. But the roadmap line for N2 is "one root transport and audio owner", and the
gate's own must-pass is "one audible stream and one accessible transport". This is a
regression N2 created, not an N4 gap, and the fix is two lines: in `previewCandidate`
set `paused = true; transportTicket = transportTicket + 1` as `hearReference` already
does, and in `toggle` when `paused` is false and `previewPlaying` is true, stop the
preview before resuming (or disable Play while `previewPlaying`). Add a continuity step:
`compare-takes` → `preview-demo-alternate` → `expect state paused == true`.

A related loose end from the same change: Locate from Takes mid-preview pops the route,
which unmounts the `audio` element; `previewPlaying` stays true, so the transport's
Fix/Praise stay disabled with no visible reason until the user pauses and plays again.
Reset `previewPlaying` in `showPlayhead`.

### B4. The Mac evidence capture shows the episode squeezed beside a full-width Shows list, with the transport only under the list

`docs/ui-audit/evidence/navigation-n2-mac.png` (from `navigation-n2-capture.log`,
fresh launch, 1440×1012) shows: the Shows route occupying x 0–1120 as a list pane,
the episode route (Listen/Arrange, score, Inspector) in a 320-point pane at the right
with the spoken score wrapped one word per line, both routes' header buttons projected
into one toolbar, and the root transport spanning only the list pane (0–1120). The
episode pane runs to the window bottom with a blank strip under the Inspector, which
is the `bottom=transportHeight` reservation on a column whose pane has no transport.

Compare `docs/ui-audit/evidence/navigation-mac.png` (N0), where the episode fills
the window. The difference is the N1 stack `[shows, show, home]` on a Mac that infers
list/detail from the Shows list plus `navigationSplit=(wide ? "260" : "none")`
(`:1248`); `navigationSplit` is not documented beyond its lint, so I cannot tell from
the docs whether "260" is being read as the detail width. I could not drive the Mac to
confirm this is the settled state (the capture is at clock 1 ms) and the Mac main suite
passes because the driver taps elements regardless of pane width. Treat this as a
blocker to verify, not a confirmed defect: take a settled `--chrome platform` capture
after `clock settle`. If it holds, the N2 claim "one accessible transport" is false on
Mac, and N6 cannot be the first time the desktop composition is looked at. Likely fix:
drop `navigationSplit` on Shows for now, or move the transport out of the pane that
hosts the list and under the navigation root the detail shares.

## Other current defects

### D1. Transport height is measured once per viewport, not per content

`sizeTransport` (`:451-456`) keys on width/height/accessibility only. The bar's height
also depends on `label` (episode titles wrap), the speaker line (`listeningSpeaker`
joins overlapping lanes with " + ", `:551`) and `flex-wrap` on both rows. Switching
episodes to a two-line title, or a three-lane overlap, grows the bar without
re-measuring, and the later-painted transport then covers the bottom of every route's
scroll area. The first measure also runs at 1 ms, when `project.episode` may still be
empty; if `measure` returns `provisional` then, the fallback 156 stays until the window
changes. Fix: clamp the bar to one line each (`white-space="nowrap"
text-overflow="ellipsis"` on label and speaker, no wrap on the control rows) so its
height is a function of viewport only, or add `project.episode` and the speaker text to
the task key. Severity: medium (content occlusion).

### D2. Transport Undo/Redo and Fix/Praise act on an unseen document from Shows, drafts and Connection

The root bar carries "Undo edit"/"Redo edit" (`:2095-2097`) and Fix/Praise on every
route. On `/shows/:show/drafts/:draft` a user editing a script who taps Undo reverts an
audio edit in the active episode they cannot see; nothing on screen changes. Fix/Praise
while paused on Shows captures a note at `at` and then navigates to the episode's
Review page (`addReview`, `:987-994`). The label row names the episode, which helps,
but the undo pair is unlabeled. Hide undo/redo outside episode routes (or label them
"Undo audio edit") and keep Fix/Praise. Severity: medium (destructive-looking action
with no visible effect).

### D3. Pause and the ±5 s buttons clear the review range

`toggle` (`:734-741`) and `seek` (`:752-762`) zero `rangeStart`/`rangeEnd` and clear
`reviewRange` on every press. Set a precise range in Arrange, press Play then Pause in
the transport, and the range is gone; "Locate keeps … focus and range" holds, but
Pause does not. This predates N2 (same code at N1) but N2 makes the transport the
primary control on every route, so it is hit far more often. Only `playPassage`,
`audition`, `clearRange` and explicit seeks should touch the range; a plain
play/pause toggle should not. Severity: medium-low.

### D4. Locate in Arrange centres the window but does not reveal the passage

`showPlayhead` (`:674-679`) requests `revealPlayingPassage`, which calls
`scrollIntoView("score", p<clip>)`. In Arrange the score list `id="score"` is not
mounted (passages render under `scroll id="content"` as `passage-<id>`), so the reveal
is a no-op and the passage list below the timeline does not move. Before N2 Locate
switched to Listen, so this never showed. Add an Arrange branch that scrolls `content`
to `passage-${playingPassage}`. Severity: low.

### D5. Normalization lock is engine-global, so an export's first normalization stalls the live command queue

`normalized()` now holds one `NSLock` for the whole conversion (`AudioEngine.swift:9,
65-70`). The live queue's `configure` (`LiveAudio.swift:149`) calls `Mix.init`, which
calls `normalized` per source, so a first-use export or import-adjacent render on the
worker queue blocks every live `transport`/`status` command behind it, for the length
of the conversion of an unrelated file. The N1 race is correctly closed; the cost is
new. A per-path lock (dictionary of locks under a short global lock) keeps the fix and
removes the cross-file stall. Severity: low-medium (UI shows stale transport state for
seconds on long imports).

### D6. Build warnings in the N2 logs are unaddressed

`navigation-n2-{mac,ios}-build.log` and `studio/.exact/warnings-macos.txt` carry three
`analyze-read-after-assign` warnings: `restoreListeningPlace` reads `nav` at `:639`
after `follow` at `:636` assigns it, so `selected` is computed from the pre-follow
route. `restoreRouteFocus` papers over it for clip links, which is why the cold-link
test passes, but the code reads as if it handled the case itself. Bind the destination
before `follow` as the compiler suggests. Also `symbol:sf/arrow.clockwise` should be
`symbol:refresh` (`:1256`). Severity: low.

### D7. Opening a cloud episode pauses before it is known to succeed

`openEpisode` (`:1115-1118`) pauses and bumps the ticket before `openProduction`
downloads anything; a failed download leaves the current episode silent. N1 moved the
route-hydration pause after success (`afterRouteOpen`, `:395-399`); the cloud path
still pauses first. Move the pause into `afterEpisodeOpen` on success. Severity: low.

## Design and test challenges

- **The continuity test proves "nothing paused", not "audio kept playing".** After the
  one `clock +500 real` (`continuity.test.contract:7`) every later `paused == false`
  assertion reads a state no action flipped; the poll task runs on the frozen test
  clock. Add `clock +500 real` / `clock data` before `tap "stop"` and assert `at` grew
  (for example `expect state at >= 0.8`). Also assert `transport-target` text equals
  the episode title and cover Export (`menu-export` → `paused == false` →
  `close-export`) and Takes, which the gate text claims and the test does not touch.
- **`expect tree has "global-transport"` is not "one accessible transport".** The tree
  lists the box; it does not say it is unoccluded or that only one Play exists. The
  parent's UIKit AX check covers that on iPhone; nothing covers Mac (see B4). A
  `expect tree count "play" == 1`-style assertion, if the harness has one, belongs in
  the test.
- **The 12-way normalization test is a reasonable regression guard** but
  `mix.frames != 44100` is derived from `duration`, not from the file, so the only real
  checks are "no throw" and the final length. A short partial file could still pass
  the `+ 2` tolerance in `Mix.init`. Compare the normalized file's length *inside* each
  iteration against the serial reference.
- **Restore-on-pause re-arms every time.** `restoreScore` (`:368`) now gates on
  `paused`; Exact re-arms a gated task on every false→true transition
  (`contract-grammar.md:375-377`), so every Pause on the home screen issues an instant
  `scrollIntoView` to the last reported anchor. Today that is a no-op because
  `scoreMoved` keeps the anchor current, but a Pause during a smooth follow scroll cuts
  the animation. If the intent is only "restore on return", gate on the route change,
  not on `paused`.
- **Transport label names the document, which is correct, but shows nothing while a
  switch is in flight.** During `activateRoute` the label still says the old episode
  while the destination route shows "Opening the linked episode…". A "Switching to…"
  state on the label would make the transport honest for that second. Low priority.
- **Two `testId="audition"` buttons** (`:1439`, `:2061`) coexist in Arrange with a
  focused passage and a range. Pre-existing; rename one before N3 adds more.

## Confirmed working

- Browsing Show/Shows/drafts/Connection/Review/Performance keeps native playback;
  `follow` rebuilds `[shows, show, home]` and `hydrateRoute` does not re-activate the
  same source. Explicitly opening another cached episode archives, re-parks natively at
  0 (`LiveAudio.swift:158-159`) and pauses only after `activateRoute` succeeds.
- `inspectorGain` now follows `focusedClip`, so the Performance route's gain slider is
  bound to the route's clip, closing N1 D4 for gain.
- The normalization lock plus the concurrent test close N1's Astra concurrency risk;
  the `--playback` run passes with zero underruns.
- Service and type checks are green and the service is unchanged in N2. Every
  current-behaviour N1 finding I raised (B1–B3, D1–D10) is either fixed or explicitly
  waived by the pre-GA decision.

## Known later gaps (not N2 defects)

- Single audition owner, parked return, contextual A/B: N4. B3 above is the N2
  regression that must not wait for it; the full owner model can.
- Unified passage surface, previous/next context, local Arrange, pinned takes: N3.
- Addressable notes/receipts/history and Send preflight: N5.
- Mac library/score/detail composition, menus, keyboard: N6. B4 is flagged now because
  the N2 evidence already shows the shell on Mac and the gate claims it.
- Provider, cloud, pronunciation and music work: roadmap items 7–9. Cloudflare ingress
  403 remains a provider milestone issue.

## Summary table

| ID | Severity | Area | One line |
|---|---|---|---|
| B1 | blocker | tests | iPhone main suite 22/23 on record; keyboard occludes root transport; test fix in progress |
| B2 | blocker | tests | Cold-link `--url` check not rerun on N2 sources |
| B3 | blocker | audio | Takes/Review preview plays over the live episode after N2 removed the pauses |
| B4 | blocker (verify) | Mac shell | Capture shows episode in a 320-pt pane and transport only under the Shows list |
| D1 | medium | transport | Height measured per viewport only; content changes grow the bar over routes |
| D2 | medium | transport | Undo/Redo/Fix/Praise act on an unseen document from Shows/drafts/Connection |
| D3 | medium-low | transport | Pause and ±5 s clear the review range |
| D4 | low | transport | Locate in Arrange does not reveal the passage |
| D5 | low-medium | native | Engine-global normalization lock stalls live commands behind exports |
| D6 | low | contract | Unaddressed read-after-assign and symbol warnings |
| D7 | low | contract | Cloud episode open pauses before success |
