# Fable 5.1 — native navigation as part of the spoken-score instrument

Independent design review, 2026-11-16. Read-only: no app, service or tool source was edited, no build, test, simulator, provider or deploy action was taken. Evidence is the current `studio/app.contract` and `studio/app.ts`, the four `nav-review-*.png` iOS captures saved during this review, the Mac-at-phone-width `workbench-phone.png`, `workbench-range.png`, `workbench-hour-final.png`, the build-6 `listen-iphone.png`, Exact's `start-here.md`, `contract-for-agents.md` (bars, sheets, tabs, Mac title bar sections), `reference.md` (access hatches) and the `navigation-stack`, `tabs` and `symbols` recipes.

Status key. **Observed**: seen in a capture or read in source at the cited line. **Inferred**: derived from source or docs without a runtime check. **Docs**: an Exact capability stated in vendor docs, not exercised here.

## 1. Diagnosis

### The one-line finding

The app already has a native navigation bar on every iOS route and a native title bar on the Mac (Observed: all four captures; Mac captures show the window title with Library and gear as toolbar items). What it lacks is a navigation *model*: the stack is a flat history of seven peer screens, the bar's title says nothing about where you are in the audio, its items are the two actions you need least while listening, and every push stops playback. The bar is present but not part of the instrument.

### What the current hierarchy actually is (Observed)

- `routes nav` declares seven flat peers: home, connection, export, production, takes, review, performance (`studio/app.contract:1–8`). Every transition is `go(nav, path(…))`, never `push`. The captures show a UIKit back chevron on review, library and export, so `go` to a peer pushes it; by the docs it pops back to a route already beneath it. The result is a stack whose depth is the order you happened to visit screens in, not a hierarchy.
- The home bar is an inline title (`aria-level=2`, `:1060`) with **Library** and **Settings** as trailing items (`nav-review-home.png`). Those are the two destinations a listener uses once per session.
- Listen/Arrange, Review *n* and History are a painted radiogroup and buttons in a row *under* the bar (`:1065–1075`). Because content sits between the header and the scroller, the title cannot collapse (Docs: `contract-for-agents.md` "Routes and web documents"); the row costs 44 pt permanently on a 402 pt wide phone.
- Export's header has both UIKit's back chevron and an authored leading **Editor** button (`nav-review-export.png`; `:1497–1500`). The authored button lacks `id="back"`, so it is a second way back drawn beside the first. Connection has the same duplicate (`:1525–1528`).
- The transport is a painted two-row column (`ListeningBar`, `:1821–1861`) instantiated three times, on home, performance and review (`:1236`, `:1256`, `:1328`). Takes, export, production and connection have no transport at all. Nine controls in two rows: position/speaker, undo, redo, −5, play, stop, +5, Fix, Praise.
- On a phone, **Edit performance** pushes a `performance` route that is the inspector alone (`:634–638`, `:1239–1256`): the score, neighbours and playhead disappear behind it. Takes is a further peer push with a large title and a tagline ("Listen. Compare. Choose.", `:1330–1335`).
- Opening Takes, Export, Library or the download pauses playback (`:866–873`, `:889–891`, `:977–983`). Navigation equals stop.
- Production flattens Show → Episode into two `select` popups in the body (`:1409–1414`) and a body tablist (`:1415–1421`). The ownership hierarchy the first audit asked for has no spatial expression.
- Mac: the header is the window title and toolbar (`workbench-hour-final.png`). The mode row is still painted under it; the inspector is a right column; the transport is painted at the window foot. Mac Back/Forward come free from `navigationHistory` (Docs).

### What already works and should be kept (Observed)

- All navigation-relevant state is root state and routes stay mounted (`for e in stack(nav)`), so a back swipe preserves selection, scroll, view mode, zoom and range; `viewMode`, `selected`, `rangeStart/End`, `mode`, `zoom` also persist across launches (`:347`, `:380–382`, `:389`, `:391`). This is the right foundation for a stack that *is* the document hierarchy.
- The score list is the route's `navigationScroll` in Listen (`:1058`), so a large title *could* collapse once nothing sits between header and list.
- Bar items already project as iOS 26 glass capsules without any authored paint (`nav-review-home.png`).

