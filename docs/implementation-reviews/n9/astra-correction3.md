# Astra correction3 cumulative review

**Verdict: cumulative review complete; unconditional milestone gate not passed.** One confirmed P2 audio-workflow defect remains: the fades/ducking graph and its Solo-aware audition can represent different envelopes. I found no additional confirmed P0/P1 defect in the reviewed source. Parent acceptance was still incomplete at the single cutoff, so it is neither a full pass nor an inferred failure. Deployment and real-provider/human/device validation remain unestablished.

This is an independent gpt-6-astra review of the entire correction3 project, not a continuation verdict from the incomplete correction2 review. No subagents, other reviewers’ reports, provider calls, credentials, native builds, UI driving, process termination, or interactions with port 4318 were used. PID 11595 and the parent runner were left alone. The only repository file written by this reviewer is this report; selected tests used their own ephemeral stores and mocked transports.

## Scope and provenance

The frozen manifest `.tools/n9-correction3-source.json` has SHA256 `63baa1ea6629a7d8abf5e726757d83e5768aad841f74393c486cce56e1eebe14`. It matched all **291 paths at start and end**. Final verification used `python3 tools/source_fingerprint.py --manifest .tools/n9-correction3-source.json`, which compares the current inventory as well as file hashes. All paths remained unchanged.

Actual content inspection covered full `studio/app.contract` (5,664 lines), full `studio/app.ts` (984 dense lines), all first-party logic/helpers, all six native Swift implementations, all service/provider/MCP/security layers, all 101 service test files, all contract tests, and all first-party tooling/deployment configuration. Truncated tool output was reread in bounded pieces rather than counted as coverage. Binary assets were inspected by type and metadata. The vendored minified LAME encoder received integration/entry-point/IO/notice inspection, not an independent audit of its entire psychoacoustic algorithm. Hash verification is provenance evidence, not the basis for the content-coverage claim.

Also read `docs/N9-PRODUCTION-PLAN.md`, `docs/EXECUTION-ROADMAP.md`, `docs/implementation-reviews/n9/implementation-status.md`, and parent `docs/implementation-reviews/n9/corrections.md`. Dispositions and parent claims were treated as context, not replacements for source inspection. No other reviewer report was consulted.

## Confirmed current finding

### P2 — Solo changes the audition’s ducking but not the displayed envelope

**Locations:** `studio/mix-preview.ts:3` calls `mergedSpeech(after)` without Solo; `studio/app.ts:505` and `studio/app.contract:1665` do not supply Solo to that preview resource. In contrast, the `mix-current` / `mix-preview` branch at `studio/app.ts:799` calls `windowPlan(snapshot, value.start, value.end, solo)`. `studio/app.contract:4476`–4487 displays the graph beside A/B controls and describes it as the local listening window, without labeling it as a different full-mix envelope.

**Trigger:** place a ducked Music bed underneath a voice passage, Solo the Music lane, open that bed’s Fades & ducking controls, and listen to B. The graph still dips under the excluded voice; the actual Solo plan has no audible speech intervals and does not duck there. The same inconsistency can arise when Solo excludes only some scheduled speakers.

**Independent reproduction:** this read-only in-memory command uses the real planner and mixer-envelope functions; it needs neither a service nor native playback:

```sh
.tools/bun/bun-darwin-aarch64/bun -e '
import {makeProject,renderSpec} from "./studio/model";
import {mixDraft} from "./studio/mix-preview";
import {mixGain} from "./studio/mix-controls";
const p=makeProject();
p.segments.push({...p.segments[0],id:"bed",speaker:"Music",role:"music"});
const d=mixDraft(p,"bed","music","0","0",true,"25","0.2","0.6",0);
const plan=renderSpec(d.project,"Music");
const c=plan.clips.find(c=>c.id==="bed");
console.log({graph:d.path.slice(0,35),speech:plan.speech,
  audibleGain:mixGain(c.mix,1,plan.speech,plan.origin??0,c.start)});
'
```

Observed graph begins `M0.00,58.00 L0.25,58.00 L0.50,58.00` (relative gain 0.25), while `speech` is `[]` and `audibleGain` is `1`. The default fixture voice overlaps this entire opening interval. This confirms a plan/visual discrepancy; I did not claim an acoustic device measurement.

**Impact:** an editor adjusting a bed while soloed can see an apparent 75% attenuation that is absent from the comparison they hear. It undermines the useful promise that the envelope predicts the local A/B result. It does not alter originals, bypass billing, or indicate that the mixer’s Solo behavior is wrong.

