# Audio Studio — full UI audit and redesign direction

2026-11-16 · current build 5 · macOS + iPhone

## Follow-up native navigation review

The [2026-11-16 navigation synthesis](ios-navigation-2026-11-16/README.md) combines
a second Fable/Astra/Opus review, a clickable bar-treatment study and native
implementation gates. It supersedes the default iPhone performance-sheet proposal
below. This original audit otherwise remains a historical build-5 assessment;
workbench build 7 and its validation are documented at the repository root.

## Decision

Build a **spoken score**: a continuous, readable episode document in which each
spoken passage carries its waveform, performance alternatives and review context.
Make **Listen** and **Arrange** two views of the same document. Keep preparation,
review delivery and export as focused parts of that workflow. This direction came
independently from Fable's “performed script,” Astra's “episode score,” and Opus's
“Table Read.” The synthesis below is the parent's decision, not unanimous agreement
on every interaction.

A standard dashboard, card-list template or cosmetic DAW reskin will not solve the
problems. The design needs to express speech, time, performance alternatives and
agent proposals directly. The existing audio safety boundaries are worth keeping.

## Independent reports and evidence

- [Fable 5.1: full audit and visual direction](fable.md)
- [Astra: full audit and desktop addendum](astra.md)
- [Opus 5.5: full audit and workflow failures](opus.md)
- [Current native screenshots and method](evidence/README.md)
- [Interactive design study](concept.html) — illustrative, no sound, no paid or cloud actions

All three inspected the complete view contract and relevant data/workflow modules,
plus existing iPhone captures and six fresh Mac captures. Parent additionally
navigated the installed iPhone Simulator app and inspected the live Mac window.
Observed screenshots, code-derived facts and inferred scaling risks are labeled in
the reports. This is an expert audit, not a user study or physical-iPhone validation.
No application source or hosted service behavior was changed during this audit.

### Evidence corrections

- Initial Mac captures did not advance a 1 ms frozen-clock initializer. Blank timing
  fields were a capture artifact. Final captures are corrected; this is not a current bug.
- Live Mac Takes has a native Back/Forward toolbar. Parent reconfirmed Back through
  CUA in this audit. Headless view captures omitted native chrome. The claim of no
  Mac return path is excluded; route consistency remains a design consideration.
- Note sends upsert by episode/client/note ID, so repeated sends do not append
  duplicate stored notes. The UI still lacks durable receipts and changed-since-send state.
- Download archives the previous document before opening another. Its risk is an
  unannounced document switch and obscure restoration, not irreversible deletion.
- Take order is newest first. The actual problem is hiding an older current take
  behind Last 3, not ordering the list incorrectly.
- Mute/solo pressed appearance, hardware latency, full VoiceOver behavior and slider
  event coalescing need targeted runtime checks; do not turn uncertainty into fact.
- Review priorities called P0 in Opus's report mean core-workflow blockers, not
  production security incidents. All findings below remain open unless explicitly
  identified as a capture correction; this audit did not fix product code.

## Highest-priority findings

| Finding | Evidence | Consequence | Required change |
|---|---|---|---|
| Praise and Fix can target different moments | `app.contract:406–407`; seek/play clears reviewRange but retains drawn range | Praise can refer to a previously selected passage after listening elsewhere | One explicit anchor policy and visible anchor; same rule for Fix/Praise |
| Notes lose the performance heard | `workspace.ts:2`; absolute markers; ripple/history behavior | Critiques can point to different speech after edits | Immutable listening context plus current projection; previous-take warning |
| Listening stops for level/mute/solo changes | `app.contract:363–373`; full rendered mix dependency | Users cannot adjust what they are hearing continuously | Live audio parameters; one edit per gesture; structural work scoped to changed audio |
| Hour-long timeline cannot represent short turns | 1×–4× width; 44-point minimum drawn clip width | Adjacent short clips paint over one another at episode scale | Semantic overview, precise local zoom, accurate drawn durations, virtualization |
| Phone prioritizes chrome over speech/review | Fresh `iphone-home.png`, 128-point gutter, tall lanes | Current text and Fix/Praise are below the fold while listening | Compact document chrome and persistent review/transport controls |
| Takes leave the edit context | `mac-takes.png`, separate preview player/route | Pacing is judged without neighboring dialogue; ripple consequences are below adoption buttons | Contextual A/B, pinned current, duration/text diff and commit preview |
| Review delivery/activity is transient | sendReview, no per-note receipt/status model | User cannot tell what was delivered, changed or addressed | Durable outbox, exact review package and linked proposals/activity |
| Production ownership/navigation is unclear | Single global draft; library under Show & script | Switching shows can re-associate the same draft; returning work is buried | Stable show-owned episode drafts and direct document navigation |