### Where the previous audit was wrong or incomplete

- My first report and the parent README both treated navigation as chrome to minimise ("compact title", "compact document chrome"). That is backwards. The native stack is the one spatial model every iPhone user already has in their hands, and a spoken episode has an obvious hierarchy to map onto it: show → episode → passage → take. The problem was never that the bar is too big; it is that it has nothing to say.
- My first report proposed the Performance rail as a bottom sheet on iPhone. I withdraw that as the primary mechanism. Exact's sheet projection has no word for an *undimmed* detent (UIKit's `largestUndimmedDetentIdentifier`), so the score and transport under a medium sheet are dimmed and inert (Docs: sheets section lists detents, initial detent and grabber only). A pushed passage page with Back is better on a phone held in one hand than a sheet you must drag away, and it keeps the transport reachable.
- The README puts Listen/Arrange as "two views of the same document" but implements it as a painted radiogroup. It belongs in the bar as the segmented title, on both platforms, so the view switch is never a navigation event and Back never changes what you see or hear.

## 2. Two concepts

Both concepts share three rules, which are the actual design:

1. **Back never changes what you hear.** Pushing and popping are zoom-in and zoom-out on the score; the native streaming mix keeps running across every push and pop except an explicit Export render. The transport lives outside the routes, once.
2. **The bar's title is a place in the audio, not the name of a screen.** Root: the episode. One level in: a speaker and a timecode. The subtitle is the audio identity (take label, note count).
3. **Transient tasks are sheets; places are pushes.** Export, Send review (preflight), Precise range and Import are sheets with Cancel/Done. Shows, Episode, Passage, Outbox, Take are places with Back.

### Concept A — the drill-down score (stack = zoom)

The navigation stack mirrors the audio hierarchy. Routes become nested:

```
routes nav
  shows "/"                                  large title "Shows"; search field; + New
    episode "/show/:show/episode/:id"        large title = episode; segmented Listen | Arrange
      passage "/…/passage/:clip"             inline title "Maya · 12:04"; subtitle "Original · 2 takes"
        take "/…/take/:take"                 inline title "Take 3 · 4.1 s (+0.3)"
      outbox "/…/outbox"                     inline title "Review"; subtitle "3 unsent · 2 sent"
      history "/…/history"                   inline title "History"
      export "/…/export"                     sheet (modal, fit-content large)
      send "/…/send"                         sheet: preflight of the exact package
      range "/…/range"                       sheet (medium): numeric range, VoiceOver range
  connection "/connection"                   sheet from the Shows ⋯ menu
```

**Episode root, iPhone, Listen, scrolled past the large title**

```
┌──────────────────────────────────────────┐
│ ‹ Shows        The first listen     ⌕ ⋯  │  ← UINavigationBar, inline after collapse
│            [ Listen | Arrange ]          │  ← header tablist → segmented title (UIKit)
│   Maya · passage 12 of 300 · 12:04       │  ← subtitle: the now-playing locus (per passage)
├──────────────────────────────────────────┤
│ Eli                         11:58 · Orig │
│ An agent builds the first draft…         │
│ ▂▃▅▆▅▃▂▁▂▄▆▇▆▄▂  ▁▂▄▅▄▂                  │
│                                          │
│ ▌Maya                       12:04 · Orig │  ← focused passage: left rule, no card
│ ▌Welcome back. Today we are testing…     │
│ ▌▂▃▅▆▇▆▅▃▂   ▁▂▄▅▄▂▁  ▂▃▄▃▂   ▏playhead   │
│ ▌ Fix ◆ 12:07  (margin flag)             │
│ ▌ [Play from here] [Open ›]              │  ← Open pushes the passage route
│                                          │
│ Eli                         12:11 · Take2│
│ …                                        │
├──────────────────────────────────────────┤
│ 12:06 / 60:00 · Maya            ↶   ↷    │  ← transport: one root child over all routes
│  ⟲5   ▶   ■   5⟳      Fix    Praise      │
└──────────────────────────────────────────┘
```