**Fix:** choose one explicit listening policy for this workspace and use it consistently. Prefer passing `soloForProject` into the envelope resource and `mixDraft`, then deriving both the graph’s speech intervals and A/B plans from that same effective plan. Include Solo in resource invalidation. Alternatively make both A/B and graph explicitly full-mix comparisons and label them accordingly. Add an overlapping voice/bed regression with Solo enabled, asserting sampled graph values against the same plan’s `mixGain`, plus a Solo change that refreshes the graph. The existing `service/mix-preview.test.ts:2` exercises only empty Solo and cannot catch this.

## Correction3 assessment

- **Uncertain candidates:** `service/takes.ts:33` queries every take on the episode line joined to a `needs_review` job. Both provider enqueue paths repeat the check inside an immediate transaction, after the existing-request check (`:48`–50 and `:65`–67). Exact-key retries still compare immutable text/direction/options and return the prior work without another reservation. This addresses the schema-lookup race and the non-adopted candidate case. MCP rejects the owner flag for scoped callers (`service/server.ts:226`–228); REST retake is behind the owner route boundary. Native uncertainty is computed from all retained candidates (`studio/takes.ts:48`), ordinary request is disabled, and the separate paid action requires an explicit checkbox. Local authorization tests passed for Fish candidates, the lookup race, USD candidates, and MCP/REST ownership.
- **Quality:** `studio/app.ts:799` crops the current measured full mix with empty Solo, preserving its original fade/duck clock and speech context. It labels this “Full measured mix,” while the UI action preserves the review-range state. `service/quality.test.ts` compares the full expected cropped plan, including duck metadata, with editor Solo active. This is distinct from the separate mix-envelope finding above.
- **Retention:** `studio/app.contract:4199` binds Last 10 to `setRetentionKeep(10)`. Take-display count remains separate. Protected originals, historical/heard references, active playback, recent downloads and retained alternatives remain conservatively excluded from deletion. `tools/native_retention_fixture.ts` asserts both `retentionKeep == 10` and unchanged `takeLimit == 3` before pruning.
- **New uncertain native fixture:** the permanent template requires both ordinary and unconfirmed separate actions disabled, then one explicit owner action and checkbox reset. `native_uncertain_fixture.ts` delegates locally to the mocked review-service runner with `--uncertain-take`; that runner seeds the candidate and selects the permanent template. This is meaningful native wiring coverage, but it owns fixed port 4318 and generates a temporary contract, so it must remain serialized with other such runners. It was inspected, not launched here.

Compared the correction2 and correction3 manifests and rechecked the current changed-source paths: `service/quality.test.ts`, `service/recovery.test.ts`, `service/server-modern.test.ts`, `service/server.ts`, `service/takes.test.ts`, `service/takes.ts`, `studio/app.contract`, `studio/app.ts`, `studio/quality.test.contract`, `studio/takes.ts`, `tools/native-uncertain.test.contract.in`, `tools/native_retention_fixture.ts`, `tools/native_review_fixture.ts`, and `tools/native_uncertain_fixture.ts`. All were included in full cumulative content inspection; focused final rechecks traced the changed authorization, plan and control bindings.

## Cross-layer source and API safety

The implementation has coherent safety boundaries: canonical immutable request content, immediate reservation transactions, separate Fish-credit and USD accounting, generation-fenced workers, held uncertainty after ambiguous dispatch, and free retrieval/poll/download recovery rather than automatic paid resubmission. Negative delivery fences prevent a delayed supposedly absent request from arriving after replacement work was prepared. Owner consent is checked at service boundaries, not merely by disabled native buttons.

Fish reference upload requires per-operation owner approval before upload; clone/verification uses retained content-bound references, and post-prompt verification requires a distinct later recording plus explicit attestation. These are consent and workflow controls, not evidence that the speaker’s identity was correctly verified. Provider model names, returned schemas and billing semantics remain locally implemented assumptions until exercised against the actual services.

Reviewed bearer/cookie handling, scoped tokens, OAuth callback, Host/Origin checks, file routes, public media download/upload, media conversion and configuration redaction. The callback does not mint an owner session. Public media retrieval validates destinations and pins public DNS results, bounds redirects/bytes/time, and conversion uses argument arrays. Model proposals are validated data operations, not executable code. I found no new confirmed source-level authentication, SSRF or credential-disclosure defect in these paths; this was not a penetration test or a third-party dependency vulnerability audit.

