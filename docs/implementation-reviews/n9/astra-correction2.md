# N9 correction2 — independent Astra review

**Verdict: request changes; incomplete cumulative coverage, not a complete milestone sign-off.** Three confirmed implementation defects remain below. Correction2’s deployment packaging change is reasonable on source inspection and has coordinator-reported container evidence. This review did not finish an individual content review of all 289 first-party paths, so it does **not** satisfy the requested entire-project reviewer gate. The coverage appendix makes that limitation explicit rather than implying that hashing or running tests constitutes review.

Candidate: `.tools/n9-correction2-source.json`, SHA256 `1897539e6089765dc607a3ad9d6518e3aac4ad53fb342a22141948dc0b61fe49`, 289 paths. At both opening verification and final source verification, the manifest matched the supplied digest and all 289 files matched their recorded hashes. Final source verification: **2026-11-18 19:09:51 UTC**, zero mismatches.

I worked independently, without delegation or other reviewers’ reports. I read `docs/N9-PRODUCTION-PLAN.md`, `docs/EXECUTION-ROADMAP.md`, `docs/implementation-reviews/n9/implementation-status.md`, and the permitted parent dispositions in `docs/implementation-reviews/n9/corrections.md`. I read the complete `studio/app.contract` and `studio/app.ts`, including all implemented screen definitions, and all six first-party Swift audio modules. No source, tests, vendor, SDK, index, or git changes; no builds, native driving, deployment, credentials, network/provider calls, or process termination. PID 11595 and the acceptance coordinator were left alone. The only retained write is this report.

## Confirmed implementation defects

### 1. P2 — Offline storage’s “Last 10” changes the display filter, not retention

**Location:** `studio/app.contract:4198` (compare the actual take display control at `studio/app.contract:5322`).

The Offline storage button invokes `setTakeLimit("10")` and derives selection from `takeLimit == 10`. Its neighboring retention buttons use `setRetentionKeep`, while retention planning and pruning use `retentionKeep`. These are intentionally separate persisted settings.

**Reproduction:** With default retention Last 3, select Last 10 in Offline storage. The take display becomes 10, but retention remains 3. The Last 3 retention button and Last 10 display-derived button can both appear selected. A subsequent explicit removal still uses Last 3; eligible older, unprotected alternative downloads beyond three can be removed despite the user's Last 10 selection. Original/protected audio and remote takes remain protected; this is an offline availability/settings defect, not destruction of original audio.

**Fix:** Use `press=setRetentionKeep(10)` and `aria-selected=(retentionKeep == 10)` on this storage control. Add a native regression that changes storage retention to 10, verifies display stays independent, and checks the actual deletion preview/candidates. This finding is directly established by the action bindings; I did not drive the native UI.

### 2. P2 — Listening to a quality finding can omit audio present in the measured mix

**Location:** `studio/app.ts:799`; measurement and current-result identity in `studio/quality.ts` (`qualityPlan`, `signalView`); `studio/audition.ts` (`windowPlan`).

Quality measures `renderSpec(project)` without solo. Its record remains current when the UI solo changes. The quality audition instead calls `windowPlan(project,start,end,solo)`. For a clipping finding caused by overlapping speakers, soloing one speaker then listening to the finding removes another contributor. The audible sample no longer represents the certified full-mix finding.

**Reproduction:** An isolated in-memory review-client probe constructed two overlapping Maya/Eli clips, a valid synthetic clipping record bound to the full `qualityPlan`, and called `buildAudition` for `clipping:0` with solo `Maya`. Result:

```json
{"ok":true,"error":"","measured":[{"id":"1","gain":1},{"id":"2","gain":1}],"audition":[{"id":"1","gain":1},{"id":"2","gain":0}]}
```

This proves the plan mismatch, not a newly performed native PCM measurement. No provider or hardware playback occurred.

**Fix:** Crop the exact measured full-mix plan for quality findings, independent of the editor’s transient solo. Alternatively, make solo part of measurement, record identity, and visible scope consistently. Preserve the corrected independent audition state and review range. Test a current quality record with a nonempty solo and compare all cropped mix inputs, including ducking context.

### 3. P2 — An uncertain candidate retake does not require the separate-work authorization