Bar roles at episode root:
- **Leading**: UIKit Back to Shows (chevron; title "Shows" via the declared back control). Long-press shows UIKit's stack menu for free.
- **Title**: episode name, large at rest, collapsing as the score scrolls (requires removing everything between header and list).
- **Segmented title**: Listen | Arrange (`row role="tablist"` in the header → UISegmentedControl; Docs). Switching is not navigation; Back never flips it.
- **Subtitle**: "Maya · passage 12 of 300 · 12:04", updated per passage change, not per tick (first text after the heading → iOS 26 subtitle; Docs). This is the bar earning its height: the locus is visible even when the current passage has scrolled off.
- **Search** (`input type="search"` in the header): filters the score to passages whose words or speaker match. It scrolls away while empty, so it costs nothing (Docs). Tapping a result scrolls to `#p<id>` and focuses it without seeking.
- **Trailing ⋯ menu** (`button popovertarget` → UIMenu bar item): Review (with count), History, Export…, Import audio…, Precise range…, Cast mute/solo as a submenu of toggles. Review could also be its own trailing item with a numeric label when unsent > 0; keep at most two trailing items.

**Passage route (pushed from Open, or from a note or proposal deep link)**

```
┌──────────────────────────────────────────┐
│ ‹ The first listen   Maya · 12:04    ⋯   │  ← inline; back title = episode
│          Original performance · 2 takes  │  ← subtitle
├──────────────────────────────────────────┤
│ context strip (always visible)           │
│ Eli 11:58 ▂▃▄▃▂ │ MAYA 12:04 ▂▃▅▆▇▆▅▃▂ ▏│ Eli 12:11 ▂▄▅▄ │
│                    ◀ trim ▶   move ⇔     │  ← direct handles on the focused strip only
│                                          │
│ Welcome back. Today we are testing a     │
│ new way to shape an audio story.         │
│                                          │
│ Volume  ────────●──   75%                │  ← live gain, one undo step on release
│                                          │
│ Takes                                    │
│ ● Current  Original      4.3 s           │  ← pinned current
│ ○ Take 2   "warmer"      4.1 s  −0.2     │  press-and-hold: hear in place
│ ○ Take 3   "slower"      4.8 s  +0.5 ⚠   │  ⚠ overlaps next unless ripple
│   [Request a take…]                      │  → pushes take request (same stack)
│                                          │
│ Direction for the next take              │
│ [ Whisper ] [ Excited ] [ Laughing ]     │  only tags the selected model supports
│ ┌──────────────────────────────────────┐ │
│ │ Warmer delivery, more space before…  │ │
│ └──────────────────────────────────────┘ │
│                                          │
│ Notes on this passage                    │
│ Fix 12:07 "breath before 'today'" unsent │
│                                          │
│ Timing  position 724.000  in 0.000  out 4.312  [Precise…] │
├──────────────────────────────────────────┤
│ 12:06 / 60:00 · Maya            ↶   ↷    │  ← same transport instance, still playing
│  ⟲5   ▶   ■   5⟳      Fix    Praise      │
└──────────────────────────────────────────┘
```

Why this is the instrument and not a settings page: the passage page keeps the previous and next passage in the context strip, so pacing and overlap are judged where they happen; the ⋯ menu holds Split at playhead, Duplicate to new lane, Remove, Publish choice, Compare with published; Back returns to the score at the same scroll position with audio still running. Swiping the left edge is "zoom out" with the thumb.

**Shows root**

```
┌──────────────────────────────────────────┐
│ Shows                               + ⋯  │  ← large title; ⋯: Connection…, Refresh cloud
│ ⌕ Search episodes                        │
├──────────────────────────────────────────┤
│ SIGNAL & SOUND                     ›     │  ← section header: show; long-press: cast, rename
│   The first listen   ready · 0:22   ›    │  row pushes episode
│   Episode 2 (draft)  generating 14/40    │  live status from library refresh
│ MORNING DESK                       ›     │
│   …                                      │
│ ON THIS DEVICE                           │
│   trial.wav         local · 0:22   ›     │
└──────────────────────────────────────────┘
```

Show is a section; episode is a row; cast and script preparation are pushed from the show's section header (or its long-press menu). This gives Show → Episode a spatial form without a tab bar. Drafts are rows under their show, which settles the "which show owns this draft" confusion by geometry.

