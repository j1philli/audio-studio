# Final fresh-eyes review: Audio Studio after the U1–U5 rework (2026-11-19)

I reviewed this read-only from the running app: the iPhone 18 Pro simulator `9B3701AE…` and the Mac host, at 1280×800 and 1440×960. I formed my judgements before reading the U1–U5 records. All evidence is in `.tools/claude-pass/final-review/`: `i*.png` are iPhone, `m*.png` are Mac, and `rec/` holds the transition video `nav.mp4` with its contact sheets `s1…s7`.

The cloud journeys (Send notes, the assistant, and proposals) ran against a local mock service, `final-review/srv/mock.ts` on `127.0.0.1:4318`. It stubs both Fish and the OpenAI transport, so no provider requests were made.

## 1. Verdict

**Better, but not yet polished. It does not meet the "Claude touch" bar.**

The rework fixed the structural problems:
- **Sections switch in place.** Edit, Produce, Review and Agents swap with no push slide (`rec/s2-sections.png`).
- **Pushes are real and consistent.** Library → Show → Episode → Clip are proper pushes with proper pops (`s1`, `s3`, `s5`, `s6`).
- **The iPhone has a sensible editing pattern.** A tap selects a clip and Edit opens it.
- **The Mac has a real toolbar.** It has centred segments and a script | inspector split.
- **Several screens are good.** Review has one filled "Send 1 note". The Draft checklist is good, and proposal A/B is genuinely useful.

A demanding user still hits these within minutes:
1. **The player breaks at accessibility text sizes.** At the largest Dynamic Type the transport draws on top of itself (P0).
2. **Landscape iPhone cannot open the clip editor at all** (P0).
3. **The player changes shape as you move between sibling sections.** It also shows up inside a Settings sheet and in the keyboard bar of an API-key field.
4. **Settings cannot be reached from inside an episode** except through Agents ▸ ⚙ ▸ "Connections".
5. **The separately built screens don't share one look.** Review, Send, Approval and Draft stand on a different ground and use different cards from Edit, Agents and Settings.
6. **Implementation language is still on screen.** Examples: "take 56537a4d · source 0.89–0.89s · listening revision 0", "Timeline moment", "$0.000000", "outside the app's grants (net.fetch)", "Generated through Fish Audio MCP".

None of these is hard to fix. Together they make the app feel assembled rather than designed.

## 2. Remaining issues

### P0

**P0-1. The transport and mini-player collapse at accessibility text sizes.**
- **Screens:** iPhone, every episode screen, plus the Library and Settings mini-player. Screenshots: `i53-ax-edit.png`, `i55-ax-clip.png`, `i56-ax-library.png`, `i57-ax-settings.png`.
- **What's wrong:** At the largest size, "0:05", "-0:16", both ⟲5/⟳5 glyphs, the Play disc, the flag and the label all overlap ("Th.5"). The mini-player shows only "Paused ·" and a Play glyph the size of a thumb. The rest of the app reflows well (the segments collapse to a menu), so this is the most visible failure.
- **Where:** fixed `row height=28` and `row height=44` at `studio/workflow-ui.contract:217` and `:221`. The capsule's `height=56` is at `:180`. Glyph `font-size` scales with no ceiling (`:229-233`).
- **Fix:** When `viewport.accessibilityTextSize` is set, draw the transport as two stacked rows:
  1. The times and the scrubber, with `height` removed.
  2. ⟲5 · Play · ⟳5 · Mark, with icon sizes clamped (`font-size="min(1.5rem, 28px)"` or fixed points) and the label row dropped.
  
  For the capsule, use `min-height=56` with no `height`, and `line-clamp=2` on the title. Drop the time line at accessibility sizes. Add an accessibility-size case to `experience.test.contract` that checks `transport` with `layout`.

