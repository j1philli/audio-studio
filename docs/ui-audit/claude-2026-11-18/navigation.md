# Navigation structure and view transitions — Claude review, 2026-11-18

Scope: route hierarchy, stack behavior, and transitions in the native app (`studio/`). The app was driven on the iPhone 18 Pro simulator (`9B3701AE…`, storage `claude-nav*`) at source `7eb3b32f…`. No source was edited and no provider was called. Mac and wide-window findings are derived from source only; the Mac host belongs to another reviewer.

Evidence lives in `.tools/claude-pass/nav/`. The `rec*.mp4` files are `simctl recordVideo` captures. The `r2-*`, `r3-*` and `r5-*` contact sheets are 16–20 fps frames cut from them, with timestamps burned in.

> **Method note (important for whoever verifies the fixes).** Under the agent's default timing, UIKit transitions do not run. In `rec1.mp4`, every section switch, Back and push produced one or two frames and no motion. The jank shows up only with `--timing platform` plus a real screen recording (`rec2`–`rec5`). This explains why the overhaul's "native Back exercised" evidence did not catch the problems below. `expect state nav…stack.length` tests cannot see animations either. Acceptance for these fixes needs a recorded drive, for example:
> `xcrun simctl io <udid> recordVideo --codec=h264 out.mp4 &` then `tools/native.sh agent ios --sim <udid> --timing platform … "clock +1500 real" …`, then `ffmpeg … tile` around each tap.

---

## 1. Diagnosis: the root problems

1. **Peer sections are modelled as stack entries, and the host animates by route element, not by entry id.** Edit, Produce, Review and Agents are four sibling routes. `chooseEpisodeSection` (`app.contract:2405-2409`) builds `replace(go(back-or-nav, episodeURL), sectionURL)`. Depending on where you start, this either reuses the entry id or pops and pushes a fresh one. Even when the id is reused, Produce is drawn by a different `if` branch (`4043`) from the shared episode column (`3400`). The native host treats a different route element as a new screen and plays a full push. The result is that three of the four section switches slide in from the right like a drill-down, and the segmented control itself slides along with the content.
2. **One `follow()` serves three different jobs.** It handles native Back/`navigate` events (pop), cold deep links and launch restore (build the canonical chain), and in-app forward navigation (should push from the invoker). The rule it uses to choose between them is `navigationDisposition` (`996`), keyed on whether `top(nav)` shares the destination's episode (`2390`). So any in-app move that starts from a non-episode screen (Settings, Voices, Background work, a draft), or that targets a route whose declared parent isn't on the stack (`needsRouteParent`, `995`), is treated like a deep link. The stack gets thrown away and rebuilt. Users experience this as teleports: Back takes them somewhere they never were, and the screen they came from disappears.
3. **Presentation is chosen per route, but some actions change two presentations at once.** For example, `go(back(nav), …)` dismisses a sheet and pushes a screen. UIKit plays these one after the other (sheet down, pause, push), which reads as a nested, double transition.
4. **Launch is a pushed placeholder.** `launch "/"` (`43`) sits in the Library tab stack, so cold start shows `[shows, launch]`: an "Audio Studio / Opening your workspace…" bar with a Back chevron. Restore then pushes into the episode. The first frames are also light-mode, because dark mode is applied after mount (`2382-2383`).
5. **Wide windows run two navigation systems.** There is the native Back stack plus a hand-built "SHOWS" sidebar inside the pushed episode route (`3469-3481`). At ≥1100 pt, an editor view whose inspector changes is pushed as a new route (`performance`), and opening Takes pops it again.

---

## 2. Findings

