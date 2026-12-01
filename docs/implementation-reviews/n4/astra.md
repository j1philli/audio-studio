# Astra — corrected N4 cumulative review

Date: 2026-11-17. **Disposition: changes required; N4 is not closed.**

This is the missing independent cumulative review of the corrected source, not an endorsement of the original gate. I reviewed the first-party native UI/controller, document and review persistence, arrangement and take models, Apple audio modules, generation service/worker, REST/MCP paths, deployment/bootstrap scripts and tests. I read `studio/AGENTS.md`, Exact's required start-here guide, the execution roadmap, N3 resolution, original N4 gate and corrected N4 resolution. I did not open Fable or Opus review reports. No production edits, native builds, UI driving, secret access, provider calls, deployment or SDK feedback were performed. Only this report is authored by this review.

All 14 files in `.tools/n4-reviewed-source.json` matched their frozen SHA-256 values when checked. N3's staged contents and the unstaged/untracked N4 implementation were considered together. The findings below concern present behavior, not historical migration or backward compatibility.

## Findings requiring correction

### 1. P1 — A saved draft can generate an old cast while presenting the newly edited show cast

Evidence: `studio/production.ts:33–35,42–45,54–63`, `studio/app.contract:682,1348–1351,1934`, and `studio/app.ts:223–227`.

`setMember` changes the reusable show cast but calls `changed(library)` only for the currently selected draft. Other drafts retain their prepared `episodeId` and revision. `productionView` always presents the latest show cast and computes the estimate from it. After switching back to another previously prepared draft, Generate can therefore remain enabled for that draft's old, immutable cloud episode. The server correctly generates its pinned snapshot; the native screen has presented a different voice/personality/estimate for approval. Pressing Save instead can also collide with the unchanged draft request key and receive the different-content refusal.

I reproduced the local inconsistency with the pure production functions, without networking: prepare the initial draft in memory with `episodeId="prepared-old-cast"`; create a second draft; change Maya's voice there; select the first draft. Its revision remains `0` and its prepared episode ID remains populated, while `productionView` shows `new-voice` and no validation issues. With the existing connected/budget conditions satisfied, `canGenerate` accepts it. This is an implemented paid-generation correctness issue, not a request for a new provider feature.

Feasible fix: when the show name/cast/personality changes, invalidate preparation and advance the revision of every affected saved draft of that show, including the open draft, under the existing library lock. Alternatively, retain an explicit prepared-content fingerprint and pinned cast per draft and display/validate that exact snapshot before Generate. Preserve previously created cloud episodes; do not mutate their snapshots.

Regression: prepare two drafts under one show, alter voice and personality in one, return to the other and require new preparation before generation. Assert the eventual generated arguments and displayed reservation describe the same cast. Cover changing the show name and adding a cast member as well as `setMember`.

### 2. P2 — “Original performance” silently substitutes the first locally downloaded cloud choice

Evidence: `studio/app.ts:233–257,314–318`, `studio/takes.ts:19–24,44–50`, `service/production.ts:78–81`, and `service/audition-owner.test.ts:13–26`.

The Original branch searches the first local history snapshot containing the clip. A fresh download after another device/agent adopted a retake already contains that retake in snapshot zero. `openProduction` receives `originalJobId` but uses it only to choose the adopted asset's ID; it does not retain a usable original-performance reference. Consequently Original and Current can play the same retake under different labels. This remains wrong even after Refresh has cached a true original take marked `original:true`, because the Original branch never consults it.

A read-only in-memory `buildAudition` reproduction returned `ok:true`, label `Maya · original performance · isolated voice`, and source `assets/maya-alternate.wav` for a document initially containing the adopted take, despite its line's take cache containing an `original:true` asset at `assets/trial.wav`. No provider or audio engine was involved in this source-identity proof.

Feasible fix: retain the original job identity when opening generated episodes and resolve Original through that immutable identity or the line's original-marked cached take. Use local first-appearance history for genuinely local/imported clips where that is the defined original. If the generated original is not available offline, explain that and offer an explicit download; do not silently use the initial local cloud choice. If an additional comparison to the first local state is useful, label it separately.

Regression: generate original A, adopt B remotely before a fresh device first opens the episode, then compare Current/B and Original/A. Test with A cached, A missing offline, and A downloaded later. The current demo test starts with the original in local snapshot zero and therefore cannot catch this defect. This is directly within N4's original/current/candidate identity and honest-missing-reference scope.

### 3. P2 — Export clipping feedback reads a transient live meter instead of the exported mix

