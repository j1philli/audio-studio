# N6 reviewed candidate — gate remains open

First-party source is frozen in `.tools/n6-reviewed-source.json` (104 files).
SHA-256 of that manifest's exact bytes:
`8cb052d45a12c8221000e871e07c686bfc183dc834cfd6b8c1289be31cbde673`.
Verify each file against its recorded hash. N5 remains staged; unstaged/new source is N6.
This supersedes the original v3 candidate in gate.md, which failed its initial reviews.

## Corrections since the initial three reviews

- Version 4 separates immutable clip content from timeline timing, interns layouts,
  encodes grouped timing shifts and changes, and inserts checkpoints after at most
  49 delta links. All states, parents, branches, undo/redo and referenced assets are
  retained. No silent history pruning. Tests include 500 mixed ripple/move/gain/import
  edits (650 clips, 501 states, 2,217,298 bytes), not only gain alternation.
- Single-flight exact-text cache, write-through after atomic save, guarded failure/
  stale completion handling. Actual file text is still reread, detecting same-size
  external rewrites. Cache class race tests pass; no assertion of a native hit rate.
- **Additional real native failure found and fixed:** eagerly expanding all 501
  mixed-edit layouts exceeded the host's 64 MiB JavaScript heap. Decoded projects now
  lazily materialize segment layouts and retain four expanded layouts. Packing releases
  parent entry arrays after their final child. Cooperative validation/packing bounds
  turns. On-demand layout caches retain all persisted history, not only four revisions.
- Union-timeline history windows align Before/After, preserving distant deleted audio
  and explicit silence on the shorter side. Pure planning and actual app-answer tests.
- Playback preparation no longer waits for envelopes. A separate source computes them;
  cache keys include the exact snapshot/plan. Numeric source points are cached, clipped
  with binary searches and built cooperatively. Missing waveform data is labelled.
- Focus/cursor and peaks now share an SVG paint order. A/B actions precede the strip,
  are pressed buttons, and visible lanes are capped (8 wide/4 phone) with Show all.
- Wide neighbor/local selection preserves the episode root; Edit/Takes update its
  detail. Listen/Arrange/More remain available on wide note/review/history routes.
  Sidebar padding and explicit readable plain-button colors; distinct bordered cards.
  More is dismissed at the end of the menu test rather than scanning its intentionally
  covered background. Dead legacy routes removed. Long transport speaker lists summarize.
- History metadata only requested by history/revision routes; linear child indexing;
  semantic no-op edits do not add misleading whole-episode history entries. Hidden
  global Arrange is gated; unused embedded timeline paths removed from its payload.
- Bounded streamed provider downloads, ffprobe preflight, killable bounded-output
  media subprocess deadlines and chunked PCM peak extraction. Recoverable paid output
  remains retained rather than being resubmitted. Browser cookies use expiring random
  server sessions instead of the pairing credential.
- HTTP take limits were already validated in service/takes.ts before these reviews;
  Number conversion in the HTTP route is followed by shared business validation.

## Completed evidence and honest limits

- Latest complete data run before the additional app-answer regression: 107 tests,
  1,213 assertions, zero failures; types clean. `.tools/n6-release-{data,types}.log`.
  Additional actual app-answer union-window regression passes in
  `.tools/n6-a2-answer.log` (3 history tests / 24 assertions).
- Prior reviewed native passage and audition suites: 15 workflows on EACH host.
  `.tools/n6-reviewed-{passages,audition}-{mac,ios}.log`. These precede lazy layout
  materialization and the final toolbar/test polish; full reruns are required below.
- Current wide toolbar/actions: 3 pass Mac, `.tools/n6-final-actions-mac.log`.
  A newly added native path.length assertion was invalid authored-test grammar, removed;
  the array-presence assertion remains. Do not count its failed intermediate run green.
- Mixed 650-clip/501-state cold open succeeds on BOTH hosts without Overrun/retry/OOM:
  `.tools/n6-lazy-scale-{mac,ios}.log`. Mac 60% -> 75% volume commit creates revision
  501 (502 retained states), Undo restores 60% with 502 states retained:
  `.tools/n6-lazy-edit-mac.log` (ends on an incorrect manual target name),
  `.tools/n6-lazy-history-mac.log` (successful continuation), and
  `.tools/n6-lazy-real-edit-ios.log` (complete iPhone edit/undo).
  These are synthetic repeated bundled audio, NOT hundreds of independent recordings.
- Mac whole-revision audition is 3,605.920 seconds, 58 recording lanes in this worst-case
  import-overlap fixture. Only 8 visible initially; actual path data and settled capture
  in `navigation-n6-reviewed-history-mac.png` show strokes rather than covered blocks.
  Some displayed import lanes only have audio at the episode's edge. This is a source
  peak envelope, not a mixed PCM/RMS or acoustic-latency measurement.
- Phone software keyboard really visible for comments: viewport keyboardHeight 328,
  editable comment and Play/Done above it; Done returns visible=false.
  `.tools/n6-keyboard-fresh-ios.log`, `navigation-n6-keyboard-iphone.png`.
  Numeric and retake follow-up coverage is being collected separately. A minimized
  keyboard accessory is not full software-keyboard evidence.
