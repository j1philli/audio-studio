# Fable cumulative N9 review

Reviewer: Claude Fable 5.1, independent full-project review of the N9 production-quality
candidate. Shared checkout `/Users/joshpa8c/.t3/scratch/2026-11-14-i-imagine-an-audio-editor-6d7fbaee`.
Only this file was written. No source, test, SDK, vendor or index change; no build, no native
UI drive, no provider call, no credential read; Mac PID 11595 untouched. The other N9 reviewer
reports were not read.

- Frozen manifest `.tools/n9-review-source.json`, 285 first-party files.
- Fingerprint at start (17:31 UTC): `a81a7f672eecaf705022e45bf04eed612bb63018e7834ef5670a57dff2f31f28`.
- Fingerprint at end (17:56 UTC): `a81a7f672eecaf705022e45bf04eed612bb63018e7834ef5670a57dff2f31f28` (unchanged).
- Evidence cutoff: 2026-11-18 17:56 UTC (11:56 CST). Acceptance runs that had not written a
  complete log by then are marked PENDING below and were not awaited.

## Verdict

**Not yet acceptable for build 12.** The architecture is sound and most N9 guarantees hold in
code and in the completed evidence, but there are implemented-scope defects that touch the
audio result itself (a neutral split of a faded music bed creates an audible dip), the N9
gates (transcript results are never marked stale against an edited script or recording, Last 3
counts referenced takes), consent hygiene (voice consent checkboxes persist across operations,
reference recordings reach Fish before any consent record), and an agent-facing API break
(`request_line_retake` rejects the `options` field its own schema advertises). None requires
redesign; each has a small fix. Re-run the focused data and native checks after fixing, and
finish the pending iPhone acceptance before release.

Nothing here claims live model quality, real Fish speaker verification, physical-iPhone or
Bluetooth behaviour. Every provider response in the evidence is mocked and no credits were used.

## What I personally checked

- Read in full: `docs/N9-PRODUCTION-PLAN.md`, `docs/EXECUTION-ROADMAP.md`, the current top of
  `docs/implementation-reviews/n9/implementation-status.md`, `README.md`, `VALIDATION.md` head.
- Read in full: `studio/app.ts` (all 137 KB in six slices), `studio/model.ts`, `mix-controls.ts`,
  `mix-preview.ts`, `audition.ts`, `audition-wave.ts`, `workspace.ts`, `arrangement.ts`,
  `playback-index.ts`, `quality.ts`, `retention.ts`, `recording-download.ts`, `takes.ts`,
  `review.ts`, `music.ts`, `creative-resources.ts`, `pronunciation.ts`, `pronunciation-audio.ts`,
  `pronunciation-binding.ts`, `transcription.ts`, `transcript-compare.ts`, `voice-workshop.ts`,
  `passage-controls.ts`, `model-controls.ts`, `script.ts`, `episode-project.ts`, `production.ts`,
  `provider-*.ts`, `proposals.ts`, `proposal-mailbox.ts`, `document-codec.ts`, `sync-client.ts`,
  `sync-format.ts`, `sync-merge.ts`, `sync-history.ts`, `sync-review.ts`, `sync-apply.ts`,
  `sync-origins.ts`, `sync-backup.ts`, `sync-workbench.ts`, `cast-sync.ts`, `stable-json.ts`,
  `sync-hash.ts`, `listening.ts`.
- Read in full: `service/server.ts`, `fish.ts`, `fish-voice.ts`, `production.ts`, `takes.ts`,
  `store.ts`, `worker.ts`, `agents.ts`, `approval.ts`, `agent-tokens.ts`, `media.ts`,
  `public-audio.ts`, `public-upload.ts`, `music-discovery.ts`, `music-library.ts`,
  `pronunciation-audio.ts`, `show-resources.ts`, `creative-api.ts`, `transcription-groups.ts`,
  `sync.ts`, `sync-audio.ts`, `sync-api.ts`, and every `service/providers/*.ts`.
- Read in full: all six Swift modules in `studio/modules/apple`, `tools/audio-test/main.swift`
  (first 150 lines), `tools/cache-test`, `tools/quality-test`, `tools/mix-test`.
