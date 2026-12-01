# Layout, hierarchy and placement review: Audio Studio

Reviewed 2026-11-18 on source `7eb3b32f…` (the overhaul freeze). I drove the iPhone 17 Pro simulator (`2EBD2DEE…`, storage `claude-ui`) and a separate macOS instance (storage `claude-ui-mac`, 1280×800, with and without `--chrome platform`). No provider requests were made and no source was edited. Screenshots are in `.tools/claude-pass/ui/`. Below, `ios-NN` means `.tools/claude-pass/ui/ios-NN-*.png` and `mac-NN` means the Mac capture with that number.

Capture caveats, so these are not mistaken for bugs:
- Without `--chrome platform`, the Mac agent paints the authored header, so the title and toolbar buttons appear stacked in the top-left corner (`mac-02`, `mac-03`, `mac-05`, `mac-07`, `mac-08`). With platform chrome they become a proper window toolbar (`mac-10`, `mac-11`).
- The iOS ⋯ menu looks like loose blue text in the app's own drawing (`ios-04`). On the display it is a correct UIMenu (`ios-30`).
- Some pushed iOS captures lose the status-bar clock. This happens only in the app's own drawing.

---

## 1. Design critique

The overhaul fixed the structure: there are real routes, native Back, grouped lists on Library, Show and Settings, and the 44-pt targets are measured. What still makes the app feel unpolished is the surface. Every screen asks the person to read before they can act, and the app looks like several different apps.

