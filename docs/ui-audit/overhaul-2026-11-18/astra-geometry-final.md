# Astra final geometry review

18 November 2026. All nine supplied frames pass visual inspection at their captured sizes. One P2 remains in the frozen source for a short Mac window with an addressed clip. Actual accessibility-size geometry and VoiceOver traversal remain unverified.

## P2 · Duplicate section picker in a short, wide Mac window

Set the viewport to 1200 × 520 at standard text size. Open the sample episode, open Find a passage and choose clip 3. The wide performance route renders both the standalone episode-section row and the editor toolbar. At this height each supplies a native picker named “Episode workspace” with the same test ID. The standalone row consumes space above the score and inspector. The toolbar also offers “Edit clip” for the clip already open. The same window shows a single section picker at the episode root. This finding follows from the two simultaneous render conditions. The supplied wide images cover the taller layout. [Wide threshold](../../../studio/app.contract#L2179) · [Toolbar conditions](../../../studio/app.contract#L3417) · [Standalone picker](../../../studio/workflow-ui.contract#L17)

The agreed fix is pending. Keep the short toolbar on both routes, show its Edit clip button only on the episode root, and show the standalone episode-section row on wide performance at heights of 600 or greater. Preserve passage search, Script/Timeline and document editing controls. Verify with clip 3 addressed at 1200 × 520, then narrow the window and confirm that Maya’s third clip remains selected.

## Captured geometry

| Surface | Observed result |
|---|---|
| iPhone landscape, 874 × 402 | The light Edit picker and Edit clip share the first toolbar with Script/Timeline. The fixed passage summary has cleared the timeline. The ruler, a full Maya lane and the beginning of Eli’s lane are visible above the footer. The scrubber, both time labels, skips, Play, Stop, Fix and Praise fit on one row. [Landscape](landscape-fixed-ios.png) |
| Mac, 1440 × 1012 | The inspector occupies the right-hand pane from approximately x=914 to the right edge. Performance shows the selected Maya passage, waveform, audition action and take direction. Mix shows the volume slider, presets, peak and mute controls. The score and episode footer remain visible in both. These captures predate the last shared-toolbar change. [Performance](wide-fixed.png) · [Mix](wide-mix.png) |
| iPhone clip, 402 × 874 | Eli’s 0:05.436–0:11.256 selection has his words and blue waveform with playback at 0:00. Maya’s 0:11.756–0:17.166 selection has her words and mint waveform with playback at 0:22. The tool switcher, passage playback and episode transport are visible in both. [Eli](clip2-at-zero-ios.png) · [Maya](clip3-ios.png) |
| iPhone Library and Settings | Library distinguishes the current episode from its show. Settings provides Back and readable entries for voice, providers, background work and storage. Both screens have their full height while playback is idle. [Library](library-ios.png) · [Settings](settings-ios.png) |
| iPhone Produce and Review | Produce identifies Eli and provides a direct Open this clip action above the production tools. Review identifies its active section and episode, and reports the empty outbox. [Produce](produce-ios.png) · [Review](review-ios.png) |

## Earlier findings checked against the freeze

- Both New episode entries now require a local show. The empty cloud-only show cannot invoke local draft creation. [Show toolbar](../../../studio/app.contract#L3319) · [Empty state](../../../studio/app.contract#L3343)
- All 20 route-player bindings scope the audition label and speaker to its owning URL. A retained route showing the episode uses the parked time, episode duration and paused state during audition exit. Interactive Back and cancellation still need native transition evidence. [Route-player binding](../../../studio/app.contract#L3243)
- The wide inspector has an explicit width and can shrink. Explicit Edit clip opens the performance route with a clip ID at either width. Selecting another clip in that wide route replaces its clip address. The shared editor toolbar remains on the wide performance route, and its inspector suppresses the extra Undo/Redo pair. A focused test specifies the clip-3 resize and Back sequence. [Addressing](../../../studio/app.contract#L2510) · [Edit clip](../../../studio/app.contract#L2550) · [Shared toolbar](../../../studio/app.contract#L3419) · [Inspector](../../../studio/app.contract#L3614) · [Resize test](../../../studio/navigation-guards.test.contract#L157)
- Short-height episode Edit places Edit clip in the toolbar and omits the pinned selection summary. The player puts seeking and transport on a single row when space permits. Both native section and clip-tool pickers use the light accent on the dark editor. [Edit toolbar](../../../studio/app.contract#L3421) · [Summary](../../../studio/app.contract#L4009) · [Player](../../../studio/workflow-ui.contract#L119) · [Pickers](../../../studio/workflow-ui.contract#L17)

Reviewed source manifest SHA-256 `bdb261ccee3983af92227e5b4147b47de8141fd2799a6fdbc8bfa3dd0f5f3adf`. The native Mac and strict iPhone regressions and delivery fixtures are tracked separately. This verdict covers the settled frames and the cited source conditions.
