# N6 final cumulative review — Fable

Independent full review of the N6 final correction candidate, written 2026-11-17 between
14:56 and 15:10 CST while the strict iPhone verification was still running.

## What I verified and how

- Manifest `.tools/n6-final-source.json`: SHA-256 of its exact bytes is
  `72eb547ccd231d023e8c79ba559acb1938ba51f82709ae188acd27243677e079`, matching the gate.
  All 111 recorded hashes matched the files on disk before I started and again after this
  report was written (0 missing, 0 mismatched). The report itself is outside the manifest.
- Ran `bun test service` with the pinned Bun 1.4.2: **121 pass, 1 fail, 1,324 assertions, 27
  files, 46.6 s**. The one failure was the 500-edit codec test hitting Bun's 5 s default
  timeout (6.1 s) while this machine was running the strict iPhone verifier and two native
  builds (load average 140). Rerun alone: **8/8 pass, 13.8 s**. The gate's own run
  `.tools/n6-finalized-data.log` is 122/0/1,324 in 8.8 s on the same sources; I treat the
  data suite as green and record the timeout under E7 below. `tsc --noEmit`: clean.
- Read the whole app and data layer end to end on the frozen sources: `app.contract`
  (3,093 lines), `app.ts`, `model.ts`, `document-codec.ts`, `document-cache.ts`,
  `document-save.ts`, `audition.ts`, `audition-wave.ts`, `recording-download.ts`,
  `takes.ts`, `workspace.ts`, `navigation.ts`, `review.ts`, `listening.ts`,
  `arrangement.ts`, `production.ts`, `script.ts`, `workbench-fixture.ts`; the three Swift
  modules; the service (`server.ts`, `worker.ts`, `media.ts`, `production.ts`, `takes.ts`,
  `store.ts`, `fish.ts`, `delivery.ts`); every N6 data test; the six native contract test
  files; the native tooling (`native.sh`, `source_fingerprint.py`, `native_stress.ts`,
  `native_large_download_fixture.ts`, `native_review_fixture.ts`, `audio_metadata.py`);
  Dockerfile, deploy files, package manifests, README and VALIDATION; the roadmap, the
  final gate, the recheck gate, the resolution-in-progress and work-in-progress notes; my
  own initial and recheck reports; the N6 logs listed in the final gate plus the stress,
  large-download, build and capture logs; and the seven current Mac captures. I did not
  read the other reviewers' `*-final.md` reports.
- Ran two throwaway Bun probes in `/tmp/fable-final-probe` against the frozen data layer
  (results below). No repository file changed, no UI was driven, no native build, deploy,
  publish, provider call, credential read or SDK feedback took place.

## Verdict

The candidate is the first N6 freeze on which every source-level finding from my two
earlier reports is resolved or explicitly deferred, the full native functional suites are
green on both hosts on this exact fingerprint, the structural splice archive survives an
adversarial randomized round-trip, and the history A/B strip finally shows the changed lane
first with union-aligned windows and a visible caret at hour scale. I found **no new P1
defect** in implemented scope. The items below are P2/P3 hardening, evidence hygiene and
design feedback.

**N6 is not closable yet** because the gate's own required evidence is incomplete, not
because of a defect:

| Required by `final-gate.md` | Status at 15:08 |
|---|---|
| Strict iPhone visual/accessibility/relaunch `.tools/n6-final-frozen-verify-ios.log` | Running: four header lines; verifier screenshots at `ios-t40` of 52 workflows. **Not counted.** |
| Native Send and lost-response reconciliation on both final hosts | Mac normal `.tools/n6-final-send-mac.log` 1/1 and Mac lost-reply `.tools/n6-final-recovery-mac.log` 1/1, both on `72eb…`. **iPhone variants absent** (the verifier owns the simulator). |
| Current native captures | Seven Mac captures on `72eb…` (takes, history, hour history, hour whole, note, arrange). No current iPhone captures on this freeze beyond the verifier's in-progress screenshots. |
| Separate-workspace own-source build | `.tools/n6-final-repro-mac.log` completed at 15:01 (cargo 404 s, swift 52 s, signed). It was launched outside `tools/native.sh`, so it prints no fingerprint; I hashed `/private/tmp/audio-studio-n6-final-repro/studio` myself: all 47 studio files present match the frozen manifest, 0 mismatches. Counts as green with that caveat. |
| Reviewed service deployment smoke and new AppDrop trial | No N6 deploy or share log exists. The hosted service still runs the N5 image although N6 changed `server.ts` (random expiring sessions), `worker.ts` and `media.ts` (bounded downloads, retained-artifact retry). **Outstanding.** |