Evidence: `studio/app.contract:466,2033–2040`, `studio/modules/apple/LiveAudio.swift:115–124,138–140`, and `studio/modules/apple/AudioEngine.swift:185–211`.

The full render returns cumulative `mix.peak` and `mix.clipped`, but the export sheet displays its warning only when `liveClipped > 0`. The live producer resets those values for each produced block. A clipped overlap later in the episode can therefore be exported with no warning if playback is paused elsewhere; conversely a stale live/audition meter can warn about an unrelated rendered mix. The WAV/MP3 still hard-clips the over-range samples. The renderer already computes the necessary information, so this is a UI wiring defect in existing export, not a deferred loudness/mastering feature.

Feasible fix: use the current successful render's `mix.clipped`/`mix.peak` for export warnings, retain live meters only for live playback, and show the render error when rendering fails. Do not prohibit an intentional export solely because it clips.

Regression: put a clipping overlap after a quiet opening, remain paused at the opening, render and assert the sheet warns from the render report. Remove the overlap and rerender; assert a previous live warning cannot contaminate the clean export.

## Independent assessment of the corrections

The native rebuild change is narrow and appropriate: `sameOwner` preserves `lastSeek`, while a different owner resets it. Both permanent probes specifically issue an unchanged seek counter with a stale target after a structural rebuild; the playing probe also checks continued advancement. This addresses the documented rewind rather than merely adjusting a UI assertion.

Native tickets reject older effect commands; status does not claim ownership. The park response preserves the actual native source. The data layer checks document source/revision again after asynchronous file validation, and cached candidate adoption checks revision again inside the document edit lock. These are useful independent defenses, with targeted service tests for delayed preparation.

Ripple changes now call `leavePreview`; passage mute and ordinary inspector/timeline editing are inert while an audition is active. A/B switching reads the acknowledged parked audition position and maps its focus-relative or tail-relative offset into the next plan. Return restores the consumed-frame bookmark and requests a paused episode owner. The tests establish substantially more than the former separate source-preview element did.

Captured-note audition reconstructs the actual referenced snapshot, applies captured mute/solo/gains and retains overlapping sources. Explicitly supporting captured silence is correct; changing the old `referenceAvailable == false` assertion is justified. Missing files/revisions are errors rather than substitutions. History audition and restoration are separate operations, and restoration retains subsequent branches.

The direction editor's string key handler and bound transition values are plausible fixes by source inspection. I did not independently exercise phone keyboard geometry or cancelled navigation gestures; only final native evidence can close those checks.

## Evidence and objections to the gate

- Independently ran `bun test service`: **74 passed, 474 assertions**, first under the shell's Bun 1.3.7. After noticing that runtime differed from the project pin, reran with `.tools/bun/bun-darwin-aarch64/bun` **1.4.2**: **74 passed, 0 failed, 474 assertions** in 5.72 seconds. Provider behavior was mocked; local test servers and temporary test stores were used.
- Independently ran `bun run typecheck` (`tsc --noEmit`): passed. This is the repository TypeScript check, not a substitute for Contract compilation or native build validation.
- Read `.tools/n4-fixes-audio.log`: 46 PASS checks, including paused/playing structural rebuilds and the hardware audition return probes. It contains a native API deprecation warning. I did not rerun native audio or build its executable.
- Read `.tools/n4-reviewed-audition-ios.log`: all five revised audition workflows passed. It records the simulator software-keyboard minimization caveat; it is not physical-iPhone output-latency or keyboard-layout proof.
- The original `.tools/navigation-n4-all-mac.log` has **three failed workflows**, spread across suites. The original `.tools/navigation-n4-verify-ios.log` reports **37 passed, four failed workflows, six compiler warnings and ten total problems**. Layout passing did not make that run clean. The corrected resolution accurately retracts the original gate's understatement.
- At the final inspection, `.tools/n4-reviewed-all-mac.log` had finished all five suites: `app` (23/0), `actions` (1/0), `audition` (5/0), `continuity` (4/0 plus one iOS-only skip), and `passage` (8/0): **41 passed, zero failed, one platform-only skip**. `.tools/n4-reviewed-verify-ios.log` still contained its running preamble and keyboard caveat, with no final verification report. **Strict iPhone verification remains pending, not green.** Reconcile its final whole-run output, including warnings/runtime/layout findings, before closing the gate. All 14 frozen hashes still matched at this final inspection.
- Inspected the retained `navigation-n4-current-mac.png`. Its “Listen. Compare. Choose.” and “Preview” labels differ from the corrected source's “Performances” and “B · Listen”, and it lacks the new audition locus. It is useful historical composition evidence, not a capture proving the corrected UI. No new capture was requested or produced by this reviewer.

