# Astra — independent cumulative N2 review

Reviewed 2026-11-17. **Do not close N2 unchanged:** continuous episode browsing introduces a simultaneous-preview regression, and global controls lack global error feedback. The root transport is a useful improvement, but its displayed speaker is not reliably the audible speaker.

I independently reviewed the cumulative project, including the staged N1 baseline and working-tree N2 changes, rather than dividing scope with another reviewer. Scope included the contract/controller, document/history and review models, navigation/listening/draft/take persistence, native mixer/playback/import/export, service/worker/provider adapter/MCP, tests, deployment configuration and scripts, and product usability. I read `docs/EXECUTION-ROADMAP.md`, `docs/implementation-reviews/n1/resolution.md`, and `docs/implementation-reviews/n2/gate.md`. I did not read the other N2 review reports.

No UI driving, native builds, deployment, provider contact, paid calls, secret access or SDK feedback. Only this report was intentionally written. No historical migration or legacy API requirement is imposed.

## Confirmed N2 blockers

### 1. P1 — Preview now plays over the continuously playing episode

**Evidence:** `studio/app.contract:801–805` and `1146–1150` remove the pause on entry to Takes. `previewCandidate` at `1166–1172` sets `previewPlaying = true` without pausing the live episode or incrementing its transport ticket. The separate audio element at `1222–1223` then plays the candidate, while the native transport remains running. The global bar at `1777–1778` still reflects only episode playback. Its Stop action (`745–751`) does not stop the preview.

**Reproduction from the controller:** Play the episode → open Takes → Preview the bundled alternate. Both playback owners remain enabled. This is a deterministic controller path; I did not perform a new device reproduction. It differs from the N1 path, where entering Takes paused the episode.

**Practical effect:** comparison audio is contaminated by the episode; pressing the newly prominent global Stop can leave audible preview audio playing. The bar cannot accurately describe everything currently sounding.

**Specific fix:** retain continuous browsing into Takes, but pause and acknowledge the episode transport before starting an explicit preview. Serialize that handoff so asynchronous pause delivery cannot overlap preview startup. Until N4, identify the bar explicitly as the episode transport and make the separate preview state/stop unmistakable. This does **not** require shipping N4's full single-owner architecture, contextual A/B, or exact parked return now; it prevents a regression caused by N2's removal of the old pause boundary.

**Test:** start with a genuinely advancing episode, enter Takes without interruption, then preview. Assert the episode is held before preview starts, and verify the advertised Stop behavior. Existing take coverage (`studio/app.test.contract:294–335`) starts paused; continuity coverage never enters Takes or starts a preview.

### 2. P2 — Global playback and editing actions can fail without visible feedback

**Evidence:** the root `ListeningBar` at `studio/app.contract:1777–1778` receives no `mediaError`, `saveError` or `noteNotice`. Playback failures update `mediaError` at `595`, `609`, and `624`, but its only rendered locations are in the episode home content (`1344–1345`, `1464–1465`). Save errors/notices are also route-local; Shows, show lists, draft preparation and Connection do not render the results of the bar's Fix/Praise/Undo/Redo actions. `StudioLiveAudio` explicitly produces route-change/interruption errors (`studio/modules/apple/LiveAudio.swift`, `graph()`), so this is an existing failure path, not a hypothetical future provider failure.

**Practical effect:** while browsing Shows or editing a draft, playback can stop after an interruption with no explanation. A rejected global note/edit operation has no visible failure. A successful Fix/Praise during continuous browsing provides no saved confirmation either, encouraging repeated taps and duplicate notes.

**Specific fix:** put episode-qualified playback status and the results of global note/history actions beside the root transport, with accessible announcements. Keep the previous episode identity visible through recovery. Include readiness checks for annotation controls where appropriate, but do not hide failures behind a disabled Play icon.

**Test:** exercise playback failure/interruption and a rejected note mutation while Shows and a draft are foreground. Verify the error is visible there, then verify success feedback without navigation or interrupted playback.

## Other confirmed current defects

### 3. P2 — Speaker identification and “audio heard” references ignore the effective mix

**Evidence:** `studio/app.contract:550–551` selects playing passages/speakers solely by timeline overlap. It does not consider `workspace.muted`, clip gain, or `soloForProject`. In contrast, `studio/model.ts:renderSpec` correctly zeroes excluded clips. `studio/review.ts:8–15` similarly captures every overlapping clip without checking mute/gain; the capture API does not receive solo state. The UI then claims “Fix saved on the audio heard” (`studio/app.contract:1197`).

**Independent executable check:** with the bundled project, mute Maya and inspect time 1 second. `renderSpec` returns effective gain `0`; the transport expression returns `Maya`; `capture(..., playing=true, ...)` returns a Maya reference. No audio/provider calls were used.

**Practical effect:** a user listening to silence, or to only one soloed lane in an overlap, sees excluded speakers named and can attach a supposedly audible note to excluded performances. This undermines precise review context even though source identity itself is stable.