Everything else the gate lists as completed checks out against the logs on this fingerprint.

## Resolution of my earlier findings

All initial (B1, D1–D5) and recheck (F1–F8, minor items, E1–E7) findings were re-verified
on the frozen sources, not inferred from the resolution notes.

- **B1 scale decode/cache** — resolved; unchanged since the recheck (`ExactTextCache`,
  write-through install, layout interning, lazy segments).
- **D1 occluded strip, D2 root visit, D3 wide Edit push, D4 wide toolbar** — resolved and
  still covered by `actions.test.contract` and `passage.test.contract` on both hosts.
- **D5** — `MAX_CLIPS` imported; undo/redo ids validated; the ownerless-cache and take
  memoization items remain explicitly deferred (accepted).
- **F1 edited lane hidden by the cap** — resolved. `auditionWaves` takes `focus` and a
  `priority` id set; `finish()` sorts priority, then focus overlap, then coverage, then start
  (`audition-wave.ts:29`). `historyPlan` passes `changedClipIds` as `focusIds`
  (`audition.ts:69`) and both `momentWave` and `auditionWave` forward them. Probe on the
  500-mixed-edit fixture (650 clips, 504 states): after a 60 % → 75 % volume edit on clip
  `2`, `lanes[0].label` is `Speaker 2` in both "around edit" (53 lanes) and "whole revision"
  (58 lanes). `navigation-n6-final-hour-history-mac.png` and `…-hour-whole-mac.png` show it.
  Tests: `audition-wave.test.ts:31`, `audition-history.test.ts:38`.
- **F2 whole-revision union** — resolved. `audition.ts:68` uses `extent` for the whole
  window. Probe: for a trailing-clip removal, A and B are both 3,605.92 s whole and 8 s
  around the edit, same `windowStart`, B carries 649 clips vs A 650. Test
  `audition-history.test.ts:32`.
- **F3 original-performance scan** — resolved; the state walk yields every 16 states
  (`app.ts:417`). Probe: 49 ms in Bun for the last clip of the 650-clip fixture.
- **F4 per-keystroke workspace rebuild** — resolved by design rather than debounce:
  `directionSaved` refreshes only `workspace` and `takePanel`, and `buildWorkspaceAsync`
  reuses the immutable audio rows per `Project` identity (`workspace.ts:55–65`;
  `workspace-cache.test.ts`). Per-keystroke durability is kept and demonstrated by the
  typing stress (`.tools/n6-final-typing-{mac,ios}.log`, 585 states, final direction and
  comment text verified).
- **F5 pack cost at scale** — deferred, as the gate says. Probe: `prepareDocumentSave` is
  369 ms in Bun for 504 states / 650 clips (pack + stringify + lazy unpack); roughly a
  second or more per edit natively, cooperative. Not a closure item.
- **F6 `download` trusts the job id** — resolved (`recordingId`, `app.ts:571`;
  `recording-download.test.ts:26`).
- **F7 raw provider downloads retained forever** — resolved: removed after success,
  retained for failed processing, reused on retry without a GET (`worker.ts:74–99`;
  `media.test.ts:51`).
- **F8 borderless cards** — resolved: take cards (`app.contract:3008`), production episode
  cards (`:2419`) and the marker editor (`:2682`) have a `studio.line` border;
  `navigation-n6-final-takes-mac.png` shows the edge.
- Minor recheck items: header/label types are checked (`document-codec.ts:85`); the
  decoder's expansion window is now touch-on-read LRU (`:78`); `openProduction` validates
  `pause` and `peaks` before any download (`app.ts:347`, test
  `recording-download.test.ts:33`). The two VoiceOver stops per passage and the
  per-episode script re-parse in `production.list()` remain as before (P3 below).
- Recheck evidence objections: E1/E2 (stale captures) replaced by the seven final Mac
  captures; E4 (no lane-order or A/B-duration test) closed by the two tests cited above; E5
  (codec negatives) closed by `document-codec.test.ts:93` (base cycle, splice bounds,
  overlapping shift index, parent order, duplicate asset id, label type); E6 (README build 8)
  still open.

