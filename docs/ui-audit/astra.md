# Astra — full UI audit

Edited transcript of Astra's independent audit and desktop visual addendum. The
parent condensed repeated text; findings and recommendations are preserved.

## Scope and conclusion

Read the complete view contract and workflow models, README/VALIDATION, existing
iPhone captures (home, notes, production, takes, export), then all six fresh Mac
captures at 1440×960. No live Fish calls, physical-device testing, or app changes.

The foundation is unusually trustworthy for an early editor, but its interface
organizes implementation features rather than the listener's work. Recommended
direction: an **episode score**. Spoken passages provide navigation, waveforms
provide timing, and every passage carries performances and review history.

## Findings

1. **Episode-scale timeline geometry fails (high; source-derived).**
   `app.contract:288–290` has a 640-point minimum timeline with only 1×–4× zoom.
   `ClipBlock` at line 999 stretches every clip to at least 44 points while retaining
   a time-derived position. A five-second turn in a 60-minute phone timeline is
   about 3.6 points at maximum zoom, but paints 44. Accessible hit targets become
   false audio geometry. Use accurate durations, overview aggregation, local windows,
   fit-selection and meaningful seconds-based zoom. Virtualize transcript/timeline.

2. **Phone hides the main listening actions (high; visually observed).**
   The first viewport spends substantial space on title and management toolbars.
   The fixed 128-point gutter and 176-point lanes leave only part of two speakers.
   Script, Fix/Praise and Performance require scrolling. Keep current speech,
   local waveform, transport, Fix and Praise visible; move document management into
   document actions. Full mobile multitrack remains available as Arrange.

3. **Notes lose their semantic anchor (high; source-derived).**
   `workspace.ts:2` stores absolute at/end, kind and comment. Ripple leaves these
   times unchanged, and audio history restores without their creation context.
   `sendReview` attaches today's timeline. Store passage/clip, take, source range,
   creation revision and quoted text alongside the original listening time. Explicit
   absolute-time production notes remain supported. Changed/removed performances
   must retain reference audio and show their changed context.

4. **Production is nested under the wrong document (high; observed + source).**
   Show & script contains cast, preparation and episode library inside an already
   open episode. Returning to agent-started work requires Show & script → Episodes
   → Refresh → Open. `production.ts:5` holds one global draft; choosing another show
   changes its cast association without a show-owned draft. Add Show → Episodes →
   Episode hierarchy, stable show-owned drafts and explicit episode cast snapshots.

5. **Agent handoff lacks a durable lifecycle (high; source-derived).**
   Explicit sending is correct, but the success string is transient. Notes have no
   persisted unsent/sent/changed/resolved status. Build a review outbox with exact
   content/revision, delivery receipts, responses and reviewable proposals. Distinguish
   sent from read; never imply an agent acknowledged work without evidence.

6. **Take comparison is detached from the edit (high; visually observed).**
   Repeated transcript cards replace the document and neighboring dialogue. Ripple
   and trim-reset consequences follow adoption actions. Pin the current reference,
   show the last three candidates compactly, offer isolated and in-context A/B,
   and show duration/overlap/ripple consequences before committing. Current choice
   must remain visible even when older than the display limit.

7. **Direction has competing editors (medium-high; source-derived).**
   Inspector saves a draft, but opening Takes clears its direction and only bracket
   tags have an explicit copy affordance. Use one passage direction draft, with
   capability-aware distinction between provider-supported controls and agent notes.
   Preserve refusal of unsupported generation arguments.

8. **Editing grammar is overly numeric and ambiguous (medium; source-derived).**
   Selection, seek, range and playhead interact implicitly. Split requires the user
   to discover correct playhead placement. Keep take means praise; Use in this
   session means adoption. Persisted ripple changes later consequences. Add explicit
   movement/trim handles plus precision entry, named selection/range semantics,
   discoverable shortcuts and visible ripple at commit. Retain non-gesture controls.

9. **History explains less than it preserves (medium; observed + source).**
   Revision-number/label restore list lacks timestamps, audition, change summaries
   and scope. Group a gesture into one edit. Preview revisions, show affected
   passages and preserve branches. Do not promise restoring audio restores notes.