- Read the contract regions behind every UI finding below (`studio/app.contract` lines
  1070-1125, 1315-1360, 1925-1935, 2380-2398, 2675-2680, 2935-2940, 3105-3170, 4170-4195,
  4296-4310, 4328-4440, 4455-4465, 4495-4562, 4580-4650, 5160-5200, 5288-5298), the retention
  and voice native fixtures, `native_real_audio_hour.ts`, `native-music.test.contract`,
  `quality.test.contract`, `service/retention.test.ts`, Dockerfile, `.dockerignore`, `deploy/*`,
  `tools/coolify_bundle.py`, `deploy_coolify.py`, `configure_trial_ingress.py`, `bootstrap.sh`,
  `native.sh`, `test_audio.sh`.
- Hand-checked the mixer envelope: the Swift fade/duck kernel (`AudioEngine.swift:194-211`)
  agrees with the client `mixGain`/`duckGain` (`mix-controls.ts:12-13`) in clip-local fades and
  timeline-time ducking, and `sliceRenderPlan` carries both `origin` and `mix.offset` so a
  cropped audition keeps the original clock.
- Ran three isolated probes in `/tmp` (no repo writes):
  1. Split of a faded music bed through the real `splitClip`/`segmentMix`/`mixGain` code: before
     the split the envelope is 1.0 at 4.9 s and 5.1 s; after a split at 5 s the first half is at
     0.033 and the second half at 0.10. Confirms defect A1.
  2. `playbackIndex` versus a naive scan with a zero-length clip: the zero-length clip is reported
     for the rest of the episode. Confirms the latent item A21.
  3. Bun 1.4.2 `node:http` request with a per-request `lookup` resolving a fake host to
     127.0.0.1 reached a local listener, so the DNS pin in `service/public-audio.ts` is honoured by
     the runtime (refutes a plausible SSRF risk).
- Cross-checked three delegated read-only sweeps (UI contract, Swift, service) against the code
  myself; findings below are only those I verified. Several delegated claims were rejected (see
  "Rejected candidates").
- Read the completed acceptance logs once at the cutoff (see next section). Did not rerun the
  data suite or any native workflow.

## Acceptance frontier at cutoff

Complete and passing (read from `.tools/n9-review-*.log`, all on fingerprint `a81a7f67…`):

| Check | Result |
|---|---|
| `bun test service` | 324 pass, 0 fail, 4,705 assertions, 99 files |
| `tsc --noEmit` | clean |
| `tools/test_audio.sh` | all engine and ownership checks pass |
| Swift cache and quality runners | pass |
| Mac build | built and signed |
| Mac pronunciation, controls, retention, voice, music, real-hour fixtures | pass (mocked providers, 0 paid calls) |
| Mac structural timing | small: median 695 ms, max 1,028 ms; large (1,930 clips, 471 states): median 3,429 ms, max 4,799 ms |
| Full Mac suite | 60 passed, 0 failed, 1 platform skip |
| iPhone simulator build | built |
| iPhone pronunciation, controls, retention fixtures | pass |

PENDING at cutoff: iPhone voice fixture (running), iPhone music, iPhone real-hour, iPhone large
structural timing, strict iPhone verify. Also not yet run: delivery/recovery fixtures,
separate-workspace build, container/deployment smoke, AppDrop 12. No source defect below is
inferred from a pending run.

## A. Confirmed defects

Severity reflects the guarantee the plan or status document makes. Line numbers are in the
frozen candidate.

**A1. Major. Splitting (or duplicating) a faded music bed creates an audible dip at the cut.**
`studio/model.ts:105-113` (`splitClip`), `studio/model.ts:115-120` (`duplicateClip`), with
`segmentMix` at `studio/mix-controls.ts:11`. Both halves inherit the whole bed's `mix`
(`fadeIn`, `fadeOut`, `duck`), and `segmentMix` measures fades from each half's own edges.
Trigger: place a bed with the default 1 s in / 3 s out, split it. Impact: the first half fades
to silence at the cut and the second half fades back in; playback, export, the quality plan hash
and history all reflect the dip. Reproduced in probe 1 (envelope 1.0 → 0.033/0.10 around the
cut). Fix: on split give the first piece `fadeOut:0` and the second `fadeIn:0` (keep `duck`);
decide whether `duplicateClip` should copy `mix` at all. Add a data test.

