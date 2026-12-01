# P-A implementation record: player, episode shell, Mac idioms (2026-11-19)

Scope: `final-review.md` P0-1, P0-2, P1-1, P1-2, P1-6, P1-7, P1-12 (⋯ menu entries only), and the P2 items about the transport, shell menu, selected-clip strip and Mac shortcuts. I worked in the clone `as-pa`. Line numbers refer to that tree. Evidence is in `.tools/claude-pass/pa/`:
- `before/` holds the final review's own captures, taken on the identical pre-edit tree.
- `after/` holds new captures.
- `rec/` holds the timed recording.
- `logs/` holds the gate logs.

Files touched:
- `studio/policy.contract`
- `studio/workflow-ui.contract`: `RouteFooter`, plus glyph caps in `EpisodeSections` and `ClipTools`.
- `studio/app.contract`: derives, the root ⌘, command, the ⋯ menu, the Agents menu row, the strip, the composer call, `Passage`, `shape Viewport`.
- `studio/review-ui.contract`: `MarkComposer` only.
- `service/ui-policy.test.ts`
- `studio/app.test.contract`: one expected string.
- `studio/navigation-model.test.contract`
- `studio/experience.test.contract`: one new test at the end.
- `studio/transport-shell.test.contract`: new file, so the 3-way merge has no conflict.

I did not touch anything in P-B's scope: Review, Send, Approval, Draft, Produce or Agents bodies, `GroupedCard`, `app.tamber`, `workspace.ts`, `review.ts`, Settings form contents or `tools/`. The single exception is the Agents ▸ menu row that P1-1 names.

## Changes

### P1-2: one player form; nothing plays under Settings
- **`policy.contract:10`.** `produce` and `agent` are now in `fullTransportRoute`, so all four sections get the same full transport.
- **`:12`.** `compactTransportRoute` now holds only the tools pushed from Produce and Agents (proposal, providerTask, generation, pronunciation, music, storage).
- **`:17`.** `browserTransportRoute` no longer lists `connection`, `providers`, `providerWork`, `providerReceipt` or `connections`.
- **`:19`.** New `keyboardTransportRoute(route, owned) = owned and fullTransportRoute(route)`.
- **`:25`.** `transportPresentation` takes a new last argument, `wide`. A wide window never collapses: `expanded or wide ? "full" : "collapsed"`.
- **`app.contract:2299`.** `keyboardPlaybackAllowed = keyboardTransportRoute(top(nav).name, transportOwned)`. The keyboard bar on a Settings, provider-key or sheet field no longer shows ▶ (`after/i-settings-keyboard.png`).
- **`workflow-ui.contract:184`.** On a wide window, `mini` mode is drawn as a docked, flat, full-width now-playing bar instead of the floating iOS capsule (`after/m-library-mini-1440-own.png`). The collapse chevron is hidden when wide (`:243`, `:291`).

### P0-1: transport and capsule at accessibility text sizes (`workflow-ui.contract:128-296`)
- **Stacked layout.** At `accessibilityTextSize` the full transport has two rows (`:235-262`):
  1. Times · scrubber (`transport-times`). There is no fixed height. Times are capped with `min(-exact-subheadline, 22px)`.
  2. ⟲5 · Play · ⟳5 · Mark ▴ · Locate, centred (`transport-buttons`). Glyphs are capped at `min(-exact-title3, 26px)` and Play at `min(-exact-title2, 28px)`.

  The speaker line is dropped. A notice takes the place of the elapsed time.
- **Other sizes.** The rows use `min-height` 28/44 instead of fixed heights, and every glyph has a ceiling, so the large non-AX steps grow without overlapping.
- **Capsule.** It uses `min-height=56` with no `height`. The title gets `line-clamp=2` at AX sizes, the time line is dropped there, and the Play glyph is capped.
- **Header and clip bands.** The Undo/Redo glyphs in `EpisodeSections` (`:45-48`) and `ClipTools` (`:85-88`) are capped at `min(-exact-body, 24px)`. Uncapped, they squeezed the section and clip pickers until "Edit" broke as "Edi t".
- **Strip at AX.** The title stands over its buttons. Title and button text are capped at 26 px.
- **`MarkComposer` at AX** (`review-ui.contract:85-97`). "Eli · 0:05" moves to its own line, and the Done text and field are capped at 28 px.

