# Astra — independent cumulative N6 recovery review

Review date: 2026-11-17. **Changes required: two P2 defects remain.** The earlier activation data-loss finding is corrected. Current native acceptance is also incomplete at the evidence cutoff below. This review covers the cumulative application, rather than a divided subset or only the recovery diff.

## Frozen source and scope

Manifest: `.tools/n6-recovery3-source.json`, exact SHA-256 **a5b63f2844fbaff793b280e5a8251ca1b8c5d17854213f194f28c3b0f8bf467a**, **120 files**. Initial `tools/source_fingerprint.py --manifest` verification matched both contents and the enumerated first-party file set. A subsequent independent byte-hash comparison also found zero mismatches. Final verification is recorded below.

I read `docs/EXECUTION-ROADMAP.md`, `docs/implementation-reviews/n6/recovery-gate.md`, and my earlier `astra-workspace.md`. I did not read other current reviewers’ reports. Coverage included application actions/resources/routes and presentation, model/editing/history, document codec/cache/save/read concurrency, archives and local library, review delivery and receipts, audition and waveform construction, all three Swift audio modules, production/takes, service persistence/worker/Fish OAuth and MCP handlers, deployment configuration, test coverage and native acceptance tooling. Binary assets and generated/vendor code were not treated as independently audited source.

The only repository file written by this review is this report. No commits/index changes, SDK/vendor edits, SDK feedback, native builds/drives, deployment, sharing, provider calls or real secret access were performed. One execution deviation: the selected `service/preflight.test.ts` contains two tests that start mocked local HTTP servers, and I ran them before inspecting that file in full. This exceeded the no-network instruction. Those tests use loopback fixture traffic and dummy credentials; no external service or provider was contacted. The dedicated reproduction described below replaces `fetch` entirely and performs no network access.

## Findings

### P2 — Missing history-only recordings have no reachable Repair control

**Locations:** `studio/app.contract:1773`, `studio/app.contract:1782`, `studio/app.ts:58`, `studio/app.ts:107`, and the history/reference branch of `buildAudition` at `studio/app.ts:461`.

The repair implementation can recover recordings retained by history, but its only UI entry point is nested inside the unavailable-episode screen. Episode validation intentionally checks recordings used by the **current** segments. Consequently, missing audio used only by an earlier revision does not expose Repair. Opening the same episode again also succeeds immediately and never invokes `repairEpisodeMedia`. History audition, heard-note audition, and Undo/Restore instead return instructions to repair audio, with no corresponding control reachable for that episode state.

**Independent reproduction:** `/tmp/astra-n6-recovery-probe.ts` uses the real `answer` handlers, model and packed document, with in-memory files and a stubbed `fetch`:

1. Create a generated episode with two clips using different immutable job WAVs, and capture a note on the first clip.
2. Commit removal of the first clip, retaining its original revision and note.
3. Make only the second WAV available, as after an incomplete restore or external removal of the first file.
4. `validateEpisode` and `openProduction` both return `{ok:true,error:""}`.
5. Audition revision 0 and the captured note: both return `ok:false`, with “Repair its downloaded recording…” errors. Undo also fails with “Repair its downloaded audio…”. There are **zero fetch calls** through these operations.
6. Invoke `repairMedia` directly: it makes one stubbed immutable-audio request, returns success, and the same history audition then succeeds. The project file remains byte-identical.

This establishes the data-path failure and successful repair independently. UI inaccessibility follows from the contract condition; I did not drive native UI to reproduce it. Using a removed passage avoids a workaround through that passage’s candidate list. Revisiting the library does not help because the current episode still validates successfully.

**Fix:** expose explicit Repair downloaded audio from the episode menu and/or missing-reference/history errors, even when current playback is healthy. Reuse the existing history-preserving handler, refresh readiness, and leave the selected revision/note intact. Keep imported-original errors honest. Add a regression with a healthy current mix and a missing WAV referenced only by a removed passage’s history/note; verify repair, heard-reference playback and Undo without rewriting project/review files during repair. Do not make all historical assets mandatory for ordinary current playback.

### P2 — Wide deletion leaves an addressed passage focused on the deleted clip

**Locations:** `studio/app.contract:467`, `studio/app.contract:1466`, `studio/app.contract:1738`, `studio/app.contract:2057`.

`afterSaved` chooses the next chronological `selected` clip after deletion, but `focusedClip` gives an addressed passage route’s `params.clip` precedence over `selected`. The removal completion does not replace that route or return to the episode root. The new selection therefore has no effect on the inspector when the wide workspace was reached with a passage URL.