**A2. Major. The MCP `request_line_retake` tool advertises `options` and then rejects it.**
Tool schema `service/server.ts:204` lists `options`; the handler at `service/server.ts:226-227`
parses `.strict()` without `options`. Trigger: an agent sends per-passage overrides as the
description invites. Impact: Zod "Unrecognized key" error; passage overrides work only through
the owner REST route (`/v1/episodes/:id/retake`). Fix: add
`options:z.record(z.unknown()).default({})` to that parse and pass it through to
`Takes.request` (which already records it immutably at `service/takes.ts:22`).

**A3. Major. A transcript comparison is never marked stale after the script or recording changes.**
`studio/transcription.ts:9` (`transcriptionView`) and `studio/app.ts:587` (`transcriptionStatus`)
never compare the retained `src`/`hash`/`reference` with the current project. Trigger: complete a
transcript with a reference script, then adopt a different take or edit the passage text or
remove the recording. Impact: the screen still shows "lexical agreement" with no current/stale
flag (`app.contract:4287-4299`), contradicting the gate "stale results cannot certify an edited
recording or script". The quality screen does this correctly (`quality.ts:16`, "The mix changed").
Fix: pass the project to the view and report `current` only when the hashed recording is still
used by current segments and the reference equals the current script text for them; show stale
otherwise.

**A4. Major (specification). Last 3 counts referenced and adopted takes, so fewer than three
unreferenced alternatives survive.** `studio/retention.ts:6`: `recent` is the three newest
downloaded takes including original, adopted and referenced ones; protection is applied after.
The plan says Last 3 "counts unreferenced generated alternatives per passage". Trigger: the two
newest downloads are the adopted take and a note-referenced take; one unreferenced alternative
is kept. `service/retention.test.ts:4-7` only places referenced takes at the oldest timestamps,
so it cannot see this. No data loss (server recordings remain re-downloadable). Fix: compute the
guarded set first, then take the newest `keep` from the remainder; adjust the test.

**A5. Major (usability/safety). The take-list filter is the cache deletion policy.**
`studio/app.contract:1931` (`state takeLimit = 3 persist`), `:2937-2938` (`setTakeLimit`),
`:5290-5295` (Performances "Visible takes" tabs: Last 3 / Last 10 / All), `:4179-4184` (Offline
storage tabs: Last 3 / Last 10 / Everything), `:1320` (`retentionStatus(takeLimit…)`), `:1333`
(`pruneTakeDownloads(takeLimit…)`). Trigger: tap "Last 3" to tidy the comparison list, later
press "Free unused downloads". Impact: a display preference silently decides what gets deleted,
and the same value has two names. Fix: separate `retentionKeep` from the display filter.

**A6. Major (consent). Voice consent fields are screen-wide and never reset.**
`studio/app.contract:1077-1079` (`voiceSpeaker`, `voiceRights`, `voiceActualSpeaker`),
`:1120-1124` (`approveVoice` sends them for whichever operation is pressed; `cancelVoice` does not
clear them), `:1096` (`voiceActualSpeaker` reset only by `verifyVoice`). Trigger: approve one
clone, prepare a second draft for a different recording or speaker. Impact: the rights checkbox
and speaker name are still ticked/filled; one tap approves without fresh attestation, and the
speaker name can be wrong for the new draft. The service stores whatever it receives
(`service/fish-voice.ts:21`). Fix: key the consent state by operation id, clear on approve/cancel,
and show the speaker name and recording the consent applies to next to the Approve button.

**A7. Major (consent). An agent can push a reference recording to Fish with no consent record.**
`service/server.ts:116` maps `prepare_fish_voice_reference` to the `generate` scope;
`service/fish-voice.ts:18` inserts the upload row as `queued`, and the background tick dispatches
`get_upload_url` and uploads the bytes. Trigger: any `generate`-scoped agent with a verified blob
hash (uploads via `/v1/sync/uploads` are also `generate` scope, `service/sync-api.ts:103-105`).
Impact: a person's voice sample reaches Fish's storage before the owner has recorded speaker,
rights or identity; the plan requires stored consent covering the reference identity. Fix: make
`prepare_fish_voice_reference` owner-only, or start upload rows as `draft` requiring the same
owner approval as clone drafts.