Offline editing and cloud comparison retain local history, explicit branch/conflict choices and immutable heard plans. Send/cloud packages preserve fade/duck context within bounds; stale transcript/source bindings are checked before consuming work. Native hash verification and piece assembly protect original identity, and recovery preserves displaced bytes. Cleanup is deliberately conservative and fails closed on malformed reference metadata rather than guessing what can be deleted.

The audio kernel uses bounded buffers/file handles and the same envelope clock for live/rendered/cropped plans. Shared native ownership tickets, explicit parking and paused return avoid competing playback owners. Quality measures unclamped signal properties and binds results to a canonical current plan. It is not a pronunciation, pacing or aesthetic quality judgment. Narrow automatic gain-reduction approval likewise does not establish perceptual correctness.

Deployment packaging reads a bounded built bundle into HTTP request-body Docker source chunks, includes console/metadata and frozen public-registry dependencies, and avoids putting the large payload into shell argument substitution. Source installation pins the shared SDK revision; lockfile content and wrapper behavior were inspected. Non-root Docker configuration is consistent for fresh data. An old mounted `/data` owned by root with directory mode 0700 and SQLite mode 0600 cannot be assumed writable merely because the image uses UID 1000. The parent’s stated one-shot ownership migration and verification remain a **rollout prerequisite**, not a current deployed result or a reason to delete data. I did not run the helper or access deployment credentials.

## Native audio-workflow design feedback

The strongest design is the consistent Show → Episode → Passage hierarchy together with one transport, contextual A/B, and a parked paused return. Focusing a passage without seeking, distinguishing listening from adoption, hearing a historical moment before restoring it, and saving the actual heard mix with a note all support audio decisions instead of turning the app into a generic job dashboard. Scoped background edit proposals and source-linked pronunciation references fit this model well.

The confirmed envelope inconsistency is worth fixing because it breaks that otherwise consistent “hear what this control means” workflow. After that, retain the explicit full-mix label on Quality and keep source-reference listening distinguishable from timeline listening. A transcription agreement score should continue to be presented as lexical comparison, not voice verification or naturalness. Attribution should travel with exported audio, as the sidecar/share implementation attempts to do.

The disclosed 3–5 second view settlement around 1,950 clips is a material trial limitation: successive structural edits can feel stalled even when persistence is safe. Reported atomic publication timing should not be substituted for perceived editor responsiveness. The active/same-day cache protection makes its budget soft; a long session can remain above the selected size until protected work ages out. Serial non-cancellable renders/exports and first-normalization preparation can delay an editor’s next listening decision and continue consuming time after they change their mind. These are honest limitations, not solved performance claims. Future work should prioritize cancellable preparation/render queues and clearer queued/busy feedback before adding more controls.

## Test evidence and objections

**Executed independently:**

1. `bun test service/quality.test.ts service/retention.test.ts service/retention-controller.test.ts service/mix-preview.test.ts service/mix-controls.test.ts service/mix-split.test.ts` using `.tools/bun/bun-darwin-aarch64/bun`: **11 pass, 0 fail, 644 assertions**. An earlier identical invocation yielded before its completion result was captured; only the completed rerun is counted.
2. `bun test service/takes.test.ts service/server-modern.test.ts --test-name-pattern 'uncertain candidate|uncertainty discovered|dollar-provider candidate|scoped agent cannot'`: **4 pass, 0 fail, 8 filtered, 22 assertions**. Mocked transports, ephemeral databases; the scoped MCP test used its own ephemeral local port, never 4318. Fixture media conversion is not a native app build.
3. The in-memory Solo/envelope probe above reproduced the finding. It changed no files.
4. Final manifest/inventory check: all 291 paths match the frozen digest.

The service tests include useful races, negative delivery recovery, source identity changes, uncertain charges, stale cloud comparisons and retained-original checks. The Swift tests compare actual sample buffers and exercise clipping before clamping, source offsets, ring starvation, clock continuity and original recovery. Reading those tests does not mean this reviewer executed them.

Important objections remain:

- The graph/A-B test checks shape length/settings and plan metadata but has no nonempty Solo case; the new defect passes it.
- Stubbed native `mediaStatus`, placeholder audio and JSON state assertions establish controller behavior, not playable bytes or audible correctness. “Audition active” or an advancing playhead is not a physical output or Bluetooth proof.
- Native fixture suites use synthetic/system-voice recordings and mock remote decisions. The distinct-source long-session fixture improves on repeating one file, but 16 recordings made with two local system voices do not cover provider artifacts, human verification, or billing.
- `tools/native_real_audio_hour.ts` is explicitly a 35-minute, 400-clip fixture despite its filename. Its `state hatches` is requested but not comprehensively asserted there. Do not elevate its result to a one-hour physical-listening or every-runtime-diagnostic pass. Other dedicated large/structural/kernel tests cover different dimensions.
- All-native/runtime acceptance must finish on the frozen source; a green data suite or successful builds cannot stand in for pending native cases.

