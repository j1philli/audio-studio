# Opus 5.5: native navigation for Audio Studio (design review)

2026-11-16. This is an independent read-only design review. I edited only this file.
I did not run builds, tests, native drives, the simulator, provider calls or audio.

**What I read:** `studio/app.contract` (routes 1–8, state 305–443, routes view
1050–1540, `Passage`/`ListeningBar`/`RangeEditor` 1786–1888), `studio/AGENTS.md`,
`docs/ui-audit/README.md`, my earlier `docs/ui-audit/opus.md`,
`vendor/exact/docs/start-here.md`, and these targeted Exact sections:
`contract-for-agents.md` (the iOS projection table around 2207–2380, Mac header and
tabs 3340–3420, routes and `open` 3135–3165, route hatches 3040–3130), `reference.md`
(access hatches 3905–3975) and `agent-pitfalls.md` (470–560).

**Captures:** `studio/.exact/nav-review-{home,outbox,library,export}.png` are iOS with
UIKit bars. `workbench-phone.png` is a Mac native window at phone size, not UIKit. I
also used the tail of `.tools/workbench-ios-verify-1.log` for context only. Its
18/20 result and 25 overlap findings belong to the pre-correction pass, and I do not
re-litigate them.

**Evidence labels:** **Observed** means visible in a capture. **Code** means it follows
from contract lines. **Doc** means Exact's documented projection. **Inferred** means
it still needs a native check.

---

## 1. Diagnosis

### 1.1 Native bars already project, but they do the least useful job

**Observed (nav-review-home):** the iOS navigation bar shows the inline title
"The first listen", with two glass capsules: **Library** and a gear. Everything that
says what you are doing sits below the bar in the content:

- the Listen/Arrange segmented control, plus **Review 0** and **History**
- a second time readout (`0:00 / 0:22`) with a progress bar and **Follow**
- two caption lines: "Spoken score" and "Passage timing · no word alignment"

At 402×874 the first spoken word starts about 300 pt down. The bar names the
episode, which is correct, but it carries no location (where in time), no mode, and
no review state.

**Observed and code (export, connection):** the bar shows the system Back chevron
and also an authored **Editor** capsule, so the screen has two backs. The cause is
`app.contract:1499` and `:1527`. A button written before the heading becomes a
*leading bar item* (Doc, the table at 2233), and it is not the root's
`navigationBack` (`id="back"`), so UIKit adds its own Back beside it. Write `Editor`
with `id="back"` (iOS uses its text as the Back title) or delete it.

**Code:** title levels are inconsistent:

| Screens | Level | Bar title |
|---|---|---|
| Home, review, performance, production | `aria-level=2` | inline |
| Takes, export, connection | `aria-level=1` | large |

Captured, this is Export's large "Export mix" next to Outbox's inline title. The
level should follow a rule. Large titles go on collection roots (Shows, a Show). Inline
titles go on working screens, where vertical space is audio.

**Code and Doc:** every header is still painted
(`header display="flex" … padding=16`, plus `background-color="studio.panel"` on
Home, `:1059`). On iOS the capture shows the bar projecting anyway. The docs say that
paint on a header "draws your box instead of its control" (2311–2315), and on the Mac
a header with anything unrecognised "stays in the page as written, whole" (3395–3403).
`workbench-phone.png` (the Mac window) shows the header painted in-page. I can't tell
from that capture whether this is the agent's default painting or real Mac behaviour
(**Inferred**; it needs `--chrome platform`). Either way, remove the paint and padding
from every route `header`. It is the cheapest native win available.

### 1.2 The hierarchy is inverted and the routes are anonymous

**Code:** `routes nav` is flat: `/`, `/production`, `/takes`, `/review`,
`/performance`, `/export`, `/connection`. The episode is the root (`/`). The show and
its episodes live in a pushed child called "Shows & episodes". Inside it, show and
draft are chosen with two `select` pop-ups (Observed, library capture). Opening an
episode from there calls `go(nav, path("home"))` (`:963`), which swaps the
document *under* the Back stack.

Consequences:

- The user's mental model is show → episode → moment. The stack's model is
  episode → library → (pop) a different episode. Back from Library goes "up" to a
  child of what you just browsed.