**A8. Major (design, demonstrated by the fixture). Actual-speaker verification can bind the
original clone sample.** `service/fish-voice.ts:19` (`propose`) only requires that a
`verify_voice_clone` draft binds some completed upload; nothing requires a recording uploaded
after Fish returned the prompt, nor excludes the parent clone's references. The client keeps
`reference` when switching to verification (`studio/app.ts:486` region `voiceSelect('parent')`
resets `args`/`binding`/`parent`, not `reference`). `tools/native_voice_fixture.ts:27-29` approves
verification without importing a new recording, so the shipped evidence exercises exactly this
path. Impact: the "actual speaker reads the exact sentence" rule rests only on the owner's
checkbox. Fish still decides, so this is not a false claim, but the UI should not make the wrong
path the default. Fix: require a reference uploaded after the parent's completion and different
from the parent's references; label the bound recording on the verification screen; update the
fixture to import a second recording.

**A9. Minor. An agent can authorize a separate paid retake after an uncertain submission.**
`service/server.ts:227` accepts `confirmUncertain` from `generate`-scoped agents;
`service/takes.ts:39` honours it. The owner's client never sends it (`studio/app.ts:462-470`), so
only agents can. Fix: accept `confirmUncertain` only when `ownerRequest` is true.

**A10. Minor. Fish job request keys are not bound to content.** `service/store.ts:41`
returns the previous job for a reused key with different `args` (`generate_trial`, `/v1/jobs`).
USD tasks and retakes compare content; this path does not. Fix: compare `previous.args` with the
new JSON and throw on mismatch.

**A11. Minor. Fish credit reservations are never released.** `service/store.ts:34,47` sums
`reserved` over every job, including failed, held and explicitly rejected ones; there is no
settle or rollback. The 10,000-credit cap shrinks with no matching spend. Fix: owner settlement
or exclusion of provider-confirmed rejections, mirroring `providers/journal.ts`.

**A12. Minor. Music import does not re-check the license.** `service/music-discovery.ts:7`
filters search to `cc0,by,by-sa`; `resolveMusic` at `:8` accepts any Openverse UUID (including
NC/ND). Agents can import by id. Fix: reject licenses outside the allowed set in `musicCandidate`
when called from `resolveMusic`.

**A13. Minor. The Fish OAuth callback mints an owner session for whoever presents it.**
`service/server.ts:292-296` sets the console cookie on a successful callback. State is random
and ten-minute bounded, but the cookie is not tied to the browser that started `/connect`. Fix:
do not set a cookie there, or bind the stored state to the initiating session.

**A14. Minor. Internal error text is returned to clients.** `service/server.ts:445` returns
`String(error)` with status 400 for every error, including Zod dumps, ENOENT paths and SQLite
messages. Fix: map known errors; log and return a generic 500 for the rest.

**A15. Minor. "Request again" loses the recorded passage overrides.** `service/providers/jobs.ts:24-37`
copies `episode_takes` but not `retake_controls`, so the new take lists `options:{}` though it
was produced with the original overrides. Fix: copy the `retake_controls` row in the same
transaction.

**A16. Minor. Voice-operation cancel is not fenced against a concurrent claim.**
`service/fish-voice.ts:22` runs `UPDATE … SET status='cancelled' WHERE id=?` after a separate
read. Another instance can claim `queued→submitting` in between; the task is dispatched but
recorded as cancelled. Fix: `WHERE id=? AND status IN ('draft','queued')` in an immediate
transaction and check `changes`.

**A17. Minor. A failed reference upload is a dead end with a misleading message.**
`service/public-upload.ts:4-8` says "Resume uses the same slot and bytes", but a `needs_review`
upload row is never re-queued and reusing the key returns the same row (`fish-voice.ts:18`).
Fix: allow an explicit owner retry of the retained slot for `kind='upload'` (no paid effect) or
reword.

**A18. Minor. The native quality result's `specHash` is stored but never compared.**
`studio/quality.ts:11-13` checks duration and frame count against a recomputed plan hash but not
`check.specHash`. Fix: bind through `specHash` (same canonical form) or the request id.