**Location:** `service/takes.ts:40–42`, enqueue transactions at `:46–50` and `:63–69`; owner restriction at `service/server.ts:227–228`.

The uncertainty guard checks only `line.status`, which is the currently adopted job. Once an original/adopted take succeeded, a subsequent candidate can become `needs_review` while the adopted line remains `succeeded`. A new request key with `confirmUncertain:false` then queues another paid attempt. The MCP owner-only restriction triggers only when the caller supplies `confirmUncertain:true`; an agent with generation scope can therefore avoid that owner authorization in this candidate case.

**Reproduction:** Temporary isolated Store/Production journal, fake Fish tool schema, no worker or transport. Mark original succeeded, request a candidate, mark that candidate `needs_review` to model a lost provider outcome, then request a distinct candidate with `confirmUncertain:false`:

```json
{"adoptedStatus":"succeeded","uncertain":1,"newQueued":1,"additionalReservation":32,"providerCalls":0}
```

The temporary database was closed and removed. The existing global cap still applies; this is a missing uncertainty confirmation, not unlimited spending or a claim of real charges.

**Fix:** In the same transaction that enqueues new work, check unresolved jobs across the line’s candidate takes as well as its adopted job. Require trusted owner authorization for a new separate intent while one is uncertain. Preserve exact immutable-key replays and absent-request fencing. Route/disable the ordinary native Request action accordingly. Cover Fish and dollar-provider candidates, native REST and scoped MCP, plus concurrent arrivals and same-key retries.

### 4. P3 — Ducking instructions contradict the corrected audible-speech behavior

**Location:** `studio/app.contract:4456` and `:4513`.

Both passages say ducking includes muted voices. `mergedSpeech` now excludes muted speakers, speakers excluded by solo, and zero-gain speech. This source-confirmed copy mismatch makes intentional level behavior harder to understand.

**Fix:** Describe ducking as following the timing of audible scheduled voice passages. Retain the accurate warning that this is not speech-amplitude detection.

## Cumulative audio, security, and workflow assessment

The implemented product has a coherent audio-first structure: recurring show/cast and script planning lead to generated passages; performance A/B, local versus cloud adoption, one transport owner, reversible mix edits, notes anchored to heard revisions, proposals, and history form a connected editing workflow. The complete contract exposes native navigation for shows/drafts/episodes, timeline and passage detail, takes, review and receipts, history, sync/conflicts, assistant/provider tasks, pronunciation, transcription, music, voice workshop, quality, storage, and settings. This is a source-level assessment of those screens, not a fresh visual or accessibility certification on macOS or iPhone.

The following correction claims are supported in the inspected implementation, subject to the defects and coverage limits above:

| Area | Independent assessment |
| --- | --- |
| Split bed envelopes | Model/mix plans carry envelope span and offset; slicing preserves the original clock rather than restarting the bed envelope. The focused split/mix tests passed. Native clip-edge ramps remain intentional behavior, not proof that the bed clock restarted. |
| Audible-speech ducking | Committed plans exclude mute, solo exclusions, and zero gain. The copy still says otherwise (finding 4). |
| Last 3 protection | `candidateRetention` excludes hard-protected originals/adoptions/references before selecting the recent alternatives; protected takes do not consume those slots. Same-day file protection remains a disclosed soft limit. The Last 10 screen binding is still wrong (finding 1). |
| Retake identity/recovery | Per-passage options are exposed to MCP and retained in immutable content comparisons. Lost pending keys survive until accepted recovery or transactional absent-key fencing. The separate-work uncertainty guard still misses candidate jobs (finding 3). |
| Voice consent | Inspected native/service flow separates operation-specific upload authorization, conditional claim/cancellation, clone reference and post-prompt verification recording, and retained upload URL identity. Coordinator evidence records two distinct uploads and mock clone/verification. Real identity verification is not established. |
| Heard review portability | Heard window plans and role/mix metadata have bounded Send/cloud schemas. Cloud history maps preserve exact heard revisions and immutable delivery snapshots. These are provenance mechanisms, not a guarantee that every possible external archive has been tested. |
| Transcript binding | Native use binds to retained source identity and verified recording hash, and stale transcript placement is guarded. Current coordinator evidence reports mocked STT, offline use, and no automatic cloud publication. |
| Quality | Native canonical plan hashing and separate audition ownership address the earlier identity/range concerns. Current quality listening still applies editor solo, causing finding 2. Signal checks are not human speech-quality approval. |
| Navigation | Passage More routes and Quality editing are wired in the full contract. Source-qualified navigation and preview parking protect episode ownership. Fresh iPhone interaction evidence was not generated by this reviewer. |
| OAuth and authorization | Callback completes Fish authorization without issuing a new owner session. Agent credentials are hashed, scoped, expiring, and revocable. Owner-only gates and provider reservations are explicit. Candidate uncertainty is the concrete gap identified here. |
| Music/public media | Import resolves the catalog record again and reapplies the supported-license policy. Public HTTPS downloads pin checked public DNS results and validate redirects; media processing is bounded. Catalog metadata is provenance, not independent legal clearance. |
| Sync/history | Immutable content identities, compare-and-set publication, retained divergent branches, immutable delivery context, and transactional absent-request fencing are present. Compact history validates source ranges and retains undo/history metadata. |
| Deployment | Dockerfile installs frozen dependencies, runs as `bun`, provisions owned `/data`, and has `/health`. Packaging keeps local imports bundled, external dependencies locked, bounded inline payload, and short Dockerfile physical lines. The new helper sends the Dockerfile as an HTTP body using the existing default context, avoiding the former large OS argument. Source inspection does not itself prove a deployed environment. |

