# N4 native audition owner — cumulative review (Opus)

Scope: the whole project plus all cumulative changes. N3 is staged; `git diff` and the new
`studio/audition.ts`, `studio/audition.test.contract` and `service/audition*.test.ts` are N4.
I did not read the other N4 reports. I altered no app, service, test or SDK file, built no
app, drove no UI, contacted no provider or deployment, accessed no secret and sent no SDK
feedback.

## Checks I ran (read-only)

- `bun test service`: **74 pass, 0 fail, 474 assertions** (`/tmp/opus-n4-unit.log`).
- `bun run typecheck`: clean (`/tmp/opus-n4-types.log`).
- I hashed `app.contract`, `app.ts`, `audition.ts`, `LiveAudio.swift` and
  `continuity.test.contract`. All match `.tools/navigation-n4-source.json`, so the logs
  below describe the frozen source.
- I read the **finished** iPhone verify (`.tools/navigation-n4-verify-ios.log`, 739 s,
  findings file `studio/.exact/verify/ios-findings.txt`) and the full Mac log
  (`.tools/navigation-n4-all-mac.log`).

## Verdict

N4 cannot close yet. The architecture is the right one: one native owner, a parked episode
frame, intent tickets, immutable-asset plan validation and a heard-mix reconstruction. Most
of that code is careful. Four things block closing:

1. **The verification record is not green on either host, and the gate under-reports it.**
2. **The same-source rebuild rewind is worse than the gate describes.** It also causes an
   audible jump while audio is playing.
3. **What the user hears can differ from what they adopt** when ripple changes during an
   in-episode audition.
4. **A/B is not usable as A/B.** The UI drops the focus region it computes. Candidate labels
   do not say which take is playing. Every switch restarts a lead-in of up to 30 seconds.

---

## Blockers

### B1. Strict verification fails on both hosts; the gate reports one stale assertion (High, evidence)

The gate (`gate.md:39-46`) says full Mac "initially found one old test asserting removed
`takePreview`/`previewFile` state". The full Mac log shows **three** failures:

```
test "local performance takes preview adopt and undo without a service": FAIL   (stale takePreview; fixed later)
test "one transport advances through passage review export takes and the library": FAIL
  line 38: play is disabled: a press does nothing
test "a muted moment is labeled and marked as silence while listening": FAIL
  line 136: workspace.markers.0.referenceAvailable is true, expected false
```

`continuity.test.contract` was last modified at 03:43:52, before the 03:50 source freeze and
before the 04:01 Mac run. Its hash matches the frozen manifest. Both continuity failures are
therefore failures of the frozen source.

The finished iPhone verify reports **`10 problems (4 failed tests, 6 findings)`**:

- the same stale `takePreview` assertion (the run started before the 04:01 test fix);
- the same continuity failures at line 38 and line 136;
- **an iPhone-only regression:** `"volume gesture makes one reversible edit and direction
  opens in Takes"`, line 427 (staged numbering), `tap "compare-takes"`: *"its middle is
  outside the viewport"*. N3's strict iPhone run passed this workflow;
- six `analyze-read-after-assign` compiler warnings. Under `--strict` these count as
  findings. One is new N4 code (`app.contract:1012`). The others come from the new
  `leavePreview()` composition inside `showPlayhead`, `playPassage`, `restoreEdit` and
  `useTake` (`:823, :948, :949, :1229, :1414`).

N3 closed on a **clean** strict iPhone report. N4 currently has no clean report on either
host.

Root causes, from reading the code:

- **continuity line 38.** After `stop` (which runs `leavePreview`: `playbackReset+1`, a new
  ticket and an owner change back to `project.src`) and `back`, the test taps Play without
  waiting for data. Play is disabled because the episode is rebuilding its graph. Either the
  test is missing a `clock data`, or Play really is unavailable for one preparation after
  every audition. The product question matters more than the test: after Return or Stop,
  Play should either work immediately or show a "Preparing…" state, never look dead. The fix
  is either to keep the episode `Mix` alive while an audition plays (see D9), or to queue a
  Play pressed during preparation and start it when `afterAudioPrepared` succeeds.