**Reproduction path supported by source:** open `/shows/1/episodes/assets%2Ftrial.wav/passage/2` in a wide Mac window, or open passage 2 in a narrow Mac window and widen it to at least 1100 pixels. Remove clip 2. The mutation removes it and assigns `selected = "3"`, while the route still carries clip `"2"`; the derived `focusedClip` remains `"2"`. The inspector consequently displays “This passage is no longer in this episode” instead of the next passage. This is source-confirmed; native execution of this exact path remains unverified under this review’s no-drive restriction.

The existing guard takes every wide Outline trip back to the episode root, and asserts `selected`, not `focusedClip` or a live inspector target. It therefore cannot catch this case. Cold addressed passage restoration and responsive window resizing are existing supported behavior, not compatibility requirements.

**Fix:** on successful wide deletion, reconcile the addressed route with the chosen successor, either by replacing the passage route or navigating to the existing episode root with the new selection. Avoid a push. Cover cold passage links and narrow-to-wide transitions, assert `focusedClip`, assert that the missing-passage warning is absent, perform a further edit on the successor, and verify bounded stack depth. Preserve the preceding-final-clip fallback.

## Corrections independently assessed

- **Activation:** `registeredDocument` and `activateDocument` resolve the active document or registered archive under `project.lock`; the downloaded fallback is subordinate. The active/archived late-download regressions pass through a subsequent durable reopen. The previous P1 preload/install race is no longer present in these paths.
- **Media:** missing cached candidates now check actual file availability and re-download the immutable job; generated original audition uses the same path. TakePanel checks its files before reporting cached. Episode repair reads history assets, avoids reconstructing the cloud timeline, and reselects the authoritative document after downloading. Imported originals are refused rather than fabricated. The remaining accessibility gap is the first finding above.
- **Navigation:** wide Outline returns to the episode root; narrow Outline replaces an existing passage route. Heavy episode content is restricted to the top wide entry while narrow parent presentation remains present. Root-wide deletion selects a successor; addressed-wide deletion remains incomplete as described above.
- **Input/menu behavior:** text focus clears transport/Undo/Redo shortcut declarations; playback declares the native View menu. Inspected native guard logs support Space, audio Undo/Redo, and comment Space/Undo safety. They do not independently establish text-field Redo behavior or a visual inspection of native Edit/View menus.
- **Validation and storage:** media validation performs fresh bounded batches of 16 and waits for each batch to settle. The 600-recording test detects deletion on the next edit. Codec content identity, sibling-save protection, immutable editing objects, bounded checkpoint chains/expanded layouts and save compaction remain intact in source and passing tests. Repeated legacy cache eviction is absent from the active write path. Synthetic source/count guards and the explicit 1,000-change package notice are present.

## Independent execution and evidence provenance

Using the checked-in local pinned **Bun 1.4.2**, I ran 19 test files: activation-repair, recording-download, document-cache, document-codec, document-flight, document-incremental, document-save, workspace-cache, workspace-rows, audition-wave, audition-history, audition-owner, audition, editing, history, workspace, workbench, preflight and review-isolation. Result: **74 passed, 0 failed, 1,019 assertions**. `bun run typecheck` also passed. The loopback-test deviation is disclosed above. The history-only repair probe independently confirmed the first finding. I did not execute the full native or full service suites.

I inspected the recorded current full-data run: **143 passed, 0 failed, 1,491 assertions**, across 31 files. This is inspected evidence, not my independently rerun full suite.

Both native build logs complete on the initial corrected **fb8c8d72…** manifest. I compared that manifest with the current manifest: **only `tools/native_media_repair_fixture.ts` differs**. Thus every manifest-listed studio, service and native source, including the navigation guard, is byte-identical. The iOS build is explicitly an iPhone **simulator** build/install, not a physical-device result. Build logs include read-after-assign warnings; the duplicate ticket increments shown there alone do not demonstrate another defect, since both expressions deliberately use the pre-action value. I do not equate a successful build with complete acceptance.

The guard logs record Mac **2/2** and iPhone **1/1 plus the Mac-only skip**. The repeated Outline test explicitly requests a wide viewport, so its title/result should not stand in for repeated narrow passage replacement coverage. The shortcut guard tests text Space and Cmd-Z, but does not press text Cmd-Shift-Z.

For the corrected media runner, I independently parsed both native output logs against the permanent plan: **18 state/tree checks per host**, no mismatches, with 37 Mac and 36 iOS outputs matching their operation counts. Both final hatch objects show zero limited/dropped/abandoned/rejected/refused counts and empty unhandled/platform lists. Result artifacts record exactly **two audio requests**, unchanged project/review files and no errors. Stderr identifies the current manifest. The init logs show the local lookup used to persist the dummy credential. The initial isolated-store attempts are not counted as passes.