**Mac adaptation of A**: Shows list beside the episode as the `list-detail` split (Docs: "a list beside its detail… the window's title and subtitle are the detail's"). Window title = episode, subtitle = locus. Toolbar: centred Listen | Arrange segments, search field, Review, ⋯. Passage opens in the right inspector column when wide instead of pushing (same component, `if wide` branch as today), and pushes when the window is narrow. Transport pinned at the window foot. Back/Forward in the title bar are free.

### Concept B — the single score with a bar that reads time (no passage push)

One episode route; nothing is ever pushed for editing. The bar is the only persistent chrome besides the transport, and it does more work.

```
┌──────────────────────────────────────────┐
│ ‹ Shows   12:04 Maya · The first listen ⋯│  ← title is the *locus*; episode is subtitle
│            [ Listen | Arrange ]          │
├──────────────────────────────────────────┤
│ score as in A; the focused passage       │
│ expands in place:                        │
│ ▌Maya                       12:04 · Orig │
│ ▌Welcome back. Today we are testing…     │
│ ▌▂▃▅▆▇▆▅▃▂   ▁▂▄▅▄▂▁  ▏                  │
│ ▌ Volume ────●──  Takes (2) ▾  Direction ▾│  ← disclosure rows inside the passage
│ ▌ ● Original 4.3 s  ○ Take 2 4.1 s (hold) │
│ ▌ Fix ◆ 12:07                            │
├──────────────────────────────────────────┤
│ transport as in A                        │
└──────────────────────────────────────────┘
```

Where the bar does editing work in B:
- **Title tap** opens the episode outline (a fit-content sheet): chapters by speaker run, note density, proposal marks; tapping a row scrolls the score and optionally seeks. This is the "conductor ribbon" from my first report, moved into the one place that is always on screen. UIKit's title menu would be the ideal projection (`titleMenuProvider`); Exact has no word for it, so this is a leading/trailing button or a tap on an in-page outline row until it does.
- **Subtitle** carries the episode and the unsent count.
- **Arrange** at the same route: the segmented title switches the score into lanes; the bar's ⋯ gains Focus clip, Whole episode, zoom presets.
- Outbox, History, Export, Send are sheets or pushes exactly as in A.

B is lighter and keeps everything on one surface, which my first report preferred. Its cost: the expanded passage pushes the next passage far down the screen, so pacing against the neighbour is lost; the disclosure rows become a nest of chevrons; and nothing in the native stack says "you are inside a passage", so the back swipe does nothing useful. For a 22-second demo B feels faster. For an hour it is a worse instrument.

## 3. Recommendation

**Concept A for a 30–60 minute, multi-speaker session, with B's title-tap outline folded in as the episode route's ⋯ menu "Outline" (sheet) until a title menu exists.**

Reasons, in order:
- Back as zoom-out is the only navigation gesture that is one-handed, discoverable, VoiceOver-native and free. In a 300-passage episode you go in and out of passages dozens of times; a push/pop pair with the audio still running is cheaper than any sheet drag or disclosure toggle.
- The passage page can hold the context strip (previous/this/next), which is the single most important thing the first audit asked for ("Takes leave the edit context") and which neither the current inspector route nor B provides.
- The bar subtitle as locus solves the phone's worst problem (current speaker and time below the fold) without adding a row.
- Deep links fall out: a note in the outbox, an agent proposal, or an MCP-delivered candidate can `go` to `/show/s/episode/e/passage/c#takes`. Exact opens a fragment once its data arrives (Docs).
- Mac needs no second design: split list beside the score, inspector when wide, push when narrow.

What I would not do: a tab bar on iPhone (below), a custom back control, or any paint on the header.

## 4. Responsibility map: bar, tab bar, transport, sheet, menu

