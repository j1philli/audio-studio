# N4 native audition owner — cumulative review gate

Frozen source fingerprint: `e8e05bcf141d50101baa3a135e31eb76ee5c436d2a8236d17cb8a619d56b23c3`.
Individual hashes: `.tools/navigation-n4-source.json`. N3 is staged; `git diff`
and the new audition module/tests are N4. No source changes while the three reviews run.
Review the entire cumulative project independently, not just this slice.

## Implemented

- Episode, current edit, original performance, candidate, captured note mix and history
  use the same native StudioLiveAudio engine. The separate `<audio>` preview and its
  source-preview data functions are gone. The root transport controls the actual target.
- First audition parks the consumed episode frame. Candidate switches keep that same
  episode bookmark. Return, Stop, close comparison, route departure and adoption return
  paused. Audition Pause/Play and seeks operate on the audition; no implicit episode
  resume. Main playhead/range/window stay parked while the audition advances separately.
- Native command tickets reject late prepare/Play effects. Each configuration mints an
  intent ticket, including revision changes/restores. Stale callbacks cannot overwrite
  the current owner; retries avoid generating a perpetual stale-response cycle. Plans
  and playback preparation revalidate source/revision after asynchronous asset checks.
- Current/original/candidate comparison supports actual temporary in-episode replacement
  with the selected ripple policy, or isolated voice. Context A/B uses the same lead-in
  and real source samples. Auditioning never commits history or publishes a choice.
- Captured mix playback reconstructs the referenced revision, overlap, mute/solo and
  gains. Missing revisions/assets produce errors rather than substituting current audio.
  History can be heard before restoration. Explicit Restore ends its audition.
- Plans validate known immutable assets, metadata bounds, unique IDs, gain/timing and
  the native 2,000-clip limit. The engine streams these plans without a whole-episode WAV.
- Primary transport actions precede long labels so they stay reachable at large text.
  Ordinary audio editing is inert during an audition; Return restores the episode owner.

## Verification and honest limits

- Service/data: **74 passed, 474 assertions**; TypeScript clean. Logs
  `.tools/navigation-n4-unit.log`, `navigation-n4-types.log`.
- Native audio: **44 checks passed**, including actual hardware playback, PCM/export,
  live mute/gain, underrun/concurrent-render checks, stale-owner rejection and exact
  consumed-sample parked return remaining paused. `.tools/navigation-n4-native-audio.log`.
- The initial two audition workflows pass on Mac and iPhone. Full Mac also passes the
  added overlapping-note and history-audition workflows. Logs
  `navigation-n4-owner-{mac,ios}.log`, `navigation-n4-all-mac.log`.
- Full Mac initially found one old test asserting removed `takePreview`/`previewFile`
  state. The assertion now checks active native ownership/selected candidate/readiness;
  the corrected take/adopt/undo case passes in `navigation-n4-take-regression-mac.log`.
  The full iPhone verify already started with that earlier assertion; read its final
  report, do not assume it is green. `.tools/navigation-n4-verify-ios.log`.
- Current capture/log: `docs/ui-audit/evidence/navigation-n4-current-mac.png` and
  `.tools/navigation-n4-current-capture-mac.log`. It is a native Mac capture; no physical
  iPhone or generated-hour claim. N3's strict iPhone verification was clean: 37 workflows,
  39 largest-text screens; see the N3 resolution for its separate frozen evidence.
- A separate temporary Mac prototype failed a fresh SDK Rust bake on unstable
  `atomic_try_update` in `exact-motion` with Rust 1.97. The existing project workspace
  builds both hosts successfully. No SDK/source workaround was applied. This fresh
  workspace/packaging limitation must be assessed before final release; the successful
  app builds are not evidence that the separate clean prototype compiled.

## Confirmed open defect — must fix before closing N4

The unchanged same-source structural configure branch sets `lastSeek = -1`. Its next
transport request with an unchanged seek counter replays the cached UI seek target,
instead of preserving the native position. A standalone native probe parks at
`0.37501133786848073`, changes only the episode duration, then sends the unchanged seek
counter with its old target: actual position becomes `0.0`.
`.tools/navigation-n4-rebuild-probe.log`; `/tmp/audio-studio-n4-rebuild/main.swift`.
This predates N4 but violates the current audio workflow. Preserve same-source seek
identity (while allowing explicit new seeks and different owners), add the regression
to native checks, and rerun after the combined reviews. Source stays frozen meanwhile.

## Scope boundaries

N5 still owns addressed review/history/receipts and remaining task sheets/time-machine
workflow. N6 owns the deliberate wide Mac library/score/detail composition, keyboard,
final accessibility and publication checks. Provider/agent, cloud/conflict,
pronunciation/music and production-quality milestones remain planned. User says
pre-GA: do not require historical migrations/backward compatibility. Protect current
edits, source identity, credits and external activity facts.

No paid generation or provider calls, no secrets accessed, no SDK modifications or
feedback, no deployment in N4. Fish remains unconnected with the authorized 10,000-credit
cap unused. Reviewers may run unit/type checks but must not drive native UI, build apps,
contact providers/deployments, or alter app/service/test files. Write only your own
`docs/implementation-reviews/n4/{fable,astra,opus}.md` report; do not read the other N4
reports. Separate current defects from future scope and challenge the evidence.