**Inferred native behavior to investigate, not a reproduced defect:** live gain preview updates native gain while the prepared graph’s speech regions remain fixed. Dragging speech through zero may temporarily leave bed ducking based on the previously committed plan until the edit is committed/reconfigured. I did not perform a native gesture/audio probe, so this is not included in the confirmed findings or used as a separate release blocker.

**Design feedback, not a production defect:** the breadth of tools is useful, but the strongest product path is script → listen → change one performance → hear the episode → review/share. Keep that sequence prominent and move provider receipts, raw model controls, and storage maintenance behind contextual navigation. “Single transport” and revision-aware listening are meaningful innovations only if users always know whether they hear the episode, a candidate, history, or a finding; finding 2 directly weakens that trust. Source review alone cannot judge final visual polish, physical-device touch ergonomics, or subjective audio quality.

The disclosed 3–5 second large structural settlement, soft same-day cache protection, serial non-cancellable render/export, and first-prepare normalization latency remain trial constraints. Their consequences are delayed structural feedback, cleanup freeing less than a chosen count suggests, waiting for an active render before another render, and initial playback preparation delay. I have not reclassified those disclosures or pending acceptance runs as bugs, nor treated them as solved.

## Verification and evidence cutoff

**My isolated tests:**

```text
.tools/bun/bun-darwin-aarch64/bun test service/mix-controls.test.ts service/mix-split.test.ts service/quality.test.ts service/heard-delivery.test.ts
7 pass, 0 fail, 630 expect() calls, 4 files
```

The quality-plan and uncertain-candidate probes described above used in-memory/temporary mock state only. Zero provider calls and zero real spend.

**Coordinator evidence:** I read current correction2 log tails once at **2026-11-18 19:09:14 UTC**. I did not run, stop, poll, or take ownership of that acceptance process. At that cutoff:

- Acceptance log records exit 0 for data (331 tests / 5,335 assertions), types, native audio/cache/quality checks, macOS build, pronunciation, model controls, retention, voice, music, transcription, real-hour, and small macOS workflows.
- Voice log records two uploads and `get_upload_url → create_voice_clone → get_upload_url → verify_voice_clone`, all mocked, with offline use. This is not actual Fish or human verification.
- Real-hour log reports 400 clips, 16 actual distinct recordings, 2,099.75 seconds, playback advancement, undo/redo, review note, offline use, and whole-session measurement. The name “real-hour” is not evidence of a full 3,600-second recording; the logged duration is the evidence.
- Container-smoke tail shows both ordinary and bundled images returning health/console 200 and zero provider calls; the Coolify build tail completes. I did not inspect a running container or execute these checks. Non-root configuration is independently visible in the Dockerfile.
- Separate-workspace attestation reports the same manifest, 94 matching studio files, separate build exit 0, and shared pinned SDK/dependencies. This is coordinator evidence, not my independent rebuild.
- Large macOS logs had no completion result at cutoff: **pending**. No inference of failure or success. I did not reread later results.
- The supplied prior correction1 evidence includes both native builds and broader successful checks. Those are historical supplied results; this reviewer did not rebuild either platform.

