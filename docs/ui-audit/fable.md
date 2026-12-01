# Fable 5.1 — full UI audit

Independent read-only report. No app edits or paid provider calls.

## Parent evidence corrections and decisions

- Empty numeric timing fields in the first Mac captures were a frozen-clock artifact. Final captures advance the 1 ms initializer and show correct values; exclude this as a current UI bug.
- Take ordering is newest-first in service/takes.ts. The real issue is pinning an older current reference when Last 3 is shown.
- Landscape-only Arrange and gesture-only core actions were not accepted; full portrait capability and visible controls remain requirements.

## Reviewer report (verbatim)

Evidence gathered: the full contract and data modules, both docs, 13 iPhone simulator captures, and the six Mac captures the root saved under docs/ui-audit/evidence. Here is the audit.

## Findings

Status key: **Observed** means seen in a screenshot or stated by the running contract text. **Inferred** means derived from source without a runtime check.

**What works and should be kept**
- Honest state language. The demo is labeled as system voices, not Fish, on every surface that could mislead (`studio/app.contract:785`, mac-takes.png). Credits are quoted before spending (`:844`, `:868`). Observed.
- Clean separation of local choice vs cloud choice vs timeline edits (`:787`, `:831`, `:832`). The data model backs it: adoption is a history commit (`studio/app.ts:121`), publishing is guarded by cloud revision (`studio/app.ts:133`). Observed in code.
- Branching history with stable clip identities (`studio/model.ts:33-45`). Restore never destroys a branch. Observed in code.
- Explicit send of notes with the timeline snapshot (`studio/app.ts:217`). Nothing goes to an agent by accident. Observed.
- Solo warning on export (`:953`, mac-export.png) and clip warning (`:764`). Observed.
- Touch targets at 44 pt throughout, accessible labels on clips and ticks (`:687`, `:999`). Observed.

**Primary audio loop: listen, mark, fix**
1. Mute, solo, and gain all pause playback and trigger a full mix re-render (`:364`, `:370`, `:373`, README "Edits pause playback while the updated mix renders"). You cannot A/B a speaker while listening. This is the single biggest workflow break. Observed in code and README.
2. The gain slider sends a save on every input event (`:1053` to `:363` to `studio/app.ts:241`). Each event is a history commit labeled "Change clip volume" (`studio/model.ts:63`), so a slider drag likely produces many history entries and many renders. Inferred; depends on how Exact coalesces input.
3. The whole mix renders to disk before play is enabled (`:234`, `:770`). VALIDATION reports a 60-minute render at about eight seconds on this Mac, with no iPhone figure. At episode scale every edit costs that pause. Observed figure, inferred phone impact.
4. On iPhone, writing a note scrolls the timeline off screen (ios-t2 capture: the clip and header overlap at the top while the note editor sits below). You lose the playhead while describing the moment. Observed.
5. "Audition selection" is the only way to loop a region, and it is one-shot: playback stops at range end (`:334`) with no loop and no pre-roll. Observed in code.

**Selection vs playhead vs range**
- Three concepts share one accent color and one 2 px line. The playhead (`:702`) and the range borders (`:701`) are the same color and weight. In mac-notes.png the selection edge at 0:04 is indistinguishable from a playhead. Observed.
- Picking a script line sets the range to the clip (`:350-357`). Pressing play clears `reviewRange` but leaves the range visible (`:317-321` vs `:704`). After play then pause, "+ Note" silently makes a point note at the playhead (`:406-407`) while the bar still reads "0:00 – 0:04". Inferred from code.
- `pickBin` and `choosingEnd` (`:340-349`) are never referenced in the view. Dead code from the earlier bin-tap model. Observed.
- Split uses the playhead (`:428`) but the inspector gives no hint where the playhead is relative to the selected clip, and the error for a bad split lands in the page footer (`:761`), far from the button on iPhone. Inferred.