**Runner adequacy improvement:** `tools/native_media_repair_fixture.ts:38` explicitly skips `expect no failures`; line 51 substitutes a text regex, rather than asserting the numeric hatch failure fields. The current logs are clean on direct inspection, so this does not invalidate these two runs. Nevertheless, assert the hatch fields explicitly to prevent a future nonzero refusal/rejection from passing merely because its serialized output lacks one of four regex phrases. The repair results also rely on companion stderr for manifest provenance, since the JSON result itself has no manifest field.

## Native acceptance cutoff — no polling

I read the current timing/result availability once at **2026-11-17T23:54:59.017421+00:00**, and did not poll afterward.

- **Mac small control:** current manifest; 100 clips/1 state to 80 clips/21 states; 20 removals; every recorded depth 3 and final depth 3; Undo/Redo 19/20; errors empty. Upper-median settlement **614.82 ms**, maximum **649.02 ms**.
- **Mac structural:** current manifest; 1,950 clips/451 states to 1,930 clips/471 states; 20 true middle removals; every recorded depth 3 and final depth 3; Undo/Redo 469/470; archive 1,248,473 bytes; errors empty. Upper-median settlement **4,369.63 ms**, maximum **4,497.34 ms**. Recorded publication observations range approximately 353–418 ms.
- **iPhone structural:** result absent/pending at cutoff.
- **Downstream current acceptance:** aggregate result absent; full native suites, sustained typing, strict iPhone verification, four fresh-server Send/recovery variants, new captures, separate-workspace build and AppDrop remain unverified at this cutoff. Queue scripts are plans, not completed evidence.

These synthetic timings include automation, IPC and resource/view settlement. They are not isolated CPU cost or an ordinary-use SLA. Constant depth removes the prior stack-growth confound for this Mac run; it does not prove long-form performance solved. I do not attribute old 693d Mac settlement timings to editing cost, subtract the control to estimate CPU cost, or invent a new latency threshold.

The queued separate-workspace script checks the 50 manifest-listed studio files before and after its build. That is a useful source-copy check, but the pending build cannot be called green. Its use of the existing pinned SDK path should remain explicit in any eventual reproducibility claim.

I inspected historical workspace Mac-note and iPhone-takes captures. The Mac “note” capture shows the outbox/editor rather than the addressed note detail. The phone takes capture shows the comparison introduction/options, not the candidate audio cards lower down. Both are useful historical layout context, but neither proves the corrected candidate’s requested addressed-note or candidate layout. The new capture script explicitly opens `marker-1`, which addresses the former coverage issue if it completes. Old full/strict/typing/delivery/build evidence is not counted as current acceptance.

## Cumulative assessment and remaining roadmap

The project retains a coherent separation between immutable recordings, editable local arrangements, branch-preserving history, temporary audition targets, and explicitly published review/take choices. The Swift live owner serializes commands and intent tickets, uses bounded PCM buffers and an open-file LRU, and shares the mixing kernel with export. Backend reservations are durable; uncertain submissions are retained for review instead of silently repeated. Review packages retain exact versions and receipts, and resolution fences late delivery. Source inspection and existing tests support these properties; this review does not claim fresh audible or physical-device verification.

Design improvements remain distinct from the two implemented defects: reduce repeated explanatory copy in the take/detail flow, verify candidate cards and addressed references in actual captures, and make keyboard/menu coverage assert the focused editor’s behavior rather than just unchanged audio gain.

N7–N9 are **authorized and unfinished**: additional providers and agent workflows, durable cloud/offline synchronization and conflict handling, pronunciation/music/voice capabilities and final long-form acceptance. Before N9 acceptance, retain the explicitly tracked per-visible waveform/header/arrangement payload refinement, 10 Hz lookup profiling, real many-recording native validation timing, bounded regenerable rendered/normalized/export caches, and progress for lengthy work. The codec is not proof that those requirements are solved. Last 3/All currently governs visible takes, not a completed disk-retention policy.

The backend is unchanged from the deployed authenticated smoke according to the supplied provenance; I did not repeat that smoke. Fish remains disconnected with the stated 10,000-credit cap and zero spend; no OpenAI/xAI access or live-budget validation is inferred.

N6 acceptance should follow correction of the two P2 paths and completion/review of the existing current-source gates. No backward-compatibility work is requested.

## Final freeze verification

The manifest and all 120 live file hashes matched again after review; final `tools/source_fingerprint.py --manifest .tools/n6-recovery3-source.json` verification also matched the complete first-party file set. Review findings do not authorize changing the frozen candidate during its parent-owned native runs.