**Parent evidence, separately attributed:** the brief reports 336 data passes / 5,361 assertions, clean contract/types, both native builds, focused Mac uncertain-owner/Quality-Solo/Last10 checks, two non-root container smokes, and a separate-workspace incremental rebuild matching all 94 studio files with pinned SDK/dependencies. I did not independently rerun those native/container/rebuild operations.

**Single acceptance cutoff: 2026-11-18 19:46:52 UTC.** Read `.tools/n9-correction3-acceptance-results.json` and `.tools/n9-correction3-acceptance.log` once. Both recorded these 18 stages with exit 0: data, types, audio, cache-compile, cache, quality-compile, quality, build-ios, uncertain-ios, pronunciation-ios, model_controls-ios, retention-ios, voice-ios, music-ios, transcription-ios, quality-ui-ios, real-hour-ios, small-ios. No completed `large-ios` or subsequent stages were recorded. Per the inspected runner, subsequent work includes remaining Mac stages, delivery, all-Mac tests, strict iOS verification and its final fingerprint. Those stages are **pending at this cutoff**, regardless of separate earlier focused successes. The runner was not polled or disturbed.

Paid provider calls remain **0**. Real Fish/OpenAI/xAI quality, human identity verification, physical-device/Bluetooth behavior and real billing are not established. Deployment was not done. This review does not certify those outcomes.

## Coverage record

Coverage was maintained during the review in this report and consolidated here. The sequence was: plans and complete contract; complete controller and core model/mix/review; all native Swift and service authorization/journal; remaining service/provider layers and studio helpers; all service test contents; all remaining native/contract tests, deployment/tooling, lockfile, fixture and binary metadata; changed-source recheck; isolated probes/tests; single parent cutoff and final fingerprint. No first-party helper/test/tool was left as a hash-only inspection.

| Layer | Frozen paths | Inspection |
|---|---:|---|
| Studio TypeScript implementation | 56 | Full content, including all helpers |
| Studio native Swift implementation | 6 | Full content, no native execution |
| Studio main/test contracts | 17 | Full content |
| Service implementation and console | 46 | Full content |
| Service tests | 101 | Full content; only selected execution above |
| Tooling and native test programs/templates | 43 | Full content; native runners not executed |
| Studio assets/configuration | 15 | Text content, vendor integration inspection, binary metadata |
| Root/deployment | 7 | Full configuration and lockfile content |
| **Total** | **291** | Manifest unchanged |

Asset inspection: `trial.wav` is mono PCM16, 24 kHz, 534,864 frames / 22.286 seconds; `maya-alternate.wav` is mono PCM16, 24 kHz, 109,869 frames / 4.577875 seconds. Durations match their JSON fixtures and their documented local system-voice provenance. `icon.png` has a valid PNG signature and 2048×2048 RGBA8 IHDR; its role is application branding. `lame.min.js` exposes the offline `Mp3Encoder`/flush interface, reports LAME 3.98.4, and contained no fetch/XMLHttpRequest/require/eval call tokens in the inspected IO scan. This scan is not a whole-library security proof. Its accompanying notice identifies LGPL/LAME; no legal compliance certification is made.

The exact reviewed inventory follows. Paths are grouped for auditability; the analysis and evidence above, rather than this list, are the substantive review.

### Root and deployment

- `.dockerignore`
- `Dockerfile`
- `bun.lock`
- `deploy/coolify.json`
- `deploy/named-ingress.yml`
- `package.json`
- `tsconfig.json`

### Service tests