**Terminology**
- Same thing, five names: "passages" (`:628`), "clips" (`:1049`), "lines" (`:882`), "turns" (`:868`), and "lanes"/"tracks"/"speakers" (`:1048`, `:620`). Observed.
- "Keep take" (`:710`) saves a praise marker. "Performance takes" (`:780`) are generation candidates. Same word, two systems. Observed.
- "Waveform" mode (`:646`, `:679-699`) is not a waveform of the mix. It draws every clip on one lane labeled "Master", so overlaps pile up. Observed in code.
- "Download latest Fish take" on the connection screen (`:985`) is the milestone-one flow still exposed alongside the episode flow. Two paths to audio with different vocabulary. Observed.
- Direction lives in two places that do not meet. The inspector draft (`:1066-1075`) saves to `review.directions`; opening takes resets `retakeDirection` to empty (`:539`) and "Use saved delivery tags" copies only bracketed tags (`studio/takes.ts:39`). Freeform direction the listener wrote never reaches the retake unless retyped. Inferred from code.

**Hierarchy and density**
- iPhone home spends roughly the top half on four stacked chrome bands before the ruler appears (ios-402x874-dark.png: title, episode plus mode toggle, Select plus zoom, action row). About one and a third lanes are visible. Observed.
- "Select" with a cursor glyph (`:648-649`) is a tool label with no other tools. Vestigial. Observed on both platforms.
- Mac inspector at rest shows empty timing fields and a yellow validation warning (mac-home.png, mac-notes.png, mac-history.png). The `syncTiming` task (`:299-304`) fires after a delay keyed on identity; the captures show it had not populated. Either timing or a real bug. Observed in three captures, cause inferred.
- Sidebar "Offline ready" is a static string (`:636`), not a state. Observed.
- The takes screen and production screen open with taglines ("Listen. Compare. Choose.", "From script to first listen", "Generate in the cloud. Edit anywhere." at `:783`, `:854`, `:978`). Working screens read like landing pages. Observed.

**States, errors, offline, conflicts**
- No connectivity indicator anywhere. Offline is discovered by a failed request whose text appears in a footer or status line (`:761-766`, `:929-939`). Observed in code.
- Error and success share styling in places: `exportResult` (`:964`) and `takeResult` (`:847`) render errors uncolored. Observed in code.
- Cloud cast conflict is handled by creating a local copy with a sentence of explanation (`:903`, `studio/production.ts:59`). There is no side-by-side of what differs. Observed, and README acknowledges "a full visual merge interface remains future work".
- Publish conflict surfaces as service error text (`studio/app.ts:132-135`). No view of what the other device chose. Inferred.
- Progress for agent-started generation requires manual "Refresh cloud library" (`:506`, `:910`). Nothing on the home screen reflects remote work. Observed.
- "Refresh takes" is shown for the demo where it is a no-op that still reports "Take list refreshed." (`:796`, `:552`, `studio/app.ts:90`). Observed on ios-t12.

**Agent trust**
- The listener cannot see what the agent did with sent notes. "Marked for agent review" (`:285`) is the end of the trail. No activity feed of agent actions, no "new candidate arrived" badge on a turn. `takePanel` loads only for the selected clip (`:230`), so new takes on other lines are invisible. Observed in code.
- Clip labels say "Original" or "Take" (`:1002`) and nothing about pending or newer candidates. Observed.
- History shows local edits only (`:734-736`). Agent adoptions or retakes arriving from the cloud are not in the time machine. Inferred.

**Desktop and mobile parity**
- Mac has no keyboard model beyond Space on a focused timeline (`:400-404`). No arrow nudge, no I/O for range, no Cmd-Z wired in the contract, no J/K/L. Observed in code.
- Clips are not draggable and have no trim handles on either platform. Timing is typed in seconds to six decimals (`:1125-1133`). Observed.
- Zoom is two buttons, 1x to 4x (`:379`), no pinch, no wheel, no fit-to-selection. Observed.
- Mac window default is 1440 by 960 (`studio/app.json`), and `wide` requires 1100 (`:288`). A narrower Mac window silently switches to the phone layout. Inferred.

