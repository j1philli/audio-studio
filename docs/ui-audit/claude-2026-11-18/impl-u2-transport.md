# U2 implementation record: episode header and transport

Scope: `layout.md` WP-A (P0-1, P0-3, P1-5 in part, P1-11, P1-12, P2-6, §3's episode ⋯ menu, §4) and the architecture review's F3 / Stage 4 (route chrome de-duplication). It builds on U1's episode shell (`impl-u1-navigation.md`): one route element for the four sections, section switches as `replace` through `openSection`, `visit` vs `follow`. None of U1's invariants changed, and `navigation-model.test.contract` passes unchanged. Line numbers refer to the working tree when this record was written.

## What changed

### Route policy moved to a leaf file (`studio/policy.contract`, new)
- `routeControl`, `episodeSectionFor`, `editorTransportRoute` and the transport policy moved out of `app.contract` so the route footer component can call them. Both `app.contract:3` and `workflow-ui.contract:1` import them. Each fn stays on one line, because `service/ui-policy.test.ts` evaluates the lines directly.
- New predicates:
  - `fullTransportRoute` (`:9`): home, performance, clipMix, review, note, receipt, history, revision, sync, syncCompare, quality, transcription.
  - `compactTransportRoute` (`:11`): produce, agent, proposal, providerTask, generation, pronunciation, music, storage.
  - `auditionRepairRoute` (`:17`): the 10-route list that was pasted into every footer.
  - `episodeShellRoute(route, wide)` (`:23`): the four sections, plus a wide window's clip.
- `transportPresentation(route, owned, audition, paused, available, at, expanded)` (`:20`) implements §4. It returns `preview`, `full`, `collapsed`, `mini` or `none`. The old `audition` and `browser` modes are gone.

### One transport component (`studio/workflow-ui.contract:87-244`)
- `ScreenPlayer` is deleted. Its replacement is `RouteFooter` (`:121`), which every route writes once with the same six props:
  ```contract
  RouteFooter(entry=e.id, current=top(nav).id, url=e.url, name=e.name, source=e.params.source, show=e.params.show)
  ```
  Everything else reaches it through the root's `provide` (`app.contract:3250`): one `TransportFacts` record (`workflow-ui.contract:87`) and eight transport actions (`transportToggle`, `transportSeek`, `transportMark`, `transportLocate`, `transportLeavePreview`, `transportRepair`, `transportDismissImport`, `transportExpand`). The footer works out ownership, the mode, parked or preview time, and readiness itself (`:139-152`), and it keeps every testId through `routeControl` and `workflowControlId`.
- The 18 pasted `audition-failure` + `ScreenPlayer` blocks in `app.contract` (about 44 KB) are now 18 one-line `RouteFooter(...)` calls. The architecture review counted 20; the U1 tree had 18. The preview-failure banner lives in the footer (`:155-160`).
- Modes:
  - **full** (`:189-244`). This is a fixed 83-pt bar. The first row is 28 pt: elapsed time (subheadline, tabular, ink), the scrubber, and remaining time. The second row is 44 pt: a one-line label slot, `−5 · Play · +5` centred, and `Mark ▴ · Locate` trailing. The label slot shows the notice ("Preparing preview…", "Fix saved…") in place of the speaker or episode title, so no row appears or disappears on play, pause or a notice.
  - **Mark**. This is a single `add-marker` button (`symbol:sf/flag`, ⌘⇧F) that marks a Fix. The adjacent `mark-options` pull-down (UIKit's pull-down `UIButton`, an NSMenu on the Mac) offers Fix (`fix-marker`) and Praise (`praise-marker`, ⌘⇧P). A long-press menu was tried first. Exact allows `contextmenu` only on custom buttons, so it would have cost the native button; see "Deferred".
  - **Stop** is removed (P1-12), and so is the root `stop` action, which was then unused. Pause, then drag or skip to the start, covers it.
  - **preview** has the same height. The label is the audition label in accent, and "Stop preview" (`return-episode`, which calls `leavePreview`) replaces Mark and Locate.
  - **collapsed / mini** (`:174-188`) is a 56-pt capsule: radius 28, 12-pt side insets, `max-width 36rem` so it floats centred on a Mac or iPad. It shows the title, a time line, Play/Pause (`mini-pause`) and a 2-pt progress hairline. In mini mode (outside the episode), tapping the capsule (`mini-open`) opens the episode at the playhead. In collapsed mode (Produce/Agents), the tap (`expand-player`) expands it into the full bar, which then shows a collapse chevron (`collapse-player`) in Locate's place. Switching section re-collapses it (`chooseEpisodeSection`, `app.contract:2441`).
  - **Short-height** (landscape iPhone) is a single 44-pt row: time · scrubber · duration · Play · Mark ▴ (or Stop preview).
  - Errors (`transport-error`, `repair-listening-audio`, `dismiss-import-error`) are an alert band above the bar (`:162-172`), shown only while there is an error. A preview error that the failure banner already shows is not repeated.
- **Safe area.** The footer is the last child of its route column, so the host's bottom clearance places it above the home indicator. The route's scroller ends at the footer's top, so the last row is never under it. Measured on the iPhone 18 Pro: the bar spans y 757–840, the safe area starts at 840 (`safeArea.bottom 34`), and the score scroller ends at 757 (`.tools/claude-pass/u2/after/ios-run.log`, `layout`).
- **Keyboard up.** The footer hides itself while `keyboardUp`. `KeyboardDone` (`app.contract:5558`) now takes only `controlsActive` and `done`. It injects the same facts, and shows Play/Pause (`keyboard-play`) beside Done when `keyboardPlaybackAllowed` is set, meaning this route would show a transport (`app.contract:2190`). The dead `paused`, `ready`, `stopReady`, `toggle` and `stop` props and their 17 call variants are gone (16 call sites remain). A duplicate `KeyboardDone` inside the Agents body drew a second keyboard bar; it is removed.

### One episode header (`app.contract:3407-3470`)
- The title is `project.episode` in all four sections. "Produce", "Review outbox" and "Agent workspace" are gone. Deeper routes (clip, note, receipt, history, revision, proposal, provider task) keep their own titles.
- When `headerSections` is set (`app.contract:2178`: width ≥ 700 and not an accessibility text size), the section tablist is in the `header` (`:3411`). That puts it in the Mac toolbar's centred segments and in the iOS navigation bar's segmented title in landscape and on iPad. On iPhone portrait, `EpisodeSections` is one compact band under the bar (`:3469`): the segmented control plus Undo/Redo. The Script|Timeline editing toolbar and its separate short-height picker row are deleted.
- The trailing items are identical in all four sections, written in two groups so they never reflow:
  1. the Script ⇄ Timeline toggle (`:3421`) as its own capsule (`symbol:waveform` ⇄ `sf/text.alignleft`, ⌘⇧T). Its testId names the view it shows (`arrange-view` in Script, `listen-view` in Timeline), so tests that tapped the old radios still work. From Produce, Review or Agents it opens Edit in that view (`showEditorView`, `:2605`).
  2. Undo/Redo, toolbar only (`:3429`); Export (`header-export`, now `symbol:share`, ⌘E); and ⋯ (`workspace-menu`).
  The cloud-only Review `Send…` sits in its own group before them (`:3425`).
- The ⋯ menu (`:3452`) has the same rows in every section: Find in script… (`open-outline`, ⌘F) · Insert audio… (`menu-import-recording`) · Follow playback ✓ (`follow-playback`) | Audio history (`menu-history`) · Cloud versions (`menu-cloud-versions`) | Repair downloaded audio (`menu-repair-audio`) · Storage & offline files (`open-storage`). Produce's own `produce-export` button is gone.
- The "4 clips · Follow playback · ⌖" score row is now a one-line caption (`:3502`). Follow moved to the ⋯ menu and Locate to the transport (`locate`).
- The Review empty state now reads "Play the episode and tap Mark when something needs a fix" (`:3949`). Review has the full transport with Mark, playing or paused (P0-3).

### Tests
- `service/ui-policy.test.ts` reads `policy.contract` plus `app.contract`. Its three transport tests were rewritten to cover the §4 table: mini only while playing or paused mid-episode; full, collapsed or expanded, and preview; header routes and `routeControl`. 7 tests.
- `.test.contract` updates, all deliberate:
  - `open-outline` and Insert are menu rows: `tap "workspace-menu"` comes first (`navigation-guards`, `experience`, `reviewflow`, `app`, `continuity`).
  - Praise is `tap "mark-options"` then `tap "praise-marker"` (`actions`, `app`, `audition`, `continuity`, `reviewflow`, `tools/n3-local-notes`).
  - Preview stops are `return-episode`. Stops that only ended playback at the end of a test are now Pause.
  - `transportMode == "browser"` becomes `"mini"`.
  - Two experience tests now assert the new rules: "…a Library mini player that stays while paused mid-episode", and "playing review keeps the full transport with Mark…".
  - The short wide clip test expects the sections and document actions in the toolbar.
  - Two `expect tree missing "stop"` checks became `"mark-options"`, so they are not vacuous (`contract-refs` guard).

## Final rules

**Header (episode sections).** The title is the episode. The sections are toolbar segments on a Mac, iPad or landscape iPhone, and one compact band with Undo/Redo on iPhone portrait. The trailing items are [view toggle] [Undo Redo — toolbar only] [Export ⋯], with identical items and order in every section. The ⋯ menu is identical in every section. Section-specific primaries go in their own group before the stable group, as Review's Send does.

**Transport (§4).**

| Route | Owned by the open episode | Not owned |
|---|---|---|
| home, performance, clipMix, review, note, receipt, history, revision, sync, syncCompare, quality, transcription | full (preview while this route's audition plays) | mini if playing or paused at > 0 |
| produce, agent, proposal, providerTask, generation, pronunciation, music, storage | collapsed capsule; full once expanded (preview where the route auditions) | mini, same rule |
| shows, show, production, connection, providers, providerWork, providerReceipt, connections, voices | — | mini, same rule (voices: preview while its audition plays) |
| sheets and forms (newShow, import, export, send, approval, range, outline), notfound | none | none |
| any route, keyboard up | hidden; keyboard bar Play/Pause · Done where the route would show a transport | |

The full bar is a fixed 83 pt, or 52 pt short. The capsule is 56 pt plus its insets. No height changes on play, pause or notice. Errors add an alert band above the bar.

## Shell and transport API for U3 / U4 / U5

- **The transport is not yours to draw.** A new route ends its column with the one-line `RouteFooter(...)` call above. To change where a route gets which mode, edit `policy.contract` (`fullTransportRoute` / `compactTransportRoute` / `browserTransportRoute`) and its table in `service/ui-policy.test.ts`. To show a preview, call `beginPreview…`. The footer switches to preview mode on the route that owns `previewOwner`.
- **A screen that needs a keyboard bar** writes `KeyboardDone(controlsActive=(e.id == top(nav).id), done=dismissKeyboard)`. Play/Pause comes for free.
- **Section-specific header buttons** go in their own `row role="group"`, before the stable group, under `if e.name == …`.
- **Content insets:** a route's scroller sits above the footer in the column's flex. Do not pad for the transport or for `env(safe-area-inset-bottom)`.

Region map in `studio/app.contract` (current line numbers):

| Region | Owner now | Notes |
|---|---|---|
| `:3407-3470` shell header, section tablist, ⋯ menu, `EpisodeSections` call | U2 (done); **U3** may edit only the `if e.name == "performance"` header branch (`header-takes`) and the `note` chevrons; **U4** may add a section primary as its own group before `:3429` | keep the stable group and menu identical across sections |
| `:3471-3500` approved-edit banner, wide sidebar | U5 (sidebar) | |
| `:3501-3660` score and timeline, clip/Mix bodies (`performance` branch, `ClipTools`) | **U3** | the selected-clip strip at `:4081` sits above the footer; U3 can extend it to Script view |
| produce body (`else if e.name == "produce"`), Agents, Review, Note, Receipt, History, Revision bodies (about `:3770-4080`) | **U4** (Review/Agents/Draft content and copy), U3 (Produce/Outline/Mix presentation) | |
| Library, Show, Settings and Storage routes; route `background-color` attributes; `studio/library-ui.contract`; `studio/app.tamber` | **U5** | only the trailing `RouteFooter(...)` line of each route is shared; leave it last |
| `studio/workflow-ui.contract` `RouteFooter` / `TransportFacts`, `studio/policy.contract`, root `provide` (`:3250`), `KeyboardDone` (`:5558`) | U2; U5 restyles (colours and tokens only) | |
| `studio/workflow-ui.contract` `ClipTools` | **U3** | still has its own Undo/Redo on iPhone (WP-A asked to drop it; it is clip-screen layout) |

## Gates

| Gate | Result |
|---|---|
| `contract build app.contract --json` | exit 0. No errors. The only warnings are the 2 baseline `tamber-unreachable` (`app.tamber:4`; `workflow-ui.contract:26`, the same `EpisodeSections` select warning as U1's `:18`, moved by the import line and the new props) (`u2/contract-build-final.json`) |
| `tools/native.sh test macos` (full) | **80 passed, 0 failed, 3 skipped** across 12 files; exit 0 (`u2/mac-full-3.log`) |
| `tools/native.sh test ios --sim 9B3701AE…` (navigation-model, app, actions, audition, continuity, experience, navigation-guards, passage, reviewflow) | **76 passed, 0 failed, 3 skipped**: 5 + 25 + 3 + 6 + 5 + 13 + 3 + 10 + 6; exit 0 (`u2/ios-targeted-2.log`). The first iOS run (`ios-targeted-1.log`) caught a real bug: the Mark menu stayed open after Praise because its rows disabled themselves mid-press. The gate moved to the menu trigger (`mark-options`). |
| `bun test service` | **412 pass**, 0 fail (baseline 411: `ui-policy` went from 5 to 7 tests, and the old browser/audition pair became three §4 tests) (`u2/bun-service-final.log`) |
| `bun x tsc --noEmit` | exit 0 (`u2/tsc-final.log`) |
| `service/contract-refs.test.ts` | 6 pass; `knownVacuous` still empty |

## Evidence

All under `.tools/claude-pass/u2/`. `before/` was captured on the U1 tree before any U2 edit. `after/` was captured on the final tree. Scripts: `cap-ios.sh` (portrait pass), `cap-menus.sh` (the ⋯ and Mark menus as UIKit draws them), and `turn.mjs` (turns the simulator through the XCTest touch runner's `orientation` op, since this machine has no Simulator.app).

Measurements (iPhone 18 Pro, 402×874, safe area top 62 / bottom 34; from `layout` and pixel scans of the captures):

| | Before (U1 tree) | After |
|---|---|---|
| Edit: bands above content | nav bar, sections, Script/Timeline + 4 icons, "4 clips · Follow playback · ⌖" | nav bar, sections + Undo/Redo |
| Edit: score scroller | y 220–741 = 521 pt (59.6 %); first clip at y 272 (53.7 % from there) | y 168–757 = 589 pt (**67.4 %**); first clip at y 191 (64.8 %) |
| Transport height | 99 pt paused, 118 pt playing (it grew a "Playing · Maya" line) | **83 pt** in every state (top edge at y 757 paused, playing, Review, Clip) |
| Transport bottom | above home indicator | ends at y 840 = the safe area's top (874 − 34); landscape ends above the 20-pt inset |
| Review | no transport when paused; a Pause-only bar when playing | full transport with Mark, playing or paused |
| Library, paused at 0:18 | nothing | the capsule ("Paused · 0:18 of 0:22", progress line) |
| Keyboard up in an episode | two Done bars (Agents had a second `KeyboardDone`) | one bar: Play/Pause · Done; transport hidden |

Section switches (`--timing platform`, simulator screen recorded, `rec/drive.sh` / `rec/sheet.sh` from U1):
- `rec/rec-sections.mp4` and `.log`: open the episode; Edit → Produce → Review → Agents → Edit; Play; Edit → Produce → Review → Edit.
- `rec/rec-*.png`: a contact sheet for each switch at 20 fps. The navigation bar, the toggle, share and ⋯ are the same in every frame. The content swaps between two consecutive frames. While playing, the transport keeps its place, and it becomes the capsule only on Produce.
- `rec/navbar-psnr.txt` and `rec/navbar-*-a/b.png`: the navigation-bar band cropped before and after each switch. The PSNR is 50.7–82.6 dB on all seven U2 switches; what remains is the glass reflecting the new content. U1's Edit → Produce is 13.9 dB: the title became "Produce" and Export cross-faded (`navbar-u1-edit-to-produce-*`; U1's `rec1-edit-to-produce.png` shows the blur at 20.750).
- Mac: `after/mac-toolbar.log` is the `NSToolbar` state after each switch. It shows the same title, the same `selected` segment index moving 0 → 3, and the same eight item identifiers (`exact.segments.84.1`, `exact.command.94/97/99/102`, `exact.menu.104`) in all four sections, so AppKit never rebuilds the toolbar.

Before (`before/`): `ios-edit`, `ios-produce`, `ios-review`, `ios-agents`, `ios-clip`, `ios-edit-playing`, `ios-library-playing`, `ios-library-paused`, `ios-keyboard-library`, `mac-edit`, `mac-produce`, `mac-review`, `mac-agents`, and `row1.png`/`row2.png` sheets. A pre-U2 landscape or in-episode keyboard capture was not taken before editing; U1's `.tools/claude-pass/ui/ios-*` and `nav/` cover the old header.

After (`after/`):
- `sheet-sections.png`: Edit, Produce, Review, Agents and Clip, paused.
- `sheet-playing.png`: Edit, Review and Produce while playing; Produce expanded; Agents with the keyboard up.
- `sheet-library-menus.png`: Library playing and paused mid-episode, the Library search keyboard, and the ⋯ and Mark menus as UIKit draws them.
- `sheet-landscape.png`: landscape Edit, Review and Produce. The segments are in the bar, the trailing items are identical, and the transport is one row or the capsule.
- The single captures behind each sheet.
- `mac-edit/produce/review/agents/edit-playing/library-playing.png`: window captures with the real toolbar. On this machine the window's right edge falls past the display at x ≈ 1145, so the `*-own.png` captures (the app's own drawing at the full 1280×800) show the full-width transport with Mark ▴ and Locate.

## Deferred / not done
- **The Mark sheet (P1-5's "What should change?" medium-detent sheet).** Not built. Mark still saves silently, with the notice in the transport's label slot. A `mark` sheet route under `home` belongs with U4's Review/Note work.
- **Long-press Mark.** Exact allows `contextmenu` only on custom buttons (`lower-button-style`), so the long press would have cost the native button. Praise is on the adjacent pull-down instead. If Exact gains UIKit's primary-action-plus-menu button, fold `mark-options` into `add-marker`. Whether ⌘⇧P on the Praise menu row registers as a Mac key equivalent while the menu is closed was not verified.
- `ClipTools` Undo/Redo (WP-A item) and the clip header (▲▼, Takes as a tab) are U3's.
- Produce's grouped list still sits on the black grouped ground under a `studio.canvas` header band (U5's single ground).
- Repo-root fixtures outside `studio/` still tap the old ids directly and need the same one-line updates as the studio tests: `tools/native_generation_fixture.ts`, `native_stress.ts`, `native_real_audio_hour.ts`, `native_sync_fixture.ts`, `native_structural_stress.ts` (`open-outline`, `praise-marker`, `listen-view`), `native_approval_fixture.ts` (`mini-pause` still exists), and `native_retention_fixture.ts` (`workspace-menu`/`open-storage` still exist). They are not part of the gates.
- `transportSpace` (a constant 0) and the routes' `bottom=transportSpace` are left for the F6 dead-code pass.
