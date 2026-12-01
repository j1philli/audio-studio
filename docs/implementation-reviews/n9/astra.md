# Astra — independent cumulative N9 review

Review target: frozen manifest `.tools/n9-review-source.json`, SHA-256 `a81a7f672eecaf705022e45bf04eed612bb63018e7834ef5670a57dff2f31f28`, 285 first-party files. Source fingerprint verified at entry and again at completion. Acceptance-log cutoff: **2026-11-18 18:08:55 UTC**. N8 is released build 11; this is a review of unreleased N9, not release approval.

**Disposition: request changes for three reproducible P2 defects.** No P0/P1 security, unauthorized paid dispatch, or destructive loss of referenced recordings was demonstrated. Pending acceptance work is listed separately and is not counted as a source defect. Backward compatibility is not required for these fixes.

## Findings

### A1 — P2: MCP rejects the per-passage controls it advertises

**Location:** `service/server.ts:227`; advertised schema at `service/server.ts:145`; working downstream schema at `service/takes.ts:6`.

**Trigger:** Call MCP `request_line_retake` with otherwise valid arguments and `options: {temperature: 0.5}` (or any other provider control). The tool list explicitly advertises this field. The tools/call handler parses a strict object that does not contain `options`, before calling `Takes.request`.

**Evidence personally reproduced:** An isolated in-process `createService().fetch()` JSON-RPC request returned HTTP 200 containing an SSE JSON-RPC error `-32603`, Zod `unrecognized_keys`, key `options`. Mock provider-call count was **0**. This failure occurs before episode lookup, so no real episode or provider is needed to reproduce it. REST/downstream retake parsing already supports bounded options; the MCP wrapper prevents reaching it.

**Impact:** Agents using the advertised tool cannot request N9 per-passage control overrides. Dropping the field makes the request run with different controls than intended. Native UI coverage does not cover this protocol mismatch.

**Minimal fix:** Share the bounded retake input schema between the MCP and REST/downstream paths, adding episode identity at the boundary. Add one in-process MCP test that submits controls, verifies their retained immutable take snapshot, and confirms the recurring cast is unchanged. Also verify repeat-key recovery with the same controls and rejection of changed controls.

### A2 — P2: Send discards music fade and ducking metadata

**Location:** `studio/app.ts:289`; receiving validator `service/production.ts:15`; portable pending-delivery schema `studio/sync-format.ts:14–15`.

**Trigger:** Add music with a fade/duck envelope, capture a Fix/Praise note, and prepare/send the review package. `stageReview` explicitly maps each segment to id, speaker, text, assetId, time/source bounds and gain. It omits `role` and `mix`, including fade and duck parameters. The strict receiving and portable-pending schemas also omit them.

**Evidence personally reproduced:** In-memory project with `role: 'music'` and `mix: {fadeIn: 1, fadeOut: 2, duck: {floor: .25, attack: .2, release: .6}}`; `captureNote` and `prepareReview` both succeeded. Inspection of `review.pending.payload.timeline.clips[0]` showed neither `role` nor `mix`. No request was sent over the network.

**Impact:** The recipient of a successful Send cannot reconstruct the music mix underlying the feedback from that delivery. A gain-only reconstruction differs at the fades and under speech. This is a cross-layer contract omission, not evidence that local note audition or complete cloud-document sync loses the envelope: those paths retain document context. Separately shared cloud history can provide richer context, but ordinary Send does not itself supply that missing envelope/context.

**Minimal fix:** Include validated role/envelope fields throughout the delivery contract and portable pending package. Bind notes to the retained heard revision/context when it differs from the currently sent timeline, rather than implying that the current mix is necessarily what was heard. Test a music note through prepare, send, lost-reply recovery and pending-package sync; assert the recipient can recover the same envelope and source ranges. Existing gain-only Send checks do not establish this.

### A3 — P2: “Last 3” can retain fewer than three unused alternatives

**Location:** `studio/retention.ts:6`; user promise at `studio/app.contract:4185` (“Saved or referenced takes are kept in addition to this count”).

**Trigger:** Have five downloaded takes for one passage, all older than a day, ordered oldest to newest 1–5. Take 5 is adopted/referenced; takes 1–4 are unused. Choose Last 3 and prune. `recent` is selected from all downloads before original/adopted/reference protection is applied.