Additional important issues: two speaker colors repeat across larger casts; numeric
trim dominates direct audio interaction; direction drafts are split across editors;
notes lack delete/undo and visible timeline pins; flat history lacks readable scope,
preview and branches; generation blockers and native recovery are weak; selection
states and arbitrary-range editing need keyboard/VoiceOver alternatives. The forced
scheme's clean light/dark screenshots do not establish a designed light theme.

## Product and interaction specification

### One document, two working views

**Show → Episodes → Episode** is the ownership hierarchy. Recurring cast identity,
voice and personality belong to the show; episodes pin explicit cast snapshots.
Scripts/drafts have stable episode IDs instead of following one global form.

**Listen** defaults for script-generated episodes: readable passages, small truthful
waveforms, review marks and an episode overview. The current passage and transport
remain available while listening. Imported multitrack projects can start in Arrange;
show existing clip/time context until a real transcript is available.

**Arrange** keeps manual audio editing first-class: accurate multitrack geometry,
trim/move handles, local time windows, collapse/expand lanes, useful zoom, precision
sheet, gain/mute/solo and overlap work. Both views use the same selected audio and
history. Neither portrait iPhone nor a narrow Mac loses editing capabilities.

Export is a native sheet with scope, format and checks. Review delivery is an outbox.
Neither needs another permanent mode. Show preparation has script and cast/readiness
side by side on Mac and a clear sequential review on phone.

### Selection, playhead, range and note anchors

- **Focus** identifies the passage/clip being edited. Inspecting another passage
  during playback must not jump the audio. Provide an explicit Play from here action.
- **Playhead** identifies what is heard, with precise time and current audio identity.
- **Range** is optional and clearly labeled with handles, numerical/keyboard alternatives
  and a visible clear action. It cannot remain drawn while silently becoming inactive.
- During playback, both Fix and Praise capture the passage/take under the playhead.
  While paused, both use an explicit range when present, otherwise the focused passage.
  The captured anchor is visible immediately and editable without reinterpreting the note.
- Capture original source asset/take, stable passage or clip identity, source offset/range,
  listening revision and quote (when available), plus absolute listening time. Project
  the reference into the current timeline only when that mapping is valid. Ripple of
  unchanged sources preserves meaning. Trim/removal/replacement can show “previous
  performance” with reference audition; never pretend the note targets new words.
- Legacy absolute notes remain labeled as such until explicitly anchored. Imports
  without a script still support source/time anchors. Do not fabricate word alignment.
- Notes autosave, can be deleted with undo, and appear on the score and time overview.
  Reaction look-back/dictation are optional future refinements, not hidden defaults.

### Contextual performances

The selected passage has one direction draft and one contextual performance panel.
The current take is always pinned; Last 3 means three recent candidates in addition
to that reference when needed. Current and Published episode choice are independent
states. Show cached availability, changed words, duration delta, and isolated or
in-context audition. Audition never silently adopts.

Put ripple/overlap and trim-reset consequences next to Use locally, before the edit.
A comparison preview should preserve current trim/gain as an explicit option and
explain when full-performance replacement resets them. Undo restores exact audio
state. Publishing remains a separate revision-checked action, with visible local
and shared choices and an auditionable conflict sheet.

Only expose tone/emotion/pause controls the selected provider/model supports. Show
which text/tags/instructions will be submitted and the credit reservation. Unsupported
requests stay editable as agent notes, not pretend-working sliders. No live Fish
capability or billing behavior is claimed by this study.

### Agent work and the time machine

Fix/Praise feed a durable outbox: unsent, sent at revision/time, changed since sent,
then acknowledged/addressed only when the agent actually reports that state. Preflight
shows the exact notes, original audio context and whether any needed audio remains
local-only. No hidden upload of imports. Successful delivery has a durable receipt.

External MCP and the future assistant share a proposal model linked to passages and
notes. Listen shows proposal marks in the margin; Arrange can show ghost edits in a
contextual producer lane. Compare/accept/reject use the same actions on both platforms.
Agent-started/completed work is visible without digging into manual refresh screens.
Keep default review-before-application. Future explicit user-selected auto-approval
thresholds can govern defined actions and budgets with an audit trail; do not remove
this requested capability by declaring that agents may never apply anything.

Time machine combines readable audio revisions with an activity log: who, what,
when, scope, relation to notes/proposals, before/after audition and preserved branches.
Group a slider gesture into one change. Restore local document state as a new,
reversible event. Historical paid generation and delivered messages remain facts:
restoring a project cannot refund credits or unsend a review. Republish choices as
new guarded actions rather than silently rewriting external history.

### Native layout and identity

