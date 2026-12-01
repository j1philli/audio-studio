# P-C implementation record: Timing, locate, clip trips, copy (2026-11-19)

Scope: the `final-review.md` §2 P2 items assigned to P-C. They cover Timing, the locate glyph, the selected-clip strip, next/previous clip, the double Done, the Library cloud cue, developer copy, and P-A's leftover "Fix marked" link.

I worked in the clone `as-pc`. Line numbers refer to that tree.

Evidence is in `.tools/claude-pass/pc/`:
- `before/`: captures of the pre-edit tree, which already includes P-A.
- `after/`: the same drives after the edits.
- `cmp-*.png`: before and after side by side.
- `rec/`: the timed recording.
- `logs/`: gate logs.

The capture scripts are `cap-ios.sh` (portrait 402×874), `cap-land.sh` (874×402, via `turn.mjs`) and `cap-mac.sh` (1280×800, `--chrome platform`, under the lock). `patch.py` holds the exact replacements I applied. The fill colours were changed to roles afterwards; see Timing.

Files touched:
- `studio/app.contract` (only the lines listed below)
- `studio/library-ui.contract`: `ShowLibraryRow` only
- `studio/episode-project.ts:14-15`
- `studio/takes.ts:21`
- Tests kept in sync:
  - `studio/app.test.contract`: the provenance test and one notice id
  - `studio/passage.test.contract`: test 1, for the playhead on next/previous
  - `studio/continuity.test.contract`: two ids
  - `studio/transport-shell.test.contract`: one vacuous `missing` line dropped

I did not touch the Mix tab beyond its locate glyph, or anything else in P-B's scope (Review/Send/Approval/Draft/Cast/Produce/Agents, GroupedCard/tamber, Settings/Providers, `workspace.ts`, `review.ts`, `tools/`). `service/worker.ts` and `service/providers/jobs.ts` still write "Generated through …" provenance. That copy is now hidden behind "About this audio", so I left the service alone.

## Changes

### Timing (`app.contract`)
- **Move handle** (`ClipBlock`, `:5603-5607`, plus `style MoveHandle` at `:5554`):
  - The selected clip's whole body between the two trim edges is now the drag target (`top=0 bottom=0`).
  - It is transparent, so the waveform stays visible.
  - It shows a `-exact-tertiary-fill` wash and the ↔ grip only while being dragged (`moving`).
  - Under a Mac pointer it shows a `:hover` `-exact-quaternary-fill` wash and the `grab`/`grabbing` cursor.
  - Tooltips: "Drag to move", "Drag to trim the start" and "Drag to trim the end".
  - The old grey 44-pt bar is gone (`cmp-i-timing.png`, `cmp-m-timeline-1280.png`).
- **Times as "0:00.0".**
  - The clip label (`:5601`) and the clip's accessible name now use `tenths()`.
  - The drag preview (`:3731`) uses `clipSpan()`.
  - The TimingEditor fields keep milliseconds on purpose.
- **No duplicate timeline on the Mac** (`:3875-3877`).
  - When the main view is already the timeline (`wide and viewMode == "arrange"`), the inspector's Timing tab drops its mini-timeline and shows a one-line hint instead: "Drag the selected clip in the timeline…".
  - The Timing fields and the Clip actions (Split, Duplicate, Remove) move up into the space it left.
  - The script view (`viewMode == "listen"`) keeps the mini-timeline, which is still the only timeline on screen there (`cmp-m-timing-1280.png`).
- **Tooltips** (`title=`, which is the Mac tooltip; every button already had an `aria-label`):
  - Main timeline toolbar: Zoom out, Zoom in, Fit whole episode, Precise range, Timeline navigation, Earlier/Later time window, Focus selected clip, Locate current playback.
  - Inspector mini-timeline toolbar: Earlier, Later, Zoom out/in, Show the whole clip, Show the playhead.
  - Wide clip header: "Previous clip (⌘↑)" and "Next clip (⌘↓)".