### P0-1: Section switches push-animate (3 of 4 transitions), so the sections feel like nested screens
- **What the user sees:** Tapping Produce, Review or Agents sometimes swaps in place and sometimes slides a whole new screen in from the right, Back chevron and segmented control included. In the recorded order Edit→Review→Produce→Agents→Edit, only Edit→Review was in place. Starting fresh, Edit→Produce also pushes. Coming back to Edit remounts the score, so scroll and restore run again. It looks like drilling down, but Back goes to the show. The overhaul listed this as "sections replace one another"; that is true of the stack but not of what the user sees.
- **Evidence:** `r2-review.png` (in place), `r2-produce.png`, `r2-agents.png`, `r2-edit.png` and `r5-edit-produce.png` (all push slides). Stack ids from `state nav`:
  ```
  home id3 → review id3 (in place) → agent id4 (push) → home id5 (push)
  home id3 → produce id3 (same id, still pushes: different element)
  ```
- **Root cause:** `app.contract:2405-2409`. `sectionBase = back(nav)` when top is produce/review/agent, then `go(…, episodeURL)` pushes a new home id, then `replace`. Produce is a separate route element (`4043-4104`), while home/review/agent share `3400`. `EpisodeSections` is drawn inside each route's content (`3428-3429`, `4049`), so it travels with the push.
- **Fix:** Draw all four sections in **one** route element (an episode shell), and switch with a `replace` that keeps the id:
  ```contract
  action chooseEpisodeSection(value: string)
    leavePreview()
    let sectionURL = value == "produce" ? path("produce", owner, project.src) : value == "review" ? path("review", owner, project.src) : value == "agents" ? path("agent", owner, project.src) : episodeURL
    let base = ["home","produce","review","agent"].includes(top(nav).name) ? nav : go(nav, episodeURL)
    nav = replace(base, sectionURL)
  ```
  ```contract
  if ["home","produce","review","agent","performance","note","receipt","history","revision","proposal","providerTask"].includes(e.name) and …documentReady
    column navigationKey=`${e.id}` …            // one element for every section
      header …                                    // title + per-section trailing items
      if ["home","produce","review","agent"].includes(e.name) or (wide and e.name == "performance")
        EpisodeSections(…)                        // same place, same element, never slides
      if e.name == "produce"
        ProduceSection(…)                         // body moved from 4043-4104
      …
  ```
  Section content then swaps instantly under a stationary control and bar, which is how a segmented control behaves on iOS. If a cue is wanted, a 150 ms cross-fade of the content only is enough.

### P0-2: In-app forward navigation teleports the back stack
Each case below was confirmed with `state nav` on device.

| From → tap | Resulting stack | Back goes to | Expected |
|---|---|---|---|
| Produce → Generation controls | `[shows, show, home, performance, generation]`; **Produce is gone** | the clip, then Edit | Produce |
| Agents → Agent connections & settings → Storage & offline files | `[shows, show, home(new), storage]`; **Settings and Agents are gone** | Edit | Settings |
| Produce → "Browse this show's scripts & cast" | `[shows, show]`; the episode is **popped** (Back animation from a forward-looking row) | Library | stays forward |
| Produce → Script & cast, when a draft is linked | the `parent` disposition pops to the show, then pushes the draft (source `2398`) | the show | Produce |

- **Evidence:** `30-generation-from-produce.png`, `31-back-from-generation.png`, `33-storage-from-settings.png`, `34-back-from-storage.png`, `41-produce-script-cast.png`, and the `rec4.mp4` overview `rec4-overview.png`.
- **Root cause:** `follow` at `app.contract:2384-2402`. `sameEpisode` compares against `top(nav)` (`2390`), so a Settings or Voices invoker is never "same episode". `needsRouteParent` (`995`) forces `canonical` for `generation` when no clip is on the stack. `openEpisodeScript` (`2960-2965`) routes to the show, which `go` resolves as a pop.
- **Fix:** Separate in-app forward navigation from the `navigate=` handler:
  ```contract
  // in-app forward navigation: return to it if already on the stack, else push from the invoker
  action visit(url: string)
    let destination = top(go(nav, url))
    if stack(nav).filter(entry => entry.url == url).length > 0
      nav = go(nav, url)
    else if destination.params.source == "" or (destination.params.source == project.src and destination.params.show == owner)
      nav = push(nav, url)
    else
      follow(url)            // another document: canonical chain, as for a deep link
  ```
  Then make every in-app `open*`/`menu*`/`edit*`/`choose*` caller use `visit` instead of `follow`, including the draft-open completion around `1067-1076`. Keep `follow` only for `navigate=`, `bootstrap`, `afterRouteOpen` and `afterEpisodeOpen`. Change `openEpisodeScript` so it never targets the show URL. When there is no linked draft, show the copy or draft choice in place, or hide the row. This also fixes the resolution's own rule, "Named tool returns to its invoking screen", which the current code breaks.