- Large score/arrangement answers can exceed the host's 256 KiB kept-answer limit.
  They rebuild from local storage after cold launch; do not claim kept warm paint or
  unbounded project/history capacity. 2,000-clip tests are Bun structure checks only.
- `audioControl`'s old 2.3s cold wall-time sample is not an acoustic latency benchmark.
  This candidate's cold/edit logs show successful operations without host CPU retry;
  no quantified startup or acoustic response SLA is claimed.

## Checks still running / required before closure

- Full current-source Mac: `.tools/n6-release-all-mac.log`.
- Strict iPhone full workflows, largest text, layout and relaunch:
  `.tools/n6-release-verify-ios.log` (launch after the manual keyboard checks).
- Native Send/lost-reply fixture, fresh own-source build, final captures, reviewed
  service deployment/smoke and AppDrop publication remain to be completed.
- All three cumulative rechecks write separate `*-recheck.md` reports. Do not assume
  unfinished logs are green. A finding requiring code changes needs a new freeze and
  relevant reruns; closure requires reading the final native reports in full.

## Scope and review rules

Review the ENTIRE cumulative app, native audio, UI/workflow/design, controller, service,
MCP, storage, security/deployment boundaries, tests and evidence. Read initial N6 reports
if helpful to recheck fixes, but do not read another reviewer's recheck. Pre-GA; no old
scratch-format migration gate. N7 providers/assistant/proposals, N8 cloud/offline sync
and N9 research/music/quality remain authorized future milestones, not claimed complete.
Native PCM code is unchanged; consumed-frame return is not measured acoustic output.
No real provider calls or spending. Fish unconnected, cap 10,000 credits, zero spent.

Run read-only unit/type checks with pinned `.tools/bun/bun-darwin-aarch64/bun` if useful.
Do not build/drive native UI, deploy, publish, contact providers, read secrets, change
source/tests/SDK, or send SDK feedback. Write only your assigned recheck report.

Subsequent completed checks: `.tools/n6-reviewed-final-data.log` is **108 pass,
1,221 assertions, zero failures**. All 104 frozen hashes revalidated. Direction
editing with a full 328pt software keyboard and working Play/Done is captured in
`navigation-n6-keyboard-direction-iphone.png` and `.tools/n6-keyboard-direction-ios.log`.
The demo deliberately omits the paid retake request form; its failed manual lookup
of retake-direction is not a generation-field regression. Numeric evidence so far
shows the 48pt minimized accessory, so a fresh numeric keyboard check follows.

D5 clarification: repeated ids on an undo/redo traversal are not intrinsically
corrupt: Restore can revisit a retained state repeatedly. Decoder checks every
referenced id exists. No duplicate-id rejection was added to destroy valid history.
Take envelope memoization with many provider candidates remains an N7 optimization;
today the normal take list defaults to three generations. Cache absence for legacy
ownerless records is not a backward-compatibility gate.

At 13:35 local: the fresh numeric check completes with the full 350pt software
keyboard visible, working Done, and range 1.25–2.5 applied. See
`.tools/n6-numeric-full-keyboard-ios.log` and
`navigation-n6-keyboard-numeric-full-iphone.png`; this supersedes the minimized
numeric accessory capture. Strict iPhone has now started. Full Mac has completed
main editor (23), actions (3), audition (6), continuity (4 + one iPhone-only skip),
and passages (9), all green; reviewflow is still pending, so no full-pass claim yet.

The own-source build in the separate `/private/tmp/audio-studio-n6-repro/studio`
workspace succeeds (`.tools/n6-reviewed-repro-mac.log`), using the cached pinned SDK
and rustup-first launcher. This verifies current app sources in another workspace;
the earlier N6 fresh SDK compile remains separate evidence. All 104 source hashes
still match. No SDK modifications/feedback/provider calls.

Full current Mac regression is COMPLETE: all six files read in full, **51 pass,
zero failures, one iPhone-only skip**. `.tools/n6-release-all-mac.log`. Current native
Send delivery fixture is now being rerun on Mac while strict iPhone owns that device.

Current Mac native delivery fixture passes BOTH normal Send and simulated lost reply
followed by Check delivery reconciliation: `.tools/n6-native-{send,recovery}-mac.log`.
Both retain the frozen first critique in the receipt and the later critique unsent,
audition that delivered reference, return paused, prepare another package and discard
it without losing its note. Mock local server stopped/cleaned after both tests; iPhone
variants remain pending until the strict verifier releases that platform.

Final frozen iPhone report read in full: **51 passing workflows, one failed workflow**
(show-owned drafts switch back incorrectly), **one contrast finding** (take-limit
native Last 3 label 2.8:1). Largest text: 54 screens, nothing spills. Relaunch passes.
`.tools/n6-release-verify-ios.log`, exit 1. This is not a closable candidate. All three
rechecks have completed and are read. Source freeze is released for the next corrections;
this manifest remains the historical record and must not be overwritten.
