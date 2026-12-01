# Astra — independent full cumulative N6 recheck

## Verdict

**Changes required; N6 remains open.** The corrections materially improve this candidate, and the independent data/type checks pass. The remaining primary defect is that the lazy history memory policy applies to decoded history but not to history accumulated during editing. The implemented media path also has two recoverability/size mismatches. Strict current-source iPhone acceptance is still pending.

This review started with `recheck-gate.md`, independently inspected the cumulative implementation rather than only the diff, and did not read another `*-recheck.md`. Scope covered the controller and Contract navigation/state/UI, model/codec/cache, review/delivery/takes/production, Swift PCM/live/import/export code, service/worker/store/Fish/MCP/authentication, deployment scripts/configuration, tests and available native evidence. Initial N6 reports were used only to cross-check corrections. No UI drives, builds, deployment, publication, provider calls, credential reads, SDK feedback, source/test edits or delegation were performed. Only this report was written; unit checks used their existing temporary-fixture behavior.

The exact manifest SHA-256 is **`8cb052d45a12c8221000e871e07c686bfc183dc834cfd6b8c1289be31cbde673`**. All **104** recorded file hashes matched at entry and again at **2026-11-17 19:38 UTC**. N5 remains the staged baseline; this assessment covers the cumulative frozen candidate.

## Prioritized implementation findings

### R1 — P1: editing reintroduces permanently expanded history; the four-layout cache does not bound the active editing session

**Evidence:** `studio/model.ts:56–63`, `studio/app.ts:30–33`, and `studio/document-codec.ts:16–54,64–80`.

`commit` appends a project containing a concrete `segments` array. All prior snapshots remain strongly reachable. `writeDocument` packs that document but then installs the same, still-expanded document into the exact-text cache. Packing does not convert those snapshots to lazy layouts. Consequently each new edit after a cold open adds another permanently resident array; ripple edits additionally retain new segment objects for almost every downstream clip. The decoder's four-expanded-layout eviction policy cannot evict these concrete arrays.

**Independent read-only structural reproduction:** running `workbenchHistory(60,500,"mixed")`, counting the retained objects, then calling `packDocument` produced:

- 501 retained states and **501 concrete segment arrays**, unchanged after packing;
- **312,900 array slots** and **210,750 distinct retained segment objects**;
- only **2,219,298 serialized bytes**;
- decoding the packed result instead produces 501 getter-backed states.

The byte total differs slightly from the test's 2,217,298 because the fixture uses a different history label. This is the same mixed-edit shape, not evidence of a codec mismatch. I did not run a native OOM experiment or claim an exact failure threshold. The structural retention is established, and it reintroduces the allocation pattern that prompted the 64 MiB heap correction. The supplied native scale evidence opens an already packed 501-state archive and makes an edit/undo; it does not exercise hundreds of actual commits in one process.

**Fix:** retain new revisions in the same lazy/delta-backed representation as loaded revisions, or periodically replace the cached expanded document with a cooperatively decoded compact representation after a successful atomic save. Prefer incremental layout/content updates so this does not require full reconstruction after every edit. Preserve every state, parent, branch, undo/redo entry and asset; do not prune history to fix memory.

**Acceptance:** run an actual sustained native editing sequence on both hosts, including repeated ripple/adoption and move/gain operations, without relaunching to obtain the benefit of lazy decode. Assert a bounded number of expanded layouts after commits, then verify undo/redo, branch restore, archive/reopen and captured references. Include serialization peak memory: the encoder also retains full-layout JSON strings in `canonical` for the duration of each pack, despite releasing parent entry arrays. Cooperative yields bound turns, not retained memory or total O(states × clips) save work.

### R2 — P2: service-supported long recordings cannot pass the native download boundary

**Evidence:** `studio/app.ts:106–109`, `:349–355`, `:578–580`; `service/media.ts:2,29–38`. The SDK's ordinary HTTP ceiling is `64 << 20` in `vendor/exact/host/executor/src/lib.rs:47`, with the ordinary/file destination distinction in `host/executor/src/body_to.rs:39–45`. `vendor/exact/js/src/fetch.js:173–182` exposes `exactBodyTo` and its larger file-download ceiling.