### P1-1: Outline pick is two sequential transitions (sheet down, pause, push)
- **What the user sees:** "Find a passage" opens a sheet. Picking a passage slides the sheet down, the editor shows for about 200 ms, and then the clip pushes in (`r3-outline-pick.png`, frames 0.06–0.81 s).
- **Root cause:** `outlinePassage` at `2454-2465`: `nav = go(back(nav), performance)`, a dismissal and a push in one assignment.
- **Fix:** Drop the `outline` route. Put the search in the Edit screen's header (`input type="search"` in the `header`, which becomes the bar's search field) and filter the score in place. A passage row then pushes the clip as usual: one transition, and it uses the same rows. If a sheet must stay, the pick should only select and scroll the score (`selected = id`, `revealRequest += 1`, `nav = back(nav)`) and leave opening the clip to the user.
- Related cases of a sheet dismissal followed by a push: `afterCatalogShowCreated` (`1043-1044`), `afterReviewSent` (`3094-3096`) and `afterReviewResolved` (`3088-3093`). These are acceptable after a confirmed action, but they should land on the result without a second motion. For example, after creating a show, dismiss and let Library highlight the new row, or push the show only from the dismissal's completion.

### P1-2: Cold launch shows a placeholder with a Back button, then pushes. The first frame is light.
- **What the user sees:** A light-grey frame, then a dark "Audio Studio / Opening your workspace…" bar with a **Back chevron**, then a full push animation into the restored episode (`r2-launch.png`). The cold-launch stack is `[shows, launch]` (`state nav`).
- **Root cause:** `routes` line `43` (`launch "/"` joins the Library stack above `shows`). `app.json` has `"start_url": "/"`. `bootstrap` (`1105-1110`) restores through `follow`. `configure` runs `setScheme("dark")` after mount (`2382-2383`).
- **Fix:** Set `"userInterfaceStyle": "dark"` in `app.json` and delete `configure`/`setScheme`. Set `"start_url": "/shows"` and remove the `launch` route and its view (`3255-3275`). Then either (recommended) land on Library, where the first row is already "Continue editing", or restore with a single `nav = open(nav, location)` so there is one push from Library and no placeholder or false Back. If Exact can't apply an initial `open` without animation, record that with `exact.mjs feedback note`.

### P1-3 (wide/Mac, from source): editing a clip pushes a near-identical editor; Takes pops it
- **What the user sees (≥1100 pt: Mac, large iPad landscape):** "Timing" on a passage pushes `performance`, which draws the same score plus inspector (`3400`, `3430`, `3626`). Back returns to an almost identical screen. "Takes" or `comparePassage` does `go(nav, episodeURL)`, a pop animation, just to change the inspector. The inspector changing makes the whole stack bounce.
- **Root cause:** `editPassage` `2555-2568` (`follow(performance)`), `comparePassage` `2569-2581`, `openTakes` `3107-3118`, and `afterSaved` `3197-3198`.
- **Fix:** On wide windows, home and performance share one element. Switch between them with `replace` (in place), never `push`/`go`:
  ```contract
  if wide
    nav = ["home","performance"].includes(top(nav).name) ? replace(nav, path("performance", owner, project.src, id)) : visit(…)
  ```
  For Takes, `replace(nav, path("performance", …))` instead of popping to home. Update `navigation-guards.test.contract:1-44`, whose wide outline trips currently assert a stack length of 4.

