# N7 independent cumulative Astra review

## Verdict

**Changes requested before N7 closure.** Three implemented-scope defects are confirmed below: one durable recovery failure and two workflow defects. The pending acceptance work is independently a reason not to declare the milestone released; it is not evidence that these source defects occurred in the native runs.

Reviewed independently across native UI/navigation/audio, local documents/history/review delivery, service/production/takes, provider adapters, MCP/authentication, spending/worker ownership/recovery, tests and packaging/deployment. No peer N7 reports were read, no delegation was used, and no production, test, vendor or index changes were made. This report is the only repository write. No native drive/build, deployment, network/provider operation or secret read was performed.

## Frozen source and evidence cutoff

At review start, both `.tools/n7-packaging-source.json` and `docs/implementation-reviews/n7/source.json` had SHA-256 `bd6afd048cc8b8c01ace12c93037ec92d144cc093155f6fc8bcdcd8d9b68de93`. All **181** file entries were independently hashed and matched. End verification is recorded below.

I first read `docs/EXECUTION-ROADMAP.md`, `docs/implementation-reviews/n7/gate.md` and `docs/implementation-reviews/n7/in-progress.md`. N6 is the staged baseline; N7 is the unstaged/new change set. The evidence cutoff is the supplied gate/in-progress record plus a single read of the existing candidate data/types/Mac logs and container smoke record during this review. I did not poll active acceptance processes or promote pending work to passed.

Directly read evidence: candidate tests report **217 passing, 0 failing, 2,127 assertions**; the types log is empty; the seven Mac summaries total **57 passing, 0 failing, one platform skip**. The container record reports Linux ARM64, networking disabled, no provider keys, zero budgets, healthy settings, and `productionDeployed: false`. These are existing coordinator results, not tests I reran.

The earlier native manifest `047e887…` and current packaging manifest `bd6afd…` are deliberately different. Dockerfile and bundle-recipe changes do not invalidate byte-identical client/service/dependency behavior evidence, but the earlier strict command refusing an obsolete manifest is not a successful current verification. Full current iPhone/strict, current final agent/model/Send fixtures, separate-workspace build completion, software-keyboard acceptance, deployment and AppDrop remain pending at this cutoff. Public N6/build 9 is not N7 delivery.

## Confirmed findings

### A1 — P1: successful normalization can leave paid audio permanently outside recovery

**Paths:** `service/providers/runtime.ts:38–45`, `service/providers/openai-speech.ts:51–57`, `service/providers/recovery.ts:11–20`; completion occurs later in `service/providers/worker.ts:40–46`.

The xAI sink writes the final WAV, replaces the durable raw receipt with `artifact: normalized`, and deletes the raw download before returning to the worker. Recovery accepts only `artifact: raw`. OpenAI similarly writes the final WAV and checkpoints `status: completed` / `stage: artifact-ready`, then deletes PCM before the worker commits task completion. Its recovery unconditionally stats the PCM file. Neither recovery branch recognizes a complete normalized WAV.

**Reproduction:** interrupt the process after the adapter cleanup and before `TaskJournal.complete`. Startup turns the still-submitting task into `needs_review`. Choose Recover retained audio. The paid recording is present as `<task>.wav`, but xAI rejects its normalized receipt; OpenAI fails on the absent PCM. The xAI failure also occurs immediately after the normalized checkpoint even if raw cleanup has not run yet.

**Independently reproduced:** with the pinned Bun, an in-memory TaskJournal, a disposable `/tmp/astra-n7-*` directory and a copied bundled WAV, I constructed the exact durable post-normalization states, invoked `recoverInFlight`, then invoked the real `recoverProviderArtifact`. xAI returned “No complete downloaded artifact is confirmed”; OpenAI returned `ENOENT` for `provider-<id>.pcm`. No ffmpeg/native build/provider call was needed: both paths reject before processing. The disposable directory was removed.

**Impact:** a completed paid performance cannot become a take through the implemented recovery action, and its reservation stays held. A user is directed toward provider reconciliation despite already possessing the complete audio. This contradicts N7's implemented complete-artifact recovery, rather than asking for N8 synchronization.

**Fix:** retain raw/PCM and its usable completion receipt until the fenced journal completion succeeds, then clean up; and/or introduce a durable normalized-artifact receipt containing stable task/provider/response identity plus validated file identity/metadata. Recovery must validate that normalized artifact and publish it under ownership without resubmission or releasing billing. Preserve the original xAI request identity when checkpointing normalized output. Add crash-injection tests after normalization, after each cleanup, and immediately before journal completion for both providers.

### A2 — P2: timing-proposal comparison cannot audition a distant destination

**Paths:** `studio/proposals.ts:66–75`; per-change UI actions in `studio/app.contract:2720–2727`; existing distant-change test in `service/providers/proposals.test.ts:56`.