1. **No button hierarchy.** Only two buttons in 6,100 lines have `buttonStyle="filled"`: Generate (`app.contract:4322`) and Save export (`:4542`). Every other action is the platform default, which on iPhone is bare tinted text. So "Play this passage", "Previous clip", "Whisper", "Remove clip", "Apply timing & trim", "Share state & check proposals" and "Connect Fish" all look like loose sentences floating in the layout (`ios-09`, `ios-11`, `ios-16`, `ios-21`, `ios-24`). On the Mac the same buttons become uniform grey push buttons, so the hierarchy is flat there too (`mac-10`, `mac-08`). Nothing says "this is the next step".
2. **Too much chrome on top of the episode.** On the iPhone, the Edit screen stacks four bands: the nav bar, a library button plus the Edit/Produce/Review/Agents segments, the Script/Timeline segments plus four icons, and a "4 clips · Follow playback · locate" row. A 134-pt transport sits at the bottom. Content gets about 52% of the 874-pt screen (`ios-03`). The two segmented controls stacked one above the other are the "nested" feeling the owner described: two levels of tabs, then a push to a third level (the clip) that has its own third segmented control (`ios-09`).
3. **Every tap is a push.** On iPhone, tapping a script line or its waveform pushes the clip editor (`selectScorePassage`, `app.contract:2529-2533`). You cannot select a line, play from a line, or just read; every touch navigates. On the Mac the same tap only selects (`wide`). Together with section switches that replace the route and change the nav title ("The first listen" → "Produce" → "Review outbox" → "Agent workspace", `ios-03`, `ios-14`, `ios-15`, `ios-16`), this produces the jumpy, nested-transition feel.
4. **Each screen uses a different visual language.** Library, Show, Produce and Settings are black, inset-grouped iOS lists (`ios-01`, `ios-02`, `ios-14`, `ios-22`). Edit, Clip, Review, Agents, Draft, Providers, Voices, Background work and Storage use the custom `studio.canvas` (#14191b) with free-form columns of centered text buttons (`ios-15`, `ios-16`, `ios-19`, `ios-23`, `ios-24`). Every push between the two grounds flashes and changes the type rhythm.
5. **Copy shows the implementation.** Examples: "Review outbox", "Agent workspace", "Saved revision 0", "Original performance" on every clip, "immutable cloud draft", "Adoption preserves position and gain, and resets trim…", "Retakes are available for generated episode clips and Maya's first local demo clip", "Verified isolated level reductions can be accepted while paused here", "Separate connections. Clear limits.", "Reserve up to 174 credits · 0 remaining in the trial", "1 unsent changes". The words are accurate, but they read like system logs rather than an editor.
6. **The player is in the wrong place at the wrong time.** The full transport, which includes Fix and Praise, appears only on Edit and Clip. Review's empty state says "Use Fix or Praise while listening", but Review never shows Fix or Praise. It shows no player at all when paused, and only a minimal Pause bar when playing (`ios-15`, `ios-32`). On the Clip screen, the transport says "Playing · Maya" above Eli's clip (`ios-09`), so it is unclear what is playing.

### Direction: "the Claude touch"

- **One focal action per screen, filled.** Edit: Play. Clip: Play clip (or "Apply" while values are dirty). Draft: Generate. Review: Send notes. Agents: Ask. Settings: Connect. Everything else is secondary (`bordered`/`gray`) or a row in a grouped list. Destructive actions are red.
- **One episode chrome.** The episode keeps one stable header: its title, a primary action, and a ⋯ menu with the same contents in every section. Sections move into the header as a centered segmented control: the window toolbar's centered segments on the Mac, and on iPhone a compact segmented control in the header or a bottom bar. Script/Timeline becomes a header-trailing toggle, so the editing toolbar disappears.
- **Tap selects, a disclosure opens.** On iPhone, a tap selects the line and moves the playhead, as in Descript or Ferrite. The selected clip shows a compact action strip (Play · Edit · Takes) docked above the transport. The current `ios-07` timeline footer already does this. Only "Edit" pushes.
- **Progressive disclosure.** Explanations become section footers, one sentence each, shown only when relevant. Provider and billing detail moves behind an "About credits" disclosure. Empty states have a symbol, one line and one button.
- **One ground.** Pick one surface system and use it on every route: either the grouped system background, or `studio.canvas` for everything with `studio.panel` cards. Forms (Draft, Cast, Settings, Providers, MCP, Storage, Timing) become `grouped-form` lists.
- **The episode transport belongs to the episode, not the route.** Inside an episode (Edit, Clip, Review, Note, Produce), one transport is always present in the same place with Play, scrubber and Mark. Outside an episode, a mini-player appears only while audio continues. Full rules are in section 4.

---

## 2. Findings

### P0: structural; fix these first

**P0-1. Stacked double segmented controls and four chrome bands on the episode** (Edit, iPhone and Mac)
`ios-03`, `ios-06`, `mac-10`
- Problem: Sections (`workflow-ui.contract:17-39`) and the Script/Timeline radio group plus Insert, Find, Undo and Redo (`app.contract:3430-3457`) are two full-width bars under the nav bar. On Mac they stretch into two enormous 1,250-pt segmented strips instead of using the toolbar. The books button (`workflow-ui.contract:18-19`, "Open library") duplicates Back and the Mac back/forward buttons, and its icon reads as "library of books".
- Fix:
  - Move the section tablist into the route `header`. On the Mac, a header tablist of text tabs is projected as the toolbar's centered segments (contract-for-agents "On the Mac a route's header…").
  - Delete the books button. Back already returns to the show, and Library is two levels up.
  - On iPhone, put Script|Timeline as a single trailing header toggle (`symbol:sf/text.alignleft` ⇄ `symbol:sf/waveform`). Move Find into the ⋯ menu, Insert into Produce, and Undo/Redo into the Edit sub-toolbar only when `canUndo or canRedo`, or into the ⋯ menu with ⌘Z on the Mac.
  - Fold the "4 clips · Follow playback · locate" row (`:3487-3494`) into the transport. Locate becomes the transport's "jump to playhead" action, and Follow becomes a toggle in the ⋯ menu.
  - Target: content starts at about y=170 instead of y=285 on iPhone.
  ```contract
  header
    text project.episode role="heading" aria-level=2
    row role="tablist" aria-label="Episode workspace"   // Mac: centred toolbar segments
      button role="tab" aria-selected=(episodeSection=="edit") press=chooseEpisodeSection("edit") testId="section-edit"
        text "Edit"
      …
    button press=toggleView aria-label=(viewMode=="listen" ? "Show timeline" : "Show script") testId="view-toggle"
      image (viewMode=="listen" ? "symbol:sf/waveform" : "symbol:sf/text.alignleft")
    button popovertarget="episode-menu" aria-label="Episode options" testId="workspace-menu"
      image "symbol:more"
  ```
  If the iPhone header cannot hold four segments next to the title at 402 pt, keep the sections as one compact bar, but only one bar. Drop the Script/Timeline row in either case.

**P0-2. A script tap always pushes the clip editor on iPhone** (Edit → Clip)
`ios-03` → `ios-09`
- Problem: `selectScorePassage` (`app.contract:2529-2533`) calls `editPassage` when the window is not wide. Both the text button and the waveform button of `Passage` (`app.contract:5661-5665`) navigate, so you cannot select or play from a line. This is the main source of "nested janky transitions".
- Fix: on iPhone, a tap selects the clip, seeks to `clip.start`, and shows the selected-clip strip above the transport. That strip already exists for Timeline at `app.contract:4021-4035` ("Play clip · Edit clip · Takes", `ios-07`). Use it in Script view as well. Only "Edit clip" pushes. Add a trailing `symbol:forward-chevron` "Edit" affordance on the focused row so the push is discoverable.

**P0-3. Review promises Fix/Praise but has no transport** (Review, Note, both platforms)
`ios-15`, `ios-32`, `mac-07`
- Problem: Review's empty state is "Use Fix or Praise while listening" (`app.contract:3890-3891`). However, `transportPresentation` (`app.contract:993`) gives Review "browser" mode only while playing, and that mode is only an "open episode" bar with Pause (`workflow-ui.contract:106-112`). When paused there is no player. Review is the section where marking matters most, and it is the one without the marking controls.
- Fix: treat every route under an episode as an episode route for the transport. Review, Note and Produce get the full transport, without the 5-second skips on a compact iPhone if space is tight. Change the empty state to "Play the episode and tap Mark when something needs a fix". See section 4.

**P0-4. No primary-action styling anywhere** (all screens)
`ios-09`, `ios-11`, `ios-16`, `ios-21`, `ios-24`, `ios-26`
- Problem: Two `filled` buttons app-wide. Destructive "Remove clip" (`app.contract:5471-5472`) has no `destructive=true`. "Delete note" does.
- Fix (an audit pass across the app):
  - `filled`: Play this passage (`:3696`), Apply timing & trim (`:5544`), Request an edit plan (`:3768`), Send… (`:3413`), Connect service (`:5125`), Create agent credential, Request retake (`:5839`), Prepare reference upload (`:5061`).
  - `bordered` or `gray`, in a row: secondary pairs such as Whisper/Excited/Laughing (make these a `role="group"` of toggle chips with `aria-pressed`), 50/75/100%, and Earlier/Later 0.25s.
  - `destructive=true`: Remove clip.
  - Navigation actions such as Generation controls, Pronunciation, Fades & ducking, Audio checks, Transcript, History, Cloud versions, Background work and Agent connections become grouped-list rows with chevrons, not centered text buttons.

**P0-5. Two visual systems with a background flash on push** (Library/Show/Produce/Settings vs everything else)
`ios-02` → `ios-03`; `ios-22` → `ios-23`
- Problem: Library, Show, Produce and Settings use `-exact-background` with inset-grouped lists (`app.contract:3277`, `:3325`, `:4044` list, `:5118`). Episode, Draft, Settings subpages and Storage use `studio.canvas` with free-form columns (`:3400`, `:4226`, `:4547`, `:5021`, `:5114`, `:5169`, `:5233`, `:5281`). Settings (black) pushes Providers (teal-grey), and Show (black) pushes Episode (teal-grey).
- Fix: choose one. For a dark pro editor, I recommend keeping `color-scheme="dark"` and setting every route's ground to `studio.canvas`, with grouped lists using `studio.panel` as the cell background (a tamber token, `-exact-secondary-grouped-background` mapped). Convert Draft, Cast, Generate, Providers, Voices, MCP, Background work, Storage and Timing to `list listStyle="inset-grouped"` with `section`/`header`/`footer` (`grouped-form` recipe). The Produce screen is the model to copy (`ios-14`).

### P1: noticeably unpolished

**P1-1. The Clip screen repeats identity three times and scatters its controls** (Clip / Performance)
`ios-09`, `ios-10`, `mac-10`
- Problem:
  - The same identity appears three times: nav title "Eli · 0:05", the identity header "Eli · 0:05.436 – 0:11.256" with the text (`app.contract:3629-3632`), and "This passage · Eli · 0:05.436 – 0:11.256" with the text again (`:3690-3697`). On Mix, the text appears a fourth time (`:3638-3640`).
  - Previous/Next clip are plain text buttons in the body (`:3721-3727`). Note detail already puts previous/next as header chevrons (`:3415-3422`).
  - Track-level "Mute Maya / Mute Eli" sits at the bottom of a clip inspector (`:3729-3732`).
  - "Saved revision 0" is flush against the left edge with no padding (`:3735`).
  - Undo/Redo is duplicated inside ClipTools (`workflow-ui.contract:71-75`).
- Fix:
  - The nav title is the speaker. The subtitle (first text after the heading) is the time range.
  - Remove the identity block and keep a single passage card with waveform and a filled Play button.
  - Put ▲/▼ previous/next in the header with `aria-keyshortcuts` ⌘↑/⌘↓, and move Takes into the ⋯ menu or a section.
  - Move Mute/Solo to the timeline track headers only, where it already exists (`:3564-3572`).
  - Drop the revision line, or show "Saved" in the header status only while saving.
  - Make the three tools Performance · Timing · Mix · Takes. Takes becomes a peer tab instead of a header button that expands an inline "Close take comparison" panel while the Performance tab still looks selected (`ios-13`, `:3709-3720`).

**P1-2. Timing is a raw numeric form** (Clip / Timing)
`ios-11`
- Problem: "Source in / out" are two unlabeled fields showing 6-decimal values ("5.436208", "11.256042"). The nudge buttons are text. Split, Duplicate and Remove sit below the form as text (`TimingEditor` `app.contract:5530-5546`, `Inspector` `:5466-5472`).
- Fix: use a grouped form with labeled rows (Start, In, Out) showing values to 3 decimals with `font-variant-numeric="tabular-nums"`, and a `stepper` step 0.05 instead of the Earlier/Later text buttons. Apply becomes the filled button pinned under the form. Split / Duplicate / Remove go into a "Clip" section; Remove is red and asks for confirmation. Show the local mini-timeline (`:3641-3690`) above the form. In this capture it was not mounted on first visit, so Timing showed only numbers.

**P1-3. Agents is a wall of centered text with the assistant buried at the bottom** (Agents)
`ios-16`, `mac-08`
- Problem: Two navigation buttons come first, followed by a marketing title ("An extra pair of ears"), then explanation paragraphs, two disabled actions, the proposals list, and finally the assistant composer below the fold (`app.contract:3741-3788`). For a local episode, everything except the composer is disabled with an explanatory footnote.
- Fix: structure it like Messages or ChatGPT.
  1. Proposals list at the top, with `EmptyState` "No proposals yet" when empty.
  2. Assistant task history.
  3. A composer docked at the bottom above the transport, using `chat-thread` and a bottom `row role="toolbar"`, with a filled Send button.
  4. "Check for proposals" becomes the header trailing button (`symbol:refresh`).
  5. Background work, Approval rules and Connections go in the header ⋯ menu.
  6. Hide disabled cloud-only actions on local episodes and replace them with one line of footer: "Agents work on cloud episodes. Open one from its show."

**P1-4. Review is a row of text buttons and a status paragraph** (Review)
`ios-15`, `ios-32`, `mac-07`
- Problem: "Audio checks · Transcript · History · Cloud versions" wrap onto two lines as text (`app.contract:3862-3871`). Under them are a headline repeating the episode title, a disclaimer, a green "1 unsent changes · 0 deliveries" (a plural bug at `:3877`), a second disclaimer, then three empty `text` status nodes that take up space (`:3880-3882`). The nav title is "Review outbox".
- Fix:
  - Title "Review".
  - First section "Notes" lists notes as rows (Fix/Praise symbol, quote, time), with the note editor as the row's detail. Its footer reads "2 notes to send".
  - The header trailing filled "Send" shows a count badge.
  - The tools become a second grouped section ("Checks & history": Audio checks, Transcript, History, Cloud versions rows with chevrons) or ⋯ menu items.
  - Wrap the status texts in `if … != ""`.
  - Fix the plural: `${n} unsent ${n == 1 ? "change" : "changes"}`.

**P1-5. Marking Fix gives no place to type the note** (Edit → Mark)
`ios-31`
- Problem: Fix saves silently. The only feedback is a green caption under the transport ("Fix saved on the audio heard"). To comment, you switch to Review and find the card (`ios-32`).
- Fix: Mark opens a medium-detent sheet ("What should change?", with a text field and Fix/Praise segmented) while audio pauses or keeps playing, as in Frame.io or Ferrite markers. Rename the two transport buttons into one `Mark` button with a long-press menu (Fix / Praise), using a symbol (`symbol:sf/flag`) rather than two bare text words (`workflow-ui.contract:136-140`).

**P1-6. Draft (Script/Cast/Generate) has duplicated labels, competing CTAs and a stuck loading line** (Draft)
`ios-19`, `ios-20`, `ios-21`
- Problems:
  - The show name appears twice: grey at `app.contract:4244`, then green in the DraftEditor.
  - "Show name" appears twice on Cast (`:4282` and `ShowNameEditor` `:5592`).
  - The header "Generate" button duplicates the Generate tab (`:4231-4234`).
  - "Add script speakers to cast" floats above the form (`:4253-4254`).
  - Generate shows four peer actions: Set up providers, Prepare this generation, Generate (disabled), Connect Fish (`:4316-4337`).
  - The voice-ID warnings are passive text, not links.
  - **Bug:** "Opening this draft…" is always rendered at the bottom of a loaded draft. The `else if draftError == ""` at `:4353-4354` belongs to `if viewport.keyboardHeight > 0` (`:4351`), not to `if draftReady` (`:4241`). It appears in every draft tree.
- Fixes:
  - Remove the grey show-name line.
  - Header trailing button: Generate becomes the filled primary only on the Generate tab. On the other tabs show "Next" (Script→Cast→Generate), or nothing.
  - On Generate, show a checklist (Script ✓, Voices 0/2 → row links to Cast, Fish connected ✗ → "Connect Fish" row) and then one filled "Generate · up to 508 credits". "Prepare" becomes automatic, or a secondary row in ⋯.
  - Cast: replace the raw "Fish voice ID" text field with a voice picker row that pushes the Voice library in pick mode.
  - Move "Service address & pairing" (`:4349-4350`) out of the draft; it belongs in Settings.
  - Re-indent the loading text under `if not draftReady`.

**P1-7. The Mac wide layout puts a sidebar inside the episode only** (Mac)
`mac-11` vs `mac-10`
- Problem: The Mac Library is a 700-pt centered column in an empty 1,280-pt window (`mac-11`). The episode then grows its own 13.5-rem "SHOWS" sidebar (`app.contract:3468-3482`), where the rows wrap to 4 lines ("The first / listen / Sample episode · / 0:22 · Current") and an extra sidebar-toggle button sits next to "SHOWS". The sidebar also persists across Review and Agents, where it is irrelevant.
- Fix: make Library → Show → Episode a Mac three-column split (sidebar = shows, list = episodes and drafts, detail = episode), or at minimum show the sidebar on Library and Show as well and drop it from the episode. Widen the sidebar to 16–18 rem. Give episode rows in the sidebar a one-line subtitle (duration only). Use the system sidebar toggle instead of the `sf/sidebar.left` button.

**P1-8. Settings form fields are separate label rows, and actions look like rows** (Settings)
`ios-22`
- Problem: "Service address" and "Pairing token" are text rows above their inputs (`app.contract:5120-5123`), and the token placeholder repeats the label. "Connect service" looks identical to the label rows. The nav rows have no chevrons. "Download latest Fish take" (`:5152-5153`) is an episode action placed under "This device".
- Fix: use labeled fields (`LabeledContent` style: `label` + `input` in one row), "Connect" as a tinted button row (or the header trailing "Connect"), and chevrons on push rows (reuse `WorkflowLink` from `library-ui.contract:58-71`). Move "Download latest Fish take" to the episode ⋯ menu ("Check for new takes").

**P1-9. Provider, Voice, MCP and Background work pages lead with slogans and passive errors** (Settings subpages)
`ios-23`, `ios-24`, `ios-25`, `ios-26`
- Problem: Title2 slogans come first ("Separate connections. Clear limits." `:5240`; "A voice for your show" `:5028`; "An address for any MCP agent"; "Across your shows"). "Background work & billing receipts" is a centered text button. "Enter the pairing token from your generation service." is a yellow dead end with no action. Voice workshop is three centered text buttons.
- Fix: the error becomes an inline banner with a "Open Settings" button (or render the pairing fields inline). Remove the slogans and turn their content into section footers. Voices becomes a list of voices with `+` in the header (import or design) and an `EmptyState` ("No voices yet · Import a recording").

**P1-10. Show screen: duplicate titles and inconsistent rows** (Show)
`ios-02`
- Problem: The same title, "The first listen", appears under Episodes and under Drafts. That is correct in the data, but to a person it looks like a duplicate. "Show resources" rows (`app.contract:3345-3353`) have accent-coloured icons and no chevrons, while the episode rows above have grey icons and chevrons. "Current" in the subtitle is jargon.
- Fix: label the draft row by its state ("Script · edited 2 h ago" / "Ready to generate"), or merge a draft with its generated episode into one row whose subtitle says "Audio + draft". Use `WorkflowLink` for resources so the icon colour and chevrons match. Replace "Current" with a small "Now playing" waveform glyph only while playing. Keep "Continue editing" for the last-opened episode.

**P1-11. Section switches change the header shape and the menu availability**
`ios-03`, `ios-14`, `ios-15`, `ios-16`
- Problem: Edit has Export and ⋯. Produce has Export only (`:4047-4048`). Review has Send… only for cloud episodes (`:3411-3414`). Agents has nothing. The ⋯ menu column is still rendered on Review and Agents (`:3423-3427` sits outside the `if e.name == "home"`), but it has no trigger. Produce is a separate route with its own copy of `EpisodeSections` (`:4049`), so its header rebuilds on every switch.
- Fix: one header for all four sections: title = episode, a trailing section-specific primary (Edit: Export; Produce: Generate/Insert; Review: Send; Agents: Check proposals), and the same ⋯ menu everywhere (see section 3).

**P1-12. The transport row is crowded and its labels are inconsistent** (all editor routes)
`ios-03`, `mac-10`
- Problem: The row has −5, Play (filled), Stop, +5, then bare-text "Fix" and "Praise" (`workflow-ui.contract:127-140`). The time labels are caption-sized and muted at the scrubber ends. "Playing · Maya" appears above it as a separate line that makes the bar grow by about 18 pt when playback starts (`:120-121`), so the content jumps.
- Fix: remove Stop (Pause plus a seek to 0 covers it, and Logic and Ferrite rely on a return-to-start key), or move it to a long press. Use one Mark button with a symbol. Put the current speaker and time in a fixed-height line that is always present, so the bar does not jump. Make the elapsed time `-exact-subheadline` tabular in `studio.ink`.

### P2: polish

- **P2-1** "Original performance" on every score row (`Passage` `app.contract:5656`). Show the take label only when it is not the original. "Playing" in amber (`:5657-5658`) competes with warnings; use the accent colour or a small animated waveform glyph.
- **P2-2** The timeline footer duplicates "Import audio · Export" (`:3611-3616`, also in the score’s last row at `:3499-3504`) and repeats "Live mix · 44.1 kHz stereo / provenance / Saved revision" developer metadata (`:3617-3625`). Remove these from the editor and move the metadata to an "Episode info" sheet in ⋯.
- **P2-3** Storage (`ios-05`, `app.contract:4546-4638`) shows five paragraphs before the first control and mixes "MB" with "MiB". Use a grouped form: a usage summary row, a "Keep downloaded takes" picker (Last 3 / Last 10 / All), and a "Free 0 MB" destructive row. Explanations go in footers. Use one unit throughout (MB).
- **P2-4** Takes workbench copy (`ios-13`, `app.contract:5750-5842`): "0 takes" with a Last 3/10/All filter and Refresh is shown for an empty list. Show `EmptyState` "No other takes yet · Request a retake" instead. Collapse "Adoption…", "Cloud publishing…" and "Use supported Fish audio tags…" into one footer, and put "Request retake" in its own section with a filled button.
- **P2-5** Mix (`ios-12`): the "Fades & voice ducking" centered text button (`:3705-3706`) becomes a chevron row. The 50/75/100% buttons become slider tick marks or a segmented control. "Source peak" bar plus "-2.6 dBFS" becomes one row ("Peak −2.6 dBFS").
- **P2-6** Mini-player (`ios-27`, `ios-28`; `workflow-ui.contract:106-112`): a flat edge-to-edge rectangle with "Now playing · Return to episode" and no progress. Use an iOS 26 floating capsule (`buttonStyle="glass"`-style container, 12-pt inset, rounded 22) with the title, a thin progress line, and Play/Pause. The tap target is the whole capsule, with no "Return to episode" caption.
- **P2-7** Library header (`ios-01`): Refresh, Settings and + share one glass group. Refresh belongs to pull-to-refresh on iPhone and to ⌘R/View menu on the Mac. Leading: Settings (gear). Trailing: + (New show).
- **P2-8** The New show sheet works well. Keep it as the model for Draft's "New episode" (currently a push that creates a draft immediately, `:3330`).
- **P2-9** The `Episode actions` sheet (`app.contract:4487-4511`) is unreachable: `openEpisodeActions` (`:2466`) is never invoked. Delete it, along with the `top(nav).name == "actions"` back-unwinding in `:1190`, `:1581`, `:2440`, `:2451`, `:2945`, once the ⋯ menu covers its items.
- **P2-10** Copy pass. Proposed replacements:

  | Current | Proposed |
  |---|---|
  | Review outbox | Review |
  | Agent workspace | Agents |
  | Audition range / End audition | Play selection / Stop preview |
  | Hear captured mix | Play what I heard |
  | Inspect receipt & result | Details |
  | Provider receipt | Job details |
  | Prepare this generation | Save for generation |
  | immutable cloud draft | saved copy |
  | Precise range | Select by time |
  | Performance controls | Voice settings |
  | Generation controls | Voice settings |
  | Original performance | (omit) |
  | Saved revision N | (omit; History shows revisions) |
  | Spoken score (a11y) | Script |
  | 1 unsent changes | 1 note to send |

  "Canonical" and "receipt" should not appear in visible copy.
- **P2-11** Accessibility: `Passage` exposes two buttons per row with the same action (`app.contract:5661-5665`). Merge them into one element with the waveform `aria-hidden`. The "◆" glyph for markers (`:3601`) should be `symbol:sf/diamond.fill`, as in the detail timeline (`:3686`).

---

## 3. Placement table (overflow and buried actions)

### Current overflow menus

| Action | Today | Should live |
|---|---|---|
| Repair downloaded audio | Episode ⋯ (`:3424`), Edit only | ⋯ in every section, under a "Troubleshoot" group. Surface it automatically as an inline banner with "Repair" when `mediaError`/`transportError` is set (the transport error already offers it at `workflow-ui.contract:145-147`) |
| Storage & offline files | Episode ⋯ (`:3426`); also Produce (`:4093`) and Settings (`:5149`) | Settings › This device only. In the episode ⋯ it becomes "Remove downloads for this episode…" if needed. Drop it from Produce |
| Earlier window / Later window / Focus selected clip / Locate playback | Timeline "more" (`:3537-3549`), short heights only | Two-finger pan and pinch on the timeline, plus Focus/Locate as transport actions (Locate = playhead button on the transport). Keep the menu only for keyboard and VoiceOver |
| Shows & episodes, Service connection | Orphaned Episode actions sheet (`:4495-4499`) | Delete. Back and Settings cover both |
| Cloud & offline edits, Audio history | Orphaned sheet (`:4501-4504`); also Review tool buttons | Review › "Checks & history" section rows, plus episode ⋯ "History" (⌘Y on the Mac) |
| Episode outline | Orphaned sheet (`:4505`); also the Edit toolbar magnifier (`:3452`) | ⋯ "Find in script…" with ⌘F; header search field on the Mac |
| Export mix… | Orphaned sheet (`:4509`); header Export; score-footer Export; timeline-footer Export; Produce Export | Header trailing "Export" on Edit only (Mac toolbar item, ⌘E), plus ⋯ "Export…" everywhere. Remove both footer copies |

### Buried inline actions that should move

| Action | Today | Should live |
|---|---|---|
| Takes | Clip header text button that expands an inline panel (`:3409`) | Fourth clip tool tab "Takes", with a count badge |
| Previous / Next clip | Body text buttons (`:3721-3727`) | Clip header ▲▼ (as Note already does), ⌘↑/⌘↓ |
| Mute / Solo speaker | Clip inspector footer (`:3729-3732`) | Timeline track headers only (exist at `:3564-3572`); in Script view, a long-press menu on the speaker name |
| Generation controls, Pronunciation | Clip body text buttons (`:3698-3703`); Produce rows | Clip › Performance as grouped rows "Voice settings ›", "Pronunciation ›" |
| Fades & voice ducking | Mix centered button (`:3705`) | Mix grouped row "Fades & ducking ›" |
| Ask the assistant | Bottom of Agents scroll (`:3766-3770`) | Docked composer at the bottom of Agents |
| Background work & receipts | Agents top (`:3742`), Settings, Providers | Settings › Providers & agents only, plus Agents ⋯ |
| Agent connections & settings | Agents top (`:3744`) | Agents ⋯ "Connections…" |
| Automatic approval rules | Agents body (`:3753`) | Agents ⋯ "Approval rules…" |
| Download latest Fish take | Settings › This device (`:5152`) | Episode ⋯ "Check for new takes" |
| Service address & pairing | Bottom of Draft (`:4349`) | Settings only. Draft shows a "Connect" banner when not paired |
| Add script speakers to cast | Floating above the Script form (`:4253`) | Automatic on leaving Script, or a Cast-tab banner "2 speakers aren't in the cast · Add" |
| Refresh shared cast / Refresh / Refresh takes / Refresh available controls | Scattered text buttons and header "Refresh" on six routes | Pull-to-refresh on iPhone and ⌘R on the Mac; header Refresh only where there is no list |
| Insert audio (+) | Edit toolbar icon, score footer, timeline footer, Produce | Produce › Recordings (row), plus timeline long-press "Insert audio here" |

### Recommended episode ⋯ menu (identical in all four sections)

Find in script… · History · Cloud versions · Episode info (format, provenance, revision) · Check for new takes · —— · Repair downloaded audio · Remove downloads… (destructive)

---

## 4. Player visibility and placement spec

Principles:
- One transport per episode, owned by the episode rather than the route.
- It sits above the bottom safe area and above any bottom toolbar or composer, as Apple Music and Podcasts place the mini-player above the tab or search bar.
- It never overlaps the keyboard. While the keyboard is up, the keyboard accessory carries Done plus a compact Play/Pause, matching the existing `KeyboardDone` props (`paused`, `toggle`) that it currently ignores (`app.contract:5692-5707`).
- Its height is fixed: no row appears or disappears on play or pause.

| Context | iPhone (compact) | Mac / wide |
|---|---|---|
| Library, Show, Settings and subpages, Draft, New show | **Mini-player** only while episode audio is playing *or paused mid-episode* (position > 0 and the episode is still loaded). Floating capsule above the search bar or bottom safe area: title, thin progress line, Play/Pause. Tap opens the episode at the playhead. Hidden when nothing has been played. | **Mini transport** in the window's bottom bar, same rule (title, progress, Play/Pause), or as an NSToolbar item group. Hidden when idle. |
| Episode › Edit (Script or Timeline) | **Full transport** docked at the bottom: elapsed / scrubber / remaining (tabular, subheadline), −5 · Play · +5 · Mark (long press: Fix/Praise) · Locate. Selected-clip strip (Play clip · Edit · Takes) sits directly above it when a clip is selected. Fixed height. | Same full transport in a bottom bar spanning score and inspector, with time readout at the left in large tabular digits as in Logic/Hindenburg, and Space, ⌘⇧F, ⌘⇧P shortcuts. |
| Episode › Clip (Performance / Timing / Mix / Takes) | Full transport, label "Episode · 0:05". The clip's own Play is the filled button inside the clip card. While a clip or take preview plays, the transport switches to **preview mode**: the label "Previewing Eli · take 2" plus "Stop preview" replaces Mark. Same height. | Inspector-hosted; same bar as Edit. Preview mode tints the bar's label with the accent colour. |
| Episode › Review, Note | **Full transport** (currently missing). Mark is the primary control. Note detail adds "Play what I heard" inside the content, which switches the bar into preview mode. | Same. |
| Episode › Produce | Full transport, collapsed to the mini capsule. Produce is a launcher and needs no scrubber; tapping the capsule expands to the full bar. | Full bottom bar (space allows). |
| Episode › Agents | Mini capsule above the docked composer. Proposal compare is preview mode. | Full bottom bar; the composer sits above it. |
| History / Revision / Sync compare (A/B) | Preview mode with explicit A/B segmented control in content; transport shows "Comparing · B · After" and "Stop preview". | Same. |
| Any sheet (New show, Mark note, Export, Approval) | No transport inside the sheet. The underlying route's transport stays under the sheet (medium detent) or hidden (large). | Sheet over window; bottom bar remains visible below. |
| Keyboard up (any route) | Transport hidden; keyboard accessory: Play/Pause · flexible space · Done. | n/a (no software keyboard). |
| Landscape iPhone / height < 600 | Single-row transport (already `shortPlayer`): time · scrubber · Play · Mark. Selected-clip strip collapses into the ⋯ of the transport. | n/a |

Placement rules:
- Bottom inset = safe area + 8 pt.
- Mini capsule: 56 pt high, 12 pt side insets, 8 pt above the search bar.
- Full transport: one 44-pt control row plus one 28-pt scrubber row (about 96 pt total, down from 134).
- Content scroll insets include the transport height, so the last row is never hidden.

---

## 5. Implementation work packages

The packages are split by file region so they can land in parallel. Line numbers refer to source `7eb3b32f…`.

### WP-A: episode shell and transport (P0-1, P0-3, P1-5, P1-11, P1-12, P2-6, section 4)
- `studio/workflow-ui.contract` (all): rebuild `EpisodeSections` without the library button (`:9-39`); rebuild `ScreenPlayer` (`:77-150`) with modes `mini`, `full` and `preview`, fixed height, a single Mark button with a menu, and no Stop; drop `ClipTools` Undo/Redo (`:71-75`).
- `studio/app.contract:990-993` (`editorTransportRoute`, `auditionTransportRoute`, `browserTransportRoute`, `transportPresentation`): implement the section 4 table. Review, Note, Produce and Agents become episode routes.
- `studio/app.contract:3399-3457` (episode header, ⋯ menu, section bar, editor toolbar), `:3483-3494` (score intro row), `:4021-4035` (selected-clip strip; extend to Script view), `:4043-4050` (Produce header and duplicate `EpisodeSections`), `:5692-5707` (`KeyboardDone` with Play/Pause).
- New Mark sheet route (`mark` under `home`), written beside the existing `newShow` sheet pattern (`:3379-3398`).
- Delete the unreachable `actions` route (`:4487-4511`, `:2466-2467`, and the `top(nav).name == "actions"` arms at `:1138`, `:1190`, `:1581`, `:2440`, `:2451`, `:2945`).
- Likely affected tests:
  - `experience.test.contract` (`section-*`, `episode-section-picker`, `listen-view`, `mini-open`, `mini-pause`, `add-marker`)
  - `app.test.contract` (`workspace-menu`, `header-export`, `episode-library`, `add-marker`, `praise-marker`)
  - `continuity.test.contract` (`episode-library`, `mini-open`, `praise-marker`, `header-export`)
  - `actions.test.contract` (`workspace-menu`, `open-storage`, `praise-marker`)
  - `reviewflow.test.contract` (`add-marker`, `praise-marker`)
  - `activation-intent.test.contract` and `navigation-guards.test.contract` (`episode-library`, `add-marker`)
  - `audition.test.contract` (`praise-marker`, `header-export`)
- Keep testIds where the control survives (for example, `add-marker` becomes the Mark button and `praise-marker` a menu row) to limit churn.

### WP-B: clip screen and script interaction (P0-2, P1-1, P1-2, P2-1, P2-4, P2-5, P2-11, part of P0-4)
- `studio/app.contract:2529-2533` (`selectScorePassage`: select and seek on compact).
- `:3627-3737` (clip identity, ClipTools placement, passage card, Generation/Pronunciation rows, takes panel, previous/next to header, mute row removal, revision line).
- `:3401-3410` (header subtitle and ▲▼). Coordinate with WP-A: WP-B owns only the `e.name == "performance"` branch of the header.
- Components: `Inspector` `:5387-5478`, `TimingEditor` `:5505-5548`, `Passage` `:5638-5675`, `TakeWorkbench` `:5708-5842`, `AuditionStrip` untouched.
- Likely affected tests:
  - `passage.test.contract` (`previous-passage`, `next-passage`, `performance-panel`, `close-takes`, `open-generation-controls`, `line-*`)
  - `audition.test.contract` (`close-takes`)
  - `app.test.contract` (`remove-clip`, `detail-play`, `close-takes`, `mute-*`)
  - `navigation-guards.test.contract` (`line-*`, `remove-clip`, `performance-panel`)
  - `quality.test.contract` (`performance-panel`)
  - `experience.test.contract` (`line-*`; the tap-now-selects behaviour changes these flows: tap `line-2`, then `performance-panel`)
  - `continuity.test.contract` (`mute-*`)

### WP-C: Review, Agents and Draft content (P1-3, P1-4, P1-6, P2-10 copy in these routes, part of P0-4)
- `studio/app.contract:3738-3857` (Agents, Proposal, ProviderTask content: chat layout, docked composer, header ⋯ for connections, approval and background work).
- `:3860-3918` (Review notes list and checks section, plural fix, empty status nodes).
- `:3919-4020` (Note, Receipt, History, Revision copy and button roles).
- `:4105-4224` (Approval, Send, Range, Import, Outline sheets: copy and buttonStyle only).
- `:4225-4362` (Draft: the header primary, the stuck "Opening this draft…", duplicated show name, the Generate checklist, removing "Service address & pairing").
- `DraftEditor` `:5549-5578`, `ShowNameEditor` `:5579-5594`, `CastEditor` `:5595-5637`.
- Likely affected tests:
  - `reviewflow.test.contract`
  - `app.test.contract` (`ask-assistant`, `detect-speakers`, `history-panel`)
  - `experience.test.contract` (`sync-agent`, `open-quality`, `open-sync`, `history-panel`)
  - `sync.test.contract` (`open-quality`, `open-sync`)
  - `quality.test.contract` (`open-quality`)
  - `actions.test.contract` (`history-panel`, `open-quality`)
  - native fixtures in `tools/native-review.test.contract.in` and `tools/native_generation_fixture.ts`, `tools/native_agent_fixture.ts`, `tools/native_approval_fixture.ts` if they address Draft, Agents or Review ids

### WP-D: library, show, settings and global surface (P0-5, P1-7, P1-8, P1-9, P1-10, P2-2, P2-3, P2-7)
- `studio/app.tamber`: add a grouped-cell token, and decide the single ground (`studio.canvas`) for every route.
- `studio/library-ui.contract` (all): row subtitles, the draft/episode merge, `WorkflowLink` for resources.
- `studio/app.contract:3276-3378` (Library, Show), `:3468-3482` (in-episode sidebar: remove, or widen and move it to Library/Show on Mac), `:3495-3510` and `:3611-3625` (the footer Import/Export and metadata, which only WP-D removes), `:4546-4638` (Storage), `:4639-4988` (Transcription, Pronunciation, Music, Clip Mix and Quality grounds and forms; style only), `:5020-5331` (Voices, Settings, Background work, Providers, MCP).
- Route `background-color` attributes on all route columns (`:3230`, `:3256`, `:3400`, `:4044`, `:4226`, `:4364`, `:4547`, …). WP-D changes only the attribute value on these lines; WP-A and WP-B do not touch them.
- Likely affected tests:
  - `app.test.contract` (`download`, `import-recording`, Settings ids)
  - `experience.test.contract` (`export-mix`, `import-recording`, Library and Show flows)
  - `continuity.test.contract` (`import-recording`)
  - `reviewflow.test.contract` (`import-recording`)
  - `activation-intent.test.contract`
  - Mac checks in `tools/native.sh` workflows that open the in-episode `workspace-browse-shows`/`workspace-prepare` (the sidebar)

### Order and overlap
- WP-A first, because it defines the header and transport the other packages fit into.
- WP-B and WP-C can then run in parallel. WP-D can run in parallel with all of them, because it touches only grounds, list routes and Settings.
- Shared seams:
  - The episode `header` block `:3401-3422`: WP-A owns it, and WP-B adds only the `performance` branch.
  - The footer metadata block: WP-D owns it.
- Verify each package with `tools/native.sh agent ios --touch platform …` captures of the screens listed in section 2, plus `agent macos --chrome platform` at 1280×800, rather than relying on tree assertions alone.
