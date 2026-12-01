# Astra — cumulative N6 final correction review

## Verdict

**No new reproducible P1/P2 implementation defect found; N6 acceptance remains pending.** The three implementation findings in my preceding recheck are resolved in source and supported by relevant regression evidence. This is not a release approval: strict final-source iPhone verification, the remaining native delivery/recovery evidence, final phone captures, completed independent-workspace build and deployment/publication evidence were not complete in the evidence available at this review's cutoff.

I started with `docs/EXECUTION-ROADMAP.md`, `final-gate.md`, `recheck-resolution-in-progress.md` and `studio/AGENTS.md`, then read my initial and recheck reports. I independently reviewed the cumulative controller/Contract/navigation/UI, document/model/codec/cache, takes/review/receipts/history/production, Swift audio/import/export/ownership, service/Fish/MCP/authentication/media/recovery and packaging/test evidence. I did not read the other current `*-final.md` reports. N5 is the staged baseline; this review concerns the whole candidate, including unstaged and new N6 files. No backward-compatibility or migration requirement is imposed.

The manifest and all **111** first-party file hashes matched at entry and again at **2026-11-17 21:00:34 UTC**:

`72eb547ccd231d023e8c79ba559acb1938ba51f82709ae188acd27243677e079`

I ran only permitted data/type checks and read existing evidence. I did not build, drive a native UI, deploy, publish, contact providers, inspect secrets, submit SDK feedback or delegate. Only this assigned report was authored.

## Prior findings and targeted final assessment

### R1 — retained editing layouts: resolved

`studio/app.ts:31–35` now calls `prepareDocumentSave`, atomically writes its serialized body, and installs the returned compact document. `studio/document-save.ts` cooperatively packs and decodes each successful save. Newly committed concrete segment arrays therefore do not remain installed indefinitely in the active document cache. The decoder's four-layout cache applies to the post-save document as well as cold reads. Existing references held by in-flight operations can temporarily retain older objects; this is not the old permanent accumulation of all edited arrays.

The sustained-save regression exercises thirty actual edits, including structural splits, then branch restoration and a new branch; every saved state's segment property is getter-backed, and captured references plus undo/redo remain valid. It passed independently. The final native stress driver exercises cached take adoption, ripple, gain and position changes in one process, followed by typing and undo/redo. Both host summaries report **84 actual edits, 585 states and 600 clips**, with expected final gain, take and position and empty result errors. These are materially stronger than merely opening 501 preseeded states and making one edit.

Structural layout changes now use a splice followed by timing/content deltas, with periodic full checkpoints and at most 49 delta links. Canonical digest matches compare actual entries, including after parent-cache eviction. Independent codec checks reproduced **879,766 bytes for 500 splits / 501 states / 1,100 clips**, **407,557 bytes for 500 removals**, and **1,670,072 bytes for the mixed 650-clip / 501-state archive**. Collision, branch, malformed splice, reference, ancestry and overlapping-update checks pass. The timeline-derived split source cut addresses accumulated independent rounding drift. These results establish bounded layout retention and compact encoding for the tested shapes, not constant total save work or a general latency guarantee.

### R2 — native large recording boundary: resolved in implementation; native evidence is interim

`studio/recording-download.ts` is shared by latest-job, candidate and episode-line downloads. It validates UUIDs and durations, uses Exact's file-body destination with a 400 MiB ceiling and 180-second timeout, verifies the staging response, invokes native PCM/duration/edge validation, and renames only after validation. The standard Fetch fallback is explicitly bounded to small fixtures. `openProduction` checks total timing before requesting line audio.

`StudioAudio.swift` verifies 24 kHz mono PCM16 and the expected duration, reads the edges, and rejects an incomplete last buffer. Failure cleanup preserves the already published recording. The four download regressions passed independently. The service's normalized two-hour output fits the chosen native file limit; no whole HTTP body copy is required on the native path.

