# Opus 5.5 — full UI audit

Independent read-only report. No app edits or paid provider calls.

## Parent evidence corrections and decisions

- P0/P1/P2 below are the reviewer's UX priorities, not security/incident severities.
- Resending transmits the complete notes payload, but the server upserts by episode/client/note ID; it does not append duplicate stored notes. Durable send receipts remain missing.
- Download archives the previous document before switching. The issue is an unannounced document switch and recovery discoverability, not irreversible deletion.
- Native Mac windows do have a platform Back/Forward toolbar (confirmed by the parent's previous live CUA inspection). Headless view captures omitted this chrome. Exclude the absolute claim of no Mac return path; consistency and discoverability still need validation.
- A stored review timeline is not sufficient to preserve each note's original performance context after later edits. Anchors and revision provenance remain required.

## Reviewer report (verbatim)

# Audio Studio build 5: UX/UI audit (Opus)

**Scope and method.** I read all of `studio/app.contract` (1–1203), plus `app.tamber`, `app.ts`, `model.ts`, `workspace.ts`, `takes.ts`, `production.ts`, `script.ts`, `README.md`, `VALIDATION.md` and `service/takes.ts:24-25` for take ordering. I looked at these screenshots:
- `docs/ui-audit/evidence/`: mac-home, mac-notes, mac-history, mac-takes, mac-production, mac-export, iphone-home, iphone-performance-bottom
- `studio/.exact/verify/`: ios-t2, t5, t6, t9, t11, t12, t13

I made no edits, did no builds and drove no UI.

**Evidence labels.**
- **Observed**: visible in a screenshot.
- **Code-confirmed**: follows directly from contract or TypeScript lines; I did not run it.
- **Inferred**: a reasoned consequence, such as scale arithmetic or likely runtime behaviour, that still needs a hands-on check.

I make no usability-metric or user-testing claims. Fish is disconnected, so nothing here judges generation quality.

---

## 1. Verdict

Build 5 is an honest, careful engineering base. It keeps sources immutable, labels its demo, separates local and cloud choices, sends notes only on request, shows credits openly, and its undo keeps branches. Those parts should stay.

As an audio product, though, it is a generic DAW-flavoured form layout around a 22-second fixture. The core loop the product exists for doesn't work yet:

> listen → react → annotate → redirect a performance → compare in context → accept → hand off to an agent

Specific breakdowns:
- Selection, playhead and range are three overlapping, partly persisted concepts, and "+ Note" and "Keep take" resolve them differently.
- Notes are invisible on the timeline, can't be deleted, and drift when clips move.
- Nearly every edit stops playback and re-renders the whole mix.
- Takes are compared outside the timeline, with no surrounding audio.
- At 60 minutes with 6+ speakers, the timeline, colours, script list and history stop being usable.
- Agent activity is invisible. There is one "Send" button and no record of what was sent or what came back.

**Recommended direction: "Table Read".** One coherent product built around a *dialogue score*: a transcript-first, speaker-voiced timeline. It has three postures (Listen, Shape, Ship) instead of five separate screens, takes stacked inline on each line, notes pinned to lines rather than absolute seconds, a Producer lane where agents propose changes, and a time machine that covers everything. Details are in §4.

---

## 2. Main findings (most severe first)

### P0: they break the core loop or create dangerous ambiguity

**F1. "Keep take" can attach praise to a stale range, and "+ Note" and "Keep take" anchor differently.** (Code-confirmed)
- `app.contract:406-407`: when paused, praise (`kind == "keep"`) uses `rangeStart…rangeEnd` even if `reviewRange` is false. "+ Note" uses the range only when `reviewRange` is true; otherwise it uses the playhead.
- `seek` (337) and `toggle` (319) set `reviewRange = false` but leave the range drawn (700-701), and the range readout stays (704).
- `rangeStart`/`rangeEnd` are `persist` (258-259), and `sync`/`download` never resets them.
- Failure case: select Maya's line 0:00–0:04, play, pause at 0:15 while listening to Eli, press **Keep take**. The praise lands on 0:00–0:04, Maya's line. Press **+ Note** instead and it lands on 0:15 as a point.
- The two buttons sit side by side (`mac-notes.png`, observed) and disagree silently. That feedback then goes to an agent.
- No test covers praise anchoring: `app.test.contract` has no keep/praise case.

**F2. Notes are not on the timeline, can't be deleted, and drift after edits.** (Code-confirmed and observed)
- The timeline overlays only the range and playhead (`app.contract:700-702`). `mac-notes.png` has 1 saved note and no pin on the timeline.
- There is no remove-marker source in `app.ts` (232-240 only add and set a comment), and no delete control.
- The notes list labels are time plus kind only, with no comment preview (748). Only one editor shows at a time: the selected note or the last one (749).
- Markers are absolute seconds (`workspace.ts:2`; README "notes keep their absolute times"). Rippling a take, nudging or trimming leaves notes pointing at different audio. Then **Send notes to agent** (`app.ts:217`) sends absolute times with the timeline snapshot.
- Net effect: a mis-tapped note is permanent, and notes go wrong exactly when you act on them.

**F3. Editing stops listening, and the gain slider floods history.** (Code-confirmed, scale inferred)
- `volume` (363-365), `mute` (369), `toggleSolo` (372), timing, split, remove, undo and restore all set `paused = true`.
- Every committed edit changes the revision. The `mix` resource (234) re-renders the whole session, and Play is disabled while `pending(saved)` (770).
- The slider uses `input=adjust` (1053), so each input event becomes one `setGain`, which is one history state labelled "Change clip volume" (`app.ts:241`). Dragging creates many history entries and many full renders.
- VALIDATION measured a 60-minute render at 7.98 s on a Mac. Inferred: each tweak in a real episode means about 8 s of disabled Play on a Mac. iPhone is unmeasured.
- This contradicts how audio work happens: you adjust levels and A/B mute/solo *while hearing*.

**F4. The take list can hide the take you're currently using.** (Code-confirmed, runtime inferred)
- The service returns takes newest first (`service/takes.ts:24`). The client fetches `limit=0` (`app.ts:91`), `entryFor` appends the original at the end (`takes.ts:24-25`), and `panelFor` slices the first `limit` (`takes.ts:35`).
- With 3 or more retakes and the default "Last 3" (`takeLimit = 3`, line 239), the original or older adopted take, labelled **In this session**, drops off the list.
- The card label is a ternary where `current` overrides `cloudChoice` (801). If the local take is also the cloud choice, nothing says so.
- So "default last 3, can show all" currently hides the reference point you compare against.

**F5. Macs have no visible way back from Takes or Show & script.** (Observed)
- The takes header (779-780) and production header (850-851) contain only a heading. `mac-takes.png` and `mac-production.png` show no back control.
- Export and Connection have an "Editor" button (945, 973).
- iPhone shows a system back chevron (`ios-t12`, `ios-t9`). On iPhone, Export then shows *both* a chevron and an "Editor" pill (`ios-t6`, observed).
- Root should confirm whether a Mac toolbar or Escape provides back. Nothing in the captured window does.

**F6. Speaker identity collapses beyond two voices.** (Code-confirmed)
- `tint: i%2 ? 'track.blue' : 'track.mint'` (`workspace.ts:6`). The theme has only two track colours (`app.tamber`).
- Speakers 1, 3 and 5 are identical mint; speakers 2, 4 and 6 are identical blue. Duplicate-to-new-lane creates "Maya copy" (`model.ts:73-77`), adding another lane in an alternating colour.
- For consistent multi-person show casts, colour can't be the identity channel as built.

**F7. Mute and solo state may be invisible, and the clip selection state isn't exposed to VoiceOver.** (Code-confirmed, rendering needs root confirmation)
- M and S buttons set `aria-pressed` (675-678) but have no conditional styling. Compare clips, which change `border-width` (999), and script lines, which change `background-color` (724).
- The Multitrack/Waveform `role=radio` is visibly styled (`mac-home.png`), but no capture shows a muted or soloed lane.
- `ClipBlock` (999) and script lines (724) expose no selected state to VoiceOver (no `aria-pressed`/`aria-selected`). Selection is conveyed by a 2 pt border or background only.

**F8. "Offline ready" and "Available offline" are constant claims, not states.** (Code-confirmed and observed)
- The sidebar shows a hardcoded "Offline ready" (636, `mac-home.png`). The inspector always says "Available offline" (1079).
- There is no global connection, sync or pending-send indicator. Fish status appears only on the Episodes tab (913).
- Fixed text that sounds like status trains people to ignore status, and makes real conflict or offline messages harder to trust.

### P1: serious friction, cognitive load or trust gaps

**F9. Selection, playhead and range are one tangled model.** (Code-confirmed)
- State involved: `selected` (persisted, clip), `at` (playhead), `rangeStart`/`rangeEnd` (persisted), `reviewRange`, `choosingEnd`, `markerSelected`, `anchor`, `scrubbing` (255-273). `pickBin`/`choosingEnd` (340-349) are dead code: nothing in the view calls `pickBin`.
- Clicking a clip selects it, sets the range and seeks (350-357). Dragging the ruler sets the range and playhead but not the selected clip (381-397).
- Split uses `selected` plus `at` (428). If the playhead isn't inside the selected clip, the error goes to the page footer (761-762), below the fold on Mac (`mac-home.png` shows no footer).
- The readout "0:00 – 0:00" (`mac-home.png`) is shown even when there is no range.
- Range is shown in whole seconds (`stamp`, 211), while trim fields show 6 decimals (`mac-home.png`: "0.000000", "4.936208").

**F10. Trimming is numeric form entry in source coordinates.** (Observed and code-confirmed)
- There are no draggable clip edges. Clips are buttons whose only action is select (999). The ruler is the only drag surface: a 44 pt strip (685).
- Users type "Timeline position", "Source in" and "Source out" in seconds against the recording, not the timeline (1121-1137), then press **Apply**.
- There is no waveform zoom on the clip being trimmed and no audition-the-edit step. That is precise but slow and abstract, and on iPhone the fields are a tab away from the timeline (`iphone-performance-bottom.png`: timeline scrolled off).

**F11. Takes are compared out of context.** (Observed and code-confirmed)
- Takes is a full-screen route. Preview "plays the full performance before timeline trim and gain" (798) through a separate `take-preview` player (604-605).
- You can't hear a take against the previous and next lines, which is the main judgment for dialogue pacing.
- Cards have no waveform, no length change compared with the current take, and no text diff when the spoken text was changed.
- **Ripple later clips**, which changes what **Use in this session** does, sits below all the cards (822-825, `mac-takes.png`), after the buttons it modifies.
- "Stop preview" also appears below the list (815-817), not on the playing card.
- Status shows raw values like "succeeded · 4.58s" (802).

**F12. There are two disconnected "direction" inputs.**
- Inspector: "Direction for the next take" has Whisper/Excited/Laughing presets plus free text (1066-1075). The presets are mutually exclusive: each removes the other two tags (1029).
- Takes screen: a separate "Delivery direction" box (836-837). "Use saved delivery tags" imports only the `[bracket]` tags (`takes.ts:35`). The free text appears only as a footnote, "Saved direction reference" (839).
- Code-confirmed: what you wrote in the inspector isn't what gets requested unless you copy it.

**F13. Generate silently becomes unavailable after any edit.**
- Any draft, cast or show change clears `episodeId` (`production.ts:20`, `changed()`). Generate requires `episodeId != ""` (`app.contract:287`).
- Editing one personality after **Save cloud draft** disables Generate. The only explanation shown is for "not connected" (877-878).
- `generateDraft` switches to the Episodes tab before the result arrives (505-508), so a failure appears below the fold on a tab you didn't choose.
- Episode status is raw (`replaceAll("_"," ")`, 920). Progress needs manual **Refresh**. `needs_review` or failed lines can't be acted on in the app: the README says recovery is MCP/REST only, and **Open for listening** is just disabled (921).

**F14. Agent trust is a single fire-and-forget button.**
- **Send notes to agent** (740-743) sends *all* markers plus a timeline snapshot (`app.ts:217`).
- Notes have no sent/unsent state, nothing is recorded of what was sent or when, resending duplicates everything, and agent responses or changes never appear.
- Agent-started episodes appear only after a manual refresh. Remote jobs continue while the apps are closed, but nothing tells you they finished.
- Credits are well disclosed. Agent *actions* are not.

**F15. History covers audio only and is hard to read.**
- Entries are `Current · 0 · Original session` / `Restore · 2 · Move or trim clip` (736; `ios-t5`, `mac-history.png`). There are no timestamps or before/after summaries, no audition of a revision, and no grouping.
- After Undo, `ios-t5` shows the current entry at the top and "Restore · 1, 2" below. You can't tell whether those are redo states or branches.
- Notes, directions, cast and script changes, sends, publishes and agent actions are all outside history (733; README). The requested "time machine of activity" doesn't exist yet.

**F16. Connection and session switching are scattered, and one action is destructive.**
- The gear is labelled "Service connection" (611). Its main button is **Download latest Fish take** (984-985), which archives and *replaces the open session* (`app.ts:289-290`) with no confirmation.
- Switching episodes takes Show & script → Episodes → On this device (923-927).
- Pairing appears in three places: gear, "Service address & pairing" (940), and "Connect Fish" (911).

**F17. iPhone layout wastes the scarce vertical space.** (Observed)
- `iphone-home.png`: a large "Signal & Sound" title (about 70 pt) plus an episode header, a Select/zoom row, and a toolbar that wraps so **Undo is on row 1 and Redo on row 2**. About 1.4 lanes are visible above the transport.
- `laneHeight` is *taller* on phone (176) than desktop (124) (289), and compact clips show only a start time, not the speaker (1002).
- The read-only position `input` (776) looks like an editable field.
- The note actions wrap, leaving "Keep take" on its own line (`ios-t2`).

### P2: scaling to a 60-minute, large-cast episode (inferred by arithmetic)

**F18. The timeline, script and lists don't scale.**
- At 1440 px, `timelineWidth = max(640, 1440-700) × zoom`, so at most 740 × 4 = 2,960 px for 3,600 s (290, 380), which is about 0.8 px/s.
- A 5 s turn is about 4 px, but `ClipBlock` enforces a 44 px minimum (999). Hundreds of clips overlap as stacked buttons.
- Ticks fall every `ceil(3600/60)×10` = 600 s (`workspace.ts:16`): seven labels for an hour.
- Waveform mode stacks every clip in one lane (697-699), so overlapping clips cover each other.
- The script panel renders every clip as a button (723-729), and Production renders every parsed turn under a single 1 MB textarea (865, 880-883). Each script keystroke rewrites the whole library JSON (`production.ts:12`).
- There are no chapters, sections, minimap, search or "jump to note/issue".
- Script issues read "Line N needs a speaker…" (`script.ts:17`) with no link to that line.

**F19. Keyboard support is limited to Space on a focused timeline.**
- Only `timelineKey` handles Space, and only when the timeline row has focus (667, 400-404). Space also ignores `mixReady`, while the Play button checks it (318 vs 401).
- No shortcuts exist for undo/redo, note, split, nudge, previous/next line, I/O range or JKL shuttle. On a Mac editor that is a long-session ergonomics problem.

**F20. Gain is linear 0–100% only.**
- `editGain` rejects values above 1 (`model.ts:61`), so a quiet generated line can't be raised.
- There is no dB scale or display beyond the source-peak dBFS, and no loudness target (for example −16 LUFS) at export. Export shows "Ready · 0.54 MB" without naming the format (`ios-t6`).

**F21. Accessibility gaps beyond F7.**
- Range selection is pointer-drag only (381-397), with no keyboard or VoiceOver way to set an arbitrary range.
- Clip labels omit the line text and take state (999).
- Notes list items can't be told apart by content (748).
- Fixed `rem` widths (12 rem sidebar, 18 rem inspector, 8 rem lane header) hold up in verify, but at accessibility sizes they squeeze the timeline further. This is inferred; verify reported no overflow, which isn't the same as usable.

**F22. Terminology drifts.** The same object is called passage (628), turn (868), line (Takes), recording (920), clip (Inspector) and performance/take/candidate. "Keep take" means *praise*, while "Use in this session" means *adopt*. Section 4 includes a glossary.

---

## 3. Keep what works

- Immutable sources, non-destructive edits, and branch-preserving restore (`model.ts:37-43`).
- Notes are sent only by explicit action, with clear copy that nothing generates automatically (743).
- Local choice and cloud publish are separate, with revision-guarded publishing and honest copy (787, 832).
- Credits are disclosed before every paid action (844, 868, 876), and generation is gated on readiness.
- The local demo is clearly labelled (785).
- Export states solo/mute impact (953) and warns about clipping (764, 955).
- 44 pt minimum targets throughout, and the iOS verify results at the largest text size.
- The Multitrack/Waveform segmented control and the script-synced selection: the transcript-to-audio link is the seed of the redesign.
- Precise numeric trim as a *secondary* precision path.

---

## 4. Recommended direction: "Table Read"

**Identity.** Not a DAW clone, not a dashboard. The episode is a *score of voices*: a script you can hear. Each speaker has a stable "voice signature": a colour from an 8–12 hue set that is safe for colour-blind users, a monogram, and an optional line pattern, saved on the show cast so it stays the same across episodes. The transcript is the primary surface, and the waveform is its texture. The look stays dark and fixed, like a studio after hours, but hierarchy comes from typography (speaker names set in display type, like a play script) rather than grey buttons in grey bars.

### 4.1 Three postures, one canvas

These replace today's Home / Takes / Export / Production / Connection screens.

| Posture | Purpose | Primary surface |
|---|---|---|
| **Listen** (default when opening an episode) | Hear it, react quickly, annotate | Large transport; the score scrolls with the playhead; a big **Note** control and a "♥" for praise; notes pin into the score |
| **Shape** | Fix timing, levels and performances | Score plus lanes with draggable edges; an inline take stack per line; an inspector for the focused line |
| **Ship** | Check, publish, export, send | A pre-flight sheet: unsent notes, unpublished take choices, clipping and loudness, conflicts, export formats |

**Prepare** (show, cast, script) becomes a separate *document* level: a show home with episodes, cast and script drafts. Episodes open into the canvas. The episode switcher and connection status live in the window title / navigation bar, not under Settings.

### 4.2 One selection model

Three explicit, separately visible concepts:

1. **Playhead**: where you hear. Always a single line with a time readout at 0.1 s or finer, plus hours.
2. **Focus**: one *line* (a script turn, or one take of it). It drives the inspector. Clicking a line or clip moves focus *and* the playhead to its start. Dragging empty space does not change focus.
3. **Range**: optional and explicit. It's a visible region with handles and a chip `Range 12:03.4–12:07.9 ✕`, created by I/O keys, by dragging on the lanes (not only the ruler), or by "Select line" (⌘L). Seeking does not silently disable it. Esc clears it.

**How a note anchors:**
- While playing, a note anchors to *the line under the playhead* at an offset, minus a configurable look-back (default about 1.5 s, because you react after you hear it).
- While paused, it anchors to the range if one exists, otherwise to the focused line.
- The composer *always* shows the anchor chip before saving: "Note on **Eli · line 42** · 12:03" (tap to change). Praise and fix use the same rule.

Notes are stored as `{lineId, takeId, offset}`, with absolute time derived. They move with ripple and trims. If the anchored take is replaced, the note shows "on previous take" with an option to re-anchor.

### 4.3 Listen loop

- Mac: Space plays or pauses from anywhere except text fields. N adds a note, ⇧N praises, ↑/↓ move to the previous or next line, J/K/L shuttle, ⌘Z/⇧⌘Z undo and redo.
- iPhone: a persistent bottom transport with a thumb-reachable **Note** button. Long-press it to dictate (local speech-to-text). Swiping a line right praises it; swiping left opens a note.
- Notes appear as pins on both the score and an **overview river**: a full-episode strip coloured by speaker, with note, agent and issue pins, used for jumping around.
- Notes autosave with a "Draft" badge and stay unsent until **Send**. Each note shows `Draft → Sent 14:02 → Seen by agent → Addressed`, with undo-able delete (also swipe to delete).

### 4.4 Shape loop

- **Live parameters.** Gain, mute and solo apply to the playing engine immediately, without re-rendering. Only structural edits re-render, and then only the affected region. A slider drag commits *one* history entry on release. Gain range is −∞…+12 dB in dB, with peak and LUFS readouts.
- **Direct trimming.** Drag clip edges with snapping to silence or zero-crossings (and to word boundaries later, if alignment ships). Option-drag slips the source. Nudge buttons and numeric fields stay as precision tools in the inspector, shown in *timeline* time by default with "source" as a disclosure.
- **Inline take stack.** Each line shows a compact chip row: `● Current  ○ T3  ○ T2  ○ +` ("Last 3" by default, **All** expands). Rules:
  - The current take is *always* pinned, whatever the limit.
  - The cloud choice gets its own badge, independent of the current-take badge.
  - Selecting a chip *auditions in context*: 2 s of the previous line, the take, then 2 s of the next line, with ripple preview applied.
  - The chip shows its length change (`+0.4s`) and a text diff when the words changed.
  - Pressing Enter adopts. Ripple is a toggle *on the adopt control itself*, shown as a ghost preview of where later lines will move.
- **Redirect.** One direction composer per line (presets and free text). It shows exactly what will be sent ("Fish will receive: `[excited]` + text"), states what is unsupported and dropped, and shows the credit reservation. Requests appear immediately as pending chips with a spinner and status updates. Unsupported directions are greyed with the reason before you submit.

### 4.5 Agent trust: the Producer lane

Agents, external MCP or the future in-app assistant, never change your timeline directly. Their outputs show up as:
- **Proposals** in a Producer lane above the speakers: ghost clips such as "New take for line 42 (from your note 'more space')", "Trim 0.3 s gap", "Pronunciation: 'Nguyen' → audition". Each has Accept, Reject and Compare actions and a link back to the note that caused it.
- **An activity feed**, part of the time machine: "Agent 'Producer' queued 3 retakes · 18 credits reserved · 12:41", "Generation finished while you were away", "Cloud take choice changed on iPhone". Each entry says *who*: you on this Mac, you on iPhone, or a named agent.

The in-app assistant later runs on the same proposal mechanism, so trust behaviour is built once.

### 4.6 Time machine

A single history covering audio edits, take adoptions, notes, directions, cast and script changes, sends, publishes and agent proposals:
- Named checkpoints, created automatically ("Before applying agent proposals") or by hand.
- Grouped entries ("Adjusted Eli's levels ×14") with timestamps and a one-line diff.
- **A/B audition** between any revision and now, at the focused line.
- Branches drawn as a branch, not a flat list.
- Restore is itself an entry, and is reversible.

### 4.7 Offline and conflicts

- A truthful status pill in the title bar: `Local only` / `Synced 2 min ago` / `3 unsent notes` / `Offline – 2 actions queued` / `Conflict`.
- Paid actions are never queued offline. Notes and publishes can be.
- **Conflict sheet**, per line: "Cloud chose Take 4 (by Producer agent, 10:12). You use Take 2 here." Options: Keep mine and publish / Use cloud / Audition both. Show conflicts get a field-level cast diff.

### 4.8 Platform behaviour

- **Mac.** Three panes:
  - left: episode outline (sections, notes inbox, issues, activity)
  - centre: the score and lanes
  - right: a contextual inspector that collapses in Listen.

  Add a menu bar with all commands and shortcuts, a toolbar back button on every route (fixes F5), and drag-and-drop audio import onto a lane.
- **iPhone portrait.** The score as a list with inline mini waveforms per line; the transport and Note button fixed at the bottom. Tapping a line opens a **line sheet** (detents: medium for takes and direction, large for a zoomed waveform with trim handles, haptic snap and nudge buttons). The overview river works as a scrubber. Large-title chrome collapses on scroll, and Undo/Redo stay together.
- **iPhone landscape.** Lanes with a compact header, for overlap and level work.
- Parity of *capabilities*, with gestures on iPhone and keys and pointer on Mac.

### 4.9 Scale (60 minutes, 8+ speakers)

- Virtualised score and lanes.
- Semantic zoom: overview river → sections (for example "Cold open", "Segment 2"; parsed from `##` headers in the script) → lines → waveform detail.
- Adaptive ticks.
- Lane height follows text size and the number of speakers. Lanes can collapse per speaker.
- Script editor: per-turn rows with inline issue badges and "jump to issue", plus raw-text mode for paste and import. Saving is debounced.
- Real-time engine for parameter changes and region re-renders, as in §4.4.

### 4.10 Glossary to adopt everywhere

| Term | Meaning | Replaces |
|---|---|---|
| **Line** | A script turn | passage, turn, recording |
| **Take** | One performance of a line | performance, candidate |
| **Current take** | The take used here | "In this session" |
| **Show choice** | The cloud-published take | "Cloud choice" |
| **Note** | A fix note | — |
| **Praise** | A praise note | "Keep take" |
| **Proposal** | An agent's suggested change | — |
| **Checkpoint** | A saved point in history | — |
| **Send** | Notes go to agents | — |
| **Publish** | A take choice goes to the show | — |
| **Export** | Audio file out | — |

---

## 5. Prioritised roadmap with acceptance checks

**R0: correctness and trust fixes in the current UI (small, do first)**
1. Unify note anchoring (F1/F9): the anchor chip appears on every note, and the stale-range path is removed.
   *Check:* select line 1, play, pause in line 2, press Praise. The note is on line 2. A contract test covers praise anchoring.
2. Note pins on the timeline, a comment preview in the list, delete with undo (F2).
   *Check:* add and delete a note, then undo restores it. The pin is visible at both zoom levels.
3. Line-relative note anchors (F2).
   *Check:* ripple-adopt a longer earlier take. A later note still points at the same words.
4. Slider commits on release; mute/solo don't pause (F3).
   *Check:* one slider drag makes exactly one history entry. Mute during playback keeps playing.
5. The current take is always listed; cloud and current badges are independent; ripple sits by the adopt button (F4/F11).
   *Check:* with 5 retakes and the original current, "Last 3" shows 4 cards including the current one.
6. A back control on every Mac route; no duplicate back on iOS Export (F5).
7. A speaker palette with ≥8 distinguishable hues plus monograms, stored on the cast (F6).
   *Check:* a 6-speaker fixture shows 6 distinct signatures.
8. Visible pressed styling for M/S; selected state on clips and lines for VoiceOver (F7).
   *Check:* VoiceOver reads "Maya line 1, selected".
9. Replace fixed "Offline ready"/"Available offline" text with real status (F8).
10. Confirm before Download replaces the session; a disabled Generate explains itself (F13/F16).

**R1: Listen posture.** Global keyboard map, look-back note capture, dictation, iPhone layout (collapsing chrome, bottom Note button, line sheet), and note send-state tracking.
*Check:* annotate a 10-minute episode using only the keyboard on Mac, and only one thumb on iPhone, with every action reachable through VoiceOver.

**R2: Shape posture.** Edge-drag trimming with snapping, inline take chips with in-context audition, a single direction composer showing exactly what gets sent, dB gain with +12 dB headroom, live engine parameters.
*Check:* adopting a take from the chip row never leaves the timeline, and audition includes the neighbouring lines.

**R3: Scale.** Virtualisation, overview river, sections, semantic zoom, debounced script saving with issue jumping, region re-render.
*Check:* on a 60-minute, 8-speaker, 600-line fixture, scrolling, seeking and a gain change stay responsive on a physical iPhone. Set thresholds after the first measurement; don't invent them now.

**R4: Trust layer.** Producer lane proposals, a full-activity time machine with A/B audition, conflict sheet, in-app recovery for `needs_review` lines (bringing MCP-only recovery into the app), and notifications when remote jobs finish.
*Check:* an agent retake proposal can be compared and rejected, and the rejection is visible in history and to the agent.

**R5: Ship and later features.** Pre-flight sheet with a loudness target and chapters/metadata; then the in-app assistant (on proposals), pronunciation research (proposal type with audition), and music search (a music lane with ducking).

---

## 6. Tradeoffs

- **Score-first vs lanes-first.** Score-first suits script-driven podcasts and VoiceOver. Lanes remain necessary for overlaps and imports, so both views share one selection model.
- **Line-relative notes** need stable line and take IDs, which episodes already have (`lineId`, `takeId`), plus a migration for absolute markers in imported sessions, which have no lines and stay absolute.
- **Live engine parameters** need native engine work in `AudioEngine.swift`. Without it, F3 can only be softened (commit on release, don't pause), not removed.
- **The Producer lane** adds a concept but replaces invisible agent effects. Without it, the in-app assistant would inherit today's trust gap.
- **The fixed dark scheme** fits the studio identity but drops the system light mode. It's acceptable if contrast is kept, but should be a deliberate decision.

## 7. Open questions

1. Does Exact style `aria-pressed` buttons by default? This decides whether F7's visual half is real. Root should capture a muted lane.
2. Is there a Mac toolbar or keyboard back path from Takes and Show & script that the capture missed (F5)?
3. Do Fish's live schemas expose any word-level timing? That determines whether word-level replacement and snapping are possible or must be avoided.
4. Should praise feed generation (as "keep this delivery" style references) or stay purely informational for agents?
5. What should the note look-back default be, and should it be per user?
6. Should a show's speaker signatures sync through the cloud cast, so iPhone and Mac match?
7. Conflict policy for local takes vs show choices: does the show choice ever automatically override local choices on another device, or never?