- No route carries an id. `selected` (`persist`), `rangeStart`/`rangeEnd`,
  `markerSelected` and `viewMode` are globals. So `/takes` means "takes for whatever
  is selected", and `/review` means "the outbox of whatever document is loaded".
  - A note, receipt, passage or proposal can't be linked, by the agent, by an outbox
    row or by Handoff/Shortcuts.
  - A cold launch can't land somewhere meaningful.
  - State preservation happens only by accident of persisted globals.
- **Code, a good sign:** `for e in stack(nav) key=e.id` (`:1056`) keeps covered routes
  mounted with their scroll. Back-swipe preservation is structurally right. What is
  missing is *addressable* state, not retained state.

### 1.3 Modes are hiding inside the content, and screens are hiding as modes

- **History** is `panel = "history"`: a screen chosen by state, with no Back, no
  route and no deep link (Code `:1065`, `:1132`). Exact warns about exactly this
  pattern (`lower-screen-by-state`, start-here §4).
- **Performance** exists twice:
  - as a route (`/performance`, `:1237`)
  - as an inline Inspector at the bottom of Home's content when
    `not wide and panel == "performance"` (`:1220`)

  Two ways to reach the same editor make the state hard to reason about.
- **Listen/Arrange** is `viewMode` state. I *agree* this should not be a route: it is
  two views of one document. The control is a radiogroup sitting in content, however,
  and Exact projects a header `tablist` as the bar's segmented title (Doc 2326–2329).
  That is the single biggest vertical-space recovery available.

### 1.4 Transport: right idea, wrong ownership

**Observed:** the bottom `ListeningBar` (time, speaker, Undo/Redo, −5, Play, Stop,
+5, Fix, Praise) is the best part of the phone layout. Fix and Praise are within
thumb reach, and the bar persists while you read.

**Code:** each route instantiates its own `ListeningBar`: Home `:1236`, Performance
`:1256`, Review `:1328`. It is absent on Takes, Production, Export and Connection.
Takes plays through a separate `audio` element (`:1055`).

- **Inferred:** during an interactive back swipe from Review to Home, two transports
  slide past each other instead of one staying still. This is visible chrome jitter in
  exactly the thing that should feel continuous.
- **Observed and Code:** you lose the transport while comparing takes. That is the
  context loss the first audit flagged.
- **Doc:** a box written *beside the routes in the navigation root* shows on iOS, with
  routes and bars laid out around it (3381–3392). The transport should be one root
  sibling, not per-route copies. Verify this natively. See gate N2.

### 1.5 Space, density and one-handedness (Observed)

- **Duplicated time:** the time is shown twice, at the top (progress row) and at the
  bottom (transport).
- **Inline actions on every focused passage:** **Play passage · Edit performance ·
  Takes**. They are useful, but they make the focused row taller than its neighbours
  and push speech down. The bar can carry them when one passage is the subject (see
  Concept B).
- **Primary actions out of reach:** on Outbox and Library they sit in the content
  (Send) or in the top-right capsules (New, Save). These are fine for rare actions.
  The bottom transport stays the home of frequent ones, which is correct.

### 1.6 Where I now disagree with the first audit (including my own earlier report)

1. **"Listen and Arrange are interchangeable views of the whole document."** This
   works on a Mac. It does not work for a 60-minute, 8-speaker episode on a 402-pt
   phone. The current code already concedes this: `windowSpan`, Focus clip, the
   "Overview · focus a clip for detail" caption. An hour of multitrack on a phone is
   only an overview. **Arrange should be scoped to a place in time, not to the
   episode.** Both concepts below follow from that.
2. **"Contextual A/B for takes" was framed as a panel feature.** It is a navigation
   problem. A take comparison is a place you go *into* from a passage and come *back
   out of* with your position intact. That is precisely what a navigation stack is
   for.
3. **"Production ownership."** The first audit asked for show-owned drafts in data.
   The UI half of that fix is to make Show the navigation parent of Episode. Data
   ownership without navigation ownership will still feel global.

---

## 2. Two concepts

Shared assumptions for both:

- The transport is one persistent bottom strip outside the routes. It holds playhead,
  play state, ±5, Fix and Praise.
- The navigation bar is location plus the subject's actions.
- There is **no tab bar** (reasons in §4).

### Concept A: Library stack (show → episode → passage)

This is a conventional, well-understood UIKit hierarchy, like Podcasts or Voice
Memos, with the audio work kept on one score screen.