The **72,000,044-byte interrupted/retry tests passed once per host**, but their logs identify older corrected fingerprints (`4c860ee2…` Mac and `6e5a2765…` iPhone), not this final manifest. They are useful native file-body evidence, accurately disclosed as interim. I do not relabel them as final-frozen runs.

### R3 — destructive processing retry: resolved

`service/media.ts` publishes downloads from unique partial paths. `service/worker.ts` reuses the completed `.download` artifact before attempting another GET, processes it on retry/restart, and removes it only after marking success. The regression forces processing failure after a complete download, recreates the worker with an expired/failing URL, and succeeds from the retained bytes with **one download and one paid submission**. It passed independently. Interrupted replacement also preserves the previous complete bytes. Conversion/probe deadlines, output caps, duration/channel checks and chunked Python peak extraction remain in place.

### Earlier history, waveform and UI findings

- Both bounded and whole-revision history A/B use a common union extent and explicit silence on the shorter side. Distant tail deletion, shortening and movement tests pass, including the real app answer. The before side no longer slides back to the shorter after-duration.
- `changedClipIds` flows through the history plan into waveform lane priority. Priority precedes overlap and occupancy ranking; the actual history-wave regression places the edited speaker ahead of overlapping imports. The whole-hour current Mac capture visibly shows Speaker 2 and Speaker 3 first, source-envelope strokes and a visible focus caret. It does not claim a PCM-summed waveform.
- The focus background is inside the SVG before the waveform paths. Current Mac history/take/note captures no longer show the opaque-block failure. A/B controls precede the lane stack, and all remaining lanes are reachable by expansion.
- Explicit text colors, bounded take cards and the Last 3 / Last 10 / All segmented choices improve current native readability. The old `navigation-n6-takes-iphone.png` still shows the former dark return label; it is historical evidence, not proof of a remaining defect in this freeze. Final phone captures and the strict report must establish the corrected phone result.
- Draft forms now have initialized owner identity and source-qualified script/title/pause callbacks. The completed final functional suites pass show-owned draft switching. Queued comment versions and direction saves retain per-input durability; waveform geometry is reused while review metadata updates.

## Cumulative cross-layer review

The Contract preserves addressable show/episode/passage/review/receipt/history navigation, narrow pushes and a wide library/score/detail layout. Focus, playhead and review range remain separate. The one root transport, native ticket ordering, source/revision revalidation and route-owned audition replies protect handoff; return restores the parked episode paused. Current native functional evidence covers preview cancellation, Back, stale preparation, range, imports, outline, history branches and export dismissal. Timing fields remain a usable alternative to edge gestures.

Project edits and review mutations use ownership checks and locks; archives retain abandoned branches and monotonically allocated clip IDs. Exact-text caching detects same-size external replacements and coalesces decoding. Frozen delivery preflight, acknowledgment snapshots, per-device note versions and retirement fencing preserve uncertain delivery semantics. Current source keeps local take adoption separate from explicit conflict-checked cloud publication. The service's transactional reservations and uncertain-submission hold avoid automatic repeat charges.

Swift playback consumes preallocated PCM from the ring, and its serialized producer uses the same block mixer as export. Gain smoothing, source offsets, silence, overlapping audio, normalization locking and the 32-reader cache are coherent. Path containment and app-owned import/download staging remain in place. The existing thirty PCM/ownership checks support their specific scripted assertions; they do not measure hardware output, acoustic latency or route-change endurance. The repeated-source synthetic fixture does not establish hundreds of independent recordings' preparation cost or long MP3 export throughput.

Service auth uses constant-time pairing comparison and expiring random browser-session nonces. Origin checks, OAuth state/issuer checks, schema validation, bounded credit reservations and retained-result recovery remain present. The source-only Coolify bundle excludes tests and test-service helpers and keeps durable data separate. Pinned setup and manifest checks improve reproducibility, but source inspection is not deployment or distribution evidence.

## Observed test/evidence issue and optional improvements