### P0-2: landscape access to the clip editor
- **Strip in short windows** (`app.contract:4349-4375`). The `viewport.height >= 600` guard is gone. In a short window the strip is a single 44-pt row (title clamped to one line, no line text).
- **Takes is always present.** This fixes the P2 width jump. The Takes tab carries the empty state.
- **Play turns to Pause** while that clip auditions. This is the P2 "strip ▶ while transport ⏸" mismatch.
- **Context menu** (`app.contract:5904-5919`). `Passage`'s line button has `contextPopover` → a `role="menu"` with Play clip (`play-clip-<id>`), Edit clip (`edit-clip-<id>`) and Takes (`takes-clip-<id>`). It opens on a long press on iPhone and a right click on the Mac.

### P1-1: Settings from inside an episode
- **⋯ menu.** It now ends with `hr` · "Settings…" (`menu-settings`, `app.contract:3671`).
- **⌘, everywhere.** A root-level `button -exact-menu="app" aria-keyshortcuts="Meta+,"` (`app.contract:3446-3449`) makes Settings… the Mac app-menu item on every route. With an iPad keyboard it is the chord.
  - It is mounted only when `viewport.hover == "hover"`, so an iPhone never has it.
  - It sits under the routes, so it is never visible. The Mac screenshots show no stray button.
  - The Library gear lost its duplicate chord.
  - `shape Viewport` gained `hover`.
- **Agents ▸ Agent connections** (`:4049`). The row was "Connections" calling `menuConnection`. It now opens the Settings sheet already on its Agent connections page (`menuAgentConnections`, `:2573`), and Back inside the sheet reaches the rest of Settings.

### P1-6: mark confirmation (`app.contract:2300-2306`, `:3413`, `:2560`)
- **Shorter copy.** "Fix marked" or "Praise marked" replaces "Fix saved at this moment…".
- **Clears itself.** `task clearMarkNotice` clears it after 2 s, and `chooseEpisodeSection` clears it on a section change.
- **No duplicate on wide.** On a wide window the in-content duplicates (`:3714` timeline, `:3837` inspector clip pane) are hidden, so the notice appears once, in the transport (`after/m-mark-1440-own.png`).

### P1-7: Mac mark composer docked in the score pane
- **`review-ui.contract:59-104`.** `MarkComposer` gains a `docked` prop. When docked it is a flat, full-width band (`studio.panel`, top hairline, no radius or float).
- **`app.contract:4335-4346`.** In a wide window on home or clip, the composer sits under the score column. A filler of `inspectorWidth` continues the inspector beside it, so it no longer spans the split.
- **Why not the popover alternative.** I chose docking over a popover anchored to Mark. A popover would need `showPopover` on a node mounted in the same turn (opening it from a `task` timer), and the existing wide tests type into the composer straight after Mark. The Mark buttons already carry `id=transport-mark` as an anchor if a popover is preferred later.
- **One Done on iPhone.** The composer's Done hides while the keyboard is up, so there is only one Done (P2).

### P1-12: ⋯ menu names
"Audio history" → "History" and "Storage & offline files" → "Storage" (`:3662`, `:3669`). Produce's row names are P-B's.

### Other P2 items
- The transport's Locate glyph is now `sf/text.line.first.and.arrowtriangle.forward`, replacing the GPS arrow.
- Strip Takes, Pause, and the double Done are covered above.

## Tests
- **`service/ui-policy.test.ts`.** The transport tests were rewritten for the 8-argument policy. New cases:
  - Nothing under Settings plays, and no keyboard Play there.
  - Every section is `full`, and the four sections share one form.
  - Pushed tools collapse, but never when wide.
- **`transport-shell.test.contract`** (new, 6 tests):
  - The four sections keep the full transport, playing or paused.
  - The notice is short and clears on a section change or after 2.1 s.
  - The ⋯ menu shows History, Storage and Settings…, and the Settings and Providers pages have no player.
  - The long-press menu offers Edit clip and Play clip.
  - Mac ⌘, opens Settings from the episode.
  - Mac docks the composer with a single notice, and Produce is full.
- **`experience.test.contract:381`.** New: landscape `874x402` selects `clip-2` and taps `performance-panel`.
- **`navigation-model.test.contract`.** The Settings-sheet test now goes through ⋯ ▸ Settings…. A new test covers Agents ▸ Agent connections: settings, then connections, then Back.
- **`app.test.contract:543`.** The expected text is now "Praise marked".
- **Not added.** The accessibility-size case final-review asked for in `experience.test.contract` could not be expressed. The test grammar's `prefer` takes only media features (`prefer root-font-size 53` is a syntax error), and there is no `layout` step in tests. Accessibility sizes are verified by agent drives with `layout` instead (`after/ios-ax.log`, the sweep below).

