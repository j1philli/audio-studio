# N7 — candidate acceptance in progress

N6 remains the staged baseline, deployed service and published AppDrop build 9.
N7 source is unstaged/new, has not had its three cumulative milestone reviews, and is
not deployed or published. No Git commits, vendor edits, SDK feedback, real provider
calls or credits spent. OpenAI/xAI budgets default to zero; the owner's existing
10,000-Fish-credit cap remains separate.

## Implemented

- Official MCP 2.4.0 HTTP transport, modern and legacy client checks, scoped opaque
  agent credentials, origin/Host checks, isolated owner settings, explicit tool access
  rules. External agents can prepare supplied-script shows/episodes, generate through
  the cast's provider, request retakes, read feedback and author qualified edit proposals.
- Reusable provider/voice/personality cast snapshots. Mixed Fish/OpenAI/xAI generation
  atomically reserves the separate budgets before starting any line. USD speech joins
  the existing recording/take/download graph, reserves zero Fish credits and supports
  native audition, adoption and Undo. Incompatible provider voices/controls clear on
  provider change. Native live-schema Fish forms retain overrides per speaker offline.
- Actual xAI HTTP speech, OpenAI Realtime speech, OpenAI/xAI file transcription and
  constrained OpenAI Responses edit planning. Tests inject transports and use bundled
  or synthetic audio. Partial PCM, HTTP identities and durable intents survive failure;
  submitted uncertain work is never automatically submitted again.
- Fenced shared worker ownership, heartbeat and rolling-deployment standby handoff.
  Late responses cannot overwrite successor work. Fish retained-download repair and
  USD complete-artifact repair make no new paid generation request. Incomplete or
  unconfirmed Realtime PCM cannot become a complete take. Billing reservations remain
  until explicitly reconciled, separately from execution status.
- Native provider key/limit settings; AES-GCM server key storage, stale settings
  rejection and expiring agent connection issue/revoke. Keys never enter agent context
  or public task receipts. Owner REST settings cannot be changed by scoped agents.
- Immutable shared contexts and exact source/revision/hash-qualified proposals.
  Native Agent/Proposal/Provider receipt screens use the episode hierarchy, wide Mac
  score/detail and iPhone pushes. Cached A/B uses the existing parked audio owner;
  each distant changed passage has its own listening action. Acceptance commits once
  to history. Lost acknowledgements retry without reapplying or changing newer edits.
- Two-phase automatic approval: explicit online checking obtains a concrete policy
  grant; its cached application is entirely local/offline, parks audio, records the
  authorization and acknowledges separately. Undo never triggers reapplication.
  Show rules default off, are owner-controlled and revisioned. Current trusted checks
  clear only isolated small level reductions; timing, removals and new performances
  remain manual. Rule changes govern new grants, not grants already issued.
- Per-episode versioned assistant drafts, durable request tasks, clarifying questions
  and pending gain/timing/removal plans. The UI explicitly calls this an edit planner;
  it does not claim to have heard audio or completed generation/research it cannot do.
- Native recording transcription requests, queued-task cancellation, receipt/result
  refresh and complete text pagination. Lists omit full transcript/waveform payloads.
  Explicitly cached receipts and transcripts reopen offline; alignment reflects what
  the provider actually returned. Reading/transcribing never changes the audio revision.

## Acceptance record

Native-code candidate manifest: `.tools/n7-candidate-source.json`, SHA-256
`047e887332716344521c943d8ecc9cdee397d317ce8a688128cae92022d57d89`, 181 files.

Packaging follow-up manifest: `.tools/n7-packaging-source.json`, SHA-256
`bd6afd048cc8b8c01ace12c93037ec92d144cc093155f6fc8bcdcd8d9b68de93`.
Only `Dockerfile` and `tools/coolify_bundle.py` differ from the native-code candidate.
All service, studio and dependency files are byte-identical. The corrected recipe
copies the service's complete shared-module dependency closure. The isolated Linux
ARM64 container builds and passes health/settings with networking disabled, no keys,
zero dollar budgets and no provider calls; `.tools/n7-container-smoke.json` records it.
The queued strict verification originally names the earlier manifest and will refuse
its changed packaging; run strict verification on the packaging manifest explicitly.
Do not report that provenance refusal as a passed verification.

Read and passed:

- Current complete data suite: `.tools/n7-candidate-all-tests.log`, 217 tests / 2,127
  assertions. TypeScript clean. Contract has no new warning; the established platform
  accent note remains. Both real native builds completed on this manifest.
- On the candidate, `.tools/n7-candidate-receipt-mac.log`: playback prevents auto apply;
  pausing accepts once; Undo/Redo and retained authorization hold; native policy form
  saves; a mocked transcription completes; cached receipt/transcript reopens without
  another request or audio revision. Zero real calls.
- Earlier functionality runs (not final source evidence): native external MCP + lost
  reply + in-app planner on both hosts; cast/provider controls on both; Fish schema
  forms and invalid-value rejection on both. These must be rechecked on the candidate.
- Mixed-provider controller, retained complete/partial artifact distinctions, source
  binding, response fencing, worker standby handoff, sibling-save ownership and distant
  proposal listening windows have permanent service tests in the complete suite.

The iPhone candidate transcription/receipt fixture also passed, including cached text
and unchanged audio revision. Its screenshot was inspected alongside Mac.

Full Mac regression has completed: 57 passing workflows and one iPhone-only skip;
all seven file summaries and the command exit status were read. iPhone is still running.

Still pending: complete iPhone native
suite, strict iPhone verification, current external-agent/model-control fixtures,
Send/recovery variants and current captures, separate-workspace build, all three
cumulative reviews/resolutions, deployment smoke and the next AppDrop trial.

## Subsequent authorized work

N8 implements actual project/audio sync, cross-device cloud heads and local/offline
conflict choices, retaining both branches and exact auditionable states. Authorization
and decision conflicts across devices must be reconciled there; an accepted shared
context is a historical receipt, not a claim that it is the current cloud head.

N9 completes pronunciation research/memory/comparison, broader music discovery and
usable beds, rendered/perceptual quality checks, long-input transcription, capability-
led voice cloning, cache policy and long-form/payload performance. At 1,950 clips N6
measured about four seconds to settle structural edits; do not call that solved.
Live provider consent/spend and physical-device/acoustic acceptance remain distinct
from simulated-provider and simulator evidence. Continue without a user checkpoint.


## Acceptance update after the initial review cutoff

Both full native reports are now complete and read in full: **57 passed / zero failed /
one platform-only skip on each host**. Their code/dependency hashes match the current
source exactly; only the two documented packaging files differ. Mac model controls and
external-MCP/assistant/lost-reply fixtures pass on the packaging manifest. The separate-
workspace signed development Mac build passed and all **60 studio files** matched before
and after; it shares the pinned SDK and dependency cache.

The original queued strict command exited 1 solely because it correctly refused the
obsolete packaging manifest. The acceptance coordinator has now started strict iPhone
verification on `bd6afd…de93`; it is **running, not green yet**. It will then run current
iPhone model/agent fixtures and all four Send/recovery variants sequentially. See
`acceptance-in-progress.json` for the explicit provenance and remaining statuses.