Actual Fish execution, human identity verification, provider billing, physical iPhone and Bluetooth behavior remain unverified. None is claimed here, and no new real spend was authorized or performed.

## Coverage record

The manifest was verified in full by hash, but individual content coverage is incomplete. Full app entry-point reading includes every implemented screen definition; that does not mean all helper modules and their tests were reviewed. `service/agents.ts` was substantially inspected, but a truncated import fragment means it is conservatively included among paths without complete individual reading. Binary asset verification is hash-only; no listening or visual inspection of those assets was performed. No third-party vendor/SDK audit was attempted.

The following lists distinguish completed file reading from incomplete/unreviewed content. This prevents this report from being mistaken for the requested full independent cumulative gate.

### Individually read in full (69 manifest paths)

- `.dockerignore`
- `Dockerfile`
- `deploy/coolify.json`
- `deploy/named-ingress.yml`
- `service/agent-tokens.ts`
- `service/approval.ts`
- `service/console.html`
- `service/fish-voice.test.ts`
- `service/fish-voice.ts`
- `service/fish.ts`
- `service/heard-delivery.test.ts`
- `service/media.ts`
- `service/mix-controls.test.ts`
- `service/mix-split.test.ts`
- `service/model-controls.test.ts`
- `service/music-discovery.ts`
- `service/music-library.ts`
- `service/providers/jobs.ts`
- `service/providers/journal.ts`
- `service/providers/lease.ts`
- `service/providers/recovery.ts`
- `service/providers/worker.ts`
- `service/public-audio.ts`
- `service/public-upload.ts`
- `service/quality.test.ts`
- `service/request-again.test.ts`
- `service/server.ts`
- `service/store.ts`
- `service/sync-api.ts`
- `service/sync.ts`
- `service/takes.test.ts`
- `service/takes.ts`
- `service/testing/review-client.ts`
- `studio/AGENTS.md`
- `studio/app.contract`
- `studio/app.ts`
- `studio/arrangement.ts`
- `studio/audition.ts`
- `studio/creative-resources.ts`
- `studio/document-codec.ts`
- `studio/mix-controls.ts`
- `studio/mix-preview.ts`
- `studio/model-controls.ts`
- `studio/model.ts`
- `studio/modules/apple/AudioCache.swift`
- `studio/modules/apple/AudioEngine.swift`
- `studio/modules/apple/AudioQuality.swift`
- `studio/modules/apple/LiveAudio.swift`
- `studio/modules/apple/StudioAudio.swift`
- `studio/modules/apple/SyncAudio.swift`
- `studio/navigation.ts`
- `studio/passage-controls.ts`
- `studio/production.ts`
- `studio/quality.ts`
- `studio/retention.ts`
- `studio/review-audio.ts`
- `studio/review.ts`
- `studio/sync-client.ts`
- `studio/sync-format.ts`
- `studio/sync-history.ts`
- `studio/sync-merge.ts`
- `studio/sync-review.ts`
- `studio/takes.ts`
- `studio/transcription.ts`
- `studio/voice-workshop.ts`
- `tools/coolify_bundle.py`
- `tools/deploy_coolify.py`
- `tools/mix-test/main.swift`
- `tools/source_fingerprint.py`

### No complete individual content review (220 manifest paths)

These paths were hash-verified, not signed off. Some are dependencies reached by inspected code or exercised by tests; that is not complete source review.