```
routes nav
  shows    "/"                                    large title · search shows
    show   "/show/:showId"                        large title · cast, drafts, episodes
      draft  "/show/:showId/draft/:draftId"       script + plan (push)
      member "/show/:showId/cast/:name"           sheet
      episode "/episode/:episodeId"               inline title (score)
        passage "/episode/:episodeId/p/:passageId"  push: performance + takes in context
        outbox  "/episode/:episodeId/outbox"         push
          receipt "/episode/:episodeId/outbox/:receiptId"
        history "/episode/:episodeId/history"        push
        export  "/episode/:episodeId/export"         modal sheet
  connection "/connection"                         modal sheet
```

The score screen at 402 pt:

```
┌──────────────────────────────────────────────┐
│ ‹ Signal & Sound          [Listen|Arrange]  ⋯ │ ← nav bar: Back = show; segmented title
│   Ep 7 · The first listen · 3 unsent          │   (tablist); ⋯ = UIMenu
│ ┌──────────────────────────────────────────┐ │
│ │ 🔍 Search script                          │ │ ← header search, scrolls away when empty
├──────────────────────────────────────────────┤
│ Maya                         0:00 · Original  │
│ Welcome to Signal and Sound…                  │ ← score rows only; no captions,
│ ▁▃▅▇▅▃▁▃▅▇▇▅▃                                 │   no second progress row
│ Eli                          0:05             │
│ An agent builds the first draft…              │
│ ▁▂▅▇▃▁▂▅▆▅                                    │
│ …                                             │
├──────────────────────────────────────────────┤
│ 12:04 / 58:31 · Maya            ↶  ↷          │ ← root transport (not a route child)
│  ⟲5   ▶   ⟳5      Fix   Praise   Review 3 ›   │   Review jumps to outbox
└──────────────────────────────────────────────┘
⋯ menu: History · Export… · Import audio… · Follow playback ✓ · Connection…
```

**Tap a passage.** It focuses: the row is outlined, and the transport says "Focused:
Maya 0:00". **Tap again, or tap the chevron on the focused row,** and it pushes
`/episode/7/p/14`. The pushed passage screen holds:

- the Inspector: gain, timing, split, duplicate, remove
- the take list *with the previous and next passages above and below*, for contextual
  A/B
- direction and retake

Back swipe returns to the score at the same scroll offset and focus. That works
already because routes stay mounted.

**Arrange** is the segmented title on the score. On a phone it shows the local window
around the focus. The overview and detail controls go in a compact row under the bar,
and only in Arrange.

**Outbox** is a pushed screen whose primary action, **Send**, is a trailing bar button.
Note rows push to the passage route with the note's original-reference audition.

**Strengths:**

- Native and predictable, with no invented mechanics.
- Fixes the inverted hierarchy, the double Back, the mode-in-content problem and the
  anonymous routes.
- Deep routes come almost free (`open` builds the declared ancestor chain, Doc 3148).

**Weaknesses:**

- The passage is the only unit of depth. Ranges, a 4-second pause between speakers
  and a cross-speaker overlap are not passages.
- Agent proposals that span passages have no natural home.
- A 60-minute session becomes many identical score → passage → score round trips. The
  stack stays shallow and gives no memory of where you've been.

### Concept B: Moments are places (stack of time lenses inside the episode)

The idea: in spoken audio editing, the unit of work is *a stretch of time with people
talking in it*. It may be one passage, three exchanges, a gap, or the 20 seconds a Fix
note points at. Concept B makes that stretch a **route**: a *moment*. It has a URL, a
title, a Back, its own scroll and its own Listen/Arrange view.

- The score is the map.
- A moment is where you work.
- The Back stack is "where I was".

The hierarchy above the episode is Concept A's (show → episode). Below the episode it
changes:

```
episode  "/episode/:e"                          the score (map)
  moment "/episode/:e/m/:from/:to"              any span; title says who and when
  note   "/episode/:e/note/:noteId"             a moment opened at a note's anchor
                                                (resolves to its moment; original-reference
                                                audition available)
  take   "/episode/:e/p/:passageId/takes"       A/B *inside* a moment's neighbours
  outbox "/episode/:e/outbox"
```

Ways to open a moment from the score (all native gestures):