| Surface | Owns | Never owns | Warranted when |
|---|---|---|---|
| **Navigation bar** (iOS) / **title bar and toolbar** (Mac) | Where you are (title, subtitle locus), the way back, Listen/Arrange as segmented title, search, one or two infrequent actions, the ⋯ menu | Play/pause, Fix/Praise, anything pressed many times a minute, anything that must be reachable one-handed | Always, on every route; it is the hierarchy |
| **Tab bar** | Peer destinations you switch between constantly, each with its own stack | A document's internal views | Not on iPhone here: Shows, Episode and Outbox are not peers, the episode owns the others, and a tab bar would compete with the transport for the bottom 100 pt. On the Mac the root tablist becomes a sidebar (Docs), which *is* useful, but Exact ties the two together, so the split list is the better Mac form |
| **Transport** (one authored strip, root child after the routes box, over every route; routes pad its height as the tabs recipe does) | Position and speaker readout, ⟲5 ▶ ■ 5⟳, Fix, Praise, undo/redo | Navigation, mode | Always on Shows? No: hide on Shows (`display="none"`), show on every route of an open episode |
| **Sheet** (`navigationPresentation="modal"` with detents) | Export, Send review preflight, Precise range, Import, Outline, Connection, Rename | Editing that needs the score visible (sheets dim the parent in Exact) | A task with Cancel/Done that returns you exactly where you were |
| **⋯ bar menu** (UIMenu) | Split, Duplicate, Remove, Publish, Compare with published, History, Export…, Import…, mute/solo submenu | Primary actions | Anything used less than once per passage |
| **Long-press row menu** (UIKit context menu on list rows; Docs: `contract vocab swipe`) | On a passage: Play from here, Fix here, Praise here, Open, Takes | — | Shortcut for what the passage page offers |
| **Keyboard (Mac)** | Space, J/K/L, ⌘Z, ⌘[ / ⌘] for stack, ⌘F for bar search, ⌘1/⌘2 Listen/Arrange | — | To verify: the card lists a `menubar` idiom; shortcut declaration was not checked in this review |

Source, focus, playhead, range in this model:
- **Source** is a fact of the passage (asset, take); it shows in the subtitle and take list, never in the title.
- **Focus** is the pushed passage, or the ruled passage in the score. Pushing does not seek.
- **Playhead** is the transport readout and the hairline; it is the only thing that moves on its own. The bar subtitle follows it per passage.
- **Range** is a sheet-set or drag-set interval with its own chip in the transport ("Range 1.1–2.9 · Audition · Clear"); it is never implied by focus. This keeps the first audit's anchor policy: during playback Fix/Praise take the playhead; paused, they take the range if present, else the focused passage.

## 5. Staged implementation with functionality gates

Each stage is one contract change; the gate is a check that must pass on iOS and Mac before the next.

1. **Stop pausing on navigation.** Remove `paused = true` from `openTakes`, `openExport`, `openProduction`, `comparePassage` (`:639–644`, `:866–891`, `:977–983`); keep it only in `createExport` and the import picker. Gate: start playback, open Review, Library, Takes and Back three times; position keeps advancing and one transport instance is heard.
2. **One transport.** Move `ListeningBar` out of the three routes to a root child after the routes box; pad routes by its height plus the bottom safe inset (tabs recipe). Gate: the three `ListeningBar` call sites are gone; VoiceOver reads the transport once; no overlap findings at the largest text size (the current verify log reports 25 overlaps involving "Show current passage", `.tools/workbench-ios-verify-1.log`).
3. **Header hygiene.** Remove `padding`, `background-color`, `min-height`, `color` from every route `header` and its buttons; delete the authored "Editor" buttons on export and connection or give them `id="back"`; make Export a modal route. Gate: `nav-review-export.png` equivalent shows one back control; Mac `state window.toolbar.header` lists the items.
4. **Bar as locus.** Episode title `aria-level=1`; Listen/Arrange as a header `tablist`; the subtitle text bound to speaker · passage index · timecode of the playing passage; the mode row deleted so the list follows the header. Gate: the large title collapses on scroll and reopens at the top; switching Listen/Arrange leaves the stack depth unchanged; the subtitle updates when the playing passage changes and not between.
5. **Nested routes.** Declare `shows / episode / passage / take / outbox / history` as nested; Shows becomes root with show sections and episode rows; the `performance` route becomes `passage` with the context strip. Gate: Back from passage restores scroll and selection; back swipe during playback changes nothing audible; a long-press on Back lists Shows and the episode; `go` to a passage path with `#takes` lands on the takes block.
6. **Menus and search.** ⋯ menu on episode and passage; passage row long-press menu; bar search filtering the score. Gate: every ⋯ action has a VoiceOver custom action; search finds a passage by a word in a 600-passage fixture without dropping frames in the virtualized list.
7. **Sheets.** Send preflight, Precise range (medium detent), Import, Outline as sheets. Gate: Cancel restores exactly; a swipe down on Precise range does not apply the range; Escape and ⌘. on the Mac match.
8. **Mac split.** Shows list beside the episode when wide; inspector column shows the passage component; narrow window pushes. Gate: window at 1000 pt and 1440 pt both show title, subtitle, segments, search; a 700 pt window still edits.