- `service/activation-repair.test.ts`
- `service/agent-api.test.ts`
- `service/agent-tokens.test.ts`
- `service/agents.test.ts`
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
- `service/creative-resources.test.ts`
- `service/delivery-outcomes.test.ts`
- `service/document-cache.test.ts`
- `service/document-codec.test.ts`
- `service/document-flight.test.ts`
- `service/document-incremental.test.ts`
- `service/document-save.test.ts`
- `service/download-repair.test.ts`
- `service/editing.test.ts`
- `service/fish-voice.test.ts`
- `service/fish.test.ts`
- `service/heard-delivery.test.ts`
- `service/history.test.ts`
- `service/integration.test.ts`
- `service/listening.test.ts`
- `service/media.test.ts`
- `service/mix-controls.test.ts`
- `service/mix-preview.test.ts`
- `service/mix-split.test.ts`
- `service/model-controls.test.ts`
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
- `service/pronunciation-audio.test.ts`
- `service/pronunciation-binding.test.ts`
- `service/pronunciation-cache.test.ts`
- `service/proposal-mailbox.test.ts`
- `service/provider-api.test.ts`
- `service/provider-estimate.test.ts`
- `service/provider-production.test.ts`
- `service/provider-recovery.test.ts`
- `service/providers/assistant-plan.test.ts`
- `service/providers/assistant.test.ts`
- `service/providers/config.test.ts`
- `service/providers/coordinator.test.ts`
- `service/providers/journal.test.ts`
- `service/providers/lease.test.ts`
- `service/providers/openai-speech.test.ts`
- `service/providers/pronunciation-research.test.ts`
- `service/providers/proposals.test.ts`
- `service/providers/realtime-speech.test.ts`
- `service/providers/research-task.test.ts`
- `service/providers/speech-requests.test.ts`
- `service/providers/worker.test.ts`
- `service/providers/xai-speech.test.ts`
- `service/public-audio.test.ts`
- `service/quality.test.ts`
- `service/recording-download.test.ts`
- `service/recovery.test.ts`
- `service/request-again.test.ts`
- `service/retention-controller.test.ts`
- `service/retention.test.ts`
- `service/review-isolation.test.ts`
- `service/server-modern.test.ts`
- `service/shared-approval-cache.test.ts`
- `service/store.test.ts`
- `service/sync-api.test.ts`
- `service/sync-apply.test.ts`
- `service/sync-audio.test.ts`
- `service/sync-client.test.ts`
- `service/sync-corrections.test.ts`
- `service/sync-hash.test.ts`
- `service/sync-history.test.ts`
- `service/sync-merge.test.ts`
- `service/sync-native-source.test.ts`
- `service/sync-review.test.ts`
- `service/sync.test.ts`
- `service/take-asset-cache.test.ts`
- `service/takes.test.ts`
- `service/timing-margin.test.ts`
- `service/transcript-compare.test.ts`
- `service/transcription-groups.test.ts`
- `service/voice-workshop.test.ts`
- `service/workbench.test.ts`
- `service/workspace-cache.test.ts`
- `service/workspace-rows.test.ts`
- `service/workspace.test.ts`

### Service implementation

- `service/agent-tokens.ts`
- `service/agents.ts`
- `service/approval.ts`
- `service/console.html`
- `service/creative-api.ts`
- `service/delivery.ts`
- `service/fish-voice.ts`
- `service/fish.ts`
- `service/media.ts`
- `service/music-discovery.ts`
- `service/music-library.ts`
- `service/production.ts`
- `service/pronunciation-audio.ts`
- `service/providers/assistant-plan.ts`
- `service/providers/assistant.ts`
- `service/providers/capabilities.ts`
- `service/providers/config.ts`
- `service/providers/coordinator.ts`
- `service/providers/http-result.ts`
- `service/providers/jobs.ts`
- `service/providers/journal.ts`
- `service/providers/lease.ts`
- `service/providers/openai-speech.ts`
- `service/providers/pronunciation-research.ts`
- `service/providers/realtime-speech.ts`
- `service/providers/recovery.ts`
- `service/providers/runtime.ts`
- `service/providers/speech-requests.ts`
- `service/providers/transcription-source.ts`
- `service/providers/transcription.ts`
- `service/providers/worker.ts`
- `service/providers/xai-speech.ts`
- `service/public-audio.ts`
- `service/public-upload.ts`
- `service/server.ts`
- `service/show-resources.ts`
- `service/store.ts`
- `service/sync-api.ts`
- `service/sync-audio.ts`
- `service/sync.ts`
- `service/takes.ts`
- `service/test-project.ts`
- `service/testing/review-client.ts`
- `service/testing/review.ts`
- `service/transcription-groups.ts`
- `service/worker.ts`

### Studio assets and configuration