- **continuity line 136.** `workspace.ts` now sets `referenceAvailable: !!m.anchor`, so a
  silence note can be auditioned. That is a deliberate N4 change, and the test asserts the
  old rule. Update the assertion, and also check that the silence audition really plays
  the captured mutes (zero gain on Maya's clip in the plan).
- **iPhone `compare-takes` outside the viewport.** This is likely the new ListeningBar height
  (the extra full-width "Return to episode · paused" row plus moved labels) inside a
  transport capped at `max-height = viewport.height * 0.32`, or a changed reveal. It needs a
  screenshot-level investigation; I could not drive the UI.
- **read-after-assign.** Each warning is benign today: last-write-wins happens to give the
  intended values. They still fail strict verify, and they hide intent. Bind values with
  `let` before calling `leavePreview()`, or turn `leavePreview` into a pure state transition
  that each caller follows instead of re-incrementing `seekRequest`/`transportTicket`.

**Fix:** fix the continuity test or the product, update the silence assertion, fix the iPhone
viewport regression, clear the six warnings, and rerun a full strict iPhone verify plus a full
Mac run on one new frozen fingerprint. Report all failures in the gate.

### B2. Same-source rebuilds replay a stale seek, including during playback (High, audio)

The gate reproduces this paused (`navigation-n4-rebuild-probe.log`: expected
`0.37501133786848073`, actual `0.0`). The code shows a broader effect:

- `LiveAudio.swift` configure, rebuild branch: `... generation += 1; error = ""; lastSeek = -1`.
  It preserves `position`, and it preserves `resume` if the engine was playing.
- `app.contract:719-732` (`afterAudioPrepared`) **always** follows a successful prepare with
  `controlPlayback(activeSource, activePaused, activeSeek, activeSeekTarget, …)`. Because
  native `lastSeek` is now `-1`, `seek != lastSeek` is true, so `reset(activeSeekTarget)`
  runs.
- `seekTarget` is only the **last explicit seek**; polling advances `at`, not `seekTarget`.
  Only adoption refreshes it (`afterSaved`, `:1433`). `setTiming` (`:1205`), drag
  (`:1118`), `split` (`:1209`), `duplicate` (`:1213`), `remove` (`:1217`), undo, redo and
  restore do not.

**Consequence:** the user presses Play at 0:10 and listens to 1:40. They press Split at the
playhead, the most common edit there is, while audio continues. Playback **audibly jumps back
to 0:10.** A paused edit loses the parked place in the same way. This is a "where am I"
failure in the editor's core loop. It hurts every structural edit, not only an episode
duration change.

**Fix (native, the correct owner):** clear `lastSeek` only when the **source** changes. On a
same-source rebuild, keep `lastSeek` and the computed `position`:

```swift
let sameOwner = self.source == source
...
mix = prepared; ...; if !sameOwner { lastSeek = -1 }
```

The parked return still works, because the source changes from `audition:…` back to
`project.src` and `leavePreview` already increments `seekRequest`. A new explicit seek still
works because the UI increments the counter. As defence in depth, the UI can update
`seekTarget = at` together with each structural edit command, but the native fix is enough.

**Tests:** add both probes to `tools/audio-test`: (a) paused, a duration change keeps the
frame; (b) playing, a duration change keeps the frame within ±1 buffer and `playing` stays
true. Add a contract workflow: play → `clock +500 real` → `split` → `expect state at >=` the
value before the split.

### B3. In-episode audition ignores later Ripple changes, so the heard result can differ from the adopted one (Medium-High, correctness)

- `buildAudition` bakes `rippleTake` into the plan (`app.ts`, `performancePlan(..., ripple, ...)`).
- `setRipple` (`app.contract:1365`) only assigns `rippleTake`. It does not call
  `leavePreview()` or rebuild. By contrast, `setAuditionContext` does call `leavePreview()`.
- The checkbox stays visible and enabled during the audition (`:2492-2494`).

**Scenario:** the user hears candidate B in the episode with Ripple off. The take is longer,
so it is heard **overlapping** the next speaker. They tick "Move later clips with this take"
because they heard the overlap, then press "Use in this session". The audio they heard was
never the audio they committed, and nothing says so. The gate promises that "Context A/B
uses … the selected ripple policy".

**Fix:** when `auditionActive and auditionContext and previewKind in {candidate, original,
current}`, `setRipple` re-runs `beginPreview(previewKind, previewId)` and keeps the relative
position (see D2). An acceptable minimum is to call `leavePreview()` as context switching
does. Add a contract test: preview in episode → toggle ripple → `expect state auditionSpec`
shows the rippled start of the next clip, or `auditionActive == false`.

---

## Current defects in implemented N4 scope

### D1. The A/B surface does not say what is playing (Medium-High, usability)

- The candidate label is `${clip.speaker} · candidate · in episode` (`app.ts`,
  `buildAudition`). Two candidates get **identical** labels. Only the current take gets
  "recorded take".
- `previewId` is assigned five times (`:819, :981, :1034, :1335, :1397`) and **never read in
  the view.** No take card shows "Playing" or `aria-current`. "A · Current edit" and
  "Original performance" have no pressed state either.
- The evidence capture (`navigation-n4-current-mac.png`) confirms this. The transport says
  "Maya · current edit · in episode". Nothing in the take list is highlighted, and there is
  no "B" label at all: there is an "A · Current edit" button, but candidates are just
  "Preview".

**Fix:** label targets by identity: `B · take 3 · 4.9 s · [excited]`, `Original · 5.2 s`.
Drive a selected/playing state from `previewId` on every comparison control, and use one
segmented A / B / Original control instead of scattered buttons. Test: preview two different
candidates and assert two different `auditionLabel` values plus `aria-pressed` on the
playing card.

### D2. A/B switching restarts from the lead-in, which can last up to 30 s (Medium-High, audio-domain)

- `afterAuditionPlan` always sets `auditionAt = 0; auditionSeekTarget = 0` (`:1027-1030`).
- `performancePlan` lead-in is `max(0, clip.start-30, previous.start)`, so it starts at the
  previous clip, up to 30 s back. The post-roll runs to the next clip's end, up to 30 s.

The parked episode is preserved across switches, which is good. But comparison itself is
sequential: hear up to 30 s of lead-in, then the take, then switch, then hear the whole
lead-in again. Short-term memory for small differences in delivery or timbre lasts only a
few seconds. Real take comparison uses a short pre-roll (about 1–3 s) and **in-place
switching**: toggling A/B keeps the playhead at the same offset into the passage.

**Fix:**
- Default pre-roll of 2 s, or the start of the previous sentence, whichever is shorter.
  Offer a "Longer context" option that keeps today's behaviour.
- On a switch between plans with the same `windowStart`, carry `auditionAt` over, clamped
  to `[0, newDuration]`. With ripple, map positions after the focus by the duration delta.
- A single key/button "Swap A/B" that keeps playing. The parked-owner design already makes
  this cheap.
- Add a loop-the-focus option (`activeEnd = focusEnd + postroll`).

### D3. The computed focus region and episode position never reach the UI (Medium, usability)

`buildAudition` returns `windowStart`, `focusStart` and `focusEnd`, but `afterAuditionPlan`
never stores them. They appear nowhere else in `app.contract` except the result type
(`:325-326`). While a context audition plays:

- the transport reads `Locate · 0:00 / 0:11`, in audition-relative time (`activeAt`),
  instead of episode time;
- no waveform shows where the swapped take begins inside the lead-in;
- Locate (`showPlayhead`) **ends** the audition (`leavePreview()` at `:816`) instead of
  locating it.

**Fix:** store the three values. Show episode time as `windowStart + auditionAt`. Draw the
focus band and the audition playhead on the passage's local plot; this is the most
important missing visual for "actual contextual A/B". During the lead-in, show "Take in
3.2 s".

### D4. Mute during an audition commits a history edit and ends the audition (Medium)

The passage page mute row (`app.contract:1768-1771`) is not inert. `mute` → `setMuted` →
`edit(...)` commits a revision (`app.ts:338`), and `invalidateAudition` (`:1382`) then
leaves the preview. A natural move during comparison ("hear it without Eli") therefore ends
the A/B and adds "Mute Eli" to undo history. Solo lives in the inert timeline, so the two
controls behave inconsistently.

**Fix:** make the row inert during an audition, as the timeline is. The better long-term
design is to separate **monitoring** (non-destructive, out of history, applied to auditions)
from **mix decisions** (exported, in history). Most audio tools draw this line.

### D5. "Exact parked sample" is the consumed frame, not the heard one (Medium, audio-domain)

`frame = base + ring.read`. That is the sample the render callback consumed, which runs
ahead of the speaker by the output latency. That latency is about 10–20 ms on built-in
output, and **150–250 ms on AirPods/Bluetooth**. Two effects follow:

- After Return, the first ~latency of audio the user never heard is skipped. With
  Bluetooth, that can cut off a syllable.
- Fix/Praise captured during playback (`capture(..., at, ...)`) land later than the heard
  moment by the latency plus reaction time. For short words, the captured `sourceStart`
  can miss the word.

**Fix:** subtract presentation latency in `snapshot`:
`output.outputNode.presentationLatency`, plus `AVAudioSession.outputLatency +
ioBufferDuration` on iOS, converted to frames and clamped at `base`. Expose `latency` in
`LiveState` for diagnostics. A small default pre-roll on notes (already partly done with
`-0.75` in `referencePlan`) does not compensate for the parked return. Test this as a
native unit with a stubbed latency.

### D6. History audition plays the whole episode from 0:00 (Medium, usability)

`kind === 'history'`: `windowPlan(snapshot.project, 0, duration)`, start 0. To hear "what
revision 7 changed", the user has to scrub a possibly hour-long episode blind.

**Fix:** diff the snapshot against its predecessor, or against current, by clip id/timing/
asset/gain. Start at the first changed clip minus pre-roll. Offer A/B of "this revision ↔
current" at the same timeline position, which is cheap here because both are episode-time
plans.

### D7. Split passages refuse in-episode comparison with an adoption error (Low-Medium)

`performancePlan` calls `replaceTake`. For split pieces, that throws *"Undo the split or
remove its other pieces before replacing the full performance."* The user only asked to
**listen**. "Original performance" in isolated mode for a split piece plays the full unsplit
source, while "current" plays the piece; that is defensible, but unlabelled.

**Fix:** for an audition, show a listen-specific message ("This passage is split; compare
isolated, or undo the split to hear a take in place"), or disable "In episode" for split
pieces with that explanation. Label isolated originals that cover more than the current
piece.

### D8. Context switching aborts playback (Low)

`setAuditionContext` calls `leavePreview()`. Switching "In episode ↔ Isolated voice" while
listening returns to the parked episode instead of re-auditioning the same target in the new
context. Rebuild the same `previewKind`/`previewIntent` at the mapped offset instead.

### D9. Each audition destroys and rebuilds the episode `Mix` (Low-Medium, performance and B1)

The single `mix` slot means Return always reconstructs the episode graph. Each configure
rebuilds a `Mix` of up to 2,000 clips. That is the likely cause of the "Play is disabled"
window in B1, and on a long episode it makes Return noticeably slow. A two-slot owner would
fix it: one engine and one output, a parked episode `Mix` retained alongside the audition
`Mix`, and Return swaps back without a rebuild. This is still a single native owner.

### D10. Native tickets have no session epoch (Low, hardening)

`latestTicket` only grows, and it lives with the native module, while `transportTicket`
starts at 0 with UI state. The Exact docs say the Mac session and module survive a window
close (`vendor/exact/docs/reference.md:460-470`), so this is not reachable in the paths I
found. Any future runtime reload that kept the module would still make every command
"superseded" and permanently disable Play. Send a per-session nonce, and reset
`latestTicket` when the nonce changes.

### D11. Smaller issues

- `auditionAssets` special-cases the bundled demo (`project.src==='assets/trial.wav' &&
  clip '1'`) inside the production path. Move the fixture registration into the take cache
  seeding instead.
- `validatePlan` does not check `typeof c.src === 'string'`, and it accepts `JSON.parse`
  `null` by throwing a `TypeError`. Return the friendly error in both cases.
- Isolated A/B plays both sides at gain 1 with no loudness matching. The louder take wins
  blind comparisons. At minimum, show the RMS/LUFS difference; better, offer an optional
  "Match loudness" switch for comparison.
- README is stale for N4. Line 7 still says "original-source audition", and lines 213-214
  say "Preview plays the full performance before local clip gain and trim". In-episode
  audition now applies clip gain and the user's mix.
- Mac capture: the page header "Maya · 0:00" sits flush at x=0 with no inset, and the
  comparison is a 600-pt centred stack inside a 1440-pt window, with no waveform beside
  it. The wide composition is N6 scope. The missing inset is a current defect.

---

## Test objections

1. **The "exact" parked return is not asserted exactly.** `audition.test.contract` test 1
   checks `at >= 5 and at <= 7`, a two-second tolerance. Assert `at == parkedAt`, and
   assert that `parkedAt` equals the pause reply's `at`.
2. **The native exact-return checks are partly tautological.** `tools/audio-test` sends
   `"at": parked["at"]` and then compares the result with `parked["at"]`. That proves the
   rounding in `reset()`, not the UI round trip. The B2 probe shows the real risk lives in
   the seek-identity path that no check covered.
3. **No UI test switches candidate to candidate during an audition** and confirms that
   `parkedAt` is unchanged and that the label/`previewId` change (D1).
4. **No test for heard = adopted** (B3), mute during an audition (D4), a structural edit
   while playing (B2), or a split-passage comparison (D7).
5. **The history test** does not assert that the audition plays the snapshot. Assert
   `auditionLabel == "Revision 0 · …"`, and that the plan's gain differs from current.
6. **The overlap test** proves the label and revision only. The plan's two-clip/gain shape
   is covered by the service test, which is acceptable, but say so in the gate.
7. **Verification hygiene:** a full-host run counts only if it ran against the frozen
   fingerprint and its failures are listed. B1 happened because a partial rerun stood in
   for the full gate.

---

## Audio-workflow and design feedback (not defects)

- The comparison screen is still a vertical form: tabs, a checkbox, three explanatory
  sentences, cards, then "Preview" / "Use in this session". A distinctive version would be a
  **take lane**: candidate waveforms stacked under the passage, sharing its time axis, with
  the focus band shaded and the lead-in visible. Tap a lane to switch at the same playhead;
  long-press or swipe to adopt. The same component works on iPhone (vertical lanes) and on
  Mac (lanes beside the score).
- During an audition, Fix/Praise are disabled (`reviewReady … not auditionActive`). Notes on
  a **candidate** ("B mispronounces 'Signal'") are among the most useful review actions.
  Capturing them against the candidate asset is an N5 natural fit, and the anchor model
  already supports `src`/`sourceStart`.
- The vocabulary is inconsistent: Preview, Audition, Hear, Stop preview, "Preparing
  preview…", and Return to episode. Pick one verb ("Listen") and one noun ("Return").
- Stop during an audition means Return, while Stop on the episode means rewind to 0. Make
  this asymmetry explicit, or make Stop on the episode stay where it is (the Pause+Return
  convention) to avoid surprise.

## Future scope (not counted against N4)

N5 owns addressed review/receipt/history traversal, exact Send preflight, precision/
import/export/outline sheets and time-machine branches. N6 owns wide Mac composition,
menus, keyboard (Space for play, a key for A/B swap) and accessibility. Later milestones:
provider adapters (Fish/OpenAI/Grok) and agents/MCP, cloud sync and conflict audition,
pronunciation and music, 30–60-minute multi-speaker workflows, and release packaging.
The gate's fresh-workspace Rust bake failure (`atomic_try_update` in `exact-motion`,
Rust 1.97) must be resolved or pinned (toolchain pin or vendored lockfile) before any
release build from a clean machine. Current workspace builds do not prove clean builds.
Pre-GA, I did not treat missing migrations or backward compatibility as defects.

## Required to close N4

1. B2 native fix plus the playing and paused probes in `tools/audio-test`.
2. B3: ripple rebuilds or ends the audition.
3. D1 and D3: identified labels, a playing state, and focus/episode time in the UI. Doing D2
   now is recommended, because "actual contextual A/B" is the N4 promise.
4. D4: mute inert during an audition.
5. B1: fix both continuity failures, the iPhone `compare-takes` viewport regression and the
   six strict warnings. Then run a full strict iPhone verify and a full Mac run on one new
   frozen fingerprint, and report every failure and skip.