Do not claim any of this verified until the parent's native checks run; this review changed nothing.

## 6. Objections, tradeoffs, and what Exact does not yet say

Sharp objections to my own recommendation:
- **A subtitle that changes is a bar that flickers.** Bound per passage it changes every few seconds in fast dialogue. If UIKit animates subtitle changes visibly, bind it to speaker and passage index only and leave the timecode to the transport. Gate 4 should settle this on a device.
- **Pushing a passage for every edit is a tap more than B.** For level-only tweaks the long-press menu and the live transport cover it; the passage page is for takes, direction, trim and overlap. If telemetry-free judgment says people live on the passage page, consider the Mac-style inspector on iPad and landscape iPhone.
- **Arrange inside the episode route means Arrange shares the bar with Listen.** Arrange wants zoom and window controls; put them in ⋯ and a small in-page strip, not in the bar, or the bar becomes a toolbar. If Arrange grows past that, it may deserve its own pushed route after all.
- **Hiding the transport on Shows** needs the root child to react to `top(nav).name`; `display="none"` is the documented way (tabs recipe) and must also drop the routes' bottom padding there.

Unsupported or unverified SDK needs, stated plainly:
- No Contract word for an undimmed sheet detent (`largestUndimmedDetentIdentifier`). Concept B's interactive sheets and any "edit while the score stays live under a sheet" idea depend on it. Not needed for A.
- No Contract word for a navigation title menu (`UINavigationItem.titleMenuProvider`) or document properties. The title-tap outline is a menu item until then.
- No native bottom toolbar word for iOS (`toolbarPlacement` documents only `window` on the Mac and `keyboard`), and tab-bar minimize and bottom accessory are hatch-only (Docs). The authored transport strip is therefore the correct choice, not a compromise.
- Whether a large title collapses when the header holds a tablist and a search field together is documented separately for each, not in combination; gate 4 checks it.
- Keyboard shortcut declaration for the Mac was not checked; the card lists a `menubar` idiom.
- Back-button long-press stack menu is UIKit's own behaviour; nothing in the docs disables it, nothing confirms it.

Apple guidance this leans on (from Apple's Human Interface Guidelines; not fetched in this session): navigation bars carry the title and a few actions for the current screen and should not host controls used repeatedly; toolbars hold frequent actions for the current screen; tab bars are for top-level peer sections, not for a document's modes; sheets are for scoped tasks with a clear end; search fields belong in the bar and may hide while unused. Links: https://developer.apple.com/design/human-interface-guidelines/navigation-bars, https://developer.apple.com/design/human-interface-guidelines/toolbars, https://developer.apple.com/design/human-interface-guidelines/tab-bars, https://developer.apple.com/design/human-interface-guidelines/sheets, https://developer.apple.com/design/human-interface-guidelines/searching.

Unresolved product questions (only those that change the design):
1. Is Shows the real root for most sessions, or does a listener usually reopen the last episode? If the latter, launch into the episode with Shows one Back away, which A supports without change.
2. Should the outbox be a place (push) or a task (sheet)? It is a place to read receipts and a task to send. I made it a push with Send as a sheet; if sends are rare, the whole outbox could be a sheet.
3. Does an agent proposal arrive at the passage or the episode level? Passage-level proposals deep-link to the passage page; episode-level ones need an outline entry. The data model has only notes and takes today.
4. On the Mac, should the Shows list be a sidebar that can hide, or always visible? A hidden list is cheaper for a 1000 pt window; a visible one matches Mail. The split pattern allows either.