**A19. Minor. Music license URL and retrieval date are not shown or openable.**
`studio/app.ts:495` drops `licenseURL`/`retrieved`; `app.contract:4410` prints `item.source` as
plain text while `:4400` tells the user to "check its license". Fix: add both fields to
`MusicItem` and render `link` elements.

**A20. Minor. Pronunciation, Quality and Music are not reachable from a passage on iPhone.**
The entry points live only in the episode "More episode actions" menu (`app.contract:3146-3170`),
drawn on the episode screen or wide layouts (`:3111-3122`); the narrow passage header
(`:3124-3133`) has Listen/Arrange, Performance and Mix only. The plan says pronunciation "is
reachable from a passage". Fix: add the notebook (and Check audio) to the passage header or
its menu.

**A21. Minor (latent). A zero-length clip stays active for the rest of the episode in the
playback index.** `studio/playback-index.ts:4` sorts end events before start events at equal
times, so `start===end` is deleted then added. Probe 2 reproduced it. Unreachable today because
`editTiming` and the codec reject `end<=start`. Fix: skip such clips when building events; add a
test.

**A22. Minor. Transcript paging state is not reset and can go negative.** `app.contract:1338`
(`transcriptionPage` never reset on open or episode change), `:1354` (`min(pages-1, page+1)` is
−1 when `pages==0`), while buttons are enabled from the server's page (`:4302-4305`). Fix: reset
on `openTranscription` and clamp at 0.

**A23. Minor. Listening to a Quality finding overwrites the user's review range.**
`app.contract:1542-1543` → `playPassage` (`:2381-2397`) sets `rangeStart/End`, `reviewRange=true`,
and the listening-place save keeps it. Fix: use a scratch range for finding playback.

**A24. Minor. Documentation is stale for N9.** `README.md:142-148` still states that Last 3 only
limits displayed takes and that pronunciation research, music discovery, voice cloning and
retention controls "remain N9 work"; the large-session line ("about four seconds") is unchanged
by N9 and matches today's measurement (median 3.4 s, max 4.8 s). The release-gate text must
describe N9 behaviour and the remaining limits.

**A25. Minor. Container hardening.** `Dockerfile:1-11`: runs as root (no `USER`), no
`HEALTHCHECK` though `/health` exists, `COPY service` ships `*.test.ts` and `service/testing`,
and `PUBLIC_ORIGIN` is not required when `HOST=0.0.0.0` (origin then defaults to
`http://127.0.0.1:4318`, so the cookie loses `Secure` and Origin/MCP host checks refuse the public
host). The Coolify path (`tools/coolify_bundle.py`) bundles only `server.ts`, `console.html` and
the metadata script, so tests do not ship there.

**A26. Trivial.** Float noise in mix percentages (`app.contract:1674`, `0.29*100`); "MB" versus
"MiB" labels for the same 1,048,576 divisor (`:1306,1323,4189,4194` vs `:4223,4242,4252`); the
`actions` route is dead (`openEpisodeActions` at `:2315` is never called); the narrow passage
header labels the generation-controls button "Performance" while its accessible name is
"Generation controls for this passage" (`:3130-3131`).

## B. Inferred risks (not reproduced; need a targeted check)

**B1. Major. Long renders, MP3 encoding and imports share one serial native queue and cannot be
cancelled.** `studio/modules/apple/StudioAudio.swift:10,64` runs quality, render, export, MP3,
import, `verifyDownload` and cache operations on one `worker`; `render`
(`AudioEngine.swift:225`), `mp3` (`:253`) and `export` (`:280`) have no cancel hook. A 60-minute
render (≈635 MB WAV) or MP3 export blocks download verification and imports for its duration.
The 35-minute real-recording fixture passed, so this is about the hour-scale ceiling. Fix: the
request-id cancellation already used for quality, plus a second queue for short operations.

**B2. Major. Preparing playback blocks the live transport queue.** `LiveAudio.swift:157-176`
builds `Mix` (and first-time `normalized()` conversions, `AudioEngine.swift:154`) on the live
serial queue, so status/pause/transport wait behind the first play of a long recording. Fix:
prepare on another queue and swap in under the latest ticket.