## Gates
| Gate | Result |
|---|---|
| `contract build app.contract --json` | exit 0, only the 2 baseline `tamber-unreachable` warnings (`logs/contract-build-final.json`) |
| `bun test service` | **417 pass**, 0 fail (baseline 416, plus one new ui-policy test) (`logs/bun-service-final.log`) |
| `bun x tsc --noEmit` | exit 0 (`logs/tsc-final.log`) |
| `tools/native.sh test macos` (full, under the lock) | **91 passed, 0 failed, 3 skipped**, exit 0 (baseline 83/3; 8 new tests) (`logs/mac-full.log`) |
| `tools/native.sh test ios --sim 9B3701AE…` (full) | **89 passed, 0 failed, 5 skipped**, exit 0 (baseline 83; 6 new tests run here, and the 2 Mac-only ones skip) (`logs/ios-full.log`) |
| Targeted runs while developing | iOS: transport-shell 4/4 (2 Mac-only skipped), experience 14 (1 skipped), navigation-model 7. macOS: transport-shell 6, experience 13 (2 iOS-only skipped), navigation-model 7, navigation-guards 5, actions 3 |

## Evidence (all images were looked at)

**iPhone portrait** (`after/`):
- Edit and selected clip: `i-edit`, `i-clip-selected`.
- Menus: `i-episode-menu` (History · Storage · Settings…), `i-agent-menu`.
- Settings: `i-settings-from-menu`, `i-settings-keyboard` (secret field: the bar has only Done), `i-providers` (no mini-player), `i-agent-connections` (Agents opens that page in the sheet).
- Sections: `i-produce`, `i-review`, `i-agents`, and `*-playing`. They have the same full transport.
- Mark: `i-marked`, `i-marked-after-2s` (notice gone), `i-composer-keyboard` (one Done).
- Context menu: `i-clip-contextmenu`, `i-clip-from-menu`.

**Largest Dynamic Type** (simulator AX5 + root 53): `i-ax-edit`, `-playing`, `-selected`, `-marked`, `-clip`, `-library`, `-settings`. `ios-ax.log` holds `layout` for `episode-player` and `mini-player`.

**Every step** (root 14–53): `sheet-dt-transport.png` (transport and strip) and `sheet-dt-library.png` (capsule at 17/23/28/40/53). There is no overlap at any step. Before: `before/i53…i57`.

**Landscape** (`turn.mjs`; `resize` is refused on iOS): `i-land-edit`, `-selected`, `-clip`, `-contextmenu`, `-takes`, `-produce`, and `sheet-landscape.png`. Before: `before/i50`, `i51`.

**Mac** (`--chrome platform`):
- 1280×800: `m-edit-1280`, `m-produce-1280` (full bar, not the capsule), `m-review-1280`, `m-agents-1280`, `m-episode-menu-1280`, `m-settings-cmd-comma-1280` (⌘, from the episode opens the Settings sheet).
- 1440×960: `m-mark-1440-own` (docked composer, one notice), `m-produce-playing-1440-own`, `m-library-mini-1440-own` (docked bar), `m-contextmenu-1440`. Before: `before/m05…m07`, `m12`.
- On this display the window's right edge falls past x ≈ 1194, so `*-own.png` (the app's own drawing) shows the full width.

**Recording** (`rec/rec-sections.mp4` with `.log`; `--timing platform`; `drive.sh`, `sheet.sh`):
- The drive: Edit → Produce → Review → Agents → Edit paused. Then Play, Produce, Mark, Agents, Review, Edit.
- `rec-sections-paused.png` and `rec-sections-playing-mark.png` show the transport at the same height and place in every frame and every section. "Fix marked" appears on Mark and is gone at the next section.
- Before: `before/rec-s2-sections.png` (full → capsule → full → capsule).

## Not done or deferred
- **A separate Settings window on the Mac (P2).** Exact has no `navigationPresentation="window"`. Settings stays a sheet over the episode and a push from Library, and ⌘, now reaches it from every route.
- **Draft's segments in the toolbar (P2).** That is Draft's header, which is P-B's.
- **"Sample · …" on the mini-player (P2).** Not done: the wording was ambiguous, and the docked or capsule player already says "Playing/Paused · time".
- **The strip's Play is still icon-only.** "Play clip" with text did not fit at 402 pt beside Takes and Edit without wrapping the title. It reads as scoped through its label, "Play Eli's clip", and its Pause swap.
- **The iPhone clip pane still shows the tappable "Fix marked" link** (opens the review note) beside the transport notice. Both clear after 2 s.
- **ClipTools' picker at AX5** hyphenates "Perfor-mance". That is the native select's own wrap; the clip screen layout is U3's.
- **Context menu under the agent on the Mac.** The `tap … contextmenu` drive paints the menu in the page, which is the agent's documented rendering. A real right click shows an NSMenu; this was not hand-verified.
