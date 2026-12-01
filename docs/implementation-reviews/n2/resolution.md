# N2 review resolution

Fable, Astra and Opus independently reviewed the full cumulative project. Their original
reports are retained. The final frozen source fingerprint is `27f2db388469eb9c231cc1babf45de74bab226ab11052717677bf103d709a52c`; individual
file hashes are recorded in `.tools/navigation-n2-source.json`. Earlier red logs are
superseded by the final logs listed below. No further source edits followed those runs.

## Findings resolved

- Preview handoff acknowledges that the episode is paused before starting preview audio.
  Parking an absent/unprepared graph safely acknowledges silence. Stop stops preview too;
  episode Play/seek are disabled during preview, pending handoff is visible, leaving its
  owner clears it, and failures are reported globally. N4 still owns one native audition
  engine and exact contextual comparisons.
- The global transport names show and episode, visibly offers Locate, and exposes status,
  errors and saved-note confirmation on every screen. Audio Undo/Redo are hidden outside
  the current episode. Marking requires a valid, ready source.
- Play, Pause and ordinary seek preserve the independent review range; unrestricted
  playback clears only its limiting mode. Locate preserves representation/focus/range,
  reveals the relevant Arrange passage, and wins over restoration of a reading bookmark.
- Heard speaker labels and note references respect mute, zero gain and solo. Captured
  listening metadata retains effective gains/mute/solo; silence has no invented source
  reference. Paused range annotations retain intentional timeline context. The service
  accepts and preserves that metadata.
- Transport height is remeasured for changing titles, speakers, notices/errors and routes.
  The premature Mac native split is disabled until N6's deliberate composition. Settled
  native geometry shows a 1166-point score, a 274-point inspector and a 1440-point
  transport. The corrected capture is `navigation-n2-mac-settled.png`.
- Module initialization is synchronized; normalization publication serializes per asset,
  not across unrelated files. Concurrent first-use checks compare PCM as well as frame
  lengths. A five-minute background render retains advancing playback without underruns.
- Cloud/cached opens pause only after successful activation. History activation validates
  its target's required assets. Export's modal no longer reserves an empty transport strip.
- Native keyboard Done accessories belong to their screen. Return and Done both have
  passing iPhone coverage. The explicit cold-link test lives under `studio/tools/` and is
  run with its required --url, outside default test discovery.

## Final checks

- `navigation-n2-final-macos.log`: app 23/23; continuity 4/4, plus the iOS-only Done case
  skipped. **27 passed, 0 failed, 1 skipped**.
- `navigation-n2-final-ios.log`: app 23/23; continuity 5/5. **28 passed, 0 failed**.
- `navigation-n2-keyboard-owned-ios-tests.log`: explicit launch URL wins over conflicting
  bookmark, and native Done works: **2 passed**. Mac's URL-launched cold check also passed
  in `navigation-n2-launch-mac-tests.log`; keyboard scope is inactive there.
- `navigation-n2-check-unit.log`: **64 passed, 407 assertions**. Type-check is clean.
- `navigation-n2-audio-stress.log`: **29 native checks passed**, including real streaming,
  held consumed sample, exact range end, concurrent normalization PCM and render/playback
  stress. Short measured hardware run: zero underruns; no physical-iPhone latency claim.
- Parent's actual settled UIKit completed/cancelled Back checks retain playback. This was
  performed on the earlier N2 shell before feedback/keyboard fixes; final automated
  continuity checks cover the frozen shell. N4 will test preview-specific pop behavior.
- Fresh native Mac capture/geometry: `navigation-n2-settled-final-mac.log`,
  `navigation-n2-layout-mac.log`. Earlier split capture is retained as failure evidence.

## Cloud alignment

Coolify deployment `8hjdwjdypywmmfxf1pa5wtxk` finished successfully. Authenticated HTTPS
status and default/identified MCP SDK clients work; 15 tools are discoverable, and the
existing cloud episode now returns its stable show ID. The earlier 403/1010 was specific
to Python's default user agent; it does not indicate a failed tunnel. Status: Fish not
connected, 10,000-credit cap, zero reservations and zero jobs. No paid/provider call was
made. No credential value is recorded here.

N3–N6 and the remaining provider/agent/cloud/pronunciation/music roadmap remain active.
Pre-GA historical compatibility is not a gate. SDK feedback remains never.