**P0-2. Landscape iPhone has no way to open the clip editor.**
- **Screen:** iPhone landscape, Edit. Screenshots: `i50-landscape-edit.png`, `i51-landscape-clip-selected.png`.
- **What's wrong:** Tapping a line selects it, but the selected-clip strip (Play · Takes · Edit) is hidden whenever `viewport.height < 600`. There is no context menu, no double-tap, and no inline Edit. Timing, Mix, Takes and Performance are unreachable until you rotate. "Open this clip" in Produce is the only way in.
- **Where:** the strip's guard `viewport.height >= 600` at `studio/app.contract:4314`. The `Passage` component accepts `edit`, `compare`, `playFrom` and `inline` but never uses them (`studio/app.contract:5830-5860`).
- **Fix:** Keep the strip in short height as a single 44-pt row: drop the second line and keep Play · Edit. Also give `Passage` a `contextmenu` with Play clip / Edit clip / Takes, which helps the Mac too. Add a landscape case (`size 874x402`) that selects `clip-2` and taps `performance-panel`.

### P1

**P1-1. Settings is effectively unreachable from inside an episode, and the one path is mislabelled.**
- **Screens:** Episode, iPhone and Mac. Screenshots: `i35-agent-menu.png`, `i36-settings-sheet.png`.
- **What's wrong:** The ⋯ Episode options menu has no Settings. On the Mac, ⌘, is bound only on Library. The only in-episode path is Agents ▸ sliders ▸ "Connections", which opens the whole Settings sheet rather than Agent connections. The code comment (`app.contract:2552`) promises "Settings is app-level … a sheet over the episode", but nothing exposes it.
- **Where:** the ⌘, binding exists only on the Library button (`studio/app.contract:3455`). The ⋯ menu is at `:3627-3645`. "Connections" → `menuConnection` is at `:4019`.
- **Fix:**
  - Add "Settings…" as the last item of the ⋯ Episode options menu (`press=menuConnection`).
  - Bind ⌘, there or at the root so it works on every route.
  - Make the Agents menu item open Agent connections inside the sheet (`visit(path("settings"…))`, then push `connections`), or rename it "Settings…".

**P1-2. The player changes form between sibling sections and leaks into places it doesn't belong.**
- **Screens:** iPhone and Mac. Screenshots: `i29` (Review: full), `i34` (Produce: capsule), `i32` (Agents: capsule), `m05`/`m06`/`m07`, `i37-providers.png` (capsule inside the Settings sheet), `i39a-key-typed.png` (▶ in the keyboard bar of the API-key field).
- **What's wrong:**
  - Switching Edit → Produce → Review → Agents swaps the bottom chrome full → capsule → full → capsule, so the content height jumps on every segment tap.
  - Inside the modal Settings sheet, the root has no player, but its pushed Providers page shows the episode's mini-player.
  - The keyboard accessory shows Play/Pause on every text field, including Settings' secret key field and Providers' cap field.
  - On the Mac the floating iOS capsule (`m05`, `m14`, `m15`) is not a Mac idiom.
- **Where:** `studio/policy.contract:9`, `:11` and `:15`, and `studio/app.contract:2295` (`keyboardPlaybackAllowed = routeTransport != "none"`).
- **Fix:**
  - Put `produce` and `agent` in `fullTransportRoute` so every section of the episode shell gets the same full transport. Keep the capsule for routes outside the shell.
  - Remove `providers`, `providerWork`, `providerReceipt`, `connections` and `connection` from `browserTransportRoute`. Nothing under Settings plays.
  - Limit `keyboardPlaybackAllowed` to `fullTransportRoute(top(nav).name)`.
  - On the Mac (`wide`), never use the capsule. Use the full bar or none.