Candidate, episode-line and latest-take downloads all use ordinary `fetch` followed by `arrayBuffer()` and `atomicWriteFile`. Service validation permits 7,200 seconds and normalizes to 24 kHz mono PCM16: a valid two-hour WAV contains approximately **345,600,000 PCM bytes**, well above the **67,108,864-byte** native response ceiling. Even roughly 23.3 minutes of one recording reaches that ceiling. Thus the service can declare a paid output succeeded which the app's implemented download paths cannot open. This is a response-limit incompatibility, not a demonstrated native crash. For smaller responses, whole-body materialization also competes with history for memory.

**Fix:** download to an app-owned staging file through the SDK's file-body mechanism (or a bounded native streaming download), validate the completed audio, and atomically publish the immutable job path. Set explicit size/time limits consistent with service output. Preflight episode durations before downloading all lines. Preserve the current document on failure. No SDK modification or real provider call is required.

**Acceptance:** use a local/mock-service WAV larger than 64 MiB through the actual native download path, including cancellation, interrupted body and retry. Existing Bun `fetch` fixtures do not enforce the native transport ceiling and therefore cannot establish this boundary. This concerns existing Fish download functionality, not the future addition of other providers.

### R3 — P2: processing retries can destroy an already downloaded paid artifact

**Evidence:** `service/worker.ts:65–78,108–116`; `service/media.ts:19–27`.

When download succeeds but conversion/analysis fails or times out, the job remains `downloading` and the complete `.download` file exists. Every subsequent attempt fetches the provider URL again and passes the same path to `downloadMedia`, which opens it with `w`. A second response that begins successfully but disconnects or exceeds a limit truncates the prior complete file and then removes it. A signed URL that has expired prevents processing the retained local file at all, because processing is reached only after another successful fetch. Paid submission is correctly not repeated, but recoverability of its already obtained media is unnecessarily lost.

**Fix:** distinguish completed download from pending processing durably, publish downloaded bytes from a separate partial path, and retry processing against the complete retained artifact. Only replace a completed artifact through an explicit verified recovery operation. Keep task/result metadata and uncertain-submission safeguards.

**Acceptance:** simulate successful download followed by a processing failure, then make the URL expire (and separately fail halfway through a retry). Recovery should use the original completed bytes, without another provider generation or destructive redownload. Existing media tests cover oversized initial downloads and subprocess limits, not this two-stage recovery case. This finding is from the control flow; no live failure was induced.

## Corrections accepted and cumulative assessment

- **History:** v4 separates content/timing, interns layouts, bounds encoded delta ancestry with checkpoints, checks asset membership/timing/identity, and preserves branches. The distant-tail Before/After defect is fixed by the shared union interval with explicit silence. The actual `buildAudition` regression passes. Repeated undo/redo IDs are valid traversal, not intrinsically corrupt data. No pre-GA migration requirement is imposed.
- **Cache:** exact file text is reread, simultaneous identical decodes coalesce, writes install their exact body, and old failed decodes cannot erase newer entries. This avoids relying on mtime/size. Native storage-owner identity stability and actual hit rate remain unmeasured; the gate correctly does not claim either. R1 concerns what the write-through cache retains, not stale-text correctness.
- **Audition/controller:** source/revision/intent tickets and native ordering guard stale preparation and owner handoff. Playback preparation is separate from waveform computation. Waveform cache keys include snapshot revision and actual plan; captured listening gain/mute/solo remain pinned. Source envelopes are honestly distinguished from a PCM sum. History actions now use pressed-button semantics.
- **Native audio:** bounded ring/block mixing, gain smoothing, source-file cache, sample-bounded range playback, path containment, shared export kernel and serialized normalization are coherent. Tests exercise PCM/export agreement, overlap/trim/silence, stale native intents and concurrent normalization. A consumed-frame position remains distinct from measured acoustic output. The 32-file cache test uses sequential recordings; the repeated-source hour fixture does not establish worst-case simultaneous independent-file playback.
- **Service/security:** transactionally reserved jobs, uncertain-submission handling, idempotent retakes, conflict-safe adoption, delivery fencing/receipts and origin/auth checks remain intact. Cookies now use expiring random server-session nonces instead of exporting the pairing credential. HTTP take limits reach shared integer/range validation. Streamed service downloads, probe limits, subprocess deadlines/output caps and chunked peak extraction fix the earlier service resource defects, subject to R2/R3. Source-only deployment packaging excludes credentials and test fixture services; no deployment was performed or inferred from source inspection.