The remaining important test gaps are specific:

1. The native UI return test now compares `at` with `parkedAt`, which is stronger than its loose 5–7 second bounds. Still distinguish this UI equality from the independent native return probe; neither measures what has reached the listener's ears.
2. The A/B workflow only asserts `auditionAt >= 0.2` after switching. It would pass several incorrect forward jumps. Add deterministic assertions around the acknowledged focus-relative offset, plus switching during lead-in, after the focus, into a substantially shorter candidate, and with ripple both ways. Check the end-clamping/replay policy explicitly.
3. Data tests check contextual plan source IDs and timings, and native tests check the generic mixing kernel. Add an integrated PCM comparison for a generated contextual A/B plan with overlap, mute/solo, different take lengths and a later neighbor. This connects plan correctness to audible output instead of inferring the entire chain from separate tests.
4. Add cancellation/race checks for Return while a candidate is still downloading or native preparation is delayed, plus an immediate Play after Return. Existing tickets and revalidation are good mechanisms; the five happy-path UI workflows are not exhaustive scheduling evidence.
5. Include the generated-original and multi-draft cast regressions above. The current strong demo coverage does not establish these real production identities.

## Whole-project and audio-workflow assessment

The implemented local workflow is meaningfully an audio editor: passage-focused spoken score, neighboring context, waveform trim/move with numerical alternatives, overlapping lanes, offline take adoption, reversible history, note anchors tied to source audio, and native WAV/MP3 export. N4 improves its distinctive loop: hear a passage in context, compare actual source samples under the proposed ripple policy, choose locally, and return to the parked episode. This is more than a generation form or a collection of playback buttons.

Persistence has useful safeguards: project mutations serialize under a file lock, writes are atomic per document, source-qualified edits reject cross-episode writes, stale drags include revisions, and adopted branches preserve earlier snapshots. Review receipts and pending packages retain exact sent versions; take downloads can be reused offline. These mechanisms do not yet constitute cloud project/audio sync, and I have not treated them as such. Whole-project JSON snapshots and repeated asset-bin materialization remain a scale concern for long editing histories, separate from the bounded native PCM buffers.

The service reserves credits transactionally, protects production request-key namespaces, validates generation against discovered schemas, retains uncertain submissions for review, and resumes retained polling/downloads without automatically repeating paid submission. REST and MCP reuse the same production/take operations. These are credible implemented foundations. Live provider billing, schema compatibility and speech quality remain unverified; no live claim follows from mocks. The local shared-cast defect in finding 1 bypasses the user's accurate view of those otherwise pinned server snapshots and must be fixed.

Deployment review was static: the Docker build includes the service, shared script rules and metadata tooling; persistent data belongs in `/data`; bundling excludes service tests; the permanent-origin guard prevents the retired trial tunnel updater from replacing it. Bootstrap pins Bun and Exact, while native scripts explicitly disable feedback. I did not verify current host volumes, credentials, ingress reachability, running service version or deployment health. Existing-workspace native success does not resolve the reported fresh-workspace Rust compilation failure. Keep that as an explicit N6 packaging/reproducibility gate rather than claiming release readiness from N4.

Audio-domain feedback for the next milestones:

- **Name the timing guarantee precisely.** `frame` is `base + ring.read`, capped to the limit. It is a consumed render-frame coordinate, not measured acoustic presentation time. Fix/Praise uses the UI's last polled position (100 ms polling), adding a different timing uncertainty. Preserve the exact consumed bookmark claim; do not label it exact perceived/heard timing. Measure output/presentation latency on representative routes before stronger claims. Do not blindly add potentially overlapping latency estimates.
- **Make listening comparisons easy to repeat.** Offset-preserving switches are useful, but offer an explicit replay-from-lead-in operation for judging consonant attacks, breaths, pauses and handoffs. Two seconds is a reasonable default, not an assurance that every sentence or neighbor transition fits. A displayed tail/focus range should remain understandable when a replacement changes duration.
- **Preserve comparison semantics visually.** In-episode uses timeline gain/mute/solo; isolated voice deliberately uses gain 1. The existing explanatory copy is important because louder often sounds better. Future candidate waveforms should show actual duration and replacement geometry, not imply that all variants are time-aligned or loudness-matched. The visible original identity must first be corrected.
- **History should audition near the relevant edit.** Current history plans span the entire snapshot from zero. That is honest basic history playback, but inefficient for a change at minute 37. N5 should retain an affected range/focus and offer contextual audition while leaving full-revision playback available. This is planned workflow depth, not a demand to finish N5 inside N4.
- **Keep the audio editor in view on wide Mac.** The retained capture shows a narrow centered take form with substantial unused width and the candidate below the fold. N6's library/score/detail composition and candidate waveforms are the appropriate place to improve side-by-side judgment. Full native keyboard/VoiceOver, physical-device interruptions/route changes, realistic distinct-source long sessions and packaging remain explicit future validation.