- `studio/.vscode/tasks.json`
- `studio/AGENTS.md`
- `studio/CLAUDE.md`
- `studio/app.json`
- `studio/app.tamber`
- `studio/assets/LAME-LICENSE.txt`
- `studio/assets/icon.png`
- `studio/assets/lame.min.js`
- `studio/assets/maya-alternate.wav`
- `studio/assets/qa-script.txt`
- `studio/assets/trial.wav`
- `studio/exact.mjs`
- `studio/fixture.json`
- `studio/package.json`
- `studio/take-fixture.json`

### Studio contracts

- `studio/actions.test.contract`
- `studio/app.contract`
- `studio/app.test.contract`
- `studio/audition.test.contract`
- `studio/continuity.test.contract`
- `studio/navigation-guards.test.contract`
- `studio/passage.test.contract`
- `studio/quality.test.contract`
- `studio/reviewflow.test.contract`
- `studio/sync.test.contract`
- `studio/tools/cold-link.test.contract`
- `studio/tools/keyboard-done.test.contract`
- `studio/tools/media-history-repair.test.contract`
- `studio/tools/media-repair.test.contract`
- `studio/tools/n2-launch.test.contract`
- `studio/tools/n3-local-notes.test.contract`
- `studio/tools/range-keyboard.test.contract`

### Studio TypeScript

- `studio/app.ts`
- `studio/approval-cache.ts`
- `studio/arrangement.ts`
- `studio/assistant-inbox.ts`
- `studio/audition-wave.ts`
- `studio/audition.ts`
- `studio/cast-sync.ts`
- `studio/creative-resources.ts`
- `studio/document-cache.ts`
- `studio/document-codec.ts`
- `studio/document-flight.ts`
- `studio/document-save.ts`
- `studio/episode-project.ts`
- `studio/listening.ts`
- `studio/mix-controls.ts`
- `studio/mix-preview.ts`
- `studio/model-controls.ts`
- `studio/model.ts`
- `studio/music.ts`
- `studio/navigation.ts`
- `studio/passage-controls.ts`
- `studio/playback-index.ts`
- `studio/production.ts`
- `studio/pronunciation-audio.ts`
- `studio/pronunciation-binding.ts`
- `studio/pronunciation.ts`
- `studio/proposal-mailbox.ts`
- `studio/proposals.ts`
- `studio/provider-budget.ts`
- `studio/provider-estimate.ts`
- `studio/provider-tasks.ts`
- `studio/provider-work.ts`
- `studio/quality.ts`
- `studio/recording-download.ts`
- `studio/retention.ts`
- `studio/review-audio.ts`
- `studio/review.ts`
- `studio/script.ts`
- `studio/stable-json.ts`
- `studio/sync-apply.ts`
- `studio/sync-backup.ts`
- `studio/sync-client.ts`
- `studio/sync-format.ts`
- `studio/sync-hash.ts`
- `studio/sync-history.ts`
- `studio/sync-limits.ts`
- `studio/sync-merge.ts`
- `studio/sync-origins.ts`
- `studio/sync-review.ts`
- `studio/sync-workbench.ts`
- `studio/takes.ts`
- `studio/transcript-compare.ts`
- `studio/transcription.ts`
- `studio/voice-workshop.ts`
- `studio/workbench-fixture.ts`
- `studio/workspace.ts`

### Native Swift

- `studio/modules/apple/AudioCache.swift`
- `studio/modules/apple/AudioEngine.swift`
- `studio/modules/apple/AudioQuality.swift`
- `studio/modules/apple/LiveAudio.swift`
- `studio/modules/apple/StudioAudio.swift`
- `studio/modules/apple/SyncAudio.swift`

### Tools

- `tools/audio-test/main.swift`
- `tools/audio_metadata.py`
- `tools/bootstrap.sh`
- `tools/cache-test/main.swift`
- `tools/check_production.ts`
- `tools/check_service.ts`
- `tools/configure_trial_ingress.py`
- `tools/coolify_bundle.py`
- `tools/deploy_coolify.py`
- `tools/draw_icon.swift`
- `tools/make_fixture.py`
- `tools/make_take_fixture.py`
- `tools/make_workbench_fixture.ts`
- `tools/mix-test/main.swift`
- `tools/native-music.test.contract`
- `tools/native-review.test.contract.in`
- `tools/native-uncertain.test.contract.in`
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
- `tools/native_uncertain_fixture.ts`
- `tools/native_voice_fixture.ts`
- `tools/open_fish_signin.py`
- `tools/quality-test/main.swift`
- `tools/source_fingerprint.py`
- `tools/sync-audio-test/main.swift`
- `tools/test_audio.sh`
- `tools/test_sync_audio.sh`