**B3. Minor. Live Fish schema with `additionalProperties` unset lets undeclared fields through
Ajv.** `fish-voice.ts:16`, `server.ts:101`, `takes.ts:58`. The URL guard only catches
`http(s)://` strings. Fix: drop keys not in `inputSchema.properties` before validation.

**B4. Minor. `fish.tools()` reads one page.** `service/fish.ts:106-108` ignores `nextCursor`; if
Fish paginates, voice tools could be reported absent.

**B5. Minor. Long OpenAI passages will usually end incomplete.** `realtime-speech.ts:3` accepts
12,000 characters; `:10` caps output at 4,096 tokens (roughly 3-4 minutes of audio). Each
overflow becomes `needs_review` with the full reservation held.

**B6. Minor. Retention scan limits versus long-form workloads.** `studio/retention.ts:8` refuses
to run above 2,048 metadata files, any file over 8 MiB, or 64 MiB total; `sync-branch-*.json`
(up to 4 MiB each), `sync-backup-*.json` and `listening.json` are all scanned and never
evicted. It fails safe, but cleanup can become permanently unavailable, and a `saveListening`
during cleanup fails `validateRetentionScan` with "Saved work changed during cleanup". Also the
64 MiB JSON bound equals the JS heap limit.

**B7. Minor. Cache budget cannot be enforced inside 24 hours.** `AudioCache.swift:43-47` only
prunes entries older than a day. Several same-day renders of an hour-long episode can hold
multiple 635 MB files above the configured budget. Related growth with no inventory: `*.partial.wav`
after a crashed render fails the 64-hex name check (`AudioCache.swift:35`), `sync-backups/`
(`SyncAudio.swift:122`), interrupted `download-*.part.wav` (`recording-download.ts:10`), and MP3
export writes straight to its final name (`AudioEngine.swift:262`).

**B8. Minor. Fish `audio_url` downloads use the global fetch** (`service/worker.ts:115`) with
redirects and no address check, unlike the public music path. Trusted-provider scenario; low.

**B9. Minor. Every clip edge gets a 3 ms de-click ramp** (`AudioEngine.swift:196`), including
seams between split pieces of one recording and audition-window cuts. Inaudible for speech in
practice, but it is not shown in the envelope preview.

**B10. Minor. Deployment transport.** `deploy/named-ingress.yml` and `deploy/trial-ingress.Dockerfile`
route the tunnel to `http://192.168.1.88:43180`, so bearer tokens cross the LAN in clear text;
`tools/configure_trial_ingress.py:29` relies on `coolify app env sync` not replacing other
variables (unverified).

## C. Test and evidence objections

- `service/retention.test.ts` cannot detect A4 (referenced takes are the oldest by construction).
- No data test for split/duplicate/crop of a faded or ducked bed (A1); the only mix tests are
  `mix-controls.test.ts` and `mix-preview.test.ts`.
- No test for transcript staleness (A3) or for the client `transcriptionView`.
- No test for `specHash` mismatch (A18) or for MCP `request_line_retake` with `options` (A2).
- `tools/native_voice_fixture.ts` approves verification with the clone's own reference (A8), so the
  shipped evidence does not exercise a distinct actual-speaker recording. Its summary honestly says
  `identityVerification: "mocked only"`.
- `tools/audio-test/main.swift:84-85` claims the streamed/rendered comparison covers "fades … and
  hard clipping"; `spec(1)` has no fades or ducking and peaks at 0.7. `tools/quality-test/main.swift:22`
  cancels before any measurement (`Mix.init`), not mid-check. `tools/mix-test` starts the clip at 0,
  so clip time equals timeline time and a position-move bug would pass.
- "Clipping" in the quality check counts only mix overload (`AudioEngine.swift:219`,
  `AudioQuality.swift:22`): every source is 16-bit and gain ≤ 1, so a recording that already
  clipped (flat tops at full scale) is never flagged. The UI label "Clipping · overlapping voices or
  high level" (`quality.ts:17`) is accurate for the mix but the status document's "clipping
  windows" should say "mix overload"; add a near-full-scale run detector if source clipping is in
  scope.
- The large structural timing (median 3.4 s, max 4.8 s for 1,930 clips/471 states on Mac) is
  measured as the plan asks, but it is not an improvement over the N8 README figure. Record it as
  a known limit of long-form editing responsiveness, not as resolved.
