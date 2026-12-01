# Astra — independent cumulative N6 review

## Verdict

**Changes required; N6 is not closed.** The cumulative project has a credible native editing foundation, but the known cold-load CPU failure remains, history can audition the wrong interval, and the supplied captures expose unresolved visual problems. The current full native gates have not completed in the evidence I inspected. This verdict does not require backward compatibility or completion of N7–N9 before N6.

I read `gate.md` first and did not read another N6 review. I inspected the cumulative app/data/controller/Contract sources, Swift playback/import/export implementation, service/store/jobs/Fish/MCP implementation, deployment/bootstrap configuration, tests, roadmap, logs and supplied native captures. I made no app, SDK, test or deployment changes and did not drive a device, build, contact a provider, read credentials or submit feedback.

Frozen fingerprint independently reproduced: `3b5d7c1ab3e0a00cc72a5641eb1b103eba8ae49a372bd4523e5cd3d0db9fc479`. All 97 entries in `.tools/n6-polished-source.json` matched their files during this review.

## Findings requiring resolution for the implemented slice

### A1 — P1: cold history hydration exceeds the native CPU budget; fixing only waveform construction is insufficient

**Evidence:** `.tools/n6-polished-scale-mac.log:80–82` explicitly reports navigation using 108 ms CPU against 100 ms and retrying after 250 ms. This is the already disclosed finding, not a newly discovered independent failure. Subsequent successful editing does not erase it.

`studio/app.ts:17–29` reads, decodes, parses and expands all states synchronously before returning navigation data. `studio/document-codec.ts:23–37` performs per-state reference expansion, duplicate checks and allocations without yielding. Concurrent initial resources can enter reads before any one populates the completed cache. On writes, `studio/app.ts:35–37` synchronously packs/stringifies the entire retained history and deletes the cache; the next resource cycle must reconstruct it again. `studio/app.ts:118–121` additionally flattens assets across every state for audition validation, including repeated references, in one turn.

**Fix:** coalesce in-flight reads for the same storage/file version; keep the actual-file reread semantics that detect equal-size external changes. Yield while expanding/validating state references and packing history. Cache unique asset indexes rather than flattening every historical asset array per audition. Do not assume a yield after `JSON.parse` bounds the parse itself: measure its separate cost and introduce a segmented representation/native parse boundary if necessary. Install the just-written document in the cache against its exact serialized text. Avoid stale-cache installation when a concurrent write wins.

**Acceptance:** cold start, navigation, volume commit, undo, archive/reopen and first history audition at 600 clips/501 states on both hosts without overrun/retry. Include concurrent hydration and an external same-size replacement. Retain the 2,000-clip storage test as structural evidence, not a native performance promise. My Bun run reported 264 ms for the 2,000-clip pack/stringify/parse/unpack roundtrip; this aggregate is not a native per-turn measurement.

### A2 — P2: “Before” can omit the audio removed by the selected history edit

**Location:** `studio/app.ts:137–140`, `savedAudition`.

The common start is clamped to the shorter of the before/after project durations before applying the 20-second cap. Removing a distant tail clip shortens the after-project enough that the before window ends well before the removed clip.

**Independent in-memory reproduction, using the real `answer('buildAudition', ...)`:** create clips at 0–5 s and 100–105 s, commit removal of the second clip, request revision 1 `history-before` with context enabled. The stored affected range is correctly `{start:100,end:105}`, but the successful reply has `windowStart:3`, `duration:20`, and only clip 1's source range 3–5 s. The actual removed audio at 100–105 s is absent. No filesystem changes or native calls were used for this reproduction.

**Fix:** derive a common comparison interval from the affected range in the union timeline. Represent the shorter side as silence in that interval, rather than moving the interval backward to its new end. Keep both sides aligned and explain silence after deletion. Add tests for deletion/movement of a distant tail, a long gap, and shortening a take at the end. The existing bounded-window test covers ordinary edits but misses this case. Whole-revision listening is a workaround, not a correction to the default “around edit” behavior.

### A3 — P2: important enabled iPhone actions have insufficient text contrast

**Locations:** `studio/app.tamber:4`; `studio/app.contract:2128–2131` and the Return-to-episode action near `2836`.

The supplied `navigation-n6-note-iphone.png` visibly renders “Hear captured mix” and “Locate in episode” in dark green against the dark panel. `navigation-n6-takes-iphone.png` shows the same problem for “Return to episode · paused.” These are central workflow actions and look disabled. Their buttons inherit the fixed native `AccentColor = #287561` instead of the readable `studio.accent` token. Token contrast is approximately 2.85:1 on `#1d2427` and 3.21:1 on `#14191b`, below 4.5:1 for ordinary text.