- `bun.lock`
- `package.json`
- `service/activation-repair.test.ts`
- `service/agent-api.test.ts`
- `service/agent-tokens.test.ts`
- `service/agents.test.ts`
- `service/agents.ts`
- `service/approval.test.ts`
- `service/artifact-commit.test.ts`
- `service/assistant-draft.test.ts`
- `service/audition-history.test.ts`
- `service/audition-owner.test.ts`
- `service/audition-wave.test.ts`
- `service/audition.test.ts`
- `service/billing-owner.test.ts`
- `service/cast-sync.test.ts`
- `service/common-ownership.test.ts`
- `service/creative-api.test.ts`
- `service/creative-api.ts`
- `service/creative-resources.test.ts`
- `service/delivery-outcomes.test.ts`
- `service/delivery.ts`
- `service/document-cache.test.ts`
- `service/document-codec.test.ts`
- `service/document-flight.test.ts`
- `service/document-incremental.test.ts`
- `service/document-save.test.ts`
- `service/download-repair.test.ts`
- `service/editing.test.ts`
- `service/fish.test.ts`
- `service/history.test.ts`
- `service/integration.test.ts`
- `service/listening.test.ts`
- `service/media.test.ts`
- `service/mix-preview.test.ts`
- `service/music-library.test.ts`
- `service/music-workflow.test.ts`
- `service/native-agent.test.ts`
- `service/native-approval.test.ts`
- `service/native-header.test.ts`
- `service/native-media-batch.test.ts`
- `service/native-production.test.ts`
- `service/native-takes.test.ts`
- `service/navigation.test.ts`
- `service/playback-index.test.ts`
- `service/preflight.test.ts`
- `service/production.test.ts`
- `service/production.ts`
- `service/pronunciation-audio.test.ts`
- `service/pronunciation-audio.ts`
- `service/pronunciation-binding.test.ts`
- `service/pronunciation-cache.test.ts`
- `service/proposal-mailbox.test.ts`
- `service/provider-api.test.ts`
- `service/provider-estimate.test.ts`
- `service/provider-production.test.ts`
- `service/provider-recovery.test.ts`
- `service/providers/assistant-plan.test.ts`
- `service/providers/assistant-plan.ts`
- `service/providers/assistant.test.ts`
- `service/providers/assistant.ts`
- `service/providers/capabilities.ts`
- `service/providers/config.test.ts`
- `service/providers/config.ts`
- `service/providers/coordinator.test.ts`
- `service/providers/coordinator.ts`
- `service/providers/http-result.ts`
- `service/providers/journal.test.ts`
- `service/providers/lease.test.ts`
- `service/providers/openai-speech.test.ts`
- `service/providers/openai-speech.ts`
- `service/providers/pronunciation-research.test.ts`
- `service/providers/pronunciation-research.ts`
- `service/providers/proposals.test.ts`
- `service/providers/realtime-speech.test.ts`
- `service/providers/realtime-speech.ts`
- `service/providers/research-task.test.ts`
- `service/providers/runtime.ts`
- `service/providers/speech-requests.test.ts`
- `service/providers/speech-requests.ts`
- `service/providers/transcription-source.ts`
- `service/providers/transcription.ts`
- `service/providers/worker.test.ts`
- `service/providers/xai-speech.test.ts`
- `service/providers/xai-speech.ts`
- `service/public-audio.test.ts`
- `service/recording-download.test.ts`
- `service/recovery.test.ts`
- `service/retention-controller.test.ts`
- `service/retention.test.ts`
- `service/review-isolation.test.ts`
- `service/server-modern.test.ts`
- `service/shared-approval-cache.test.ts`
- `service/show-resources.ts`
- `service/store.test.ts`
- `service/sync-api.test.ts`
- `service/sync-apply.test.ts`
- `service/sync-audio.test.ts`
- `service/sync-audio.ts`
- `service/sync-client.test.ts`
- `service/sync-corrections.test.ts`
- `service/sync-hash.test.ts`
- `service/sync-history.test.ts`
- `service/sync-merge.test.ts`
- `service/sync-native-source.test.ts`
- `service/sync-review.test.ts`
- `service/sync.test.ts`
- `service/take-asset-cache.test.ts`
- `service/test-project.ts`
- `service/testing/review.ts`
- `service/timing-margin.test.ts`
- `service/transcript-compare.test.ts`
- `service/transcription-groups.test.ts`
- `service/transcription-groups.ts`
- `service/voice-workshop.test.ts`
- `service/workbench.test.ts`
- `service/worker.ts`
- `service/workspace-cache.test.ts`
- `service/workspace-rows.test.ts`
- `service/workspace.test.ts`
- `studio/.vscode/tasks.json`
- `studio/CLAUDE.md`
- `studio/actions.test.contract`
- `studio/app.json`
- `studio/app.tamber`
- `studio/app.test.contract`
- `studio/approval-cache.ts`
- `studio/assets/LAME-LICENSE.txt`
- `studio/assets/icon.png`
- `studio/assets/lame.min.js`
- `studio/assets/maya-alternate.wav`
- `studio/assets/qa-script.txt`
- `studio/assets/trial.wav`
- `studio/assistant-inbox.ts`
- `studio/audition-wave.ts`
- `studio/audition.test.contract`
- `studio/cast-sync.ts`
- `studio/continuity.test.contract`
- `studio/document-cache.ts`
- `studio/document-flight.ts`
- `studio/document-save.ts`
- `studio/episode-project.ts`
- `studio/exact.mjs`
- `studio/fixture.json`
- `studio/listening.ts`
- `studio/music.ts`
- `studio/navigation-guards.test.contract`
- `studio/package.json`
- `studio/passage.test.contract`
- `studio/playback-index.ts`
- `studio/pronunciation-audio.ts`
- `studio/pronunciation-binding.ts`
- `studio/pronunciation.ts`
- `studio/proposal-mailbox.ts`
- `studio/proposals.ts`
- `studio/provider-budget.ts`
- `studio/provider-estimate.ts`
- `studio/provider-tasks.ts`
- `studio/provider-work.ts`
- `studio/quality.test.contract`
- `studio/recording-download.ts`
- `studio/reviewflow.test.contract`
- `studio/script.ts`
- `studio/stable-json.ts`
- `studio/sync-apply.ts`
- `studio/sync-backup.ts`
- `studio/sync-hash.ts`
- `studio/sync-limits.ts`
- `studio/sync-origins.ts`
- `studio/sync-workbench.ts`
- `studio/sync.test.contract`
- `studio/take-fixture.json`
- `studio/tools/cold-link.test.contract`
- `studio/tools/keyboard-done.test.contract`
- `studio/tools/media-history-repair.test.contract`
- `studio/tools/media-repair.test.contract`
- `studio/tools/n2-launch.test.contract`
- `studio/tools/n3-local-notes.test.contract`
- `studio/tools/range-keyboard.test.contract`
- `studio/transcript-compare.ts`
- `studio/workbench-fixture.ts`
- `studio/workspace.ts`
- `tools/audio-test/main.swift`
- `tools/audio_metadata.py`
- `tools/bootstrap.sh`
- `tools/cache-test/main.swift`
- `tools/check_production.ts`
- `tools/check_service.ts`
- `tools/configure_trial_ingress.py`
- `tools/draw_icon.swift`
- `tools/make_fixture.py`
- `tools/make_take_fixture.py`
- `tools/make_workbench_fixture.ts`
- `tools/native-music.test.contract`
- `tools/native-review.test.contract.in`
- `tools/native.sh`
- `tools/native_agent_fixture.ts`
- `tools/native_approval_fixture.ts`
- `tools/native_large_download_fixture.ts`
- `tools/native_media_repair_fixture.ts`
- `tools/native_model_controls_fixture.ts`
- `tools/native_music_fixture.ts`
- `tools/native_pronunciation_fixture.ts`
- `tools/native_provider_owner_fixture.ts`
- `tools/native_real_audio_hour.ts`
- `tools/native_retention_fixture.ts`
- `tools/native_review_fixture.ts`
- `tools/native_stress.ts`
- `tools/native_structural_stress.ts`
- `tools/native_sync_fixture.ts`
- `tools/native_sync_limit.ts`
- `tools/native_sync_scale.ts`
- `tools/native_transcription_fixture.ts`
- `tools/native_voice_fixture.ts`
- `tools/open_fish_signin.py`
- `tools/quality-test/main.swift`
- `tools/sync-audio-test/main.swift`
- `tools/test_audio.sh`
- `tools/test_sync_audio.sh`
- `tsconfig.json`

**Disposition:** fix findings 1–3, correct the ducking copy, and complete the omitted cumulative file review before counting this reviewer as satisfying the entire-project milestone gate. Pending acceptance remains pending; the positive coordinator results do not erase the reproduced defects or the stated coverage gap.
