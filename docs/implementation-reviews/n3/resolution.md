# N3 review resolution

Status: complete. Final source fingerprint `6e64f221990bdd18543ac25f37d480f1f68c77c7b28b40d40f70f8aef37363b1`; individual hashes are
in `.tools/navigation-n3-final-source.json`. Strict iPhone verification is clean.

Fable, Astra and Opus independently reviewed the entire cumulative project. Their
reports are [Fable](fable.md), [Astra](astra.md), and [Opus](opus.md). The reviewed
fingerprint remains in [the original gate](gate.md); the changes below address that
review. No provider calls, credit spending, deployment or SDK modifications occurred.

## Implemented-scope findings

- Comparison is directly below the current passage and before its editing controls.
  Its reveal uses the element form of `scrollIntoView`, and an actual viewport-frame
  assertion checks that the heading is visible. Closing or changing passages cancels
  pending previews. Expansion and retake text are reset under an episode/passage
  identity, and submission refuses a mismatched draft owner.
- Neighbor traversal uses adjacent indices in stable time order, including equal-start
  clips. Tapping an already-visible neighboring waveform preserves the local window;
  explicit context trips reset the focus. The move handle no longer also invokes a
  selection press. Whole context cards are tappable; truncated excerpts show an ellipsis.
- The initial local window fits the focused audio with padding; two-second clips have
  both trim handles immediately. Zoom centers on the focus/playhead. The prior plot
  stays mounted while refreshed geometry is inert, and edits retain their window scale.
  The local plot includes playhead, range and note overlays. Notes have a separate ruler
  rail, and accessibility ruler labels no longer overlap.
- Clip labels avoid the trim-in handle. Partial waveform slivers under 44 points are
  descriptive waveforms rather than undersized buttons; context navigation and exact
  timing controls remain available. The old narrow inline Inspector was removed.
- Drag commits carry source and revision; a newer audio edit rejects the stale drag
  without a history mutation. Split, duplicate, import and commit enforce the native
  2,000-clip limit. A full episode refuses import before any native file copy.
- Locate in Arrange uses the correct element-scroll form. Score restoration/reveal
  waits for the actual episode document to be ready. The virtualized score has a
  stable agent target and an accessibility label.
- The root transport is bounded and scrollable at large text sizes. Keyboard editing
  uses the native Play/Pause and Done accessory; the full transport returns on Done.
  Symbols scale with text. Library episode buttons meet the minimum target size.
- Episode actions use a native sheet opened by the native navigation-bar More button.
  Choosing an action removes the sheet before navigating; dismissing it preserves
  episode playback. This replaces unsupported native-header-menu dismissal commands.
  Exact documents that UIKit navigation-bar menus lack command dismissal/toggle
  observation (`vendor/exact/docs/contract-grammar.md`, popover host commands). The
  earlier removal of `hidePopover` exposed a real Back problem; retaining it produced
  runtime refusals. No SDK change or feedback submission was made.

## Verification record

- Data/service checks: 66 tests, 420 assertions; TypeScript clean. New boundary tests
  exercise the clip limit, rejected import before copying, and a stale revision drag.
  Logs: `.tools/navigation-n3-fixes-unit.log`, `navigation-n3-fixes-types.log`.
- Eight passage workflows pass on both platforms: stable neighbor trips/focus, visible
  cached comparison/adoption, Mac/phone fit, retained trim scale, cancelled preview,
  retake draft ownership, zoom/pan/actual drag with one Undo, equal-time traversal and
  two-second trim handles. The local note/range/playhead helper also passes on Mac.
- Before the final menu correction, full iPhone verify had 36 tests passed, no normal
  layout findings, and no spills across 38 largest-text screens. It still reported
  one unsupported `hidePopover` call; that report is not a clean gate. The subsequent
  native-sheet version passes the affected export/Back, keyboard and local-zoom
  workflows. The final strict report, `.tools/navigation-n3-actions-verify-ios.log`,
  is **clean**: 37 tests passed, no runtime or normal layout findings, no spills across
  39 largest-text screens, and persisted relaunch passed (691 seconds).
- The native-sheet Mac run passes 36 workflows with one iPhone-only skip:
  `.tools/navigation-n3-actions-all-mac.log`.
- The 600-passage synthetic fixture's Listen score materializes and scrolls to passage
  519 (`scoreKey == "p519"`, 602 score rows). A 1440-point Mac local plot measures
  527 points with three visible clips. These are repeated bundled sources for scale
  checks, not a generated hour or 600 distinct recordings. Fresh captures/logs use
  `navigation-n3-final-*`; earlier overflowing and identical takes captures remain
  historical failure evidence.

## Subsequent scope

N4 replaces the separate preview element with one native audition owner, exact paused
episode return and actual current/original/candidate context comparison. N5 owns the
addressed review/history/receipts and remaining task sheets. N6 restores deliberate
wide Mac composition and final menus, keyboard/accessibility and release checks.
Provider/agent, cloud/conflict, pronunciation/music and production-quality milestones
remain in the execution roadmap. Historical route and data migrations are waived by
the user's pre-GA instruction; current edits and source ownership remain protected.