### P1-4 (wide/Mac, from source): two navigation systems on one screen
- A pushed episode carries the bar's Back control **and** a hand-built "SHOWS" sidebar (`3469-3481`) with its own `workspace-browse-shows`. Meanwhile the real Library root opts out of the platform split (`navigationSplit="none"`, `3277`).
- **Fix (pick one, together with the macOS reviewer):** (a) keep the push model and remove the in-episode sidebar on wide; or (b) adopt the platform split on the Library root, where rows push beside the list, and delete the hand-built column. Avoid having both. Option (a) is the smaller change and matches iPhone.

### P2-1: the "Library" books button duplicates Back inside the section bar
- `EpisodeSections` (`workflow-ui.contract:20-21`) puts a books icon left of the segments. It pops two levels with an animation that looks the same as Back. On iPhone this is a second escape in the most crowded row (`03-episode.png`). Remove it on compact widths. The Back long-press menu reaches Library, and a wide window has its sidebar or the ⋯ menu.

### P2-2: the Mix tab is a button to another pushed screen
- Clip → Mix shows a "Fades & voice ducking" button that pushes `clipMix` (`3704-3706`, route `4859`): a tab that leads to a push (`21-clip2-mix.png`, `22-clipmix.png`). Render the fade/duck fields inline in the Mix tab, the way Timing renders its fields. Remove `clipMix` from the routes or keep it only for deep links.

### P2-3: dead `actions` route and its residue
- `openEpisodeActions` (`2466-2467`) is never pressed, but the `actions` sheet (`4487-4511`) and `top(nav).name == "actions" ? back(nav) : nav` remain in `browseShows` (`1190`), `repairCurrentAudio` (`1138-1139`), `openSync` (`1581`), `menuHistory` (`2440`), `openOutline` (`2451`) and `openExport` (`2945`). Delete the route and the guards, and use `visit` in those callers.

### P2-4: clip neighbor visits swap without direction
- "Previous clip / Next clip" `replace` in place (`2025-2031`, `r3-next.png`). Stack hygiene is correct. But the title, waveform and text change with no cue, and the buttons sit mid-page between other controls (`20-clip2.png`). Move Previous/Next to the bar as chevron items, the way Mail's message viewer does (the note route already does this at `3415-3422`). A short horizontal content slide in the direction of travel would help.

### P2-5: loading placeholders impersonate a route
- Any entry whose episode isn't loaded renders an "Open episode / Opening the linked episode…" screen with its own header (`3229-3236`). During a cross-episode open, the user sees a push to a generic screen, then an in-place swap to the real one. Use the destination's title from `navigation.items` in the header and a quiet `progress`, so the pushed screen is already the episode.

### P2-6: Settings pushed into an episode's stack
- Agents → "Agent connections & settings" pushes the whole app Settings (`connection`) over the episode (`32-settings-in-episode.png`). Settings is app-level. From inside an episode, present it as a sheet (`navigationPresentation="modal"`) with its pages pushed inside it, if the host supports pushes inside a sheet. Otherwise keep the push but rely on P0-2's `visit` so its rows never reset the stack. Also give Settings → "Storage & offline files" a device-level destination (`/connection/storage`) instead of the episode's `storage` route.

### Checked and fine
- Native Back and edge-swipe pushes and pops for Library ↔ Show ↔ Episode animate normally (`r2-back1.png`, `r2-back2.png`, `r2-show.png`, `r2-episode.png`).
- Sheets for range, import, export, send, approval and new show are correct presentations.
- Pushes from Review and Agents to their details keep their parent.
- Clip neighbor `replace` keeps the stack depth.

---

## 3. Target navigation map

