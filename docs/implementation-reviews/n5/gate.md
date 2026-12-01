# N5 addressable review and time machine — cumulative review gate

Frozen source fingerprint: `5edb8287dbedf8267f527c9c93480f3b9fc8e1c103e19a6c2b9a48d4531e5c4e`.
Hashes for all first-party studio/service/tools files: `.tools/n5-source.json`.
N4 is staged as baseline; unstaged changes and new N5 files are the current slice.
Review the entire cumulative project independently, not only this diff. Do not read
other N5 reviewers' reports. All three reviewers get the same full scope.

## Implemented

- Review notes have source/show/note-qualified routes. Previous/Next replaces the
  addressed note instead of growing the stack. Notes, receipts and history details
  can reopen through bookmarks/cold links. Missing/deleted details explain recovery.
- Receipts are separate immutable delivered-package pages, with captured-reference
  audition that still works after the live note is edited or deleted.
- Send first freezes a preflight package locally under document/review locks. Native
  navigation-bar Send delivers exactly that package. Later comment/timeline changes
  remain unsent; acknowledged receipt content remains unchanged. Unattempted packages
  can be discarded without deleting notes. Attempted/uncertain deliveries must retry
  the same payload. Monotonic local package IDs avoid reuse after discard. Late UI
  replies are guarded by their initiating source/route.
- Audio history is a pushed screen with addressable revision details, actual parent
  relationships and affected audio ranges. Context listening starts around the edit;
  full-revision listening remains selectable. Restore preserves later states and
  abandoned branches; new edits record the actual restored parent.
- Precise range, recording import, export and episode outline use native sheets.
  Range Apply is in the native navigation bar so the keyboard cannot cover it.
  Import reviews a chosen file before adding a lane; late picker/import replies are
  source-qualified. Outline searches script/speaker and opens a passage without seeking.
- One existing native audio owner/transport remains in use across these routes.
  Note/history neighbor IDs are computed in the data layer instead of walking each
  whole list inside every row. Listening bookmarks exclude task sheets.

## Evidence currently complete

- Service/data: **79 passed, 545 assertions** (`.tools/n5-final-unit.log`). TypeScript
  and Contract compile clean (`n5-final-types.log`, `n5-range-contract.log`). Only the
  pre-existing platform-accent compiler note remains; it was not counted by N4 verify.
- Both native builds succeed (`n5-range-mac-build.log`, `n5-range-ios-build.log`).
- Four new offline native workflows pass on **both Mac and iPhone**: addressed note
  traversal/cold reopen, contextual history/branch preservation, outline/range sheet,
  and explicit recording import/undo. Logs `n5-range-reviewflow-{mac,ios}.log`.
- Complete native Send preflight passes on **both hosts** against an isolated local
  mocked service: save first critique, freeze, edit later critique, reopen the original
  package, Send, inspect immutable receipt, hear delivered reference, return paused,
  and verify the later critique remains unsent. Logs `n5-native-preflight-{mac,ios}.log`.
  Test audio is bundled system voice; Fish behavior is mocked and no provider/network
  generation occurred. The local fixture server has been stopped.
  Reproduction helper: `tools/native_review_fixture.ts`, template
  `tools/native-review.test.contract.in` (run from repository root; generates the
  explicit test under `studio/tools`, outside the default test suites).
- Current native captures: `docs/ui-audit/evidence/navigation-n5-note-iphone.png`,
  `navigation-n5-note-mac.png`, `navigation-n5-history-mac.png`. They prove the current
  routes/composition, not wide Mac design completion. The Mac history capture has
  substantial unused space; library/score/detail composition remains N6.

## Full checks running — do not assume green

`.tools/n5-all-mac.log` and `.tools/n5-verify-ios.log` are the cumulative full Mac
regression and strict iPhone verification. Read their completed reports, including
runtime/compiler/layout findings. Until both finish and review corrections are
resolved, **N5 is not closed**. The first N5 focused check found a one-sample playhead
rounding assertion and the keyboard-covering Apply control; both were fixed and all
four revised workflows pass. No source edits are allowed while this gate runs.

N4's separate final gate was clean: 43 iPhone workflows, 45 largest-text screens,
42 Mac workflows plus one iPhone-only skip, 75 data tests and 46 native audio checks
including real hardware playback and same-owner rebuilds. See its resolution rather
than its earlier partial/red reports. N5 does not change the Apple PCM engine.

## Review boundaries and remaining scope

Review UI/controller/data/persistence/native audio/service/MCP/deployment/tests and
whether the audio workflow is usable and distinctive. Challenge evidence and races,
propose feasible fixes, and separate current defects from known future work. User
explicitly says pre-GA: no historical migration/backward-compatibility gates.

N6 owns wide Mac library/score/detail, comparison waveform composition, keyboard and
final accessibility/native polish/release. Clean-workspace SDK Rust compilation was
previously blocked on `atomic_try_update`; existing workspace builds succeed. Physical
output/presentation latency remains unmeasured; consumed-frame bookmarks are not exact
acoustic presentation timestamps. Providers, in-app assistant/universal MCP depth,
cloud/offline conflicts, pronunciation and music remain later roadmap milestones.

No real provider credits were spent, deployment or SDK changes made, secrets accessed,
or SDK feedback submitted. Fish remains unconnected, with the authorized 10,000-credit
cap unused. Reviewers may run read-only unit/type checks, but must not drive UI, build
native apps, contact providers/deployments, access secrets or alter production/tests.
Write only `docs/implementation-reviews/n5/{fable,astra,opus}.md` respectively.