Even the per-passage comparison takes the union of the clip's before/after extents, starts at the earliest extent, and truncates to the first 20 seconds. When an operation moves a passage more than 20 seconds forward, the proposed destination is outside every available comparison window. Moving backward produces the converse omission on the original side. A sufficiently long changed passage also has an unreviewable tail through this comparison surface.

**Reproduction / independent pure probe:** start from `makeProject()`, propose moving clip `1` from 0 seconds to 120 seconds while preserving its source range, and call `proposalAudition(openDocument(project), proposal, before, "1")` for both sides. Both returned window start 0 / duration 20. Before contained clip 1 at its old position; After contained **no clip 1**. The operation is valid and can be accepted. The root comparison has the same limitation; there is no whole-proposal audition action on this screen.

**Impact:** the user can hear the gap left behind but cannot evaluate the new placement, overlap or surrounding dialogue before accepting. Separate actions for distant *different* clips do not solve a distant move of the *same* clip. This directly affects the implemented timing planner and proposal review workflow.

**Fix:** expose source and destination listening windows for timing changes, each comparing A/B at the same absolute interval; provide selectable subsequent windows or a whole-proposed-version option for long changes. Retain parked episode ownership and matching A/B positions. Test forward/backward moves beyond 20 seconds and long changed passages; assert that every changed extent is reachable before acceptance.

### A3 — P2: cancelling a request leaves no native way to request the same work again

**Paths:** `studio/app.ts:418–426`, `studio/proposals.ts:78`, `service/providers/coordinator.ts:19–27`, `service/providers/journal.ts:132–139`, receipt actions in `studio/app.contract:2666–2675`.

Native transcription keys depend only on project identity, provider/recording and client identity; assistant keys similarly depend on the unchanged prompt and state. The coordinator correctly replays the immutable prior task for that key, including terminal cancellation. The native receipt offers cancellation for queued work but no explicit fresh attempt for cancelled work.

**Reproduction:** queue a transcription while the worker is occupied, open its receipt, Cancel before submission, then return and Transcribe the same recording with the same provider. The handler reports success but retrieves the cancelled task. No new task runs. A cancelled assistant request behaves the same unless the user changes the prompt or audio state. Transcription has no prompt field to change, leaving an unrelated audio edit or different provider as a workaround.

**Independently reproduced:** an in-memory journal/coordinator probe queued a task, cancelled it and queued the identical native-style intent. Result: `sameTask: true`, `status: cancelled`, `charged: 0`. Native routing/key generation and absence of a retry control were verified from source; I did not drive the native UI.

**Impact:** cancellation is effectively permanent for that native request identity, even though it explicitly means no submission occurred. Fixing credentials after a definite rejection has the analogous same-key limitation. This is a current workflow problem, not a request to automatically retry uncertain paid work.

**Fix:** keep exact replay semantics for transport retries. Add an explicit “Request again” action for safely cancelled/definitely rejected tasks that persists a new attempt identifier before submission and reuses that identifier across lost replies. Retain old receipts. Never silently mint a new attempt for `needs_review`. Add a native-source integration test covering cancel → request again → lost acknowledgement.

## Inferred risks and test/evidence objections

These are **not additional reproduced defects**:

- The fenced worker tests verify database status and late adapter results using synthetic adapters. Real dollar adapters write final artifact paths before the worker's final ownership guard (`runtime.ts:40`, `openai-speech.ts:53`). A suspended predecessor resuming during successor artifact recovery deserves a file-publication race test. Fish and the explicit recovery path already demonstrate the safer worker-specific staging plus guarded rename pattern. I have not reproduced conflicting bytes, and do not claim the existing lease tests prove this race safe or unsafe.
- Current recovery tests cover retained raw xAI input and partial/unconfirmed OpenAI rejection. They do not cover A1's completed normalized state. The distant proposal test covers separated gain changes, not A2's moved destination. Green counts therefore do not address these findings.
- Provider tests use injected transports, synthetic events and bundled audio. I did not consult external provider endpoints/docs because this review prohibits network calls. Model availability, current wire compatibility, actual pricing, expressive fidelity and real response shapes remain live-validation questions, not source defects established here.
- No additional full test suite was run while native suites/builds were active. My probes were lightweight, local, with in-memory SQLite and disposable scratch data only. Existing suites and captures cannot establish physical-device acoustics or latency.
- Do not close acceptance based on a running process or stale capture. Read the current strict/final fixture/build/deployment outcomes once the coordinator completes them and bind their provenance to the actual manifest. This is ordinary pending acceptance, not a fabricated blocker requiring migration work.

## Cumulative implementation assessment

The important foundations are substantive. Project identity includes the episode source, revision and actual edit contents; proposal application validates the whole plan and keeps one history receipt, and retries recover that receipt without replaying an edit after Undo. The codec retains branch/parent and approval metadata while pooling layouts and waveform data. Project locks, exact text caches and source checks guard document saves and activation; missing audio is surfaced and repair retains edit identity. Review delivery uses immutable packages and retained receipts rather than treating a lost reply as proof of rejection.