**Accessibility**
- Range selection is pointer-only (`:685`). VoiceOver users can pick a clip or a tick but cannot set an arbitrary range. Observed in code.
- Mode buttons use `role="radio"` inside a radiogroup (`:642-646`), good. Tabs have `role="tab"` but no tabpanel relationship (`:711-720`). Observed.
- `accessibilityTextSize` only widens the threshold for the clip label (`:1001`). VALIDATION reports no overflow at largest size; no large-text screenshot exists in the verify directory to confirm. Reported, not observed.
- Two speaker tints only, alternating (`studio/workspace.ts:7`). Any cast larger than two repeats colors. Observed in code.

**Scaling to 60 minutes and large casts**
- Timeline width at 1x is viewport minus chrome (`:290`), so an hour always fits in about 740 px on the default Mac window, and 4x gives under one pixel per second. A five-second line is a 44 px minimum-width block (`:999`) that overlaps its neighbors. The layout cannot represent an episode. Inferred from formulas, not yet observed with a long session.
- One lane per speaker at 124 or 176 px (`:289`). Eight speakers on iPhone is roughly 1400 px of lanes under 440 px of chrome. Inferred.
- Each clip's waveform path includes every peak in its range (`studio/workspace.ts:10-13`). The fixture has 446 peaks for 22 seconds, so a one-hour import would carry tens of thousands of path commands in one SVG. Inferred.
- The script editor is one textarea (`:1165`) and the preview repeats every line beneath it (`:880-883`). A 300-turn script becomes two unstructured scrolls with no per-turn status. Observed structure.
- Opening a prior session is three levels deep: Show & script, Episodes tab, scroll to "On this device" (`:923-927`). Observed.

## Redesign direction: the performed script

The product's atomic unit is a spoken turn, not a region of tape. A podcast of 300 turns scales like a document, vertically, searchably, with a reading cursor. The multitrack view is right for overlap and manual repair, wrong as the home. I recommend one workspace with two faces of the same data.

**Screen composition, Mac**
- Left, a narrow cast column. Each speaker gets a distinct hue from a six-step perceptual ramp plus an initial glyph, with mute and solo as toggles that act live on the running mix. Tap a speaker to filter the script to their turns.
- Center, the Script, a vertical list of turns. Each row has speaker, the text, and beneath it a time-proportional envelope strip of that turn's audio. The strip is the clip: drag its edges to trim, drag the body to shift, pinch or wheel to zoom the strip. A thin "breath" gap row between turns shows the pause and is editable by dragging.
- A reading cursor moves through the row proportionally to time (be honest in the UI that it is proportional, not word-aligned, until alignment exists). The playhead is a warm vertical hairline. Range is a translucent brush on the strip in a second hue. Selected turn is a row focus ring. Three distinct visual languages for three concepts.
- Right, a Performance rail that belongs to the selected turn, not a global inspector: direction chips and freeform direction, the takes stack, gain, and the trim numbers as secondary disclosure. The same direction field feeds both the saved draft and the retake request.
- Top, a compact conductor ribbon: the whole episode as a one-line envelope with speaker hues, markers as ticks, and a viewport window you can drag. This replaces the timeline as navigation. Clicking opens Arrange mode.
- Bottom, a persistent transport with position, a loop toggle for the current range, and a Listening mode switch.

**Arrange mode** is the current multitrack, reworked: lanes are collapsible, clips have handles, zoom anchors on the playhead, and a fit-to-selection command exists. It is where overlaps, imports, and splits happen. "Waveform" mode goes away.

**Takes as a contact sheet.** Under a selected turn, the last three takes stack as strips of equal width, each with its envelope and duration delta. Hold one to hear it in place at the turn's position in the mix, release to return. Current and cloud-chosen are marked with two separate small badges that can both apply. "Show all" expands. Request-a-take sits at the bottom of the same stack.

**Notes as margin annotations.** A note or a praise mark is a colored marginal flag on the turn with its range brushed on the strip. The editor opens inline under the row, so the strip and playhead stay visible. Unsent notes are hollow, sent notes are filled, and a turn with agent activity gets a small return-arrow flag.

**The tape, a time machine.** A right-edge vertical tape of revision ticks, including agent events and cloud adoptions, scrubbable with preview. Branches draw as side ticks. Selecting a tick shows a plain diff: which turns changed, what changed.

