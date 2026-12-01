# Native navigation implementation

## N0 — native bars and scoped Export

Shipped in [iPhone trial build 8](https://appdrop.app/d/hc4mgcde3d), 2026-11-16.
The final embedded Mac app is rebuilt and open for review.

- The episode bar keeps its inline episode title and exposes Review plus More.
  Library, audio history, Export and service connection are in More. Listen/Arrange
  remains a document control below the title, rather than another navigation level.
- Route headers use semantic native projection without custom header backgrounds,
  padding or button dimensions. Editing and connection titles are inline.
- Export is a native modal route with one Close action. Close and system dismissal
  pop the actual caller; they no longer jump to a hard-coded editor URL.
- Connection uses the system Back action, with no second authored Editor button.
- The episode score explicitly uses `navigationSplit="none"`. Real AppKit
  inspection found that Exact otherwise inferred a list/detail split from its
  passage actions, leaving an empty detail pane. A spoken score is the document,
  not a navigation sidebar. The planned library split remains a separate change.

This slice changes chrome and Export presentation. Show/episode route identity,
one root transport, continuous browsing and audition return are later gates in
[the combined plan](README.md); they are not claimed complete here. Existing
pause behavior on Export, Takes and Library is preserved during this slice.

Final validation and release details follow below.

## Native checks so far

- Final Mac interaction suite: 21 passed, including cached-take workflows, live
  gain/mute/solo, WAV/MP3 exports, review anchors and the new Export return regression.
- TypeScript: `tsc --noEmit` passes.
- AppKit `--chrome platform` confirms the episode title, Review item and native
  More menu. Export is a projected sheet with one native Close button.
- The rebuilt embedded Mac app was restarted outside the driver. Real keyboard
  Escape and Command-period each close Export. Native Connection Back returns to
  Arrange; the selected Eli passage, saved revision 2, 50% gain and one existing
  review note were retained. No audio edits or provider requests were made during
  the manual inspection.
- Evidence: [Mac workspace](../evidence/navigation-mac.png),
  [Mac Export sheet](../evidence/navigation-mac-export.png),
  [Mac Connection](../evidence/navigation-mac-connection.png).

Keyboard results above come from the rebuilt app's real native window. SDK
feedback remains disabled by the project's standing preference.

## iPhone regression correction

The first full iPhone pass found 20/21 interactions passing, no normal layout
findings and no overflow across 23 largest-text screens. The new repeated
navigation regression failed: after Export → Close → More → Connection, Back
closed a logical popover left behind by the menu choice instead of popping the
Connection route. Waiting for transitions did not correct it.

Menu actions now explicitly hide the episode popover before navigating or changing
the history panel. A targeted iPhone drive confirms Back reports `route` from
Connection and `sheet` from Export, each leaving only the home route. The regression
also asserts the route stack length, rather than inferring return from the unchanged
Arrange mode. No extra Back or delay was added to conceal the failure.

## Real native menu and touch checks

Actual AppKit menu inspection found Shows & episodes missing from the visible flat
menu even though driver activation could address it. Standard Navigation/Episode
menu sections expose all four commands in the rebuilt real app. Shows & episodes
was opened through the native menu and Back returned to the saved Arrange workspace.

The final embedded iPhone app was installed and opened outside Exact's driver.
Agent-device touch inspection confirms the UIKit pull-down has Shows & episodes,
Service connection, Audio history and Export. Close returns from Export; a completed
left-edge swipe returns from Connection; a downward gesture from the Export bar
dismisses the sheet. Each returns to Arrange with the same timeline/transport.
This does not establish cancelled interactive-Back semantics or trim-edge conflicts.

Evidence: [iPhone workspace](../evidence/navigation-iphone.png),
[iPhone native menu](../evidence/navigation-iphone-menu.png),
[iPhone Export sheet](../evidence/navigation-iphone-export.png).

The second iPhone pass passed all 21 interactions and its layout checks, but its
relaunch receipt became stale when the final menu grouping changed source. The
third pass uses the rebuilt final bundle and frozen source; only that final result
will establish the release gate.

## Final release gate

- Final Mac suite: **21 passed, 0 failed** (`.tools/nav-n0-mac-tests-final.log`).
- Final iPhone verification: **clean**, **21 passed, 0 failed**, no normal layout
  findings, and no overflow across **23 largest-text screens**, including relaunch
  (`.tools/nav-n0-ios-verify-final.log`, 544.8 seconds).
- Two desktop-sized tests are scaled to 402×268 on the phone; contrast/target sizes
  are not assessed there. The app keeps its dark scheme. The attached simulator
  keyboard is minimized, so this does not establish software-keyboard layout.
- AppDrop revision **8**, Audio Studio **0.1.0 (8)**, **9.5 MB**, published at
  https://appdrop.app/d/hc4mgcde3d. The production package contains the final plan.
- The final normal Mac and simulator apps are left in Arrange. Existing local
  edits/settings were retained; manual inspection did not edit the audio or send notes.

No service/model/audio-engine source changed, so the existing service and native
signal suites were not rerun. The native interaction suites exercise both export
formats and the existing live-audio behavior. No provider credits or remote agent
messages were used. Physical-iPhone install/playback, full VoiceOver, unusually
long titles, cancelled Back and trim-edge gesture conflicts remain explicit checks;
this slice makes no new performance claim. N1 document identity is the next slice.