**Fix:** explicitly use the bright text accent or ink on plain buttons, while keeping a separate dark fill token where white filled-button labels need it. Audit other uncolored plain buttons; do not globally replace the fill with pale mint and make white labels illegible. Verify actual native captures in both appearance settings and distinguish enabled/disabled states. Passing layout/accessibility structure checks does not establish text contrast.

### A4 — P2 visual/evidence defect: the provided whole-history capture does not display discernible envelopes

**Locations:** `studio/app.contract:2998–3022` (`AuditionStrip`); `docs/ui-audit/evidence/navigation-n6-hour-history-mac.png`.

The designated current capture shows eight labeled, uniformly filled green rectangles in the history detail, without discernible source peaks. This differs from the visible envelope in the iPhone point-note capture. The data tests establish that lane paths are produced; they do not establish that these paths survive native composition. In particular, inspect the absolute focus-background view adjacent to the SVG at lines 3014–3016: a full-duration focus fills the entire plot. Layer ordering/occlusion is a plausible cause, not proven by this read-only review.

**Fix:** ensure the focus tint is behind the waveform in native composition (or make it a non-occluding overlay), then capture the whole-revision and nonzero-range cases with clear peaks and a cursor. If the image is transient or predates a settled render, replace it with settled evidence tied to the same source fingerprint instead. Do not declare this visual complete based only on eight lanes, a 3,600-second duration and nonempty path strings. Keep the honest “source peak envelopes” label; no PCM-sum claim is needed.

## Other current defects and hardening

### A5 — P2: version-3 archive validation admits broken referential identity

**Location:** `studio/document-codec.ts:25–35`; downstream `studio/model.ts:57–63` and `renderSpec`.

`unpackDocument` validates pooled reference presence and duplicate IDs but does not validate each clip's asset membership or that `nextClipId` exceeds all historical numeric IDs. I independently passed a current packed demo archive with `nextClipId=1`; it decoded successfully despite existing clips 1–4. I also changed a pooled clip's `assetId` to `missing`; it still decoded successfully. The first allows a subsequent committed new clip to reuse an existing identity, while the second reaches non-null asset assumptions in workspace/audio construction. Invalid timing, duration and source consistency are also not validated at this boundary.

This is malformed-current-file resilience, not migration or backward compatibility. There is no evidence that a normal current write creates either malformed input. Nevertheless the decoder's advertised incomplete-archive rejection is only partial, and actual external file changes are explicitly supported by the new read policy.

**Fix:** validate pooled records once, then validate per-state asset membership, finite timing/bounds, consistent project source identity, and monotonic clip allocation across all retained branches. Reject without rewriting the original file and provide the existing recovery UI with a useful error. Fold these checks into the cooperative decode work, not another monolithic traversal. Test malformed v3 inputs and assert no write takes place.

### A6 — P2 service resilience: media processing is not bounded like native playback

**Locations:** `service/worker.ts:70–82`; `tools/audio_metadata.py:3–6`.

The network request has a timeout, but conversion and analysis subprocesses have no deadline. The analysis script reads every PCM sample, constructs a Python format string proportional to sample count, and unpacks all samples into Python integers before reducing to roughly 480 peaks. This is current whole-file memory growth, unlike the bounded Swift mixing kernel. The single worker remains busy until these operations finish; a pathological or unexpectedly long provider output can stall all later jobs or exhaust the service. The conversion path does not enforce the native duration ceiling before processing.

**Fix:** inspect/reject excessive duration/channel/size metadata, enforce streamed download and conversion limits, add subprocess deadlines with termination, and compute peaks in bounded PCM chunks. Retain the paid result/task identity and use the existing recoverable download state on processing failure. Test timeouts and oversized synthetic media with local mocks. I did not provoke resource exhaustion, contact Fish or claim an observed production outage. This is a cumulative service defect, not a reason to demand live provider spending during N6 review.

## Cross-layer assessment