- Pending evidence: iPhone voice, music, real-hour and large timing fixtures and strict iPhone
  verify had not completed at cutoff. Delivery/recovery, separate-workspace build, container and
  deployment smoke and AppDrop 12 are acceptance work still to do.

## D. Design and usability feedback (audio workflow)

The listening core is the project's strength: one parked transport with "Return to episode ·
paused", explicit A/B pairs at the same moment for takes, proposals and history, notes anchored to
the heard revision, and a consistent refusal to re-send uncertain paid work. Fix/Praise is
correctly disabled during any audition (`app.contract:4797` `reviewReady`), so a note never
anchors to a draft.

The N9 additions feel bolted on beside that core rather than inside it:

- Fifteen items in one "…" menu (`:3146-3177`) with titles that do not match their screens
  ("Find music" → "Music sources", "Transcripts & word checks" → "Transcripts & words").
- A Quality finding plays its moment but carries no passage id (`QualityFinding`, `:252-257`), so it
  cannot open the passage you would edit; the findings map (`:4504-4506`) is decoration and shows
  only the current page.
- After placing a bed the new clip is not selected and there is no button to open its fades and
  ducking (`:1648`, `:4425-4433`); the music placement screen shows no envelope.
- A music bed uses the voice inspector copy ("Direction for the next take", Whisper/Excited tags,
  `:4919-4944`).
- Timed transcript differences cannot be played individually; only the whole 5-minute window has a
  Listen button (`:4277` vs `:4296-4299`).
- On Mac and at the largest text size there is no on-screen "what is playing" during mix,
  pronunciation and music A/B (`:5194-5195` hides the transport label; the A/B buttons at
  `:4458-4461`, `:4348`, `:4412` have no pressed state), unlike take/proposal/history comparisons.
- Cost is shown only for retakes (`:5357-5362`); voice approval, transcription, research,
  "Request again" and the assistant run with one tap and no estimate.
- The Voice workshop is reachable only through Service connection (`:4673`) and offers no "Use in
  cast" action for the returned voice id (`:4641`).
- The passage-controls screen does not say which passage it edits and has no way back to Compare
  takes (`:4546-4561`).
- Numeric inputs (music length, fades, ducking, quality thresholds) lack `inputmode`, so iPhone
  shows the full keyboard; no Mac keyboard shortcut switches A/B.
- `mergedSpeech(project,solo)` ignores `solo` (`mix-controls.ts:9`), so soloing the bed still ducks
  it under voices you cannot hear; documented for mute, but the unused parameter suggests an
  unfinished decision.

Honesty of labels is good: no LUFS or true-peak claim (`:4508,4524`), lexical agreement explicitly
not pronunciation or emotion (`:4318`), research "evidence, not proof" (`:4379`), "Fish makes the
verification decision" (`:4592`). The only ambiguous wording is "Verified edit waiting / Apply
verified edit" (`:3180,3186`), which could read as speaker verification.

## E. Limitations of this review and of the evidence

- All provider interactions in tests and fixtures are mocked. Live Fish cloning, real speaker
  verification, OpenAI/Grok speech and research quality are unestablished.
- Simulator only; physical iPhone, Bluetooth latency, battery and background-audio interruptions
  (`mediaServicesWereReset`, lock-screen controls) are not exercised.
- I did not run the data suite or native drives; results above come from the coordinator's logs.
- The Bun DNS-pin probe used `node:http`; `node:https` shares the implementation but was not
  probed separately.

## F. Genuinely future scope (not defects)

- Source-clipping detection (near-full-scale runs) in the quality check.
- Cancellation and progress for render/MP3/export on the native worker; a second queue for short
  operations (B1).
- Playhead latency compensation for Bluetooth outputs.
- Agent-facing `role`/`mix` in review timelines and contexts (`stageReview` at `app.ts` omits them;
  `sync-format.ts:17` clip schema forbids them), and compact envelopes in workspace/audition lanes.
- Rate and byte quotas per agent principal; MediaWiki evidence ingestion (not implemented, so no
  HTML exposure today).

## What checked out