## Independent probes on the frozen sources

1. **Randomized structural history round-trip** (`/tmp/fable-final-probe/p2.ts`). From the
   100-passage fixture, 400 operations per seed drawn from gain, timing, split, remove,
   duplicate, import, take adoption with unrounded take lengths and random ripple, restore
   to a random earlier state, undo and redo, with `prepareDocumentSave` applied every 50
   operations so later edits are made on lazily materialized documents. Three seeds:

   | Seed | States | Clips | Archive | Layouts (full / spliced) | Max chain | Round-trip equal | Re-pack stable |
   |---|---|---|---|---|---|---|---|
   | 7 | 332 | 108 | 277,332 B | 3 / 143 | 49 | yes | yes |
   | 11 | 321 | 97 | 257,681 B | 3 / 136 | 49 | yes | yes |
   | 23 | 310 | 109 | 259,569 B | 6 / 132 | 49 | yes | yes |

   "Round-trip equal" is a sorted-key JSON comparison of every state's materialized project,
   cursor, undo, redo and counters after pack → stringify → parse → unpack. All decoded
   states are getter-backed. This covers the splice encoder, checkpointing at 49 links,
   digest buckets, branch parents after eviction and the lazy-save path together.
2. **History A/B on the 650-clip fixture** (`p1.ts`): volume, tail removal and mid split
   edits; both windows; `momentWave` plus Before/After `buildAudition`. Every pair has equal
   duration and `windowStart`; the edited lane is first where the changed clip exists in the
   plan; around-edit lanes 53/1/3 and whole 58/58/58; `workspace(history)` 68 ms cold and
   1 ms cached; original-performance plan 49 ms.

## Findings in implemented scope

No P1. Ordered by consequence.

### P2 — timing invariant margin equals the decoder tolerance

`editTiming` rounds `start`, `sourceStart` and `sourceEnd` to the 1/44100 grid separately
and derives `end` from the unrounded inputs (`model.ts:93`); the ripple branch of
`replaceTake` rounds `start` and `end` independently (`:140`). Each rounding contributes up
to half a sample, so a clip can legitimately carry up to two samples of difference between
`end-start` and `sourceEnd-sourceStart`. The decoder refuses any clip above exactly two
samples (`document-codec.ts:80`, `sample=2/44100`) with "This history archive is
incomplete", which would make an app-written document unopenable. The probe's worst case
over 1,200 random edits was 1.000 sample, and decimal UI inputs cannot produce exact
half-sample ties, so I could not reproduce a refusal; the margin is nonetheless zero by
construction and only floating-point luck separates a valid archive from a refused one.

Fix (small, no format change): in `editTiming`, compute `end=roundTime(start)+
roundTime(sourceEnd)-roundTime(sourceStart)` from the rounded values; in the ripple branch
shift by a rounded `delta` so `end-start` is preserved exactly; add an invariant check in
`withClips` or `commit` that throws before a save if any clip exceeds one sample; and widen
the decoder tolerance to four samples so existing archives on the two-sample edge still
open. Add a unit test that chains take adoption with an unrounded length, two ripples, a
split of the rippled clip and an `editTiming` on the second piece, then asserts the
archive reopens.

### P2 — a complete-looking but corrupt provider artifact is never re-fetched

`worker.ts:74` skips the download when `<job>.download` exists. `downloadMedia` only
publishes a file after the body stream reports `done`, but a server that closes a chunked
response early without a content-length still produces a "complete" file. Processing then
fails (ffprobe or the two-hour probe), retries five times with backoff, and the job is
`failed` with the artifact retained; `resume` moves it back to `downloading`, which reuses
the same bad file and fails again. The paid result is unrecoverable through the provided
controls even while the provider URL is still valid.

Fix: record the declared `content-length` and received byte count in `downloadMedia`'s
return and store them on the job; when processing fails and the counts disagree or the
retry budget is exhausted, let `resume` delete the artifact and re-download once before
giving up. Cover with a worker test whose first download body ends early and whose second
is complete.

### P3 — After-view lane priority is by clip id, so a removed clip's speaker is not promoted

`collector.add` marks a lane as priority only when a clip in the plan has a changed id
(`audition-wave.ts:18`). For a removal the After plan no longer contains that clip, so
B ranks lanes by focus overlap instead; on the 650-clip fixture the whole-revision After
strip for a tail removal leads with `Speaker 1` while A leads with the removed speaker.
Optional: pass the changed clips' speaker labels as well and treat a label match as
priority so the same lane stays on top across A and B.

