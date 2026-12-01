# U3 implementation record: clip screen and script interaction

Scope: `layout.md` WP-B (P0-2, P1-1, P1-2, P2-1, P2-4, P2-5, P2-11, and the clip part of P0-4) and `navigation.md` WP3 (P1-1, P2-2, P2-4) plus the wide-clip part of WP4 (P1-3). Builds on U1 (`visit`/`follow`/`replace`, the episode shell) and U2 (header, `RouteFooter`, region map). U1's and U2's invariants are unchanged, and `navigation-model.test.contract` passes as it was. Line numbers refer to the working tree when this record was written (`studio/app.contract` unless named).

## Behaviour now

| | Before (U2 tree) | After |
|---|---|---|
| Tap a script line or its waveform, iPhone | pushes the clip editor | **selects the clip and moves the playhead to its start**. No navigation: the stack stays `[shows, show, home]` |
| Tap a line, wide/Mac | selects only | selects and seeks (the same rule on every width) |
| Selected-clip strip | Timeline view only: a 3-line card | **Script and Timeline**, docked above the transport: `Eli · 0:05.4 – 0:11.3` · ▶ · Takes (clips that have takes) · **Edit**. Timeline adds 2 lines of the clip's text |
| Edit (strip) | — | the only control that pushes the clip screen (one push, `home#2 > performance#3`) |
| Clip header (iPhone) | title `Eli · 0:05`, a `Takes` text button | title **`Eli`**, subtitle **`0:05.4 – 0:11.3`**, trailing **▲ ▼** (previous/next clip, ⌘↑/⌘↓). The identity appears once |
| Previous/Next | text buttons mid-page | the header chevrons. They `replace` in place: the entry id is kept, the bar does not move, and the content enters from the side of the chevron pressed (`clipFromBelow`/`clipFromAbove`, 220 ms; off with Reduce Motion). The chosen tab is kept |
| Clip tools | Performance · Timing · Mix, plus a Takes header button that expanded a panel under Performance | **Performance · Timing · Mix · Takes**, four peer tabs (`ClipTools`; the short-height picker has the same four) |
| Performance tab | identity block, then "This passage · Eli · 0:05.436 – 0:11.256" plus the text again, text buttons | the text, waveform, filled **Play clip**; grouped rows **Voice settings ›** and **Pronunciation ›**; direction chips (bordered, tinted when on, toggle off again) and the direction field. "Original performance", "Available offline", "Current take" and "Compare performance takes" are gone; an adopted take shows "Retake in use" |
| Timing tab | "Seconds · source audio is preserved", 6-decimal raw fields, Earlier/Later 0.25 s text buttons, text buttons for Split/Duplicate/Remove | a grouped card: **Starts at / Trim start / Trim end**, milliseconds (`5.436`), tabular figures, `s` unit, the platform stepper (±0.05 s). A footnote gives the played length. **Apply** (filled) and Revert appear only while a field differs; otherwise the action is **Play clip**. A "Clip" section with bordered **Split · Duplicate · Remove**; Remove is `destructive` (red) and undoable. The local timeline sits above the form and its toolbar is symbols (‹ › zoom − + focus locate) |
| Mix tab | volume, 50/75/100 text buttons, a progress bar plus "-2.6 dBFS", "Fades & voice ducking" pushing `clipMix` | volume with a **50 · 75 · 100 %** segmented control, "Loudest point −2.6 dBFS" on one row, and **Fades & ducking inline** (role Voice/Music/Sound; Fade in/out; Duck under voices with its three fields when Music), the level preview, **Hear now / Hear changes**, and **Apply** (filled) + Revert only while changed. No push |
| Takes tab | "Performances" title, two paragraphs, "0 takes" with Last 3/10/All + Refresh for an empty list | a count row (the 3/10/All filter only beyond 3 takes, a refresh icon), an empty state ("No other takes yet" / "No takes for this clip" with the reason), take cards with Listen / Use this take, one footnote, and "Request a retake" only where a retake is possible. Copy has no "candidate/adoption/cloud publishing" jargon |
| Mute row, "Saved revision N" | at the bottom of the clip inspector | removed (Mute/Solo stay in the Timeline track headers) |
| Find | ⋯ → "Find in script…" opened the **Outline sheet**; a pick dismissed the sheet and then pushed the clip (two motions) | the score's first row is a **search field** ("Search 4 clips"). ⋯ Find in script… / ⌘F shows Edit's Script view, scrolls to the top and focuses it. Typing filters the score in place ("2 of 4 clips"; "No clips mention …"); Escape clears. A tap on a result selects (and dismisses the keyboard). **No sheet** |
| Wide/Mac clip editing | Timing **pushed** `performance` (a near-identical screen); Takes **popped** it | the inspector beside the score changes **in place**. Edit/Timing/Mix/Takes never navigate on a wide `home`; a deep-linked wide `performance` entry is retargeted with `replace`. The stack stays `[shows, show, home]` (length 3) through select → Timing → Mix → Takes → next. Deleting the inspected clip on a wide `performance` entry replaces it with the next clip's entry |
| `/passage/:clip/mix` | the "Fades & ducking" screen | kept only as a link: it lands on the clip's Mix tab (`redirectClipMix`) |