- Consent and uncertain clone dispatch: `FishVoices` never returns a dispatched row to `queued`;
  `submitting` becomes `needs_review` on restart (`fish-voice.ts:26`); the live schema signature is
  re-checked immediately before dispatch; approve requires the exact returned prompt for
  verification; receipts are redacted; the client re-sends only the same request key after a lost
  reply and clears it only on a definite 4xx.
- Live-schema controls: passage overrides are validated against the saved Fish schema, merged over
  the cast and recorded immutably per take (`takes.ts:22`); Fish refuses unsupported pronunciation
  bindings instead of inventing a parameter (`script.ts:51`); OpenAI/xAI refuse unsupported custom
  controls (`providers/jobs.ts:10-11`). The passage screen shows Fish fields only for Fish speakers
  (`app.contract:4552`).
- Budgets and scopes: USD caps default to zero, reservations are atomic and quoted server-side,
  every MCP tool has an explicit scope, owner-only routes are owner-only, show pronunciation memory
  lets agents append but not select.
- Pronunciation evidence: research alternatives must cite URLs the search actually returned
  (`pronunciation-research.ts:18-24`); retained reference audio is identified by hash and the A/B is
  the isolated passage versus the retained reference; the client caches only matching evidence.
- Music envelope: deterministic fades and ducking agree between Swift and the client; crop keeps
  the original clock (`sliceRenderPlan` `origin`/`offset`, `mix-test`); `mix` survives codec
  packing, history and the strict `agents.ts` clip schema; export credits bind to the rendered
  spec and ship as a sidecar.
- Hearing identities: notes record the effective gain/mute/solo at capture (`review.ts:13-20`);
  Fix/Praise disabled during auditions; audition plans are validated against allowed assets and
  tickets reject superseded native commands.
- Retention reachability: the scan covers project history (undo/redo/branches), review notes,
  receipts, pending packages, sessions, sync branches and backups; originals (`created:0`,
  `original:true`) and anything outside `app:/data/<uuid>.wav` are excluded; the native cache
  protects active plans, the current render and the current export; media validation is a fresh
  batched filesystem scan with no existence cache, and a late validation reply cannot configure an
  older plan (ticket ordering).
- Indexed transport: `playbackIndex` buckets are equivalent to the piecewise-constant selection for
  valid clips; only the unreachable zero-length case differs (A21).
- Heap and long form: PCM never enters the JS heap (native downloads stream to files, sync parts are
  4 MiB, MP3 runs in a separate JSContext per 1,152 frames); the 35-minute real-recording session
  passed on Mac with the whole session measured frame-exact.
- Deployment packaging: the Coolify bundle ships only the built server, console and metadata
  script; keys are AES-GCM sealed; the pairing token is timing-safe compared.

## Rejected candidates (verified and dismissed)

- "Notes can anchor to a draft mix during an audition": `reviewReady` requires
  `not auditionActive` (`app.contract:4797`), so `captureNote` cannot run then.
- "DNS pinning is ignored by Bun": probe 3 shows the per-request `lookup` is honoured.
- "`mediaStatus` falls through to the worker switch": the branch does `return` (`StudioAudio.swift:49`).
- "Passage controls show Fish fields for OpenAI/Grok speakers": gated at `app.contract:4552`;
  only the fallback message for `provider:'none'` is misleading (A26 scope).
- "Cached take assets are dropped when the take list is fetched with Last 3": the client always
  fetches with `limit=0` (`app.ts:661`, `:...refreshTakes`).

## Summary of major findings

1. Split/duplicate of a faded bed creates a dip in playback and export (A1).
2. `request_line_retake` rejects its own advertised `options` (A2).
3. Transcript comparisons never go stale when the script or recording changes (A3).
4. Last 3 counts referenced takes, contrary to the plan (A4).
5. Take-list filter silently sets the deletion policy (A5).
6. Voice consent state persists across operations (A6).
7. Agents can upload reference recordings to Fish before any consent record (A7).
8. Verification can bind the original clone sample; the fixture exercises this path (A8).
9. Long renders and first-play preparation can block the native worker and transport (B1, B2).

Everything else is minor, inferred, or feedback. Resolve 1-8, add the named tests, finish the
pending iPhone acceptance, update the README release text, and the candidate is in good shape
for build 12.