**Evidence personally reproduced:** Calling `candidateRetention` with that fixture, `keep=3`, and take 5 in `protectedPaths` returned candidates **1 and 2** for deletion. It retains unused takes 3 and 4 plus protected 5. To honor the displayed policy it should retain unused 2, 3, 4 in addition to protected 5, deleting only 1. If the three newest downloads are all protected, the same ordering can remove every older unused alternative.

**Impact:** Unreferenced offline alternatives are removed more aggressively than the chosen policy promises. Protected audio itself remains protected; this is not a claim of referenced-history deletion. The user may unexpectedly need network access to compare a take that should have remained downloaded.

**Minimal fix:** Compute hard protections first, then choose the newest N otherwise eligible unused alternatives per passage, unioning protection across shared paths. Preserve the one-day safety rule and Everything semantics. Add fixtures with newest protected takes, not only old protected takes; verify shared-path protection as well.

## Independent scope and checks

I read the production plan, execution roadmap and current implementation-status document before reviewing. I did not read another N9 review. This was a cumulative cross-layer review, not an incremental review restricted to recent changes. I personally traced the following areas; this statement does not claim that every line of every test or the 5,582-line contract received identical scrutiny.

| Layer | Personally examined and assessment |
| --- | --- |
| Studio UI/controller | `app.contract` route/action definitions and voice, pronunciation, retention, passage-control and music surfaces; `app.ts` launch/edit/review/retake/export/sync/quality flows; navigation, listening and workspace modules. Assessed persistent transport, passage ownership, Back behavior, and source-qualified actions. |
| Data/history/sync | Model, document codec, review/audition, proposals, arrangement, sync format/history/merge/review/client/apply/workbench and their history/context identities. Retained heard context is materially stronger than a timestamp alone. A2 is the narrower delivery boundary omission. |
| N9 domain features | Takes, model/passage controls, voice workshop, pronunciation evidence/audio/bindings, music, mix controls/preview, retention, quality and playback index. Reviewed original-versus-alternative identity, immutable control capture, pronunciation selection/conflict behavior and crop-aware envelope construction. |
| Native audio/transfer/cache | All six Apple audio modules: AudioEngine, AudioCache, AudioQuality, LiveAudio, StudioAudio and SyncAudio, including render ownership, streaming/buffering, normalization, cache protection, bulk media checks, transfers and cancellation. Reviewed indexed active-clip behavior and fresh existence checking against related tests. No additional reproducible native defect established. |
| Service/provider/security | Server routes/MCP scopes; production/takes/agents/approval; agent tokens; Fish voice/schema/uncertainty flows; creative resources, music and pronunciation audio; public upload/download; media; sync APIs; Store; workers. Reviewed provider coordinator/runtime/jobs/journal/config/lease/recovery and speech/transcription/research/assistant implementations. Checked bounded inputs, local ownership and durable uncertain outcomes rather than assuming an HTTP timeout authorizes retry. A1 is the confirmed MCP inconsistency. |
| Tests and tooling | Read targeted tests for agent API, music workflow, retention/controller, Fish voice, playback index and native bulk-media behavior, plus native-production and real-session drivers. Inspected acceptance summaries once at cutoff. Ran only three small isolated probes; did not rerun the full suite. |
| Build/deployment/docs | Read package scripts/dependencies, Dockerfile, app platform configuration, Coolify/ingress configuration and bundle/deploy scripts against plan/status claims. No build, deployment or packaging execution performed. The separate-checkout/container/AppDrop gates remain necessary. |

The isolated probe script was `/tmp/n9-astra-probe.ts`; its temporary service database was removed. It used an explicit dummy bearer token, empty provider-key configuration, a mock Fish client and in-memory project storage. It made zero provider calls and did not listen on a network port. No credentials were read, no bundled WAV was registered, no native UI was driven, no build was run, and PID 11595 was not manipulated. Only this report was written in the project.

## Consent, evidence and audio usability

Owner attestation and actual-speaker verification are distinct in the reviewed flow. The voice workshop makes the exact challenge sentence and the requirement for the speaker's own recording visible. I did not treat `verification_required: false` alone, local system speech, a successful clone submission, or owner permission as affirmative Fish identity verification. Uncertain clone submission must remain unresolved unless provider evidence resolves it; the inspected durable-operation flow preserves this distinction. Tests use mocked schemas/responses and cannot establish current live-provider acceptance or a human identity.

