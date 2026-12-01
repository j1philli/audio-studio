# Current: Claude UI and architecture pass (2026-11-19)

Current validation for the interface and the service is kept with their records:
- [UI resolution: Validation](docs/ui-audit/claude-2026-11-18/resolution.md#validation)
  gives the final native Mac and iOS suites on the merged tree and points to each
  package's evidence directory.
- [Architecture resolution: Verification](docs/architecture-review/claude-2026-11-18/resolution.md#verification)
  gives the service checks.

All providers were mocked, and no paid provider calls were made. The sections below are
historical and are kept at their original dates. The overhaul section that follows
describes the interface before this pass.

---

# Previous development UI: navigation overhaul (2026-11-18)

The [UI and navigation overhaul](docs/ui-audit/overhaul-2026-11-18/resolution.md)
is verified on frozen source `7eb3b32f…584ff9e`: 357 data/service tests and
7,220 assertions; TypeScript and Contract compile; 75 native journeys passed on
each platform; strict iPhone verification has no app findings and no spills
across 77 largest-text screen states. Twenty-six service-backed workflow runs
and all four final Send/recovery variants pass. All providers were mocked.

The current iPhone 16 Pro development build is installed and launched over Wi-Fi.
The [Mac development archive](.tools/releases/Audio-Studio-UI-overhaul-macOS.zip)
passes signature verification after extraction. Actual portrait, landscape,
keyboard, mini-player and native Back checks are recorded with the overhaul.
At the 1,950-clip stress size, full edit settlement remains about three seconds;
the constant navigation depth and correct history do not remove that limit.
No paid provider calls were made. The published build 12 below predates this UI.

# Previous published release: N9 / build 12

All planned implementation milestones are delivered in the [current trial](https://appdrop.app/d/hc4mgcde3d).
See [N9 release evidence](docs/implementation-reviews/n9/release-gate.md) and the
[machine-readable acceptance record](docs/implementation-reviews/n9/acceptance.json).
337 data tests / 6,988 assertions, full native suites, strict iPhone checks, four
Send/recovery variants, separate-workspace build and hosted-service smoke pass.
Live providers, physical iPhone/Bluetooth and real billing remain unverified; no paid
credits were spent. The historical checkpoints below are retained at their original dates.

---

# Milestone 1 verification

This report distinguishes implemented behavior from live checks. Milestone 1 remains in progress until the pending checks pass.

| Check | Result |
|---|---|
| Exact Contract + TypeScript seam compile | Passed |
| Service tests | 7 passed, 38 assertions, including a real MCP client and FFmpeg conversion with simulated Fish responses |
| Native macOS build | Built and launched |
| Native macOS playback | Position advanced from 0:00 through 0:22 in the running app |
| Native macOS passage selection | Selecting speaker 2 sought to 0:05 and selected its waveform range |
| Native macOS local edit/reopen | Volume 50% and revision 1 remained after quit/relaunch |
| iPhone Simulator build | Built and launched; playback visibly advanced; final verification clean |
| Cross-platform Contract tests | 2 passed on macOS and 2 passed on iOS |
| Coolify service deployment | Healthy; persistent storage, LAN health, and authenticated external MCP access verified |
| Trusted public HTTPS | https://audio.j1philli.gg: authoritative/public DNS, verified TLS health, MCP initialize/list/call, and browser-origin checks pass |
| Fish account consent | Pending |
| Live Fish generation while native apps are closed | Pending |
| Download/reopen a live Fish take on both devices | Pending |

The bundled fixture is local system speech, not Fish output. No Fish credits have been spent yet.

The first iOS accessibility check found 12 waveform tap areas below 44 pt. They were enlarged in a horizontally scrollable waveform. Final verification is clean: 2 tests passed, no light/dark layout findings, no overflow at the largest accessibility text size, and persisted edits verified on relaunch.

A physical-iPhone build was compiled and uploaded: https://appdrop.app/d/hc4mgcde3d (revision 1). Real-device playback still needs a hands-on check; the automated native checks used an iPhone 18 Pro simulator on iOS 27.2.

## Permanent hostname migration

The user selected a subdomain of `j1philli.gg`. A dedicated named Cloudflare tunnel
now routes `audio.j1philli.gg` to the generation service on Coolify. Public and
authoritative DNS return the new record, and TLS health passed through Cloudflare.
The home router still caches the initial NXDOMAIN response (approximately 25 minutes
remaining when checked). Tests used the public DNS answer with TLS hostname
verification intact. The old temporary ingress has been stopped.

Fish OAuth registration is scoped to its callback origin. A regression test
verifies that an old hostname's registration and tokens are not reused after a
hostname change. Successful callbacks establish a secure, HttpOnly console session;
rejected callbacks cannot establish one.

Live Fish generation, completion while the native apps are closed, and native
download/reopen of the real Fish result remain pending account consent.

The service's PUBLIC_ORIGIN and Coolify domain now use `https://audio.j1philli.gg`.
A fresh Fish authorization request was generated and its redirect URI verified as
`https://audio.j1philli.gg/oauth/callback`. Browser opening was deferred while the
home router retains the negative DNS cache. Run `tools/open_fish_signin.py` after
resolution refreshes to start a new consent session. No Fish credits were spent.

## Editing workspace milestone

The native interface now uses an audio-workstation layout: session/cast sidebar,
color-coded timed waveform clips, a ruler and playback cursor, zoom, synchronized
transcript selection, and a performance inspector. iPhone uses a horizontal timeline
and tabbed Script/Performance/Notes panels. Native playback applies gain, mute, and
solo settings. Delivery presets save direction drafts; timestamped review notes and
praise save locally with their source recording.

The initial macOS interaction run passed three tests. The initial iPhone pass
identified contrast, large-text clip labels, and an unprojected navigation control.
Those findings were corrected. The final layout pass has no normal-size or largest-text overflow/contrast findings. Four interaction tests pass on each native platform before release packaging. A source
isolation test verifies that loading another recording does not reuse its notes,
directions, or mute state. The existing waveform test checks that clip timing and
measured peaks come from the source project.

The Mac application now embeds its plan (`deploy.store.macos=0`) so it launches
standalone without an update origin. Shipping targets are macOS and iPhone.

Workspace native validation covered gain edits, direction presets and drafts,
source-specific mutes, review-note persistence, and solo/mute playback gain.
A seek-rounding regression was found at a passage boundary and corrected by
preparing the following passage's gain during silence. Desktop manual checks
also selected a passage, saved a critique, changed gain, auditioned the range,
and dragged a new time selection on the ruler.

One iPhone scroll-performance finding remains after the three layout-fix rounds:
a slow-drag frame reached 43.6 ms (main-thread work 9.8 ms), versus UIKit's 16.7 ms.
The report separately attributes its hitch-ratio difference to Exact itself.
The report is in `.exact/verify/ios-feel/feel.json`; no tests or acceptance rules
were relaxed. This remains a profiling item for the runtime/editor integration.

Final release preparation also scopes solo state to the current source and
removes an oversized decorative source icon from the wide desktop sidebar.
Those changes leave iPhone geometry unchanged. Release-build interaction suites
passed: 4 tests on macOS and 4 on iPhone Simulator. TypeScript and 9 service/data
tests also pass (52 assertions). AppDrop revision 2 is published at
https://appdrop.app/d/hc4mgcde3d.

## Independent clips and mixdown milestone — 2026-11-16

The local Apple audio engine now converts independent WAV/MP3/M4A recordings to
44.1 kHz stereo and streams a sample-accurate mix to disk in 4,096-frame blocks.
Overlaps sum, gaps remain silent, and timing, trims, gain, track mute, and solo
are reflected in both playback and export. Sources remain immutable. Clip edges
have three millisecond fades; pre-limit clipping is counted and shown to the user.
WAV export copies the reviewed 16-bit PCM mix exactly; a bundled lamejs encoder
produces stereo 192 kbps MP3 on a background JavaScriptCore queue without networking.

Timing/trim, split, duplicate, remove, imports, volume, and track mute are reversible.
History retains earlier branches. New clips receive IDs unique across the history
so saved direction drafts cannot attach to a different clip after a restore.
Legacy projects and their mute settings migrate; the existing revision number is
preserved. Notes remain absolute session-time annotations, saved independently of
audio history. Cloud editing/sync and word-level transcript realignment remain future work.

Validation:

- 13 service/model tests pass, 75 assertions. These include source-coordinate trims,
  split boundaries, independent asset routing, mute/solo render specifications,
  branching undo/redo, unique clip identities, and legacy migration.
- 11 native signal checks pass (`tools/test_audio.sh --long`): independent overlap
  sums, exact frame count, mute, silent gaps, clipping detection, offline MP3,
  exact WAV copy, path containment, 24 kHz mono conversion, trim source offset/gain,
  and a 60-minute render. The synthetic hour uses 162 repeated source clips and
  renders 158,760,000 frames in 7.98 seconds on this Mac. It is not a physical-iPhone
  or full-hour MP3 performance measurement.
- An independent FFmpeg decoder recognizes the MP3 as 44.1 kHz stereo and confirms
  nonzero audio (test-tone RMS 0.3141). Encoder delay/padding produces the expected
  small duration difference from PCM.
- Final macOS interaction suite: 8 passed, 0 failed.
- Final iPhone Simulator interaction suite: 8 passed, 0 failed. These cover offline
  import, trim, split, remove, overlap, history, mute/solo, notes/directions, and both exports.
- Final iOS `verify`: clean; no normal light/dark or largest-text layout findings
  across the first screen, eight test ends, and relaunch. A short split clip's visual
  timestamp had overflowed at 53 pt; it now disappears when too narrow, while its
  complete accessible speaker/time label remains available.
- Scroll physics passed. Frame timing was not judged in the final run because the
  machine was busy (load 15.3 on 11 cores). The previous run attributed its hitch
  difference to Exact, with no application fix identified. The older profiling item
  has not been declared resolved.
- Manual desktop playback advanced through the rendered mix; MP3 creation and the
  real macOS save panel completed. The saved 22.335-second file is 536,032 bytes,
  and FFprobe confirms MP3/44.1 kHz/stereo. The desktop inspector scrolls independently.

Logs are in ignored `.tools/multitrack-*`. The final iOS report is
`.exact/verify` under `studio`. Long-session iPhone latency, background export,
battery use, and physical-device playback remain unverified. Sources, snapshots,
rendered mixes, and exports currently remain on disk; storage lifecycle controls
are still to be implemented. Fish account consent and paid generation remain pending;
this milestone consumed no Fish credits.

AppDrop revision 3 is published at https://appdrop.app/d/hc4mgcde3d. The physical-iPhone
IPA compiled successfully and was uploaded; simulator checks do not substitute for
a hands-on physical-device test.

The iPhone Simulator's real share sheet also opened with the generated 536 KB MP3,
showing Copy, Save to Files, and Use as Ringtone. It was dismissed without sending
the file to another app or person.

## Script, recurring cast, and agent-started episodes — 2026-11-16

Added local show/cast and supplied-script preparation, UTF-8 `.txt`/`.md` import,
speaker discovery, per-episode cast snapshots, explicit cloud draft preparation,
credit-gated per-turn generation, a cloud episode library, and session-preserving
opening of independent line recordings. Native drafts save offline. Reopening an
episode restores its local edits rather than overwriting them with fresh downloads.
Timestamped reviews are published only by the listener's explicit action and carry
local revision and clip timing/trim/volume/mute context for an external agent.

The service now exposes show, episode, voice-search, and generation tools through
standard MCP, with structured responses and concise per-line audio metadata.
All live Fish arguments are checked before reserving any line, the total episode
reservation is atomic under the original 10,000-credit cap, and failed or ambiguous
submissions hold unsubmitted siblings for review. Episode snapshots remain fixed
when the show cast changes. Stale cloud cast updates are rejected; loading the
cloud version preserves the local cast as a separate copy.

23 service/data tests pass (137 assertions), including real MCP client interactions
and an end-to-end native data flow through generation, per-line download, review
publication, previous-session restoration, and offline reopening. These tests use
simulated Fish responses and actual local FFmpeg conversion; they spend no credits.
The macOS interaction suite passes 11 tests, including all previous editing/export
checks, offline script/cast/pause persistence, text import, new speaker discovery,
and safe failure of unpaired cloud preparation.

Coolify deployment `wjxfraagqq8pb9ydiqxkblwn` contains the updated service and pure
script rules shared with the native app. HTTPS MCP smoke checks discover all 11
tools and prepare/read an ungenerated two-turn sample draft. The hosted status
reports Fish unconnected, zero paid jobs, and zero reserved job credits. The sample
has a conservative 322-credit estimate and explicitly requires Maya/Eli voice IDs.
No live generation or voice search is claimed until Fish consent is completed.

The first iPhone pass also passed 11 interaction tests with no normal-size layout
findings. At the largest text size, the cast form could shift horizontally as its
fields grew. Its content column and fields are now explicitly bounded to the
viewport, and counts use the appropriate singular/plural forms. Final layout
verification and release packaging are recorded below when completed.

Final native checks: 11 passed on macOS and 11 passed on iPhone Simulator. The second
iOS layout pass has no normal light/dark findings and nothing spills on all 13
screens at the largest accessibility text size. Compiler pluralization warnings
were corrected; the remaining theme note refers to platform-owned control tint.

One scroll-physics finding remains: the first screen's top-edge rubber-band value
was null instead of UIKit's 0.47. No authored overscroll rule disables bounce; the
report says to attribute it to Exact when none is present. Frame timing was not
judged because this Mac was busy (load 19.1 on 11 cores). This is recorded as a
runtime/editor profiling item, not declared fixed or suppressed. Feedback is set
to never, so no diagnostic report was sent to the SDK vendor.

The Coolify deployment finished successfully, and the public HTTPS MCP check
prepared/read sample episode `24f54080-5705-43bd-b205-7aadb691a953` without generation.
Manual desktop inspection confirmed the supplied script, two-turn 322-credit
reservation, explicit missing-voice messages, and disabled generation until
connection/assignment. Live Fish voice search, generation quality, and actual
subscription-credit consumption remain unverified pending account consent.

AppDrop revision 4 is published at https://appdrop.app/d/hc4mgcde3d. Its physical-iPhone
IPA compiled and uploaded successfully; physical-device and live-Fish checks remain
separate from simulator and simulated-provider results. Manual Mac cloud refresh
correctly requests service pairing rather than treating an unpaired app as connected.

## Targeted retakes milestone — implementation checks

Adds candidate-take jobs, take listings, explicit cloud adoption with an audio
revision check, and native comparison/adoption. New candidates leave the current
recording intact. Native adoption uses the full performance, preserves position
and gain, and records a history state; ripple of later clips is optional. Cloud
publishing is separate, so cached take selection and undo work offline.

The local Maya fixture includes a second system-voice performance of the same words
at a faster pace, labeled as a local demo. No Fish output is implied. Take lists
default to the last 3 and can show all stored takes without deleting history assets.

At implementation verification, 28 service/data tests pass (183 assertions), and
13 Mac interaction tests pass. Tests cover same-key retries, differing-content
concurrency, no automatic adoption, unsupported-direction rejection, global credit
limits, completed-take validation, conflict preservation, lost native HTTP replies,
local/cloud separation, offline cached preview, ripple, undo, and reopening. Provider
responses are simulated; hosted Fish remains unconnected with zero paid jobs.

An Opus 5.5 whole-project review has been requested through the connected Claude
provider after implementing the milestone. Final review findings, dispositions,
native accessibility checks, and release details will follow below.

### Opus review and recovery fixes

Two read-only Claude Opus 5.5 passes covered the entire first-party project,
including the complete view contract and tests in the second pass. The unchanged
Swift audio modules were covered by the first pass. Reports and dispositions are
in docs/history/OPUS-REVIEW.md. Four original P2 findings were fixed and confirmed by the second
review. The second pass found queue starvation from indefinitely processing Fish
tasks; the parent fixed scheduling and added a 30-minute polling bound that retains
the task ID for free resume. This small final fix was regression-tested, not sent
for a third review. Lower-priority limitations remain explicitly recorded.

Final service/data checks pass 38 tests with 231 assertions using pinned Bun 1.4.2;
TypeScript is clean. Added checks cover transient failures, exhausted-download
recovery without a paid call, pending-task fairness/timeout, explicit authorization
for a replacement after an unknown submission, held-line release, split-continuation
protection, multi-device reviews, legacy migration, authenticated REST/MCP resume,
and reserved request-key prefix rejection. All provider results are simulated.

The final macOS interaction suite passes all 13 tests. Manual native inspection
confirmed alternate adoption updates source-out to 4.577875 seconds, keeps the clip
position and gain, and Undo restores 4.936208 seconds and the original performance.
The inspector now synchronizes timing drafts after a take changes.

Coolify deployment ffwwz5e2hrs6zjveham3ugpq finished successfully. Public HTTPS
health and authenticated MCP checks pass; all 15 tools are discoverable, including
retake listing/request/adoption and resume_episode. The reusable Maya/Eli sample
remains draft 24f54080-5705-43bd-b205-7aadb691a953. Its estimate is now 508 credits
including a conservative personality allowance; actual job reservations are zero,
Fish is unconnected, and no paid jobs exist. Live billing and provider behavior
remain unverified until consent. Native episode-recovery controls remain future
work; agents can currently recover through MCP and REST.

Final iPhone verification is clean: all 13 interaction tests pass; first screen,
13 test endings and a real-time relaunch have no light/dark layout findings.
Nothing spills across 15 screens at accessibility-extra-extra-extra-large text.
Scroll physics measured like UIKit, resolving the previous run's bounce finding
for this run. The report records 0 ms/s hitches, but correctly declines to judge
frame timing on a busy Mac (load 15.7 on 11 cores); long-session profiling remains
unverified. The final view plan ran through Exact's drive on the existing native
shell; release sharing rebuilds the embedded plan for physical iPhone installation.
Log: .tools/takes-final-ios-verify-2.log. No SDK feedback was sent.

AppDrop revision 5 was rebuilt, signed, and uploaded successfully at
https://appdrop.app/d/hc4mgcde3d (Audio Studio 0.1.0 build 5, 9.4 MB). It contains
the final embedded retake UI and bundled local alternate performance. Physical
installation/playback and live Fish remain separate unverified checks.

The final simulator bundle was rebuilt and installed after sharing. Agent-device
opened the actual embedded app (outside the test driver), and manual navigation
reached Performance takes with both local Maya performances visible. Desktop and
the simulator are left on the take comparison screen for review.

## Spoken score milestone A — implementation

Introduces a native Listen workspace with passage waveforms, a compact document
header, persistent transport/Fix/Praise, and the existing multitrack work under
Arrange. The review outbox preserves source references and a listening revision,
with explicit legacy/previous-performance labels, original-source audition, note
delete/undo, versioned delivery state and immutable package receipts. Show-owned
saved drafts replace one shared draft, and listening position/mode are source-scoped.

Data checks pass 48 tests (298 assertions), including unchanged-source projection
through ripple/split, conservative handling of replaced/trimmed sources, restoration,
stale-range praise, lost delivery replies with later edits, withdrawn notes, discarded
unsent notes, show/draft switching, and concurrent local edits/captures. Simulated
provider tests only; no Fish credits were spent. Native checks cover praise at Eli's playhead after selecting Maya, deletion/undo,
cursor restore, one history step per slider release, unified request direction,
marking while playback continues, and show-owned draft restoration. Final results
and release details follow below.

Milestones B/C remain separate: realtime gain/mute/solo, direct trim handles and
semantic long-session zoom/virtualization; in-context take audition, full proposal
activity/time-machine browsing and visual cloud conflict merging. Existing manual
editing/export remains available. Native review delivery records Sent, not Seen or
Addressed: no agent acknowledgement is fabricated.

The hosted service is deployed through Coolify (deployment
qwdwa1gr73kianpl9gg1cmet) with MCP server version 0.4.0. Authenticated HTTPS
checks discover all 15 tools and confirm get_episode exposes retained review
deliveries. The original Maya/Eli sample remains a draft, with a 508-credit
conservative estimate, zero actual reservations and zero paid jobs. Fish remains
unconnected. No provider generation or subscription-credit behavior was verified.

Early native checks found and corrected strict view-shape rejection of stored
anchor metadata, a stale listening-state cache, restored-playhead action ordering,
fixed-bar projection, cloud Save placement behind the keyboard, and narrow-Mac
speaker detection below the viewport. Saved-note feedback lives in the scrollable
document so it can grow at accessibility sizes without expanding the transport.
These were app fixes; tests and SDK diagnostics were not suppressed.

Final checks: 48 service/data tests pass (298 assertions), TypeScript is clean,
and all 18 native interactions pass on each of macOS and iPhone. Final iPhone
verification (round 3, .tools/listen-ios-verify-3.log) reports clean in 309 seconds:
first screen, 18 test endings and relaunch have no normal-size layout findings;
20 screens at accessibility-extra-extra-extra-large have no overflow. One SDK
platform-accent note remains informational and uncounted. This run did not repeat
scroll frame profiling; earlier round-1 simulator hitch/frame findings are not
proof of physical-device performance. Long-session and physical-phone performance
remain unverified. No SDK feedback was sent.

Final native-drive captures are retained in docs/ui-audit/evidence/listen-mac.png
and listen-iphone.png. These show implemented Milestone A, while the older images
in that folder document the pre-redesign audit.


AppDrop revision 6 is published at https://appdrop.app/d/hc4mgcde3d
(Audio Studio 0.1.0 build 6, 9.5 MB). The IPA was rebuilt and signed with the final
embedded view plan. The macOS app was rebuilt, restarted and inspected in its live
native window with Listen, passage waveforms, contextual performance inspector and
persistent Play/Fix/Praise visible. Physical iPhone installation and playback remain
unverified.

The final simulator bundle was rebuilt, installed and opened outside Exact's test
driver. Agent-device and a device screenshot confirmed the embedded Listen score,
Maya/Eli passages, waveforms and persistent time/Play/Fix/Praise controls. The Mac
and simulator are left in Listen for review. The simulator check does not validate
physical-phone latency, microphone behavior, background audio or installation.


## Audio workbench milestone B

Introduces a native live streaming mixer, separate from on-demand WAV/MP3 rendering.
A preallocated single-producer/single-consumer PCM ring feeds AVAudioSourceNode;
the audio callback copies samples and updates atomic counters. File reads, mixing,
gain ramps and preparation happen on a dedicated serial queue, independently of
export work. The producer queues at most about 70 ms of audio decisions. This is
a buffer bound, not a measured physical-device control-latency guarantee. At most
32 source files stay open in one mixer. Live and export use the same kernel for
source offsets, overlaps, 3 ms edge fades and hard clipping. Live gain changes add
a short 256-frame ramp. Rendered files are no longer rebuilt for every live edit.

Native Mac checks show gain/mute keep the source graph generation unchanged and
the consumed-sample playhead advancing. The short hardware-output check reports
zero underruns. A rejected invalid gain does not poison subsequent playback; pause
holds sample position. Streamed PCM matches WAV samples within 16-bit quantization.
The synthetic 60-minute WAV benchmark uses 600 clips, short turns and overlaps:
158,760,000 output frames in 23.46 seconds on this Mac during concurrent checks.
Its large output is discarded after checking. This is repeated bundled audio,
not an hour of distinct provider outputs or eight real speaker recordings.

Arrange now uses bounded time windows with accurate time geometry, overview/detail
rendering, Focus clip, earlier/later window navigation, move/start/end drag handles
and numeric alternatives. An actual Mac trim drag changed the source-out once,
creating exactly one history entry. Source envelopes are reduced to at most 160
peak-preserving columns per passage. Listen uses a virtualized native list and can
reveal a distant current passage by key. The 600-passage fixture initially exposed
Exact's 100 ms source CPU limit; workspace preparation now yields between small
chunks, and local arrangement queries process visible clips only. Final native
results and release details follow below.

Physical-phone latency, battery, memory pressure, long MP3 encoding, full VoiceOver
use, route changes and audio interruptions still need device testing. The retained
JSON snapshot history can grow with long editing sessions; this milestone does not
implement a compact history journal. Agent proposal/activity and contextual A/B
remain milestone C. No provider credits are used by these fixtures or checks.


Final workbench checks: 54 service/data tests pass (342 assertions), TypeScript is
clean, and all 20 native interactions pass on each of macOS and iPhone. The second
full iPhone pass (.tools/workbench-ios-verify-2.log) is clean in 468.6 seconds:
first screen, 20 test endings and relaunch have no layout findings; 22 screens at
accessibility-extra-extra-extra-large have no overflow. Two desktop-sized tests
are scaled to 402×268 on the phone; their target sizes/contrast are not assessed
at that scaled size. One platform-accent SDK note remains uncounted. This pass
did not produce a new scroll frame profile, so no physical-device performance
claim follows from the layout result.

Additional native audio checks confirm range audition stops at the exact sample
boundary independently of UI polling, and stale gain previews cannot override
newer mute/solo state. A 40-recording test caps the mixer at 32 open sources.
Fixtures used for audio and native picker tests are copied into scratch storage;
this prevents test-only file access from changing watched bundle-input metadata.
No provenance guards or tests were disabled. No SDK feedback was sent.

The Mac narrow-window script-switch regression was corrected with one optimistic
root draft buffer reset by show/draft identity. The native New action is always
reachable in the Library bar. The precise-range control now renders in the window
toolbar. Document/inspector viewport bounds and accessibility track/ruler geometry
resolve the earlier transport overlap findings.


The targeted UIKit touch check passed (.tools/workbench-touch-trim.log): a real
synthesized drag moved the end handle 30 points, changed source-out from
4.936208 seconds to 4.589138 seconds, and committed exactly one revision/history
step. The test used horizontal scrolling to bring the handle onscreen. This does
not cover a Back-edge gesture conflict on a future nested editing route.
Final implemented captures are retained in docs/ui-audit/evidence/workbench-*.png;
workbench-hour.png is an explicitly synthetic 600-passage session at 30:00.


AppDrop revision 7 is published at https://appdrop.app/d/hc4mgcde3d
(Audio Studio 0.1.0 build 7, 9.5 MB), rebuilt and signed with the final embedded
workbench plan and native live audio module. Physical iPhone installation and
playback remain unverified. The deployed generation service remains unchanged;
no Fish or other model credits were spent in this milestone.


The final embedded Mac app was rebuilt, restarted and inspected in its real native
window. Existing local edits, note count, selected Eli passage and saved 50% gain
were retained. The final simulator bundle was rebuilt, installed and opened outside
the Exact drive; agent-device confirmed the new Arrange controls (Focus clip,
Precise range, move/trim handles) and persistent transport. Both apps are left in
Arrange for review. No edits were made to the user's audio during this final check.


## Native navigation N0 — build 8, 2026-11-16

The episode bar now keeps its inline title and exposes Review plus a native More
menu. Navigation and Episode sections contain Shows & episodes, Connection,
History and Export. Listen/Arrange stays in the document strip. Route headers use
semantic native projection, and editing/connection titles are inline. Export is
an iOS/AppKit sheet with one Close action returning to the actual caller; Connection
has only system Back. The score explicitly disables inferred list/detail splitting.

Native checks found and corrected two menu issues: choosing an item left a logical
popover behind, consuming the next Back; and a real AppKit flat menu hid the first
command even though driver activation could address it. Menu actions now hide the
popover before navigation, and standard menu sections expose all destinations.
The new regression asserts actual route-stack length as well as Arrange/audio state.

Final checks: 21/21 Mac interactions pass; iPhone `verify` is clean in 544.8 seconds,
21/21 interactions, no normal layout findings, and no overflow across 23 screens at
accessibility-extra-extra-extra-large. Both WAV and MP3 exports remain covered.
TypeScript passes. Logs: `.tools/nav-n0-mac-tests-final.log` and
`.tools/nav-n0-ios-verify-final.log`. The app keeps its dark scheme; two desktop-sized
tests are scaled to 402×268 on iPhone without contrast/target-size assessment.
The simulator's attached keyboard is minimized, so software-keyboard layout is not
established by this pass. No new physical-device or frame-timing claim follows.

Real native Mac inspection confirms all More destinations, Library/Connection Back,
and Export dismissal by Escape and Command-period. The final embedded iPhone app,
opened outside the test driver, confirms all UIKit menu rows, Close, a completed
Back-edge swipe from Connection and swipe-down dismissal of Export. Existing local
edits/settings persist. Full VoiceOver, unusually long titles, cancelled Back and
timeline edge conflicts remain separate checks. No audio edits were made during
manual inspection. Native evidence is retained as `docs/ui-audit/evidence/navigation-*.png`.

AppDrop revision 8 is published at https://appdrop.app/d/hc4mgcde3d
(Audio Studio 0.1.0 build 8, 9.5 MB). Final Mac and simulator apps are left in Arrange.
The service and audio engine are unchanged, so their previous standalone suites
were not rerun; no Fish/model credits were spent. This is the native bars/menu/Export
slice. Show/episode/passage ownership routes and shared playback/audition continuity
remain subsequent gates in the navigation plan.

## N5 native delivery regression fixture

The default native suites are offline and do not include authenticated Send.
Run its separate fixture whenever changing comments, preflight, delivery or receipts.
From the repository root, start:

```
.tools/bun/bun-darwin-aarch64/bun tools/native_review_fixture.ts
```

In another terminal run both hosts against the generated plan:

```
tools/native.sh agent macos --seed 111 --storage n5-send-normal-mac --test tools/n5-native-preflight.test.contract
tools/native.sh agent ios --sim 9B3701AE-4762-4A97-9A08-89D72FC0EB2B --seed 222 --storage n5-send-normal-ios --test tools/n5-native-preflight.test.contract
```

Stop the server with SIGINT/SIGTERM. Restart with `--lost-reply`, and run both commands
with fresh seeds/storage names. This variation accepts a package but deliberately
loses its response, then checks uncertainty, immutable receipt resolution, later
unsent edits, captured-reference audition and absence of stale status in a new
preflight. The normal variation checks direct successful Send. Both use an isolated
local SQLite store, a literal test-only pairing token and bundled system-voice audio.
No Fish/OpenAI/xAI provider connection or credit spend occurs. The fixture binds
127.0.0.1:4318 (inside the app's test grant); ensure that port is free. It creates its
generated test under `studio/tools` and removes the temporary data/plan when stopped.
See `docs/implementation-reviews/n5/resolution.md` for the actual frozen run results;
a default native suite pass alone never proves delivery UI.


## Native navigation N6 — build 9, 2026-11-17

AppDrop build 9 is published: https://appdrop.app/d/hc4mgcde3d (Audio Studio 0.1.0, 9.5 MB).
Final source manifest: 7737ef4831ac06cd8f630b972010bd2a39da822172140ee6c6d26470c0bed086.
Both complete native suites pass 55 workflows plus one platform-only skip each. Strict
iPhone verification passes 55, finds zero issues, fits 57 largest-text screens and restores
stored work on relaunch. Four isolated native Send/lost-reply fixtures pass.
Both sustained editing runs complete 84 edits with 585 retained states. Sequential
1,950-clip structural checks retain history and undo/redo on both hosts; settlement
remains about 4.3–4.5 seconds, explicitly tracked for N9. Repair fixtures include
mid-session missing media, missing candidates and history-only audio without rewriting
project or review files. A separate-workspace Mac build matches 51 app files.
All three cumulative N6 reviews and corrections are resolved; full evidence and
automation/capture caveats are in docs/implementation-reviews/n6/release-gate.md.
Real-device acoustics and live provider generation remain unverified; no provider spend.


## N9 acceptance in progress (2026-11-18)

The first frozen N9 candidate (`a81a7f…`, `.tools/n9-review-source.json`) passed
324 data tests / 4,705 assertions, types, the complete Mac suite (60 passed, one
platform-only skip), both mocked creative/provider feature fixtures, and a real
35-minute / 16-distinct-recording Mac workflow. Its iPhone session and corrected
Quality check passed; its large structural driver failed because it issued an extra
Back after deletion. Delivery/strict iPhone and release were not completed on that
candidate. All three cumulative reviews are retained in `docs/implementation-reviews/n9`.

Corrections now change source. Prior evidence is historical; fresh native checks,
full suites, strict iPhone, all four Send/recovery variants, independent build,
container/deployment and AppDrop 12 remain pending until their logs finish and are read.
All provider fixtures use isolated dummy credentials and mocked transport. No real
Fish/OpenAI/xAI spend or actual-human verification is established by those fixtures.