**Listening mode.** Hands-free review on both platforms: large play state, tap anywhere to drop a flag at the playhead, swipe to classify as fix or keep, write words later. The whole point of a 60-minute episode is that you listen first and type second.

**iPhone.** Same document. Cast column becomes a horizontal chip row that can collapse. The Performance rail is a bottom sheet that rises from the selected turn. Swipe a turn left for note, right for keep, long-press for takes. The conductor ribbon stays under the title. Arrange mode is a full-screen landscape view with the same handles.

**Visual and editorial identity.** Keep the dark listening room and the mint accent, but make speech the material: envelope fills rather than peak sticks so pauses read as shapes; tabular numerals for all time; a humanist text face for script lines at reading size; speaker hues used for text names and strips only. Replace taglines with craft labels: "Takes for Maya, line 12", "Send 4 notes". Status language stays in the honest register you already use.

**First session.** A new user sees a script with audio under it and a play button. The first pause they drag, the first swipe that drops a note, and the first held take teach the three verbs. Nothing requires typing seconds.

## Roadmap, tradeoffs, open questions

Priority order, each with an acceptance check that can be run in the contract tests or by hand.

1. **Live monitoring.** Mute, solo, and gain apply during playback without a render pause. Check: toggle solo while playing and position keeps advancing. Note this likely means a native gain graph rather than a rendered file.
2. **Coalesced gain commits.** One history entry per slider gesture. Check: drag the slider once and History shows one new entry.
3. **Distinct playhead, range, selection.** Separate hues and weights, range cleared or shown as stale when it stops governing "+ Note". Check: play, pause, add note, and the note's range equals what the bar displayed.
4. **Direction unification.** One direction per turn that the retake request prefills. Check: type freeform direction in the rail, open takes, the request field contains it.
5. **Script view with strips and handles** on Mac and iPhone, Arrange mode kept. Check: trim a turn by dragging without opening a numeric field, and the model's source in/out update.
6. **Episode-scale layout.** Fit, zoom to selection, collapsed lanes, strip-level peak decimation. Check: a 60-minute fixture with 8 speakers opens, scrolls, and selects a five-second turn in under a few taps.
7. **Agent activity and badges.** Per-turn candidate badge, activity entries in the tape, home-screen generation progress. Check: an MCP retake on an unselected line shows a badge without opening takes.
8. **Connectivity and conflict surfaces.** A real online state, queued-send indicator, and a two-column conflict view for cast and take choice. Check: publish with a stale revision and see both choices with a pick.
9. **Keyboard and VoiceOver.** Space, J/K/L, arrows nudge, I/O set range, Cmd-Z. VoiceOver range by "set in" and "set out" actions on the turn. Check: set a range and add a note with no pointer.
10. **Terminology sweep and vestigial removal.** One word per concept, drop the Select label, drop Waveform mode, merge the connection download into Episodes. Check: no screen uses "passage" or "lane".

Tradeoffs to decide:
- Live monitoring probably trades the current exact-render guarantee for a realtime graph plus a render only at export. Export fidelity needs its own test.
- Script-first demotes the multitrack to a mode. Users who import raw multitrack recordings will spend more time in Arrange, so it must be first-class, not a leftover.
- Proportional reading cursor without word alignment could feel wrong on long turns. Label it or defer until alignment exists.
- Six-hue cast ramp still fails past six speakers. Beyond that, hue plus glyph, not hue alone.

Open questions I could not settle from the checkout:
- Does Exact coalesce range input events, or is every event a save? This decides whether finding 2 is cosmetic or a history flood.
- Why are the Mac inspector timing fields empty in all three captures? A one-second task may just have missed the capture, or the keyed task does not fire on first load.
- What order does the service return takes in? "Last 3" slices the first three (`studio/takes.ts:38`), so the label is only true if the service returns newest first.
- Is an iPhone render time for a 60-minute mix available? Nothing in VALIDATION measures it.
- Can the native engine host a live gain graph, or does the Exact bridge require file-based playback?
