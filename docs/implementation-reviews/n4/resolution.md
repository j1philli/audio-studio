# N4 review corrections — complete

N4 is complete after all corrections and final native verification. Fable, Opus and Astra have completed independent cumulative reviews.
Astra succeeded on the requested model after its earlier provider usage-limit failure.

The original gate understated the full regression failures. Its Mac run had three
failures; iPhone had four failed workflows and six compiler warnings. The corrected
take test passing separately did not make either full run green. Those original
reports remain in `.tools/navigation-n4-all-mac.log` and `navigation-n4-verify-ios.log`.

Implemented corrections awaiting final full native verification:

- Same-owner structural rebuilds retain native seek identity. Permanent paused and
  playing probes prove they do not rewind to a stale seek target. Different owners
  still apply their explicit first seek. Native audio suite: 46 checks passed,
  including hardware playback (`.tools/n4-fixes-audio.log`).
- Ripple changes end the audition so an outdated plan cannot keep playing while a
  different ripple choice is adopted. Mute controls are inert during auditions.
- A/B carries the acknowledged native focus offset across switches; default context
  is two seconds. Focus bounds, episode position and a focus/playhead band are visible.
  Candidate labels include identity/duration; comparison controls expose pressed state
  and the active candidate says Listening.
- Play can queue during episode preparation after Return. Candidate controls wait for
  native preparation; stale preparation retries cannot supersede a pending new plan.
- Marker selection leaves the audition before locating the requested episode moment.
  Split comparison failures explain the listening-specific isolated-voice alternative.
- Transition values are bound before cancellation, removing read-after-write ambiguity.
  The direction editor handles Escape as Done; its phone geometry regression is being
  rerun. The silence assertion now reflects the deliberate captured-silence support.
- Exact return is asserted against the stored parked position in the native UI workflow.
  New workflow coverage checks switching position and ripple invalidation.

Current data checks: 74 tests / 474 assertions and TypeScript pass
(`.tools/n4-review-fixes-unit.log`, `n4-review-fixes-types.log`). Full Mac and focused
iPhone reruns are `.tools/n4-reviewed-all-mac.log` and
`.tools/n4-reviewed-audition-ios.log`. Do not count them until their final output exists.

Still to assess: measured output/presentation latency (consumed frames must not be
called exact perceived/heard positions), history audition around the relevant edit,
and clean-workspace SDK Rust compilation. Do not blindly add overlapping platform
latency estimates. Full take-waveform composition and candidate-specific critique
belong in the remaining native/review milestones, as described by both reviewers.

The revised five-workflow audition suite passes on iPhone, including position-preserving
A/B and ripple invalidation (`.tools/n4-reviewed-audition-ios.log`). Both native builds
succeed after correcting the direction editor's key payload to a string. Full strict
iPhone verification is running in `.tools/n4-reviewed-verify-ios.log`; full Mac remains
`.tools/n4-reviewed-all-mac.log`. Source hashes: `.tools/n4-reviewed-source.json`.
Do not treat these full runs as passed before their final reports.

The corrected full Mac regression is green: **41 passed, 0 failed, one iPhone-only
skip** across all five test files. No runtime refusals or unarranged failures appear
in `.tools/n4-reviewed-all-mac.log`. Strict iPhone verification was still pending at that point; Astra subsequently
completed and found the three issues addressed below. N4 is not closed.

## Astra production corrections

- Show name, voice, personality and newly detected cast members invalidate preparation
  and advance the revision/request identity of every draft in that show under the
  existing library lock. Previously prepared remote episodes remain immutable.
- Opening a generated episode retains its original job identity and current choice in
  the local take cache. Original audition resolves the original-marked recording; an
  uncached original explains the explicit take-download path. It never substitutes
  an adopted remote choice. Fresh-device/remote-adoption, later download and offline
  cached audition regressions exercise this through the real mocked service.
- Export clipping feedback uses the current completed render's cumulative clipping
  result, independently of the transient live meter. Render errors are exposed and
  export readiness requires the current render. A native regression covers a clipping
  overlap later in the timeline while paused at zero, then a clean rerender after undo.

Data checks after these changes: **75 passed, 503 assertions**, types and Contract
compilation clean (`.tools/n4-astra-fixes-unit.log`, `n4-astra-types.log`,
`n4-astra-contract.log`). No provider credits were spent.

The preceding iPhone verification passed all **42 workflows**, first/end-screen
layout checks and **43 largest-text screens**, with no app layout/compiler findings.
However source changed before its final scrolling/relaunch probes, so those probes
refused the stale build. This run is **not a clean strict verification** and is
retained as partial evidence in `.tools/n4-reviewed-verify-ios.log`. The final revised
build must complete all checks without source edits while it runs.

## Final gate — passed

Final fingerprint: `0be59166ba2d5c16591ec45b64bcb28000f2f34e437cca7071b8feba1e66693f`.
Individual hashes: `.tools/n4-final-source.json`; all remained unchanged throughout
the final native checks. The original gate and intermediate records above are retained
for the review history; this final result supersedes their pending status.

- Strict iPhone verification: **43 passed, zero failed; clean**, no app findings.
  **45 largest-text screens** fit, light/dark first and end screens pass, and native
  relaunch succeeds. `.tools/n4-final-verify-ios.log`, 860.4 seconds.
- Full Mac: **42 passed, zero failed, one iPhone-only skip** across five files.
  `.tools/n4-final-all-mac.log`. All six audition/export workflows pass.
- Service/data: **75 passed / 503 assertions**, TypeScript and Contract compile clean.
  Native audio remains **46 checks passed**, including real hardware playback and
  paused/playing same-owner structural rebuilds.
- Fresh corrected Mac captures: `docs/ui-audit/evidence/navigation-n4-final-mac.png`
  and `navigation-n4-final-locus-mac.png`; the latter shows the audition position/focus
  band after scrolling upward. Comparison layout still uses a narrow column on Mac;
  deliberate wide composition and candidate waveforms remain N6.

All three independent cumulative reviews are present: `fable.md`, `opus.md`, `astra.md`.
Their implemented-scope findings are resolved. N5 follows without a user checkpoint.
No physical iPhone/output latency, clean-machine packaging or live provider quality
claim follows from these checks. No provider credits were spent or SDK feedback sent.