**P1-3. The Review, Send, Approval and Draft lists stand on a different ground with different cards.**
- **Screens:** iPhone and Mac. Screenshots: `i22-review.png`, `i29`, `i33` (pure-black ground under a slate header band), `i30-send-sheet.png`, `i47-draft.png`/`i48`/`i49`, `m06`/`m13` (Mac Review in neutral grey #202020 next to the slate Edit and Agents), `m14-draft-1440.png`.
- **What's wrong:** Switching Edit ↔ Review flips the whole background between slate and black. The cards are system grey rather than `ground.card`. This is the cross-package seam described in §3.
- **Where:** `listStyle="inset-grouped"` with no `background-color` at `studio/app.contract:4149` (review), `:4337` (approval), `:4379` (send) and `:4474` (draft). Their `section`s have no `class=GroupedCard` (for example `:4160-4200` and the Draft sections at `:4480-4620`). Produce's sections (`:3966`, `:3998`, `:4010`) also lack `GroupedCard`.
- **Fix:** Add `background-color="ground.page"` to those four lists. Add `class=GroupedCard` to every `section` in review, send, approval, produce and draft, as U5's own handoff (`impl-u5-visual-wide.md:106`) asked.

**P1-4. Send and Sent screens show raw internals.**
- **Screens:** Send sheet and Sent notes. Screenshots: `i30-send-sheet.png`, `i31-sent.png`, `i33-review-after-send.png`.
- **What's wrong:**
  - Text such as "1 note · version 0", "New · Maya · take 56537a4d · source 0.89–0.89s · listening revision 0", "Up to 1,000 changes go at once", "2026-11-19 08:10 UTC" and "Version 0".
  - After Send, the app also pushes a "Sent notes" receipt screen nobody asked for, with the full transport under it.
  - "Don't send yet" duplicates Cancel.
- **Where:** `studio/workspace.ts:8` (the `reference` string) and `studio/app.contract:4385-4400`. The UTC stamp comes from `studio/workspace.ts:51`. The post-send navigation is the `confirmSend` action at `app.contract:3256`.
- **Fix:**
  - Make each note one line, "Fix · Maya · 0:00 — *Welcome back…*", with the comment beneath. Move take, source and revision detail behind a "Details" disclosure, or drop it.
  - Make the header "Send 1 note".
  - Delete "Don't send yet" (Cancel already does this) and the 1,000-changes sentence.
  - After a successful send, dismiss back to Review and show the state in its footer ("Sent just now"). Format the receipt time with the locale's relative date and time.

**P1-5. A mark made on a selected clip while paused is anchored to "Timeline moment".**
- **Screens:** Review rows on iPhone, `i22-review.png` ("Fix / Timeline moment · 0:11" and "… · 0:17"). The Mac gives "Eli · 0:05" for the same action (`m13`).
- **What's wrong:** Tapping a line seeks to the clip's start. Mark then often falls just outside the clip (clip 3 starts at 11.756, clip 4 at 17.666), so the note loses its speaker and line. Users mostly mark while paused on a selected line.
- **Where:** `studio/review.ts:25` returns `'Timeline moment'` when no reference covers `note.at`.
- **Fix:** When marking, if a clip is selected (`focusedClip`) and the playhead is within ±0.05 s of its bounds, anchor to that clip. Never show "Timeline moment". Fall back to "0:11" alone.

**P1-6. The mark confirmation is squeezed into the transport label, truncated and duplicated.**
- **Screens:** `i17-after-mark.png` and `i21`/`i22`/`i29` ("Fix saved at th…" and "Fix saved on t…", which persist into Review), and `m12-mark-1440.png` (the Mac shows the notice twice: in the inspector and in the transport).
- **What's wrong:** It is a status message truncated by `line-clamp=1` in a roughly 100-pt slot, and it outlives the screen it belongs to.
- **Where:** `studio/workflow-ui.contract:223-224`. The inspector copy is the `note-notice` / `noteNotice` path at `app.contract:3686`.
- **Fix:** Show a short "Marked" (or "Fix marked · 0:11") that clears after 2 s or on a section change. Delete the duplicate inspector notice on wide windows.

**P1-7. On the Mac, the mark composer floats across the split.**
- **Screen:** `m12-mark-1440.png`.
- **What's wrong:** The composer is a centred raised card spanning the script/inspector divider, with an iPhone-style Fix/Praise segment. It belongs to neither pane.
- **Where:** `MarkComposer`'s `align-self="center" max-width="40rem"` at `studio/review-ui.contract:72`, called from `app.contract:4307-4309`.
- **Fix:** When `wide`, show the composer as a popover anchored to the transport's Mark button (`popover="auto"`). Alternatively, dock it at the bottom of the score pane, full pane width.

**P1-8. On the Mac, `GroupedCard` draws a band behind the host's own row cards.**
- **Screens:** `m01-library-1280.png` and `m15-settings-1440.png`. Each section is a lighter full-width band with darker inset row cards inside it, two surfaces. Mac Review, which has no `GroupedCard` (`m13`), shows a single card.
- **Where:** `style GroupedCard` (`studio/app.contract:5492`), applied for example at `:3473-3499` and `:5258-5284`.
- **Fix:** Give the section's background only where the host doesn't draw rows (iOS), or set rows to `background-color="transparent"` on macOS. Either way, aim for one surface per group. Check `m01`, `m15` and `i23` side by side.

**P1-9. The connection error is raw and not styled as an error. Settings never says whether you're connected.**
- **Screens:** `i24-settings-connected.png` (first attempt) shows "outside the app's grants (net.fetch)" in grey. After a successful connect, the Settings sheet (`i36`) shows "Connect" again and "Pairing token: Required".
- **Where:** `studio/app.contract:5271-5274`. Both results use `-exact-secondary-label` and `role="status"`.
- **Fix:**
  - Add a "Status: Connected to audio.example · 2 shows" row.
  - Map transport errors to plain sentences ("This address isn't allowed. Use the app's service address.") in `ink.warning` with `role="alert"`.
  - Rename "Connect" to "Reconnect" once connected.
  - Move "Download latest generation" to the Library's refresh, or rename it "Refresh shows".

**P1-10. Agents shows the same proposal twice, in two card styles.**
- **Screens:** `i44-agents-list.png` and `i42`/`i43`.
- **What's wrong:**
  - "Give Eli some headroom" appears once as an outlined Proposal card (Accept · Listen · Decline) and again as an "Assistant · Edit plan · ready" bubble at 92 % width (Open proposal · Details).
  - "1 proposal" sits directly above a "Proposals" heading.
  - The user's own request isn't shown anywhere.
  - The keyboard stays up after sending, covering the result.
- **Where:** `studio/review-ui.contract:107` (panel and outline) vs `:144` (raised, no outline, `max-width="92%"`), and `studio/app.contract:4030` and `:4042`.
- **Fix:**
  - Show one card per proposal, with its origin as a caption ("From the assistant · you asked: 'Give Eli a little more headroom.'").
  - Drop the Assistant task card once its proposal exists.
  - Use one card style (`ground.card`, no outline, full width).
  - Remove the "Proposals" heading when the count row is shown.
  - Blur the composer after a successful ask.

**P1-11. Proposal detail has three Before/After pairs with mixed button styles.**
- **Screen:** `i45-proposal-detail.png`.
- **What's wrong:** "Around the change" and "Whole episode" use grey filled pills. "Changes" uses green plain text Before/After. The Listen group is indented 14 pt more than the rest. Six near-identical buttons ask the user to pick a scope before listening.
- **Where:** the proposal route in `studio/app.contract` (the `proposal-before`, `proposal-whole-*` and `proposal-change-*` ids), `:4090-4125`.
- **Fix:** Use one segmented A/B control (Before | After) plus a scope picker (Around the change | Whole episode). Per-change rows get only a "Play" that auditions that change's A/B. Use `SecondaryAction` for all of them and align the Listen group to the 16-pt margin.

**P1-12. The same destinations have different names on different screens.**
- **Screens:** `i34-produce.png` and `m05` vs `i05`, `i23` and `i26`.
- **What's wrong:**

  | Action | Names it goes by |
  | --- | --- |
  | `openPassageControls` | "Voice settings" (clip) and "Generation controls" (Produce) |
  | `openVoiceWorkshop` | "Voices" (Show, Settings) and "Voice library" (Produce) |
  | `openStorage` | "Storage & offline files" (⋯ menu) and "Offline recordings & takes" (Produce) |
  | History | "Audio history" (⋯ menu) and "History" (Review) |
  | Pronunciation | "Pronunciation" (clip) and "Pronunciation research" (Produce) |

- **Where:** `studio/app.contract:3825` vs `:3977`, `:3995`, `:4004`, `:4015`, and the ⋯ menu at `:3627-3645`.
- **Fix:** Pick one name per destination: "Voice settings", "Voices", "Storage", "History", "Pronunciation". Use it everywhere.

### P2

- **The Mix tab looks empty and broken.** Screenshots: `i09-mix.png`, `m10-mix-1440.png`.
  - Under "Fades & ducking" is an unlabelled 72-pt box: a flat line with a thin amber path, which reads as a rendering bug.
  - The 100 % slider and the 50/75/100 % segment duplicate each other.
  - "Loudest point −2.6 dBFS" is jargon.
  - A "location" glyph sits beside "Hear now" / "Hear changes".
  - Where: `studio/app.contract:3920-3933` and `:5595-5602`.
  - Fix: label the curve ("Level with these fades") or hide it while both fades are 0. Drop the 50/75/100 row. Rename "Loudest point" to "Peak". Put the locate action only in the transport.
- **Timing has a clip overlay that hides the waveform and icon-only toolbars.** Screenshots: `i13-timing-fresh.png`, `m04`, `m08`.
  - A grey 44-pt "move" bar with ↔ covers the lower half of the selected clip's waveform.
  - Clip labels show "Maya · 0:00.000".
  - Two rows of unlabelled glyphs (‹ › zoom− zoom+ ⌖ ➤, plus split/crop glyphs on the Mac). The Mac also shows both the main timeline and an inspector mini-timeline of the same clip.
  - Where: `studio/app.contract:5536-5541` and the toolbar at `:3700-3720`.
  - Fix: make the move handle transparent and show it only on hover or drag (the whole clip body can be the drag target). Show times as "0:00.0". Hide the inspector's mini-timeline when the main view is already the timeline. Add `title` tooltips and menu text for the glyph buttons.
- **The playhead-locate glyph is `symbol:sf/location`, a GPS arrow.** It appears in the transport, Mix and Timing. Where: `studio/workflow-ui.contract:247-248` and `studio/app.contract:3932-3933`. Fix: use `scope` or `text.line.first.and.arrowtriangle.forward`, or make it a ⋯ menu item.
- **The selected-clip strip changes width as Takes appears and disappears.** Screenshots: `i02` (with Takes) and `i04` (without). Where: `if passage.takeAvailable` at `studio/app.contract:4322`. Fix: always show Takes and let the Takes tab carry the empty state.
- **The Edit screen has three Play buttons.** The strip's ▶ (`audition`), the transport's ▶, and Review's empty-state "Play episode". During playback the strip shows ▶ while the transport shows ⏸ (`i03`). Fix: make the strip's button "Play clip" with text, so it reads as scoped, and swap its icon to ⏸ while that clip auditions.
- **Next/previous clip briefly blanks the pane and leaves the playhead behind.** Evidence: `rec/s4-next-clip.png`, where frames 29.17–29.25 are empty and the transport stays at 0:05 while the clip is Maya 0:11. Fix: keep the old pane until the new one is ready (key the content on clip id, not revision), and seek to the new clip's start as tapping a line does.
- **Developer and provider copy is still visible.**
  - "Local system-voice test fixture" (provenance, `i02`, `m03`).
  - "Generated through Fish Audio MCP · episode ready for review" (`studio/episode-project.ts:15`, `i27`).
  - "Retakes are available for generated episode clips and Maya's first local demo clip." (`studio/takes.ts:21`, `i10`).
  - "This show lives in the cloud. To edit its script and cast, open an episode's Background work and copy it." (`app.contract:3542`, `i26`).
  - "Uses your OpenAI limit." (`:4066`).
  - "$0.000000" (`:5401`, `:5404`).
  - "Voice ID — From fish.audio" as a raw text field in Cast (`:5816`, `i48`).
  - Fix: hide provenance unless the user asks. Use "Retakes need a generated episode." Use "Copy this episode's script to edit it." Use "Uses your AI spending limit." Show "$0.00". Replace the Voice ID field with a picker of the show's Voices.
- **The Providers "Limit (US$)" value is left-aligned in a right-aligned list** (`i37`, `i39`). Where: `studio/app.contract:5397-5399`. Fix: `text-align="end"` and a "$" prefix.
- **Mark composer and keyboard both show a "Done".** The composer's green Done and the keyboard bar's Done appear together (`i19`, `i20`). Fix: hide the composer's Done while `keyboardHeight > 0`, or make the bar's Done save the note.
- **Library can show two identical "Signal & Sound" rows with no cloud or local cue** (`i25`). The local sample show and a cloud show can share a name. Where: `studio/library-ui.contract` `catalogSubtitle` (`:21`). Fix: add "· In the cloud" to remote show subtitles.
- **Mac idioms.**
  - Settings is a pushed page in the main window, reached by a gear in the toolbar (`m01`, `m15`). On a Mac, Settings belongs in its own window (⌘,) and the toolbar gear should go.
  - The Server field truncates without an ellipsis ("https://audio.j1phi").
  - On Draft the Script/Cast/Generate segments sit in a band under the toolbar (`m14`), while the episode's segments sit in the toolbar.
  - Fix: open Settings as a separate `navigationPresentation="window"`, or as a sheet in the main window if windows are unavailable. Move Draft's segments into the `header` the way `headerSections` does for the episode.
- **The Draft and the sample episode share a title.** The mini-player says "The first listen" while you edit the draft also called "The first listen" (`i47`). Fix: say "Sample · The first listen" on the mini-player when it isn't the draft being edited.

## 3. Cross-package seams

| Seam | Evidence | Where |
| --- | --- | --- |
| **One ground.** The `app.tamber` header says "every route, sheet and pane stands on `ground.page`". U5 applied that to Library, Show, Settings, Storage, Voices, Providers and Produce. U4's Review, Send, Approval and Draft lists don't set it. U4's record even says Review and Draft "use the grouped (black) ground, as Produce does" (`impl-u4-review-agents-draft.md:163`), but U5 had already moved Produce to `ground.page`. | `i22`, `i29`, `i30`, `i47` (black) vs `i02`, `i32`, `i34` (slate). On the Mac, `m06` (#202020) vs `m03`/`m07` (slate). | `app.contract:4149`, `:4337`, `:4379`, `:4474` |
| **GroupedCard.** Used on about 40 sections in Library, Settings, Storage, Voices and Providers. Used on none in Review, Send, Approval, Produce or Draft (system grey cards). | `i22` vs `i23` card colour | `app.contract:5492`, and the sections listed in P1-3 |
| **PrimaryAction / SecondaryAction.** Defined at `app.contract:5483-5490` but used exactly once each (`empty-new-show` at `:3466` and `receipt-open-episode` at `:5346`). Every focal action is still a raw `buttonStyle`: Review Send (`:4188`, `filled`), Send sheet (`:4377`, `bordered-prominent`), Agents' Accept (`review-ui.contract:124`, `filled`), Draft Generate, Clip "Play clip", transport Play (`workflow-ui.contract:206`, `:230`). `review-ui`, `workflow-ui` and `library-ui` contain zero `class=` button styles. The results disagree: Clip's "Play clip" is green and filled on Performance (`i05`) but grey and bordered on Timing (`i14`). Mix's "Hear now" and Takes' "Use this take" are grey. The Draft "Next"/"Generate" is a header pill. | `i05` vs `i14`; `i16`; `i49` | as listed |
| **Card styles inside Agents.** The Proposal card is `studio.panel` with a `studio.line` outline. The Assistant card is `studio.raised`, has no outline, and is 92 % wide. The mark composer is `studio.raised` with an outline. All three use the legacy `studio.*` aliases that the tamber file says new code shouldn't name. | `i44` | `review-ui.contract:72`, `:107`, `:144` |
| **Produce consistency.** Produce is the odd one out. Its ground is slate, but its sections are not GroupedCard and its rows mix a centred plain "Open this clip" button inside a summary block with icon rows tinted `-exact-label` (green on iOS, grey on Mac). It uses the capsule player while its siblings use the full transport. Its labels differ from where the same actions appear elsewhere (P1-12). | `i34`, `m05` | `app.contract:3964-4016` |
| **Titles and copy.** The heading is the episode title on the four sections but "Sent notes", "Proposal" or "Job details" on pushes. The Settings sheet says "Done" while pushes say ‹. Footers mix one-sentence style (U5) with long explanatory paragraphs (U4's send and agents footers). Users see "Fix"/"Praise" as kinds, but the code and receipts say "keep". | `i30`, `i31`, `i45` | `app.contract:3574`, `:4385-4400` |
| **Transport policy vs U2's own spec.** layout.md §4 asked for one transport "always present in the same place" inside the episode (Edit, Clip, Review, Note, Produce). U2 made Produce and Agents a capsule and added Settings pages to `browserTransportRoute`. That is the P1-2 behaviour. | `rec/s2-sections.png` | `policy.contract:9`, `:11`, `:15` |

## 4. Stale automation

I compared every `tap`, `type` and `expect` target in `tools/*.ts` and `tools/*.test.contract*` with the literal and template test ids in `studio/*.contract` (non-test). The script is `.tools/claude-pass/final-review/stale2.py`. Ids that no longer exist anywhere:

| File:line | Stale id | Note |
| --- | --- | --- |
| `tools/native-music.test.contract:65` | `open-clip-mix` | The Mix tab no longer pushes a screen. `passage-mix` already shows it, so delete the step. |
| `tools/native_generation_fixture.ts:45` | `outline-2` | The outline sheet is gone. Search now lives in the score (`score-query`, then `clip-2`). |
| `tools/native_sync_fixture.ts:15`, `:32` | `outline-2`, `outline-5` | same |
| `tools/native_real_audio_hour.ts:15` | `outline-query`, `outline-200` | Use `type score-query …` then `tap score into <key>` / `clip-200`. |
| `tools/native_stress.ts:32` | `outline-query`, `outline-${…}` | same |
| `tools/native_structural_stress.ts:28` | `outline-query`, `outline-${…}` | same (it still taps `open-outline`, which now only focuses `score-query`) |
| `tools/native_stress.ts:41` | `nudge-later` | The Timing nudge buttons are gone. Use the `+` stepper in the Starts at field. |

These ids are conditional, so they are stale only on iPhone:
- **`refresh-library`** exists only when `viewport.width >= 700` (`app.contract:3457-3458`). `tools/native-review.test.contract.in:17` and `tools/native-uncertain.test.contract.in:19` are `size 402x874`, and `native_generation_fixture.ts:45` runs on `ios`, so all three will fail on iPhone. Use pull-to-refresh or reconnect through Settings, as the mock flow in this review did.
- **`listen-view` and `arrange-view`** exist only in the opposite view mode. Fixtures that tap `listen-view` at launch (`native_stress.ts:32`, `native_structural_stress.ts:24`, `native_real_audio_hour.ts:15`, `native-music.test.contract:98`) fail when the stored view is already the script.

Everything else these fixtures tap still exists, including `praise-marker`, `use-${id}`, `voice-${name}`, `settle-provider-task`, `quieter` and `medium`.