## What changed (file:line)

### Actions and state (`studio/app.contract`)
- `selectScorePassage` (`:2634`): select + seek on every width (a `let` for the next seek/ticket so `leavePreview`'s writes cannot race), `blur()` so a search pick dismisses the keyboard, no navigation. A tap on the clip whose preview is playing only selects. It saves the listening place the way the transport's seek does.
- `pickLine` (`:2614`, the timeline's clip blocks): unchanged except that Takes falls back to Performance on a different clip and `clipStep` resets.
- `editPassage` (`:2684`), `comparePassage` (`:2700`), `openTakes` (`:3241`): iPhone pushes the clip once (or replaces a clip on top). Wide never navigates from `home` and replaces a `performance` entry; Takes sets `passageView = "takes"` (it no longer pops to `home`).
- `afterSaved` (`:3328`): deleting on a wide `performance` entry replaces it with the next clip (`nextId`); the iPhone still pops to the score.
- `passageView` gains `"takes"`; `takesExpanded` is now a derive of it (`:2015`), and every `takesExpanded = …` write is gone. `clipStep` (`:2017`) records the last trip's direction.
- `setPassageView` (`:2060`): leaves a preview when leaving Takes; on Mix it aims the level preview at the playhead if it is inside the clip, else the clip start; on Timing it loads the local window immediately (`resetDetail()`, `:2067`); on Takes it prepares the retake draft and the reveal.
- `stepPassage` (`:2076`): the chevrons' action (previous/next by start time, `replace`, keeps the tab, sets `clipStep`). `visitPassage`/`chooseLocalClip` reset `clipStep`.
- Find: `state scoreQuery`, `derive scoreRowsShown`, `scoreMatches` (`:1934-1936`), `fn clipMatches` (`:1011`); `openOutline` (`:2556`) → `revealScoreSearch` task/action → `focusScoreSearch` (`:2562-2570`); `editScoreQuery`, `scoreQueryKey`. Deleted: `outline` route, its sheet view, `editOutline`, `outlinePassage`, `outlineQuery`.
- Mix: `mixTabOpen`, `mixReadyForClip`, `mixDirty` (`:1809-1811`); `clipMix`/`clipMixPreview`/`loadClipMix` now key on the Mix tab and `focusedClip`, not on a route. `openClipMix` is deleted; `redirectClipMix` (`:1833`) and `revertClipMix` (`:1841`) are new. The `clipMix` route stays in `routes` (a saved place or old link resolves); its view (`:4947`) is a header plus a spinner for the one frame before the redirect.
- `resetSelectedTiming` writes 3 decimals (`:2443-2445`).
- Helpers: `fn tenths`, `fn clipSpan` (`:1012-1013`, "0:05.4 – 0:11.3"), `shape Viewport.prefersReducedMotion` (`:441`), `keyframes clipFromBelow/clipFromAbove` (`:445-448`), `style ClipRow`, `style ClipField` (`:452-469`).

### View
- Shared header, performance branch only (`:3515-3521`, `:3552-3558`): the heading reads the speaker on iPhone and the episode on a wide window; a subtitle `clip-subtitle`; ▲▼ `previous-passage`/`next-passage` replace `header-takes`. The rest of the header (U2's) is untouched.
- Score (`:3613-3624`): the intro row is the search field (`score-query`) with a match count (`score-matches`) or "Not following playback"; the `for` reads `scoreRowsShown`.
- Clip body (`:3755-3960`, the `workspace-detail` column): wide identity row (`clip-identity`, `selected-passage-title`, `selected-passage-span`, chevrons) → `ClipTools` → one scroll whose content is keyed by the clip id (the direction animation) and switches on the tab: Performance (`passage-context`, `detail-play`, the two rows), Timing (`local-arrange`, then `Inspector`), Mix (`Inspector`, then `clip-mix`), Takes (`passage-takes`, `audition-locus`, `TakeWorkbench`). Deleted: the identity block, "This passage…", the Previous/Next text row, the Mute row, the revision line, `open-clip-mix`, `close-takes`.
- Selected-clip strip (`:4261-4279`): above `RouteFooter` on compact `home` in both views.
- Components: `Inspector` (`:5364`; `compareTakes`/`showText` props replaced by `playClip`/`revertTiming`), `TimingEditor` (`:5479`; fields keep the clip's exact value when left as shown, so applying one field never rounds the others), `Passage` (`:5632`; one button per line holding the text and an `aria-hidden` waveform, `aria-pressed` = selected, the focused row tinted in the speaker colour, the take label only for a retake, a waveform glyph instead of amber "Playing"; the wide inline "Play passage · Timing · Takes" row is gone because the inspector beside it has them), `TakeWorkbench` view (`:5696`).
- `studio/workflow-ui.contract:72,82` `ClipTools`: a fourth tab, Takes (`compare-takes`, the testId of the old "Compare performance takes" button), also in the short-height picker. Its iPhone Undo/Redo stay: on the compact clip screen there is no other Undo (the episode header's Undo is drawn only for the four sections).

### Tests (deliberate updates)
- iPhone flows that relied on a line tap pushing now tap the line and then `performance-panel` (the strip's Edit): `app`, `audition`, `passage`, `reviewflow`, `sync`, `experience`. Flows that only needed the default clip while playing (`audition` 1, `continuity` 1) use the strip's Edit directly so the playhead stays parked.
- `close-takes` → `passage-listen`; `compare-takes` after `passage-listen` is just the tab; `open-clip-mix` is gone (the Mix tab shows `mix-envelope`); `nudge-later` → typing `clip-position` and Apply; `source-out == "4.578"`; `"revision"`/`mute-Eli` on the clip screen → `project.revision` and the Timeline's `mute-Eli`; three reload tests now expect the restored episode (a line tap saves the listening place, as a seek does).
- `passage.test.contract`: the first test now asserts tap = select + seek with stack length 3, Edit = length 4, chevrons keep entry id 3 and `clipStep` ±1, header `Eli` / `0:05.4 – 0:11.3`. The wide test asserts the stack stays 3 through Timing, Takes, line taps and ▼. New: "the old clip mix link lands on the clip's Mix tab and fades apply in place" and "timing shows milliseconds and applying one field keeps the others exact".
- `navigation-guards.test.contract`: the outline trips became "wide script search selects in place…" (stack stays 3); the sheet test uses Export; wide deletion expects the `performance` entry retargeted (length 4, clip 3); the narrowing test deep-links a wide clip and checks the iPhone header after `resize`.
- `reviewflow.test.contract`: "script search filters the score in place…" replaces the outline test.
- `tools/native-uncertain.test.contract.in`: the line tap is followed by the strip's Takes.

## Gates

| Gate | Result |
|---|---|
| `contract build app.contract --json` | exit 0; only the 2 baseline `tamber-unreachable` warnings (`.tools/claude-pass/u3/contract-build.json`) |
| `tools/native.sh test macos` (full, under the lock) | **82 passed, 0 failed, 3 skipped** across 12 files; exit 0 (`u3/mac-full-2.log`, final tree; `mac-full-1.log` is the same result one edit earlier). Baseline 80/3; the 2 new tests are `passage`'s |
| `tools/native.sh test ios --sim 9B3701AE…` (navigation-model, passage, audition, navigation-guards, reviewflow, sync, continuity, experience, app) | **77 passed, 0 failed, 3 skipped**: 5 + 12 + 6 + 3 + 6 + 2 + 5 + 13 + 25; exit 0 (`u3/ios-targeted-3.log`). Run 1 (`ios-targeted-1.log`) caught a real bug: Timing opened right after Edit did not load the clip's local window (now loaded in `setPassageView`), plus the Takes reveal and 6-decimal fields. In run 2 a Draft test (U4's screen, untouched) failed once with "middle outside the viewport"; it passed in runs 1 and 3 |
| `bun test service` | 412 pass, 0 fail (`u3/bun-service.log`) |
| `bun x tsc --noEmit` | exit 0 (`u3/tsc.log`) |

## Evidence (`.tools/claude-pass/u3/`)
- `before/` (U2 tree, same drives): `sheet-ios.png` (Edit script; Timeline with a selection; Clip Performance/Timing/Mix; the pushed Fades & ducking; Takes; the Outline sheet), `mac-*.png`/`mac-*-own.png` and `mac-run.log`. The Mac stack went 3 → **4** (Timing pushed) → **3** (Takes popped).
- `after/`: `sheet-ios-1.png` (Edit script; script with clip 2 selected and the playhead at 0:05; Timeline with the strip; Clip Performance; Timing; Timing changed with Apply/Revert and the red Remove; Mix; Mix as Music with Duck), `sheet-ios-3.png` (final Timing fields; Takes empty states), `sheet-ios-2.png` (Takes; ▼ to Maya keeps the tab; Find focused; filtered "2 of 4 clips"), `sheet-mac.png` (1280×800 own drawing: select, Timing, Mix, Takes, ▼, search) and `mac-clip-takes.png` (window with the real toolbar). `mac-run.log`: stack length **3** after every step; `ios-run.log`: 3 after a tap, 4 on the clip through Timing, Mix, Takes and ▼.
- Recorded drive (`rec/rec-clip.mp4`, `rec-clip.log`, `--timing platform`, `simctl recordVideo`; `drive.sh`/`sheet.sh` from U1). `python3 navsum.py rec-clip.log`: `home#2` after both line taps, `home#2 > performance#3` after Edit, still `performance#3` after ▼, ▲, Timing, Mix and Takes, `home#2` after Back, and `home#2` after Find and a search pick. Contact sheets, 20 fps:
  - `rec-tap-select.png`: the highlight, the strip and the playhead change between two frames. The bar and the list do not move.
  - `rec-edit-push.png`: one ~250 ms push (28.50–28.75).
  - `rec-next.png`, `rec-previous.png`: the bar, tabs and transport stay put; the title/subtitle change in place, and the content fades in (one frame) from the pressed side.
  - `rec-others.png`: the Mix tab swaps in place (a ~100 ms "Loading this clip's fades…" line, then the fields; no push); Find closes the ⋯ menu and raises the keyboard on the score's field with no sheet; a search pick dismisses the keyboard and updates the strip.

## Deferred / not done
- **Sheet-then-push completions** at `afterCatalogShowCreated` (Library, U5's region), `afterReviewSent` and `afterReviewResolved` (Review, U4's region) are unchanged. The only one in U3's own region, `outlinePassage`, is gone with the sheet. Making the other three a single motion needs either a host option to swap a modal entry for a pushed one in one transition or a product decision (land on Library/Review and highlight the result instead of pushing). Changing them here would collide with U4/U5's edits to the same actions.
- Remove clip is red and undoable but has no confirmation dialog; Undo (header, ⌘Z) is the recovery, as Mail's Delete is.
- The Mix tab shows "Loading this clip's fades…" for about 100 ms on first entry while `clipMix` loads. Prefetching it with the clip would remove the flash.
- The `generation` route's title is still "Performance controls" while the clip row reads "Voice settings" (P2-10's term). Produce's row still reads "Generation controls" (U4). One term should win across the three.
- `policy.contract` and `service/ui-policy.test.ts` (U2's) still name `clipMix` and `outline`; they are harmless strings now (`clipMix` still has a full transport for its one redirect frame).
- Repo-root fixtures that are not gates still drive the Outline sheet or `nudge-later`: `tools/native_stress.ts`, `native_structural_stress.ts`, `native_sync_fixture.ts`, `native_generation_fixture.ts`, `native_real_audio_hour.ts`. Replace `tap open-outline`/`type outline-query`/`tap outline-N` with `type score-query …` + `tap clip-N`, and `nudge-later` with `type clip-position` + `tap apply-timing`.
- The timeline view sometimes reopens scrolled a few points into its toolbar (seen in `after/ios-edit-timeline-selected.png`); this is the existing `arrangeScroll` restore, not changed here.

## Files changed
- `studio/app.contract`
- `studio/workflow-ui.contract`
- `studio/app.test.contract`, `studio/audition.test.contract`, `studio/continuity.test.contract`, `studio/experience.test.contract`, `studio/navigation-guards.test.contract`, `studio/passage.test.contract`, `studio/reviewflow.test.contract`, `studio/sync.test.contract`
- `tools/native-uncertain.test.contract.in`
- `docs/ui-audit/claude-2026-11-18/impl-u3-clip.md` (this record)
- Evidence and scripts under `.tools/claude-pass/u3/` (not source)