- **Tap a passage**, then **Open** (or double-tap the row): opens the passage's span
  plus a configurable shoulder (±1 passage, default).
- **Long-press a passage:** UIMenu → *Open moment · Open with next 3 · Play from here ·
  Fix · Praise · Takes*.
- **In Arrange:** drag on the ruler to make a range (exists today), then **Open** in the
  range's status row.
- **From the outbox, a search result or an agent proposal:** its moment.

The moment screen at 402 pt:

```
┌──────────────────────────────────────────────┐
│ ‹ Score       Maya, Eli         ◧  ⋯          │ ← title = who; Back = to the map
│               12:04.2 – 12:31.8 · 3 passages  │ ← subtitle = where (UIKit subtitle)
│            [Listen | Arrange]                 │ ← tablist (segmented, per moment)
├──────────────────────────────────────────────┤
│  ← 11:52 Eli "…and that's when it…"  (context, dimmed, tappable = widen)
│ ┃ Maya  12:04                    Original    │
│ ┃ So the pricing question is really about…   │
│ ┃ ▁▃▅▇▅▃▁▃▅▇▇▅▃     ◆Fix "rushed"            │ ← notes inside the moment, anchored
│ ┃ Eli   12:19                    Take 3 of 5 │
│ ┃ Right, but nobody pays for…                │
│ ┃ ▁▂▅▇▃▁▂▅▆▅                                  │
│  → 12:32 Maya "Exactly."         (context, dimmed, tappable = widen)
├──────────────────────────────────────────────┤
│ 12:11 ▸ in moment · Maya         ↶  ↷        │ ← transport: playhead labelled relative
│  ⟲5   ▶   ⟳5   ⟳ Loop   Fix   Praise         │   to the moment; Loop appears only here
└──────────────────────────────────────────────┘
◧ = Takes for the focused passage (push, stays in this moment's context)
⋯ = Widen · Narrow to focused · Export this moment… · Copy link · Ask agent about this moment…*
     (*only as an outbox note with this anchor; no new provider capability)
```

Rules that make it coherent:

1. **Playhead, focus and range are three things, each shown in one place.**

   | Concept | What it is | Where it is shown |
   |---|---|---|
   | Playhead | global; one per episode | only the transport |
   | Range | the moment's span | only the bar subtitle; edges in Arrange |
   | Focus | one passage | the outlined row; the target of Takes, the Inspector, Fix and Praise when paused |

   - **In a moment, Play is bounded:** it plays the span, then stops, or loops when
     Loop is on.
   - **On the score, Play runs the episode.**
   - **Fix/Praise anchor rule:** while playing, the anchor is the passage under the
     playhead. While paused, it is the focus. The note always records the moment
     route it was made in. This resolves the first audit's top finding with one
     visible rule.
2. **Back always means "zoom out by one place".**
   - A moment opened from the score pushes one level.
   - Moving *between* notes or search results inside a moment uses `replace`, so Back
     still returns to the map rather than through 30 visited notes.
   - Widen and Narrow also replace.
   - Takes is the only push *on top of* a moment. Maximum depth below the episode is
     2.
3. **The score remembers.** On Back, the score scrolls to the moment you left (not to
   the playhead), with the moment's passages briefly marked. **Follow** (in ⋯) is the
   only thing that moves the score with the playhead.
4. **Arrange is always local.** The segmented control on a moment shows the multitrack
   for that span, which on a phone is usually 10–40 s with readable clips. The
   whole-episode Arrange on the score becomes the *overview strip*: speaker density
   and notes, for navigating rather than editing. Precise drag, trim and numeric
   timing happen only in a moment. This retires most of the overview/detail and Focus
   clip controls currently stacked under the bar.
5. **Moments are the shared language with the agent.** A Fix note's payload already
   includes reference IDs and a listening timeline. Adding the moment route
   (`/episode/e/m/from/to`) makes:
   - every receipt row a link back to what was heard
   - every future agent proposal openable as the same kind of place, in the same
     place, with A/B against current

   This invents no provider capability. It is a URL scheme over data the app already
   sends.

### Concept B on the Mac and on a wide window

- **Native list beside detail:** the score is the list and the moment is its detail,
  side by side. That is Exact's "a list whose rows push (beside its detail)", which
  needs no code (Doc, start-here §4).