## Usability, design and accessibility

I inspected the settled `navigation-n6-reviewed-history-mac.png`, the full numeric-keyboard capture, and the direction-keyboard capture. The revised history view visibly has strokes rather than the former opaque blocks. A/B is above the strip, lane count is capped with an explicit expansion action, and sidebar padding/readable plain-button colors are present. The numeric capture genuinely includes the software keypad; `.tools/n6-numeric-full-keyboard-ios.log` records a 350-point overlap, Done, and the applied 1.25–2.5-second range. Direction capture/log also show the full keyboard and successful dismissal. These resolve the minimized-accessory evidence objection for those fields; they do not establish the paid retake form, which the bundled demo intentionally omits.

Remaining design recommendations are not additional release blockers:

- The whole-hour history capture gives seven of its eight initial lanes to short imports at the left edge. Order default visible lanes by relevance to the affected interval or sustained occupancy, or provide a compact occupancy overview. Keep all lanes accessible and preserve the exact audio plan.
- Phone audition transport still adds a return row and context to an already tall toolbar. A compact default with expandable context would leave more room for comments/takes, especially at large text sizes. Preserve reachable Play, return and keyboard Done.
- Hundreds of generic history labels remain difficult to scan. Add changed speaker/clip and value summaries, with optional visual grouping that does not collapse or discard retained revisions.
- Explicit ink/accent colors address the previously dark-green enabled text. Final strict layout checks and fresh settled phone captures are still needed; structural accessibility assertions alone do not prove contrast, VoiceOver focus order or all largest-text states.

## Verification and evidence gate

**Independently rerun:** pinned Bun data suite **108 pass, 0 fail, 1,221 assertions** (24 files); `tsc --noEmit` exited **0**. The in-memory history reproduction above wrote no test/source files and made no native/provider calls.

**Final available log read at 19:38 UTC:** `.tools/n6-release-all-mac.log` contains all six completed suites: 23 main + 3 actions + 6 audition + 4 continuity + 9 passage + 6 reviewflow = **51 passes, zero failures, one iOS-only skip**. I read the entire available log. `.tools/n6-release-mac-build.log` contains a completed development Mac build with the current Swift modules copied/compiled; that is not proof of distribution packaging or publication.

**Still pending:** `.tools/n6-release-verify-ios.log` contained only the launch estimate and simulator keyboard-minimization notice, with no final workflow, largest-text, layout or relaunch report. It is **not green**. The separate fresh keypad evidence above is valid but does not replace strict verification. I did not wait for its process.

The gate's current-source native Send/lost-reply fixture, final packaging/captures, reviewed service deployment/smoke and AppDrop publication still need their own completed evidence before closure. Earlier N5/N6 results do not substitute for final frozen-source runs. The 650-clip/501-state cold-open and one-edit logs support that specific synthetic scenario; neither they nor the 2,000-clip Bun structure check establish sustained native editing memory (R1), independent-recording scale, or an acoustic/startup SLA. Changes resolving findings require a new freeze and relevant reruns.

## Future authorized scope — not counted as N6 defects

N7 remains provider adapters/live integration, in-app assistant and source/revision-qualified proposals with review/approval/activity. N8 remains durable cloud/offline synchronization and conflict recovery retaining both branches. N9 remains pronunciation research/memory, music provenance and production-quality evaluation/workflows. None is claimed complete or required to be prematurely implemented for this recheck. Fish remains unconnected under the stated 10,000-credit cap; this review made no provider calls or expenditure.