```
Library (root; iPhone large title, search in bottom bar)
├─ New show ............................. sheet (medium/large)
├─ Settings ............................. push from Library; sheet when invoked inside an episode
│   ├─ Providers · Agent connections · Voices · Background work → push (inside Settings)
│   └─ Device storage (/connection/storage, new) → push
└─ Show ................................. push
    ├─ Draft (Script · Cast · Generate) ... push; the tabs inside it swap in place
    └─ Episode shell ...................... push (ONE route element)
        ├─ Edit | Produce | Review | Agents  segmented control in place: replace, same id, no motion
        │   Edit:    search field filters the score (replaces the Outline sheet)
        │            Insert audio → sheet · Precise range → sheet · Export → sheet
        │   Produce: Generation controls → push · Music / Pronunciation / Storage → push
        │            Script & cast → push draft (never pops to the show)
        │   Review:  Note / Receipt / History→Revision / Cloud→Compare / Quality / Transcript → push
        │            Send → sheet; on success, receipt replaces the sheet's parent without a second push
        │   Agents:  Proposal / Task → push · Approval rules → sheet · Settings → sheet
        └─ Clip (iPhone: push; wide: replace in place inside the shell)
            Performance | Timing | Mix  tabs in place (Mix fields inline; no clipMix push)
            Prev/Next ‹ › in the bar: replace in place
            Takes: inline section (wide: inspector, no pop)
```

**iPhone vs Mac/wide.** The iPhone uses pushes for Show, Episode and Clip, and keeps sections and clip tools in place. On a wide window the clip inspector is part of the episode shell, so selecting or editing a clip is `replace`, never push or pop. The window has one navigation system: Back stack or split view, not both. Sheets are platform sheets on both.

**Rule for all code.** In-app forward navigation uses `visit` (push from the invoker, or return to an entry already on the stack). Only `navigate=`, launch restore and cross-document opens use `follow` and canonical chains. Peer views use `replace` inside one route element.

---

## 4. Work packages

Packages are split so they touch disjoint line ranges of `app.contract`. WP1 and WP2 are the P0s and can run in parallel. Because route ids are deterministic in a test launch, record the id once and then assert it does not change.

### WP1: Episode shell (P0-1, P2-1)
- **Files:** `studio/app.contract`
  - `chooseEpisodeSection` `2405-2409`
  - episode column condition and header `3400-3429` (add `produce`; show `EpisodeSections` for the four sections only)
  - move the Produce body from `4043-4104` into the shell (consider a `ProduceSection` component in `studio/workflow-ui.contract` to keep `app.contract` smaller)
  - `episodeSectionFor` `990` (unchanged; verify)
- **Also:** `studio/workflow-ui.contract` `EpisodeSections` `8-38` (drop the books button on compact, or hide it unless wide).
- **Tests:** `experience.test.contract` (`140-200`, `290-340`, and `365-366`, which asserts that `episode-library` is missing). Also the `tap "episode-library"` steps in `app.test.contract` (`82, 254, 285, 304, 332, 680, 755`), `continuity.test.contract` (`44, 86, 97, 131`), `activation-intent.test.contract:14` and `experience.test.contract:72, 97`: replace them with `back` steps or a wide-only check. Add a test that switches through all four sections and asserts `nav.tabs.0 .stack.length == 3` and that `nav.tabs.0 .stack.2 .id` is unchanged after every switch. Confirm motion with a recorded `--timing platform` drive.