- **Window toolbar:** the moment's header becomes the toolbar. The title "Maya, Eli"
  is the window title, the subtitle the time span, the tablist Listen/Arrange becomes
  centred segments, and ⋯ becomes a toolbar menu.
- **Moment history:** the Mac's Back/Forward pair (`navigationHistory`, ⌘[ ⌘]) walks
  moment history. That is a genuinely useful "previous moment" for a long session.
- **Inspector:** stays the right-hand panel of the detail on the Mac.
- **Keyboard:**
  - Space plays and pauses.
  - F marks Fix and P marks Praise.
  - ⌘↩ opens the focused passage as a moment.
  - ⌘[ goes back.
  - Arrows move focus.

These are menu-bar items, so they are discoverable and VoiceOver-reachable.

---

## 3. Recommendation for a 30–60 minute multi-speaker session

**Adopt Concept A's upper hierarchy (Shows → Show → Episode) plus Concept B's moments
below the episode.** Do not ship Concept A's passage route as the long-term unit.

Why, for an hour with 6–8 speakers and about 600 passages:

1. **The work is round trips.** A real review pass makes 40–100 excursions:
   - hear something, mark it
   - go fix it, compare a take
   - come back

   In Concept A every excursion has the same shape and leaves no trail. In Concept B
   each excursion has a title that says *who and when*, Back takes you to the exact
   place on the map, and the Mac adds Forward. The stack becomes working memory, which
   is what a stack is for.
2. **Short turns and overlaps need a span, not a passage.** "Maya talks over Eli at
   31:02" is a two-passage moment. Concept A has no route for it.
3. **Arrange becomes usable on a phone.** Scoping Arrange to a moment removes the
   unsolvable problem of a 60-minute multitrack at 402 pt.
4. **It unifies four features currently built separately:**
   - review notes
   - the original-reference audition
   - take comparison
   - (future) agent proposals

   All of them become "open a moment". The outbox's existing receipts already carry
   the anchors.
5. **It is native mechanics throughout:**
   - push and replace on a declared route
   - nav-bar title and subtitle
   - a header tablist
   - a UIMenu
   - a header search field
   - list-detail on wide windows

   Nothing needs custom Swift UI. The only custom surface is the transport strip,
   which is content-class media control (as in Podcasts and Music), not system chrome.

What I would **not** add:

- a moment "builder" mode
- named or saved moments, until users ask
- a tab bar
- a second toolbar
- swipe gestures that compete with Back

---

## 4. Responsibility map

| Surface | Owns | Never owns | Contract form (Doc) |
|---|---|---|---|
| **Navigation bar** | Where you are (title = subject, subtitle = time/state); Back = up one place; the subject's view switch (Listen/Arrange tablist); infrequent subject actions (⋯ UIMenu: History, Export, Import, Widen/Narrow, Copy link, Follow); collection search (Shows, Script search on the score); primary commit on review screens (**Send** on Outbox, **Save** on Draft) | Playback, Fix/Praise, undo, frequent edits, status sentences | `header` > `text role="heading"` + one subtitle `text` + `row role="tablist"` + `input type="search"` + `button`s / `button popovertarget` menu; *no paint, no padding*; Back is `id="back"` |
| **Transport strip** (one, root-level) | Playhead, play state, ±5, Loop (in a moment only), Fix, Praise, undo/redo, "playing outside this moment ›" return; current speaker | Navigation, mode switching, sends | A `column` beside the routes in the navigation root (Doc 3381–3392); hidden on Library/Shows, Draft and sheets |
| **Tab bar** | — *not warranted now.* Show, Episode and Outbox are a hierarchy, not peers used in parallel. Tabs would also bury the transport above a second bottom bar. | — | Reconsider only if a cross-show **Inbox** (agent work across shows) becomes a daily peer destination. Even then the transport needs `bottomAccessory`, which is a `tabs`-hatch-only property, not a Contract word (Doc 3385–3388). |
| **UIMenu (⋯, long-press)** | Second-tier actions, kept discoverable: Open moment, Open with next N, Takes, Export moment, Copy link | Destructive actions without confirmation | `popover="auto" role="menu"` |
| **Sheets** | Interruptive, self-contained tasks: Export (format → create → share), Send review package preview and confirm, Connection, Cast member edit, Precise range entry, New show | Anything you need to *hear in context* (takes, notes): those are pushes, so the transport stays | `navigationPresentation="modal"`; Cancel is *not* `id="back"` when a swipe down should keep edits |
| **Content rows** | Speech, waveforms, notes, inline focus outline | Navigation chrome, mode controls, duplicate time readouts | `list`/`scroll` right after `header` (so the large title collapses) |

---

## 5. Staged implementation with frequent functionality gates

The stages are ordered so each lands independently and verifiably. Gates are written as
`app.test.contract` steps where possible. N-gates are the native checks that headless
tests cannot cover (`agent ios --chrome platform`, `screenshot … window`).

### Stage 0: Make existing headers truly native (hours, no structural change)

- Strip `display`, `padding`, `background-color` and `gap` from every route `header`.
- Use the heading as `text role="heading"`. Large titles go only on future collection
  roots; working screens get level 2.
- Fix the double Back on Export and Connection (`id="back"` on Editor, or remove it).
- Move Listen/Arrange into the Home header as a `row role="tablist"`.
- Move History, Export, Import and Connection into a ⋯ menu.
- Delete the caption lines and the duplicate time/progress row. Follow goes into ⋯.
- **Gates:**
  - Existing 20 tests still pass, with testIds re-pointed to bar items.
  - **N1:** on iOS, the Home bar shows the segmented title, and the first passage text
    starts within 140 pt of the bar's bottom at 402×874.
  - Export and Connection show exactly one Back.
  - On the Mac, `state window.toolbar.header` lists title, segments and menu (not
    in-page).

### Stage 1: One transport

- Lift `ListeningBar` out of the routes into a single root sibling. Hide it on sheets
  and on non-episode routes.
- Takes previews play through the same transport, labelled "Previewing take 3".
- **Gates:**
  - **N2:** an interactive half back-swipe from Outbox, then cancelled, leaves the
    transport pixel-stable, and playback position keeps advancing.
  - Playback continues across push and pop.
  - VoiceOver order: bar → content → transport.
  - Largest text size shows no transport overlap. This is the old finding class, now
    re-checked on one instance.

### Stage 2: Correct hierarchy and addressable routes

- Routes: `shows / show/:id / draft / episode/:id / outbox / history / export(sheet)`.
- Replace the two `select`s with the stack. Opening an episode uses
  `open(nav, path("episode", id))`, which builds Shows › Show › Episode.
- The episode id lives in the route; the global `project` resolves from it.
  `selected` stays per-episode state.
- History becomes a route.
- **Gates:**
  - **Deep link:** cold launch at `/episode/E` shows the score, and Back goes to its
    show, then to Shows.
  - Switching episodes via Back → Show → other episode never changes the first
    episode's draft (show-owned drafts).
  - Offline launch into an episode route plays and exports.
  - `lower-screen-by-state` no longer appears.

### Stage 3: Moments (Concept B core)

- Add the `moment /episode/:e/m/:from/:to` route. Its content is the existing
  `Passage` rows filtered to the span, plus context rows.
- Open moments from: a focused passage (Open), the long-press menu, a ruler range, and
  outbox notes.
- Bounded Play and Loop inside a moment. Use `replace` for widen, narrow and note→note
  hops.
- **Gates:**
  - Open a moment at 31:02 and play: playback stops at the span end. With Loop on, it
    loops.
  - Back returns to the score scrolled to 31:02 while the playhead stays where it was.
  - From a moment, Fix while paused anchors to the focus; Fix while playing anchors to
    the playhead's passage. Both record the moment route.
  - Visit 10 notes in a row from inside a moment, then one Back reaches the score.
  - The 600-passage fixture: opening a moment at 55:00 renders within the
    already-measured lazy-row budget (measure first; don't invent a threshold).

### Stage 4: Arrange scoped to a moment, overview on the score

- Moment Arrange holds the existing drag, trim and numeric timing.
- Score Arrange becomes a non-editing overview strip with speaker density and notes.
  Tapping it opens a moment.
- Remove the Focus clip, Whole episode and pan-window buttons from the score.
- **Gates:**
  - **N3:** a trim-handle drag starting within 24 pt of the left edge does *not*
    trigger the edge swipe-back, and an edge swipe from 0–10 pt still goes back.
    Inset the timeline if needed. This is the highest-risk gesture conflict.
  - One drag produces one undo step.
  - Drawn durations stay accurate at a 10 s span.
  - At accessibility sizes, track geometry stays readable without overlap.

### Stage 5: Takes inside a moment and outbox as places

- Takes pushes over a moment and keeps the moment's neighbours visible above and below.
  Adopt shows a duration-diff preview, and ripple is shown before commit.
- Outbox rows and receipt rows open their moments.
- **Send** becomes the trailing bar button and presents a package-preview sheet. Send
  stays explicit.
- **Gates:**
  - Compare take 3 vs current with the previous line auto-played as lead-in. Back
    restores the moment, Back again restores the score.
  - A receipt opened offline auditions the original reference.
  - Withdrawing a note after a send shows "changed since send".

### Stage 6: Mac adaptation pass

- Score and moment shown as list beside detail. Back/Forward walks moment history.
- Menu-bar commands for Space, F, P, ⌘↩ and ⌘[.
- **Gates:**
  - With `--chrome platform`, the window toolbar shows moment title, subtitle,
    segments and ⋯.
  - Keyboard-only: make a Fix, open a moment, compare a take and return, with no
    pointer.

Throughout: run `contract build --errors-only` after each slice, run `verify` per
stage, and run `verify ios` at stages 0, 1, 3 and 5. Real Fish calls only at stage 5,
with consent and within the existing cap.

---

## 6. Objections, tradeoffs and open questions

**Sharp objections to my own recommendation:**

- **Moments add a concept.** Users already juggle passage, clip, take and note.
  Mitigation: never say "moment" in the UI. The bar just says *"Maya, Eli ·
  12:04–12:31"*, and the action is **Open**. If testing shows people never open spans
  other than single passages, collapse back to Concept A's passage route. The routes
  are compatible.
- **A bounded Play can surprise people.** "Why did it stop?" Mitigation: the transport
  says "End of moment · Continue ›". Continue plays on and offers "Return to score".
- **The score's scroll memory competes with Follow.** Mitigation: Follow is explicit
  and off by default after any manual Back.
- **Back-swipe vs. timeline drags is real risk on iOS.** Gate N3 must pass before
  Stage 4 ships.
- **Exact feasibility unknowns:**
  - **(a)** A root-level sibling transport that sits *above* the routes' bottom safe
    area during interactive pops. The docs describe the layout, but I did not find a
    note on transitions, so verify it (N2).
  - **(b)** List-beside-detail when the "list" is the custom score `list` with
    `appearance="none"`. The docs show it for plain lists. Verify it, and fall back to
    `responsive-columns` if needed.
  - **(c)** A native bottom `UIToolbar`. I found no Contract word for it, so the
    transport stays an authored strip. Don't hand-build a lookalike UIToolbar.
  - **(d)** Bar minimisation on scroll (`navigationBarMinimization`) is reachable only
    through a route hatch. I don't recommend it: the bar carries location, which must
    stay visible.

**Unresolved product questions (only these need an owner's answer):**

1. Should **Fix and Praise** be allowed on the score (episode scope) at all, or only
   inside a moment once the user has stopped? The score version is faster, but less
   precise.
2. When an **agent proposal** arrives for a moment you are currently inside, should it
   appear in place (a badge on the bar's ⋯ or title) or only in the Outbox? This
   determines whether Outbox needs to be a peer destination, and therefore whether a
   tab bar is ever justified.
3. Is a **cross-show inbox** (all agent activity, all shows) a daily destination, or
   is per-episode Outbox enough? If the former, revisit tabs with a transport
   `bottomAccessory` via hatch.
4. Should **moment links** be shareable outside the device, for example to a co-host on
   another phone, or are they only internal and agent-facing? This decides whether
   they must resolve against the published revision or the local draft.

**References (Apple, primary):**

- Human Interface Guidelines: [Navigation bars](https://developer.apple.com/design/human-interface-guidelines/navigation-bars)
  (title shows the current place, Back goes up the hierarchy)
- Human Interface Guidelines: [Tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars)
  (tab bars are for peer top-level sections, not actions or modes)
- Human Interface Guidelines: [Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars)
- UIKit: [UINavigationItem](https://developer.apple.com/documentation/uikit/uinavigationitem)
  (title, subtitle, title view, bar items)

I cite these as general guidance. I did not fetch them in this review, so the parent
should check any specific claim against the current pages.