### Locate glyph
- The GPS arrow `sf/location` is gone everywhere. The timeline's Locate (`:3770`), the inspector's "Show the playhead" (`:3892`) and Mix's `mix-locate-envelope` (`:3977`) now use `sf/text.line.first.and.arrowtriangle.forward`.
- That is the glyph P-A gave the transport, so one action has one glyph.
- `rg 'sf/location'` over `studio/` finds nothing.
- I left the rest of Mix to P-B, including whether this button stays at all.

### Selected-clip strip
- **Width.** P-A's tree already always showed Takes, and its Takes tab carries the empty state. Verified: `after/i-strip.png` (Eli) and `after/i-strip-clip1.png` (Maya) have the same buttons and width.
- **Play/Pause matches the transport** (`:4378`). Before, the strip showed Pause only while the clip itself auditioned. When the episode played through the selected clip, the strip showed ▶ next to the transport's ⏸ (`cmp-i-strip-playing.png`, left). It now shows Pause whenever this clip is what's playing (`playingPassage == passage.id`), and Pause pauses the transport.

### Next/previous clip
- **Playhead follows** (`stepPassage`, `:2096-2116`). It seeks to the new clip's start, the way a line tap does. This sets `seekTarget`, `seekRequest`, `at` and `transportTicket`, and clears `selectionOnly`.
- **No blank pane** (`keyframes clipFromBelow/Above`, `:450-455`). The blank frames came from the slide-in starting at `opacity=0`. The trip is now translate-only (18 pt from the chevron's side), so the new clip's content is visible in the first frame.
- **Recording** `rec/next-clip.mp4` (`--timing platform`). The drive is clip 2 → Mix → ▼ → ▼ → ▲ → Performance → ▼.
  - `rec/sheet-next-1.png`, `sheet-previous.png` and `sheet-next-performance.png` are 12 fps contact sheets. Every frame shows content.
  - In each sheet the transport shows the new clip's time (0:11, 0:17) as the clip appears.
  - The final `state at` reads 17.667, which is clip 4's start.
  - Before: `rec/before-s4-next-clip.png` (the final review's: two empty frames, and the transport stuck at 0:05).

### Mark composer and keyboard: one Done
- P-A already hides the composer's Done while the keyboard is up (`review-ui.contract:92`).
- Verified in `cmp-i-composer-keyboard.png`. Only the keyboard bar's Done shows in both captures, because the "before" tree includes P-A.

### Library: cloud vs local show
- `ShowLibraryRow` takes `cloud: bool`, and its subtitle and accessible name end "· In the cloud" (`library-ui.contract:29-36`).
- `app.contract:3527` passes `cloud = (the show isn't in production.shows)`, the same test the Show screen uses for "This show".
- After: `after/i-library-cloud.png` ("1 episode · 1 draft · In the cloud" under the second "Signal & Sound"). Before: `final-review/i25`.

### Developer and provider copy
- **Provenance is hidden unless asked** (`:3717`, `:3824`, `state provenanceShown`). Both score footers show a quiet "About this audio" button (`provenance-toggle`, `aria-expanded`). It reveals the provenance, and then reads "Hide audio details".
  - Timeline: `cmp-i-timeline.png`, `cmp-m-timeline-1280.png`.
  - Cloud episode: `after/i-cloud-episode.png` and `i-cloud-provenance.png`.
- **`episode-project.ts:14-15`.** The provenance now reads "Voices generated with Fish Audio" (or "… Fish Audio and xAI"). It used to read "Generated through Fish Audio MCP · episode ready for review".
- **`takes.ts:21`.** The retake message is now "Retakes need a generated episode." (`cmp-i-takes.png`).
- **Show screen for a cloud show** (`:3581`). The footer is now "Copy this episode's script to edit it." (`after/i-cloud-show.png`; before: `final-review/i26`).

### P-A's leftover: the duplicate "Fix marked"
- I removed both in-content `note-notice` links, the iPhone clip pane's and the iPhone timeline's. The transport already shows the same notice, and it clears itself after 2 s.
- Before and after: `cmp-i-clip-marked.png`, `cmp-i-timing.png`.
- The tests that read `note-notice` now read `transport-notice`.

## Tests
- **`passage.test.contract` test 1** has a new title: "…neighbor trips replace and bring the playhead to the new clip". It expects `at` ≈ 11.75 after ▼ and ≈ 5.43 after ▲. The old expectation was that the playhead stays put, which is the behaviour the review rejected.
- **`app.test.contract`.** Provenance is absent until `provenance-toggle` is tapped, then reads the fixture text. "Praise marked" is read from `transport-notice`.
- **`continuity.test.contract:116`, `:183`.** These now check `transport-notice`.
- **`transport-shell.test.contract`.** I dropped `expect tree missing "note-notice"`. That id no longer exists, and `service/contract-refs.test.ts` rejects vacuous `missing` checks.

## Gates
| Gate | Result |
|---|---|
| `contract build app.contract --json` | exit 0, only the 2 baseline `tamber-unreachable` warnings (`logs/contract-build.json`) |
| `bun test service` | **417 pass**, 0 fail (`logs/bun-service.log`) |
| `bun x tsc --noEmit` | exit 0 (`logs/tsc.log`) |
| `tools/native.sh test ios --sim 9B3701AE…` (full) | **88 passed, 1 failed, 5 skipped** on the full run. The failure was `quality.test.contract`: "the app never opened its agent socket" on a relaunch, with the simulator on the home screen. That file was untouched; rerun alone it passed 1/1 (`logs/ios-quality-rerun.log`). Net: **89 passed / 5 skipped**, the baseline (`logs/ios-full.log`) |
| `tools/native.sh test macos` (full, under the lock) | **90 passed, 1 failed, 3 skipped** on the full run. The failure was `app.test` "timing, overlap and undo history survive reopening" at `tap history-0`, while the `workspace` request was still in flight. It passes on iOS, and `app.test.contract` rerun alone on macOS gave 25/25 (`logs/mac-app-rerun.log`). Net: **91 passed / 3 skipped**, the baseline (`logs/mac-full.log`) |

## Evidence index (every image was looked at)
- **iPhone portrait** (`before/` vs `after/`, side by side in `cmp-*`): `i-strip`, `i-strip-clip1`, `i-strip-playing`, `i-composer-keyboard`, `i-timeline`, `i-clip-marked`, `i-timing`, `i-mix`, `i-takes`.
- **Score foot**: `before/i-score-foot.png`.
- **Cloud** (local mock `final-review/srv/mock.ts`, no provider calls): `after/i-library-cloud`, `i-cloud-show`, `i-cloud-episode`, `i-cloud-provenance`. Befores are `final-review/i25`, `i26`, `i27`.
- **Landscape**: `i-land-strip`, `i-land-timing` (`cmp-i-land-*`).
- **Mac 1280×800**: `m-edit-1280`, `m-timing-1280`, `m-timeline-1280`, `m-timeline-mix-1280` (`cmp-m-*`, before above after).
- **Recording**: `rec/next-clip.mp4` and `.log`, plus the three sheets.

## Not done or deferred
- **Hover wash and cursor on the Mac.** These were written per the docs, but I could not prove them with a screenshot: the driver doesn't hover. The `title` tooltips are likewise not visible in captures; `tree` doesn't print them.
- **Mix's locate button still exists.** Only its glyph changed. Whether it stays is P-B's call, per the review's "locate action only in the transport".
- **The locate glyph itself.** `text.line.first.and.arrowtriangle.forward` (P-A's choice) reads a little like a list icon at small sizes. If the owner prefers, a ⋯ menu item "Locate playback" would be a better home than any glyph.
- **The service's own "Generated through …" strings** (`service/worker.ts:127`, `service/providers/jobs.ts:52`) are unchanged, and are now only seen on request.
- **The cloud captures** needed a relaunch with kept storage. After Connect, the first `tap show-remote:…` lost its touch twice (the Settings sheet was still dismissing). The app's behaviour is unaffected.