### WP2: Stack discipline: `visit` vs `follow` (P0-2, P2-3, P2-6 partial)
- **Files:** `studio/app.contract`
  - `follow` `2384-2402`; `needsRouteParent` / `navigationDisposition` `995-996` (keep these for deep links only)
  - add `action visit` next to `follow`
  - switch the callers: `openNewShow 1035-1037`, draft-open completion `1062-1077`, `browseShow 1156-1158`, `openPassageControls 1197-1198`, `openVoiceWorkshop 1206-1207`, `openProviderSettings/openAgentConnections 1274-1277`, `openApprovalRules 1340-1341`, `openProviderWork 1392-1395`, `openStorage 1447-1450`, `openTranscription 1465-1468`, `openSync 1579-1581`, `openQuality 1642-1644`, `openPronunciations 1697-1699`, `openMusic 1737-1740`, `openClipMix 1806-1810`, `openProduce/menuConnection/openAgent/openProposal/menuHistory/showHistoryRevision 2403-2445`, `showReviewMarker 2588-2599`, `openReview 2600-2604`, `togglePendingPackage 2613-2614`, `toggleRangeEditor 2811-2812`, `chooseRecording 2920-2925`, `openExport 2944-2945`, `openEpisodeScript 2960-2965`
  - delete the `actions` route (`routes:35`, view `4487-4511`, `openEpisodeActions 2466-2467`) and the `"actions" ? back(nav)` guards (`1138-1139`, `1190`)
  - optionally add a `/connection/storage` route plus its view, near `5113-5167`
- **Tests:** `navigation-guards.test.contract` (the whole file covers Back and guards), `reviewflow.test.contract` (stack-length assertions at `22-38`, `63-64`, `97`, `239-244`), `app.test.contract` `385`, `677-760`, `experience.test.contract` `140-200`. Add tests for Produce → Generation controls → `back` with `expect state episodeSection == "produce"`; Agents → Settings → Storage → `back` with `expect state nav.tabs.0 .stack.3 .name == "connection"`; and Produce → Script & cast keeping the episode on the stack.

### WP3: Presentation clean-up (P1-1, P2-2, P2-4)
- **Files:** `studio/app.contract`
  - Outline: `openOutline 2450-2451`, `outlinePassage 2454-2465`, route `routes:34`, view `4207-4224`, toolbar button `3452`. Replace with a header search field on `home` (header block `3402-3407`) and a filter on the score `for` (`3485-3487`).
  - Mix inline: `3704-3706` (replace the button with the fade/duck fields; reuse the `clipMix` resources at `1787-1810`, now keyed on `passageView == "mix"`), route `routes:13`, view `4859-4927`.
  - Neighbor chevrons in the clip header: `3408-3410`, `visitPassage 2025-2031`, remove the inline buttons near `3722-3727`.
  - Sheet-then-push completions: `1043-1044`, `3088-3096`.
- **Tests:** `navigation-guards.test.contract:1-44` and `reviewflow.test.contract:130-180` (outline), `passage.test.contract` and `audition.test.contract` (Mix/Fades, neighbors), `app.test.contract` sections that use `open-clip-mix`/`outline-*` (grep).

### WP4: Launch and wide/Mac model (P1-2, P1-3, P1-4, P2-5)
- **Files:**
  - `studio/app.json` (`start_url`, `userInterfaceStyle`)
  - `studio/app.contract`: routes `43`; `bootstrap 1105-1110`; `restoreListeningPlace 2303-2306`; `configure 2382-2383`; launch view `3255-3275`; placeholder route view `3229-3254`; wide clip navigation `editPassage 2555-2568`, `comparePassage 2569-2581`, `pickLine 2515-2528`, `openTakes 3107-3118`, `afterSaved 3197-3198`; in-episode sidebar `3469-3481`; Library `navigationSplit` `3277` (only if option b is chosen).
- **Tests:** `continuity.test.contract` and `activation-intent.test.contract` (launch and restore), `navigation-guards.test.contract` (wide outline and deletion depth: 4 becomes 3), `app.test.contract` restore cases. Add a cold-launch test asserting `nav.tabs.0 .stack.0 .name == "shows"` and that no `launch` entry exists. Run Mac verification together with the macOS reviewer.

**Order:** WP1 and WP2 first, in parallel; they touch disjoint ranges except the `2403-2409` boundary, where WP1 owns `chooseEpisodeSection` and WP2 owns the lines around it. WP3 after WP2 because it uses `visit`. WP4 is independent.