### P3 — the history strip's focus tint reads as the lane's edge

In `navigation-n6-final-history-mac.png` the "around edit" window is 6.936 s with a
4.936 s focus. The `studio.selection` tint covers 71 % of each lane and has the same shape a
lane background would have, so the Eli envelope at 78–100 % appears to sit outside the lane.
Draw a full-width `studio.raised` rectangle beneath the tint in `AuditionStrip`
(`app.contract:3083`) so the tint is read as a highlight within a lane.

### P3 — evidence and test hygiene

- `document-codec.test.ts:29` (500 mixed edits) has no explicit timeout and takes 0.8 s
  idle but 6.1 s under the load the gate's own native runs create; give it `30000` like
  `document-save.test.ts` so a loaded machine does not produce a false red.
- `Passage` still exposes two focus stops per passage with the same action
  (`app.contract:2821, 2823`); `production.list()` re-parses every episode script per call.
  Both are unchanged from the recheck and remain minor.
- README still advertises "Install the iPhone trial · build 8" and milestone-1 tool lists;
  the resolution should state that the shared build is N0 until the N6 AppDrop exists.

## Evidence objections

1. **E1 — strict iPhone is incomplete.** `.tools/n6-final-frozen-verify-ios.log` holds four
   header lines; the verifier was at `ios-t40` of 52 at 15:08 and still has largest-text,
   layout and relaunch passes to run. It must be read in full before any green claim; the
   prior freeze's run ended with one failed workflow and one contrast finding, both
   corrected in source but only this run can confirm.
2. **E2 — no iPhone Send or lost-reply fixture on this freeze.** Both Mac variants pass on
   `72eb…`; the iPhone variants are blocked on the simulator and are required by the gate.
3. **E3 — interim large-download and split-stress evidence predates the freeze, as
   disclosed.** `.tools/n6-large-interrupted-{mac,iphone}.log` ran on fingerprints `4c86…`
   (108 files) and `6e5a…` (107 files); `.tools/n6-sustained-split-{macos,ios}.log` on
   `653d…`. The files that implement the streamed download and native validation
   (`recording-download.ts` 13:56, `StudioAudio.swift` 13:56) are byte-identical to the
   frozen copies and `document-codec.ts` (14:09) also predates those runs; only the callers
   in `app.ts`/`app.contract` changed later (14:31/14:36). The evidence is therefore
   credible for the streaming and splice code but is not a frozen-build result; rerun both
   on `72eb…` or label them interim in the resolution.
4. **E4 — the separate-workspace build has no fingerprint line.** `.tools/n6-final-repro-mac.log`
   was launched through Exact directly. My hash comparison of the workspace's `studio` tree
   against the manifest (47/47 match) supplies the provenance; record that comparison or
   rerun through `tools/native.sh` with `EXACT_SOURCE_MANIFEST`.
5. **E5 — two captures were taken before quiescence.** `navigation-n6-final-history-mac.png`
   was shot with `clock settle` reporting `busy=["438"]` and the hour whole-revision capture
   with `inflight=1`. Both show the finished strip, so they stand as evidence, but the drive
   should settle or state what was in flight.
6. **E6 — hosted service and AppDrop.** No N6 deployment smoke or share log exists; the
   deployed image lacks the N6 service changes. The gate already lists both.
7. **E7 — my data run.** 121/122 with one load-induced timeout; the isolated rerun and the
   gate's run are both fully green. Not a product defect; see the hygiene item above.

## Usability and design feedback (Mac and iPhone)

- The wide composition, native segments and the history A/B panel now read correctly: the
  changed speaker leads, the affected interval is stated, the Around/Whole segment and the
  A/B pressed buttons sit above the strip, and the hour-scale caret is visible at 0.5 %.
- The hour-scale Arrange capture still leads with `Import 459–499` empty lanes; at 58 lanes
  the canvas is roughly 7,000 pt tall. Collapse lanes with no clips in the visible window or
  add a lane filter before N9's long-form work.
- Consider a one-line summary above the lanes ("Edited: Speaker 2 · 18.170–23.670") so the
  listener knows what to listen for before expanding lanes.