No new gate is imposed for historical data migration. N5 addressable review/receipts/history, N6 wide composition and packaging, additional providers, closed-app cloud sync/conflicts, pronunciation research/memory and music discovery remain roadmap work. Findings 1–3 are defects in functionality already exposed; fixing them and obtaining the final corrected full native reports is the concrete path to closing this cumulative review.


## Resumed original-gate review — 2026-11-18 evidence addendum

This continuation began against the original N4 fingerprint
`e8e05bcf141d50101baa3a135e31eb76ee5c436d2a8236d17cb8a619d56b23c3`,
before the pause. At resumption the shared workspace had advanced to later milestones
and this corrected Astra report was already present. I have preserved that report.
Its findings and line references describe its historical reviewed source; they must
not be presented as newly verified defects in today's workspace. I did not read the
other N4 reviewers' reports or modify any source, test, SDK or deployment file.

Before the pause I independently inspected the original N4 audition module and
controller diff, data/persistence models, native live mixer, service/worker/Fish/MCP
paths, production and deployment code, and the requested roadmap/gate documents.
The permitted checks run then with pinned Bun 1.4.2 passed: **74 tests, 474
assertions**, and `tsc --noEmit`. Those results belong to the earlier source, not the
current working tree. On resumption, 13 of the 14 files listed in
`.tools/navigation-n4-source.json` differed from that manifest; only
`service/workbench.test.ts` still matched. Consequently, neither current source
inspection nor a fresh unit run could certify the original frozen gate. I did not
rerun the larger, subsequently changed suite under the N4 label.

The previously pending native evidence now has final reports:

- **Original N4 iPhone verification failed.**
  `.tools/navigation-n4-verify-ios.log` ends with 37 passed, four failed workflows,
  six compiler findings and ten total problems. Besides the removed preview-state
  assertions, failures include the direction/Takes button being outside the viewport,
  disabled Play in the continuity workflow, and the obsolete captured-silence
  availability expectation. Normal layout and 43 largest-text screens passed, but
  those results do not cancel the interaction/compiler failures.
- **The intermediate corrected verification was still not clean.**
  `.tools/n4-reviewed-verify-ios.log` reports 42 passed and no test failures, but
  source changes invalidated its build before scrolling/relaunch checks. Its final
  result is one compile/drive problem. This supersedes the earlier report's
  statement that this particular run was merely pending.
- **A later N4 final run reports a clean result.**
  `.tools/n4-final-verify-ios.log` records 43 passed, zero failed, no normal-layout
  findings, no overflow across 45 largest-text screens, successful persisted
  relaunch, and `verify: clean in 860.4 s`. The final Mac log includes all six
  audition/export workflows passing, four continuity passes plus the iOS-only skip,
  and eight passage passes. These are later correction evidence, not retroactive
  success for the original fingerprint. They retain the simulator keyboard and
  scaled-desktop-test caveats; they do not establish physical-iPhone audio behavior.

For the original frozen gate, the native same-source rebuild rewind remains a
concrete blocker: the retained standalone log reports expected position
`0.37501133786848073`, actual `0.0`. The original `configure` branch resets
`lastSeek` on structural rebuild even when the owner is unchanged; the following
transport treats its unchanged seek counter as new and replays the old target.
Preserving seek identity for the same owner, while resetting it for a different
owner and honoring genuinely new seeks, is the appropriate fix. This report's
correction assessment above describes subsequent regression coverage; no native
probe was executed by this continuation.

The original N4 plan tests prove actual source replacement, offset cropping,
overlap reconstruction and validation, but do not by themselves prove the whole
audible A/B workflow. Preserve the test objections above: exact parked-frame
assertions, delayed preparation/cancellation, different-duration and ripple
comparisons, and plan-to-PCM coverage. In the original source, the native UI return
test's 5–7-second bounds were too loose to establish an exact return. The native
consumed-frame probe is separate and stronger evidence for that particular claim.

Disposition of this continuation: **the original frozen N4 gate was not clean;
later logs show a successful corrected N4 verification.** This addendum updates
evidence without overwriting the historical review, certifying later milestone
code, or treating planned N5/N6/provider/cloud/music/pronunciation work as original
N4 regressions. Historical migration remains explicitly outside the gate.