**Mac:** compact episode navigation/outline; continuous score with adjustable timeline;
contextual performance/review rail; fixed transport. Remove redundant cast/status
filler. Selected text, waveform, Takes and Direction should fit at 1440×960. Menus
and discoverable shortcuts cover play, seek, passage navigation, range, Fix/Praise,
split, nudge, undo/redo and focus return. A narrower window remains a workstation.

**iPhone:** compact title and overview, readable current passage and local waveform,
persistent Play/Fix/Praise/time, and a detented passage sheet for takes, direction and
precision editing. Full Arrange is available in portrait; landscape adds room.
Visible controls accompany optional swipes/long press. Keyboard and VoiceOver remain
complete alternatives. Avoid a large desktop timeline stacked above everything else.

Use speech as the material: continuous manuscript rhythm, passage-aligned envelopes,
clear pause gaps and compact performance strips. No landing-page taglines or repeated
full-text cards. Give each show member a stable identity using name/monogram plus
color/pattern; do not rely on alternating two colors or claim a palette alone is
color-blind safe. Distinguish playhead, range, focused passage and status by shape,
label and treatment. Prototype colors are exploratory; a native visual system needs
contrast and accessibility checks at both densities before adoption.

**Vocabulary:** Passage = spoken script section; Clip = timed source region; Take =
alternative performance; Track = audio lane; Fix/Praise = review-note intent;
Proposal = agent suggestion; Current take = local choice; Published take = shared
choice; Send = review delivery; Publish = shared choice; Export = file output.
These concepts can map to one another without using their names interchangeably.

## Build plan with frequent functionality gates

### Milestone A — listening and review integrity

Stable show-owned episode drafts, source-anchored notes with legacy migration,
unified focus/playhead/range, persistent Fix/Praise and delete/undo, durable send
receipts, compact Listen shell on both platforms. Make the visual skeleton work with
existing audio before adding surface polish. Remove duplicate direction state and
pin the current take as an early improvement.

Checks after each slice: play in a different passage and praise it; change projects;
ripple, split, trim, replace and restore while inspecting original note context;
send, edit and reopen offline; verify one gesture produces one undo step. At 402×874,
current text/speaker, time and Play/Fix/Praise need no document scrolling.

### Milestone B — an audio workbench that keeps listening

Live gain/mute/solo without stopping playback; deterministic export parity; structural
edit handling scoped to affected audio; accurate Arrange with handles and precision
entry; useful local zoom, overview, waveform decimation and virtualization. Add stable
cast signatures and keyboard/VoiceOver selection/range commands.

Checks: position keeps advancing through level/mute/solo changes; one slider gesture,
one history step; no unexpected loudness jumps when A/B; exported audio matches the
same mix decisions. Test 22-second demo, 10-minute working episode and a 60-minute,
8-speaker, 600-passage fixture with very short turns and overlaps. Drawn durations
remain accurate at every scale. Measure physical-phone latency, memory, battery,
disk growth and export before setting measured performance thresholds.

### Milestone C — performance and agent continuity

Contextual A/B/in-context audition, unified model-aware direction, pending candidates,
local-versus-published choice, precommit duration/ripple preview, conflict comparison,
agent proposals/activity, native recovery and history audition. Pronunciation and music
can later add reviewable proposal/asset types rather than separate unrelated screens.

Checks: older current take plus five candidates remains visible at Last 3; compare
without losing neighbors; reject without changing audio; adopt cached take offline;
conflict never silently overwrites either choice; ambiguous paid work never becomes a
blind Retry. Explicit sending records the exact package and links the agent's response.

### End-to-end acceptance scenario

External MCP initiates the Maya/Eli script episode → generation continues with apps
closed → iPhone opens ready work → listen, Fix and Praise → send exact review context
→ agent supplies a candidate → Mac compares it in context → accept locally → offline
trim and undo → reconcile a competing published choice → audition history → export
WAV/MP3. Run simulated-provider checks during implementation and repeat real provider
steps only after Fish consent, within the existing authorized cap. Large-episode and
physical-device testing are separate gates, not inferred from the short demo.

No new API/provider keys or Fish credits were used for the audit. Existing app/service
source and build 5 remain unchanged. The design study simulates local selection,
comparison, ripple consequences, anchored notes, outbox and undo; it is not a native
implementation and makes no audio/provider calls.

## Study validation

The illustrative study was rendered at 728 px and 390 px and checked with an
isolated headless browser. Passed interaction checks: passage focus, per-passage
take choice, ripple consequence, original-take note anchoring, review-package
preview (no delivery), undo, Listen/Arrange, playing-versus-focus note anchoring,
and the phone performance panel. No horizontal overflow at 320/390/728 px. This
validates the study's local interactions, not native audio or the proposed backend.