The native audio engine shares its mix kernel between live playback and export, normalizes local recordings, bounds open files, and keeps file I/O off the render callback. The live owner uses intent tickets, source/revision guards, a bounded ring and explicit interruption behavior. Proposal/take/history audition uses that owner and parks the episode rather than adding a second player. I found no new independently confirmed Swift defect in this review. This is source inspection, not an acoustic certification.

Service generation reserves mixed provider budgets transactionally before starting lines, pins cast snapshots and joins dollar speech to the recording/take graph without spending Fish credits. Owner key settings use authenticated encryption and revision checks; opaque agent credentials are hashed, scoped, expiring and checked for tool calls. Agent credentials are excluded from owner REST settings, and MCP has explicit access rules plus origin/Host handling. The worker journal separates execution from billing and never automatically resubmits an uncertain claimed task. The recovery finding above is a specific hole in that otherwise appropriate structure.

Automatic approval is a retained owner-policy grant with deterministic structural checks, not agent-authored confidence. Current checks are narrow isolated gain reductions; timing, removals and new performances remain manual. Local offline application validates the exact proposal/base, parks native playback and records authorization in history. I do not treat explicitly retained grants surviving later policy changes as a hidden policy bypass: that behavior is disclosed. Cross-device decision reconciliation belongs to N8.

The Dockerfile includes the shared service dependency closure, uses the lockfile and installs audio-processing tools. The bundle recipe derives its source list from COPY instructions and excludes service tests. Deployment remains an external acceptance step; the isolated container smoke is useful evidence of packaging, not proof of public deployment or provider access.

## Design feedback from actual PNGs

I inspected every `navigation-n7-{auto,policy,task,model,provider,assistant,proposal}-{ios,macos}.png`, plus `navigation-n6-release-reviewed-arrange-ios.png` and `navigation-n6-release-reviewed-history-macos.png`.

The Mac library / spoken score / detail layout is a strong, distinctive audio-editing workspace. Speaker-colored waveforms, retained script, one bottom transport and local comparison detail keep editing anchored in the episode. iPhone pushes use recognizable native back/navigation surfaces and keep the transport consistent. The proposal card states its source revision and offers listening actions rather than just approval buttons. History and receipts are useful parts of the workflow, not decorative activity feeds.

Nonblocking improvements, separate from the confirmed comparison defect:

- The iPhone proposal screenshot repeats “Return to episode” in content and transport. These are two routes to the same owner rather than two transports, but one persistent return action would free scarce height for changed passages and decisions.
- The approval sheet exposes a confidence percentage despite the present checker returning only 0 or 1, and a removal toggle despite removal never qualifying. The explanatory copy is honest, but the controls imply useful distinctions that do not currently exist. Present “verified isolated level reductions” as the active capability and disable/mark future controls until an evaluator supports them.
- Dynamic Fish controls preserve the actual schema, which is preferable to invented universal emotion sliders. The raw JSON references textarea and long speaker forms still feel like technical setup. Keep these under Advanced; promote provider-supported voice/delivery controls, clear defaults and concise descriptions as the everyday path. The current images do not demonstrate convenient voice discovery in the native flow.
- Provider receipts correctly distinguish completed execution from reserved billing and retain offline text. Lead with human-readable operation/result, recording or speaker and next action; put raw UUID/protocol fields behind details. The task screenshot spends more visual attention on identifiers than on why the transcription is useful.
- The iPhone provider capture has a truncated title and does not show a software keyboard. It cannot certify keyboard avoidance or prove all settings remain reachable under editing. Use the pending expanded keyboard check for that conclusion, rather than treating this capture as green.

The assistant's existing-audio edit-planner scope is explicit in current source. I am not requesting an autonomous research agent as an N7 fix. “An extra pair of ears” is evocative but should stay paired with the clear limitation that this planner has not listened to the recording.

## Deferred roadmap, not N7 defects

N8: actual cloud/offline branch synchronization, remote heads, conflict audition/publication, cross-device decision reconciliation and uncertain-work reconciliation.

N9: pronunciation research/memory and comparison, music discovery/provenance/usable beds, rendered and perceptual evaluation, capability-led voice cloning, long-input transcription, Last 3/All cache policy and long-form/payload performance. The recorded roughly four-second structural settle at 1,950 clips remains a production-quality follow-through, not something N7 fixed. Real provider quality and physical-device/acoustic acceptance remain distinct from mocked and simulator evidence. No GA/backward-compatibility expansion is requested.

## End integrity verification

End verification: both manifest hashes still equal `bd6afd048cc8b8c01ace12c93037ec92d144cc093155f6fc8bcdcd8d9b68de93`; all 181 listed files still match, with zero mismatches. Only this report was written by the reviewer.