- **Controllers/navigation:** addressable show/source routes, guarded mutations, revision-checked drags and adoption, queued saves, native intent tickets and route-owned preview replies are substantial safeguards. The source check before native preparation and the native ticket fence address different races and both should remain. I did not find evidence warranting removal of the single-owner design. Keep exact parked return paused semantics.
- **Persistence/source identity:** immutable job assets, retained branches, global clip allocation, exact-text cache checks, project/review locks and frozen delivery receipts are appropriate. The new codec materially reduces repeated waveform storage. A1/A5 concern execution cost and validation, not the usefulness of interning. Multiple-file archive/library/active-document updates are not a transaction; fault-injection coverage would strengthen confidence in interrupted activation, without requiring a migration project.
- **Native audio:** the audio callback consumes preallocated ring buffers rather than reading files; production and exports share the mixing kernel; export work is serialized and normalized cache publication is locked. I found no new demonstrated callback race. The 32-reader cache bounds open descriptors, not total preparation time: `AudioEngine.swift:125–137` still normalizes every distinct source before playback. Repeating one source 600 times does not exercise hundreds of conversions or reader churn. Retain this as an explicit performance-evidence limit.
- **Service/jobs/MCP:** reservations are transactional; uncertain paid submissions are held instead of automatically resubmitted; retained task/download retries, explicit take adoption, optimistic audio revisions, per-device feedback and delivery retirement fences are coherent. Tests exercise these with fake providers. N6 app evidence does not independently re-prove the deployed N5 service or a live Fish schema. A6 addresses current processing boundaries.
- **Deployment/packaging:** pinned Bun/SDK setup, rustup-first launchers and durable service data separation are visible in source. I found no basis for restoring the earlier Cargo/SDK workaround claim. No deploy, ingress change, credential inspection or live smoke test was performed.

## Design feedback

The Mac library/timeline/detail workspace is materially more useful than nested cards: passage context remains next to the arrangement and the root transport remains identifiable. Speaker colors and restrained mint/blue graphics provide a coherent identity. iPhone exposes the same substantive take/edit/review operations through pushes rather than squeezing the Mac panes into a phone.

The hierarchy can still be clearer. `navigation-n6-takes-iphone.png` spends much of its viewport on status/provenance and multiple preview controls while the candidate text and navigation context are separated; give the current/candidate identity and the one primary comparison action stronger priority. Raw `succeeded` is job terminology; “Ready” is better user-facing text. Preserve detailed provenance in secondary disclosure. The hour-history capture places eight waveform panels above the revision title and A/B controls: keep revision identity and A/B controls visible before a tall waveform stack, with collapsible lanes if necessary. These refinements should not remove mobile capability. A3/A4 are concrete visual defects; these hierarchy suggestions are lower priority.

Forced dark styling at `app.contract:1687` means a light/dark verifier pass is not evidence of two designed appearances. An intentional dark studio is acceptable, provided native controls remain readable and the release claim is explicit.

## Independent checks and evidence objections

- Ran `.tools/bun/bun-darwin-aarch64/bun test service`: **94 pass, 0 fail, 648 assertions**, across 21 files. Fake-provider integration tests ran locally; no real provider calls/spend.
- Ran `.tools/bun/bun-darwin-aarch64/bun run typecheck`: passed. Inspected the supplied Contract log (`[]`); did not run a command that regenerates types.
- Ran the in-memory A2/A5 reproductions above. They expose gaps despite the green suite.
- Inspected the supplied N6 Mac arrangement, iPhone note, iPhone takes and Mac hour-history PNGs. No UI automation or new captures.
- The initial 49 Mac + one platform skip / 50 iPhone regressions precede final changes. The frozen focused 9 passage + 6 review/history checks on each host are useful but are not full-regression substitutes.
- At final log inspection, `.tools/n6-verify-ios.log` still contained the running notice rather than a completed report. `.tools/n6-polished-all-mac.log` had progressed through actions and into audition tests without a final suite report. **Neither is assumed green.** Parent must read final results, layout/large-text findings and relaunch evidence before closure.
- The iPhone verifier log explicitly notes simulator software-keyboard minimization. Screenshots under that setting do not establish unobscured editing with a real visible software keyboard. Obtain keyboard-visible coverage for comments, timing and script/retake editing when resolving final mobile evidence.
- The documented 600-clip scale fixture repeats bundled audio; the 2,000-clip test measures archive structure. Neither proves 600 independent source preparation, production audio latency, hours of playback under route changes, or long-duration MP3 throughput. Consumed-frame reporting is not measured acoustic output latency.

## Separately tracked future scope — not N6 implementation defects

1. **N7:** live Fish capability/account connection, OpenAI/Grok adapters, safe supplied-key handling, in-app assistant, source/revision-qualified agent proposals and approvals, activity/cost accounting and real-provider acceptance within the authorized cap. Current MCP service primitives are not completion of this milestone.
2. **N8:** durable project/audio synchronization, offline branch exchange and conflict audition, explicit remote publication, remote work with apps closed, and recovery across devices. Existing local archives and cloud take adoption are partial primitives, not full project sync. Do not silently replace local edits to imitate sync.
3. **N9:** pronunciation research/memory/evaluation, music discovery with provenance and usable beds, voice cloning based on discovered capabilities, user-configurable cache/retention and realistic long-form multirecording production acceptance. Correct the implemented performance failures now; broaden real-world workload evidence as that milestone proceeds.

The parent should resolve these findings and continue the authorized roadmap autonomously. No additional approval or backward-compatibility gate is requested by this review.