10. **Parity should mean equal outcomes (medium; observed + source).**
    At the 1100-point breakpoint a narrow Mac inherits the long phone page. Desktop
    repeats cast in sidebar and track headers while transcript is below tracks.
    Mac: episode navigator, central score/timeline, contextual rail and transport.
    iPhone: same document with Listen/Arrange, persistent transport/review actions,
    detented precision sheet. Landscape adds room, never exclusive capability.

## Desktop visual addendum

- Home is more effective on Mac: clips, transcript, selection controls, Inspector
  and transport are visible simultaneously. Preserve that context and speaker colors.
- Static cast sidebar repeats track headers; two toolbar bands consume height while
  Direction is below the Inspector fold. Use episode navigation, compact tools,
  and Takes/Direction before detailed source numbers.
- Notes/History replace transcript context with sparse lists or a large textarea.
  Use contextual panels that retain the judged passage and its timeline location.
  The timeline has no visible review mark at the note's range in the capture.
- Production is roughly half-window width, yet even two turns push readiness and
  generation controls below the fold. Use script + preparation review side by side.
- Both demo takes fit on Mac, but opening them loses neighbors and the transport.
  Ripple appears after adoption controls, confirming consequence-ordering friction.
- Export's formats and scope are appropriately simple. It can be a native sheet.
  The screenshot's adjacent Editor button/title need spacing.
- The history screenshot contains only the original state; it does not establish
  branch navigation quality. Source establishes branch preservation, not usability.
- Exclude initially blank timing fields: they were a frozen-clock capture artifact.

## Recommended interaction and visual language

Use a continuous script column with speaker initials, margin review marks and
passage-aligned waveform strips. Preserve quiet charcoal/mint/blue foundations,
with distinct identity, selection, range and status treatments. Performances read
as alternatives to one passage, not separate cards. Setup is editorial preparation,
not a dashboard. Do not imply word alignment before it exists.

Keep 44-point controls, native text, labels/alerts and largest-text verification.
Add full keyboard navigation/seek/range/Fix/Praise/split/undo and discoverability in
menus; VoiceOver selected/take/mute state and non-drag range editing. Verify focus
on opening/closing panels, note creation, take adoption and history restore. Current
forced-dark checks do not establish a genuine light theme.

## Core-loop design targets

These are proposed acceptance targets, not measured user-study results.

| Loop | Target |
|---|---|
| Resume listening | Open episode → Play; position preserved |
| Mark critique or praise | One persistent action creates an anchored autosaved note |
| Send review | Outbox → Send, with exact context/revision visible |
| Compare/adopt | Select passage → Takes → Preview A/B → Use; consequence visible |
| Mobile precision trim | Select → Edit → handles/precision → Done |
| Restore performance | History → revision → audition → Restore |
| Start existing-cast episode | New episode → Import → review readiness → Generate |
| Export | Export → format → native Save/share |

## Build order and functionality gates

1. Document/review integrity: show-owned drafts, anchors, receipts, cursor state,
   local/cloud distinction. After ripple/restore/offline edits, notes still identify
   the performance heard.
2. Listening workspace: persistent Fix/Praise and speech context. At 402×874, time,
   play/pause, current text/speaker, Fix and Praise require no document scrolling.
3. Long-session editing: virtualization, zoom, local windows and precision controls.
   A 60-minute multi-speaker fixture has no false clip overlap; measure real phone
   rendering, battery/disk growth and export rather than extrapolating Mac figures.
4. Performance workbench: pinned current, A/B/in-context, unified supported direction,
   preview consequences. Offline choice and undo preserve exact trim/gain/timing.
5. Agent continuity: visible started/completed work, native recovery, conflict diffs,
   proposal application. Preserve both versions and distinguish unknown paid outcomes.

## Preserve and avoid

Preserve immutable sources, offline manual editing/export, explicit review send,
separate local adoption/cloud publishing, revision checks, idempotency, last-three
display without deletion, history branches and honest demo labeling. Avoid decorative
analytics, giant dashboard, video, console imitation and a dominant assistant chat
before the audio loops work. Research/music should attach reviewable proposals to
passages/assets. Live provider and long-session physical-phone behavior remain unverified.