**Specific fix:** derive audible context from the effective playback mix, including solo/mute/zero gain. Preserve timeline-location context separately if useful. For notes captured during playback, record the effective listening context under the existing source/revision guard; distinguish silence/timeline notes from audible source references. Explicit paused range annotations can retain their own documented semantics. This is a current behavior defect, not a request for N4 candidate ownership.

**Test:** muted-only moment, zero-gain passage, and overlapping speakers with one soloed. Assert both bar labeling and captured references; preserve a test for deliberately annotating a paused timeline range.

### 4. P2 — Ordinary transport controls erase the independent review range

**Evidence:** `studio/app.contract:734–744` clears `reviewRange`, `rangeStart`, and `rangeEnd` on both Play and Pause. `752–758` clears them on every seek and explicitly persists zero bounds. The global five-second buttons use that seek action (`2100`, `2106`).

**Practical effect:** set a precise range, play or skip to inspect surrounding context, and the range is gone—including its saved state after seek. Locate itself now preserves representation/focus/range correctly at the action level, but the broader N2 aim of separate focus, playhead and range is still incomplete.

**Specific fix:** retain range selection through ordinary Play/Pause/seek. Clear only the range-limited playback mode when switching to unrestricted playback; use the existing explicit Clear range action to discard the selected bounds. Keep the existing rule that a live Fix/Praise uses the audible moment rather than an old selected range.

**Test:** set a range, move playhead, play/pause, browse away, Locate, and reopen. Assert the bounds remain while the audible-note anchor still follows the current playback moment. This predates the transport relocation; it is not evidence that Locate's new action is wrong.

## Design and test assessment

- **Root layout:** the supplied iPhone capture shows a legible, compact episode bar, but the timestamp/speaker button has no visible Locate label; its accessibility name is “Show current passage.” An explicit Locate affordance would improve discovery while browsing another show or draft. Adding the show name would distinguish equal episode titles across shows. These are usability improvements, not additional confirmed blockers.
- **Height reservation needs stronger evidence:** `sizeTransport` (`studio/app.contract:450–456`) runs only for viewport dimensions/accessibility mode, not changing title/speaker content, and does not retry a provisional measurement. Long episode names or overlapping speaker labels can change wrapping without that key changing. Add a narrow-screen long-title/content-change check or use layout-based reservation. I did not drive the UI to confirm actual occlusion, so this is a risk rather than a confirmed visual defect.
- **Continuity assertions are too weak alone:** `studio/continuity.test.contract:1–29` checks the controller's `paused` flag and existence of a transport. It does not assert time advances across each navigation, one-and-only-one bar, source/generation stability, or native playback state. It omits Takes, Export, drafts, Connection, switching to a different cached episode, unavailable-source recovery, and Locate in both representations. The parent's settled UIKit completed/cancelled Back evidence is valuable and appropriately does not claim animation-frame or physical-device proof.
- **Restoration deserves a direct check:** reading-anchor restoration and playhead reveal both schedule scroll operations around home entry. Test paused, manually scrolled Listen return versus explicit Locate, asserting visible passage/offset as well as state. Arrange needs its own vertical-offset and zoom/window assertions.
- **Normalization fix is well targeted:** `AudioEngine.swift:66–72` serializes cache lookup, conversion and publication on the engine shared by live and export. The 12-way first-use check exercises the former race and checks final source length. Its per-constructor `mix.frames == 44100` is derived from the requested duration, not a PCM-read proof; strengthen it by reading/filling each resulting Mix and comparing signal samples. The final file-length assertion remains useful. No additional normalization blocker found for this shared-engine architecture.
- **Cumulative integrity:** source guards, immutable job identity on reopening, project/import serialization, revision-qualified adoption, frozen delivery packages, optimistic cloud adoption, retained uncertain paid work, and budget reservation have meaningful unit coverage. I found no additional confirmed N2-blocking service/MCP/deployment defect in this review. This is not a claim of live provider or deployed-ingress verification.

## Validation and scope limits

Independently ran `bun test service`: **62 passed, 0 failed, 395 assertions**. Independently ran `bun run typecheck`: **passed**. Local shell Bun reported 1.3.7; native tooling pins a separate Bun, so these results do not substitute for that native harness. The mute/capture probe above also reproduced the mismatch.

Read the supplied native evidence/logs and inspected the existing iPhone capture. The available main-suite logs show Mac 23/23 and the described iPhone 22/23 keyboard obstruction; the gate documents its Done/Return fix and pending rerun. The separate cold-link invocation issue is documented, and moving that test out of default discovery is reasonable. Do not treat the earlier logs as proof that the final keyboard change passed. I did not rebuild or rerun native targets, or independently reproduce the parent's playback/Back checks.

N3 passage consolidation, N4 unified audition ownership and exact parked return, N5 addressed review/history/receipts and Send preflight, N6 final desktop/accessibility/large-project gates, and provider/cloud/music/pronunciation work remain explicitly planned. They are not blanket N2 blockers. In particular, finding 1 requests a minimal safe preview handoff for a newly reachable overlapping-playback path, not early completion of N4. Historical compatibility work is outside this review's acceptance requirements.