- Keyboard shortcuts remain undiscoverable on Mac; list them once in the More pull-down.
- On iPhone the four-lane cap keeps the A/B controls above the fold; the earlier
  `navigation-n6-takes-iphone.png` is from the first freeze and should not be cited for this
  one.

## Native audio, service, MCP, storage, security and deployment

- **Native audio.** `AudioEngine.swift` and `LiveAudio.swift` are unchanged from N4/N5; the
  N6 addition is `verifyDownload` in `StudioAudio.swift:34`, which only accepts
  `app:/data/download-*.part.wav`, requires 24 kHz mono 16-bit linear PCM, checks duration
  against the service's declared value within 50 ms and reads the first and last 4,096
  frames before the rename. `.tools/n6-reviewed-audio-checks.log` (30 checks) is a scripted
  PCM/ownership run, not acoustic evidence.
- **Storage.** Version 4 with layout splices retains every state, parent, branch, undo/redo
  and asset; chains are bounded at 49 links; digest collisions compare full entries; every
  successful save reinstalls the lazy representation (`document-save.ts`,
  `document-save.test.ts`). My randomized probe found no round-trip divergence.
- **Downloads.** Native path: Exact file-body streaming with a 400 MiB and 180 s ceiling,
  UUID validation before any request, app-owned staging, native validation, rename, and
  staging removal on every exit; the Fetch fallback is bounded at 8 MiB. Invalid or
  interrupted bodies leave the existing recording and document untouched
  (`recording-download.test.ts`).
- **Service.** Reservations transactional and capped; uncertain submissions never
  resubmitted; polling and downloads retry with bounded backoff; a completed raw artifact is
  processed on retry without another GET or paid call and removed after success; ffprobe
  preflight, killable bounded-output subprocesses and chunked peak extraction; feedback
  payload sizes bounded; cookies are 32 random bytes, 8 h, HttpOnly, SameSite=Lax, Secure on
  https, capped at 1,000; cross-origin POSTs refused. Fish remains disconnected; no spend.
- **Deployment.** Dockerfile pins Bun 1.4.2 and copies only the service, the shared script
  module and the peak script; the named tunnel serves only `audio.j1philli.gg`. The N6
  service changes are not yet deployed (E6).

## Future scope (not N6 defects)

- **N7:** Fish subscription/capability discovery, OpenAI and xAI adapters, supplied keys,
  durable background tasks, in-app assistant and universal MCP, revision-qualified
  proposals with accept/reject and thresholds, activity trail. The `.tools/n7-*` prototypes
  present in the tree are outside the manifest and were not reviewed.
- **N8:** durable project/audio sync, offline edits with apps closed, optimistic
  concurrency with auditionable conflicts and both branches retained, recovery of uncertain
  paid work across devices.
- **N9:** pronunciation research and memory, audio evaluation, music discovery with
  provenance, cloning by capability, cache policy, 30–60-minute multi-speaker workflows at
  generated quality (the 650-clip fixture repeats one bundled recording and proves structure
  and UI scale only), WAV/MP3 and further formats.
- Packaging: the N6 AppDrop share and README refresh once the gate closes.

## Final verdict, counts and remaining gate

- **Verdict:** no implemented-scope P1 defect on fingerprint `72eb…`; two P2 hardening
  items (timing-invariant margin; corrupt retained artifact never re-fetched) that do not
  require a new freeze before closure but should be scheduled; N6 **remains open on
  evidence**, not on source.
- **Evidence counted green on this fingerprint:** data 122 tests / 1,324 assertions (gate
  run; my run 121 + 1 load timeout, isolated rerun green); TypeScript clean; Mac native 51
  pass + 1 iPhone-only skip; iPhone functional 52 pass; Mac native Send 1/1 and Mac
  lost-reply recovery 1/1; typing/edit stress 84 actual edits and 585 retained states on
  each host; seven current Mac captures; separate-workspace Mac build with 47/47 studio
  hashes matching; my codec stress 3 seeds × 400 operations round-trip exact.
- **Disclosed interim (earlier fingerprints):** 72 MB interrupted/retry download on both
  hosts; 1,950-clip split stress on both hosts.
- **Remaining gate:** complete strict iPhone report read in full (workflows, largest text,
  layout, relaunch); iPhone Send and lost-reply fixtures on the final build; rerun or
  relabel the interim large-download and split-stress runs; service deployment smoke with
  the N6 service image; AppDrop publication and README update; the other two final
  reviews and their resolutions.