Pronunciation evidence retains alternatives and explicit selection rather than silently converting a research answer into fact. The sourced reference A/B, offline persistence and conflict paths have dedicated evidence. Those fixtures establish wiring and persistence, not dictionary accuracy or live research quality. Per-passage control snapshots avoid mutating recurring show cast; A1 prevents an MCP caller from using this otherwise implemented capability.

The combination of a persistent transport, passage-local edits/takes, Fix/Praise capture, heard-version replay and reversible history gives the application a coherent audio-first workflow. I inspected the existing score/take captures and current `navigation-n9-pronunciation-ios.png` and `navigation-n9-voice-macos.png` directly. The pronunciation screen clearly distinguishes A (selected passage) and B (sourced reference), and keeps the source link visible. Voice verification copy avoids presenting synthetic reference audio as a verified speaker.

**Design feedback, not a proven functional defect:** The Mac voice form still exposes “Reference input” / `audio_url` and a generic “Use model default” control without much local explanation in the captured viewport. Live-schema fidelity is valuable, but field descriptions and purpose-specific labels would make it easier to understand what will be uploaded and why. Retain an advanced escape hatch for unfamiliar schema shapes. The phone pronunciation card places its selection and source evidence above the persistent transport; longer evidence and multiple alternatives deserve a separate scroll/large-text pass. Static captures do not prove touch, keyboard or accessibility usability.

## Acceptance snapshot and limitations

Read log tails once at the stated cutoff; did not poll or wait for the coordinator:

- `.tools/n9-review-data.log`: **324 pass, 0 fail, 4,705 assertions across 99 files**. Types log contains `tsc --noEmit` with no diagnostic. These are supplied-run results, not my own full-suite execution.
- Mac full native log ends in successful navigation, passage, quality, review and sync groups. Audio log includes streamed/export equivalence, normalization concurrency, bounded source cache and ten ownership checks; cache log reports active mix/conversion/export/original protection and fresh batched deletion detection. Quality prototype log reports measurement and cancellation checks passed.
- Mac and iPhone pronunciation logs report reference A/B, offline retention and conflict success. Controls, retention, voice and music logs report success, with mocked or zero paid provider calls. Voice logs explicitly say identity verification was mocked only.
- Mac real-session log reports **2,099.75 seconds, 400 clips, 16 distinct recordings/hashes, 92,598,975 measured frames**, edits/undo-redo/note and advancing playback. This supports whole-session measurement of a roughly 35-minute arrangement. It does not establish 35 minutes of uninterrupted listening, 400 unique decoded recordings, or human-speaker identity.
- Original iPhone real-session log ends at the quality-driver failure described in the brief. The corrected quality retry now shows navigation Back, successful quality action, empty `qualityError`, `qualityStatus.current=true`, and RMS **−22.2503152782036 dBFS**. It is evidence of a successful corrected quality result; the retry tail does not independently print the whole-session frame count.
- `.tools/n9-review-large-ios.log` at cutoff contains failure output (`native drive exit 1`, wrong final state/clip count, timing/revision/navigation assertions). The trace reaches removal and then an extra Back. This requires driver/result diagnosis; I have not established a product source defect from these cascading assertions. Large-iPhone timing acceptance is therefore **not accepted here**.
- `.tools/n9-review-delivery.log` and `.tools/n9-review-verify-ios.log` are **absent at cutoff**. The four Send/lost-reply variants and strict verification are not claimed complete. The frozen finishing script uses `set -eu`, so an earlier failure can prevent later commands from executing.

No live Fish/OpenAI/Grok compatibility, paid billing outcome, speaker identity or subjective listening-quality verdict was tested by me. No fresh heap profile was collected. The bounded native ring/source cache and indexed playback implementation are encouraging, but the real-session fixture's 16 distinct sources does not exhaust unique-source/cache churn or long-form heap behavior. Existing native bulk-media and race tests are useful evidence; they do not substitute for the remaining large-device run.

AppDrop 12, a separate-workspace build, container/deployment smoke, completion of the delivery/strict-device checks and any post-fix reruns remain acceptance work. Their pending status is not itself a fourth source finding. Re-review the changed boundaries after fixes, retain the cumulative evidence, and do not label N9 released on this report alone.