**P3 — the structural codec regression is sensitive to the default five-second test timeout.** My ordinary full run ended **121 pass / 1 fail / 1,324 assertions**, with `ripple-heavy mixed history stores timing deltas and bounded checkpoint chains` timing out at **6,473.97 ms**. No assertion mismatch was reported. The subsequent isolated codec suite completed **8 pass / 0 fail / 545 assertions**, including that case (reported 5,100.77 ms). Commands were the pinned Bun executable with `test service`, then `test service/document-codec.test.ts`; no test or timeout setting was changed.

This is an observed test reliability issue, not evidence of corrupted histories or a measured native CPU-budget violation. Concurrent build/verification work was ongoing, so these timings are unsuitable as a product benchmark. A feasible improvement is to give expensive structural tests an explicit test-only allowance and keep meaningful native performance checks separate. Do not weaken assertions or hide the failed run. The supplied earlier frozen full suite genuinely reports **122 / 1,324 green**; my independent full run does not.

The iPhone sustained typing transcript also contains `clock data gave up on requests still in flight at its bound (20 s)` immediately after direction typing, followed by settlement, correct persisted text, zero final in-flight/refused/rejected/limited diagnostics and successful undo/redo. Thus it supports eventual durability and completion, not a claim that typing/saving never waits. This deserves latency measurement under an isolated workload before making a responsiveness SLA; it does not establish lost input.

Optional design work remains: make long history labels more informative about the changed speaker/value, reduce phone audition transport height where possible, and improve navigation through many import lanes. These are recommendations, not new N6 blockers. The intentionally dark studio should not be described as two independently designed light/dark appearances.

## Evidence counts and remaining gate

Evidence cutoff: **2026-11-17 21:00:34 UTC**. I inspected available full functional reports, the strict report's entire available content, native stress summaries/transcripts, relevant interim logs and current captures. I did not wait for running release work.

| Evidence | Result and scope |
| --- | --- |
| Supplied final data log | 122 pass, 0 fail, 1,324 assertions across 27 files |
| Independent full data run | 121 pass, 1 timeout, 1,324 assertions; disclosed above |
| Independent targeted codec rerun | 8 pass, 0 fail, 545 assertions |
| Independent TypeScript | `tsc --noEmit`, exit 0 |
| Final frozen Mac functional log | 51 pass, 0 fail, one iPhone-only skip; all six suites completed |
| Final frozen iPhone functional log | 52 pass, 0 fail; all six suites completed |
| Final native Send | Mac 1 pass; no completed final iPhone Send or final two-host lost-response report available at cutoff |
| Final typing/sustained edits | Two completed host summaries; each 84 actual edits, 585 retained states, expected final values, empty result errors; drain-delay caveat above |
| Scripted PCM/ownership | 30 checks in the supplied reviewed-audio log; supporting evidence, not hardware/acoustic acceptance |
| Large interrupted download | One pass per host on disclosed earlier fingerprints, not final-frozen acceptance |
| Strict final iPhone verify | **Pending**: log contains fingerprint, estimate and keyboard-minimization notice only; no final workflow/layout/largest-text/relaunch report |
| Separate-workspace build | **Pending**: final repro log reaches compilation, with no completed build report available |

Current Mac takes, note, Arrange and whole-hour history captures support the revised desktop hierarchy, readable enabled controls and discernible envelopes. The prior full-keypad iPhone capture shows the actual keypad and Done affordance, but is historical coverage; final functional logs still disclose minimized software keyboards. Neither replaces fresh final phone visual/accessibility evidence.

**Remaining gate:** read the completed strict iPhone report including findings and relaunch; obtain final phone captures and complete native Send/lost-response reconciliation on both hosts; finish and document the separate-workspace build; complete reviewed-service deployment smoke and the new AppDrop trial; reconcile all independent final reviews and any implemented-scope findings. Do not infer success from a running process, a partially written log, historical fingerprints or exit status alone.

N7 providers/assistant/proposals, N8 durable cloud sync and conflict audition, and N9 pronunciation/music/production-quality work remain planned scope. No provider credits were spent by this review. **Implementation recheck: no new demonstrated P1/P2 blocker. Milestone verdict: N6 remains open until the evidence gate above is complete.**
