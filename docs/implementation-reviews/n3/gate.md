# N3 passage workspace — review gate

Frozen N3 source fingerprint: `0c11eb502cc54edabb3b5c366314b70c14e93f46db3a6606b80bbaa35ec7de50`. Individual hashes:
`.tools/navigation-n3-source.json`. N2 is staged; the current diff is N3's Contract
UI/controller, the updated inline-comparison test and new `passage.test.contract`.
No source changes are planned while reviewers inspect this gate.

## Implemented

- One addressable passage route on Mac and iPhone, with before/this/after dialogue.
  Neighbor trips replace the current detail; Back stays one trip to the score.
  Opening/focusing a passage does not seek. Explicit Play passage does.
- Passage Listen and local Arrange representations. Local time windows cap at 30 seconds,
  resize to the actual plot, and keep their scale through a trim/move. Passage start,
  At playhead, pan and zoom are explicit controls. Numeric source/timeline edits remain.
- Compare performances inline in the same passage. Shared TakeWorkbench retains pinned
  current takes, recent/all candidates, cache state, direction, costs and local adoption.
  Closing comparison stays on the passage; native Back returns to the score.
- One trim/move gesture produces one history edit, with source captured at drag start.
  Stale arrangement geometry cannot commit a drag. Handle targets sit beyond a label
  gutter rather than on the native Back edge; numeric alternatives remain accessible.
- Long Arrange views show the selected/playing passage text; the full script stays in the
  virtualized Listen score. The full waveform overview is retained. This fixed a real
  600-passage native settle timeout caused by rendering every paragraph under Arrange.
- Native resize callbacks reserve the root transport's real height and fit local plots,
  including changes in labels, font sizes and notices.

## Checked before review

- Contract compile and TypeScript pass; unchanged data/service suite: 64 tests, 407
  assertions. Logs `navigation-n3-gate-compile.log`, `navigation-n3-gate-types.log`,
  `navigation-n3-unit.log`.
- Four focused native passage workflows pass on both Mac and iPhone, including route
  replacement, no focus seek, inline cached adoption, numeric editing/undo, stable window
  scale and a phone-sized plot. `navigation-n3-frozen-passage-{mac,ios}.log`.
- Real native hour fixture: 600 passages; opening passage 519 and local Arrange settles
  on both platforms. Its 12.5-second window contains three clips. Synthetic repeated
  bundled source; no generated-hour or alignment claim. Logs
  `navigation-n3-hour-settled-mac.log`, `navigation-n3-hour-bounded-ios.log`.
- Actual UIKit simulator in an isolated scratch store: trim-in pan from (123,390) by
  (36,0) over 700ms changed source/timeline start to ~0.684s. A cancelled edge pan from
  (2,390) by (55,0) over 1200ms kept the same passage/trim. One Undo returned to revision
  0 with two history states. The log's later `state top` command is invalid harness
  syntax, after those revision/history results; it is not counted as an app failure.
- Completed native edge pan, separately in a ready isolated local-Arrange screen:
  (2,390) by (360,0) over 700ms returns to the episode; final stack 3, revision 0,
  history length 1. `navigation-n3-back2-ios.log`. No real project was edited.
- Fresh native captures in `docs/ui-audit/evidence/navigation-n3-*`: phone/Mac context and
  inline takes; phone trim and Back; synthetic hour detail. Earlier failed/timed-out
  probes remain in .tools as failure evidence.
- The full Mac regression suite and full iPhone verification are running. Do not count
  them as passed until their final reports exist. Relevant logs:
  `navigation-n3-main-mac.log` and `navigation-n3-verify-ios.log`.

## Scope for independent review

Review the entire cumulative project independently, including the new UI's usefulness,
not just the changed lines. N4 still owns one native audition engine, explicit parked
return and actual contextual A/B. N5 owns addressed notes/receipts/history and task
sheets. N6 owns final wide Mac library/score/detail, menus, durable view refinements and
broad release/accessibility gates. Providers/agents, sync/conflict review, pronunciation
and music remain planned. Do not demand historical migrations: user says pre-GA
backward compatibility does not matter. Current edits and source identity still matter.

The service is deployed and reachable: default MCP SDK and identified clients discover
15 tools. The earlier Python-user-agent 403 is diagnosed. Fish is not connected; the
10,000-credit budget has zero reservations/jobs. No paid calls. SDK feedback is never.
Reviewers must not drive UI, rebuild native apps, contact providers or modify sources.

## Evidence caveats

Correction after Opus review: the takes captures are identical to their passage
captures, including the settled Mac capture. The earlier animation-frame explanation
was incorrect. Comparison is mounted below the visible viewport; the test harness
scrolls to its controls and therefore does not prove usable visibility. The final
iPhone report confirms an invalid ordinary-scroll call using the virtualized-list
form of `scrollIntoView`. This is an open N3 blocker.

The full Mac suite finished with 31 passes and one iOS-only skip. Final iPhone verify
finished with 32 tests passed, but reports **20 problems**: four runtime refusals,
ten keyboard-covered controls, four overlaps at the largest text size, one undersized
library target and one ruler-label overlap. Exit status 0 does not make this gate pass.
See `.tools/navigation-n3-verify-ios.log` and `studio/.exact/verify/ios-findings.txt`.
The root transport can occupy the available screen at accessibility text sizes; its
resize callback alone is insufficient. Resolve these findings before closing N3.

The synthetic-hour captures predate the frozen source. Recapture after the corrections
with actual plot-width and visible-range checks. Gesture evidence also predates the
final local navigation buttons and fixed base span; pointer handlers and the edge
gutter did not change. Exact parked-audition gestures remain N4's gate.
