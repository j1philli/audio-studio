# Native navigation for the audio workspace

2026-11-16 · combined Fable, Astra and Opus review · design proposal

## Recommendation

Use the native stack to express **Shows → Show → Episode → Passage**, while one
playback session continues across those places. An episode is a spoken score;
Listen and Arrange are two representations of it. Opening a passage is an editing
zoom into the same audio, with neighboring dialogue visible. Back returns to the
reading place rather than undoing an edit or rewinding playback.

Choose a **stable inline episode title** with a small Listen/Arrange strip directly
below the bar. Reserve large titles for collections. Put Review and a More menu
in the episode bar; keep Play, seek, Locate, Fix and Praise in one bottom transport.
Use an authored transport because Exact currently has no direct Contract word for
a native iOS bottom toolbar. Do not add a tab bar: shows, an episode and its review
are ownership/detail relationships, not independent app sections.

The distinctive interaction is a reliable detour: leave the score, inspect a
performance, explicitly audition it, then return to the preserved listening and
reading places. It does not require inventing a new navigation gesture or calling
every editing span a new product mode.

This is the parent's synthesis, with real disagreements resolved below. The
native bars/menu/Export slice is implemented in **build 8**; see the
[implementation and validation record](implementation.md). The remaining hierarchy,
playback and audition design below is still a proposal.

## Independent reviews and evidence

- [Fable — native bars and a performed-script hierarchy](fable.md)
- [Astra — navigation as an audio return contract](astra.md)
- [Opus — hierarchy above the episode, addressable spans below it](opus.md)
- [Parent evidence checks and corrections](parent-notes.md)
- [Clickable navigation study](navigation-study.html)

All three reviews were design-only. They did not change application code or run
native verification. The parent checked their proposals against current source,
Exact documentation and fresh native captures. The study uses the bundled Maya/Eli
script and measured waveform paths; playback, audio edits and sending are simulated.
No provider, credit, account or cloud action occurs.

### What the evidence changes

The native iOS bars already show on every captured route. A fresh Mac capture using
`--chrome platform` also shows native Back/Forward and the episode toolbar. Header
styling did not prevent projection in those captures. Cleanup is useful, but adding
native chrome is not the underlying problem: the routes are flat, ownership is
unclear and the bar spends its space on weakly related actions.

Fable's blanket statement that every push pauses playback is too broad. Review
and performance detail already preserve playback; Takes, Library and Export have
explicit pause paths. Consolidate the rules rather than assuming every route is
broken. Fable also cites an earlier iPhone overlap log; the later workbench round-2
verification passes all 20 interactions with no normal layout findings and no
overflow across 22 largest-text screens. That pass validates build 7, not this proposal.

The first audit proposed a default performance sheet. Fable now withdraws that:
Exact has no documented undimmed-detent Contract word. A pushed passage surface
provides a system return path and can keep neighboring context within its own view.

## Design decisions

| Question | Decision | Why / tradeoff |
|---|---|---|
| Title or modes in the native bar? | Stable inline episode title; modes in a compact document strip. | Astra keeps document identity visible. Fable's segmented-title alternative is included in the study for comparison. Do not assume title, subtitle, segments and search all compose together in Exact. |
| Passage or arbitrary time span? | Begin with one passage editor, with source-qualified clip/range identity underneath. | Opus correctly includes overlaps, ranges, notes and future proposals. The model must accommodate these without forcing users to create named “moments.” |
| Multiple detail pages? | One passage work surface for performances, direction and timing; precise forms may be sheets. | Avoid a Takes → Direction → Timing stack. A truly substantive comparison may later need its own destination. |
| Playback on entering detail? | Continue the active episode without seeking, pausing or changing its bounds. | Reject silent playback rebinding. Inspection and audition have different consequences. |
| End audition? | Restore the parked episode position **paused**, with explicit Resume. | Astra's return contract prevents surprise autoplay. Native Back follows the same cleanup only after a completed pop. |
| Transport in the library? | Retain a labeled mini transport while an episode is active. | Library browsing does not itself activate another document. This differs from Fable's recommendation to hide it on Shows. |
| Review traversal? | Review is a destination; Previous/Next replaces the current review detail. | Borrow Astra's queue behavior without making it the primary home. Do not build an ever-growing Back stack. |
| Moving speaker/time in the bar? | Keep the bar about the viewed scope; put the live audio target and time in the transport. | Avoid competing locations or changing title geometry during an edit. A stable passage subtitle can show source/take and bounds. |
| Paused marker anchor? | Preserve the shipped rule: explicit review range if present, otherwise playhead. | All reviews suggest paused focus as a possible rule; changing it silently would contradict the current contract. The study labels the rule. Any later change needs explicit design and migration checks. |

Apple's toolbar guidance supports clear titles, standard navigation and deliberate
use of limited bar space. Its tab-bar guidance treats tabs as peer sections. These
support the platform choices; the audio return behavior is our product decision.
[Apple Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars),
[Apple Tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars).

## Surface responsibilities

| Surface | Owns |
|---|---|
| Native navigation bar | Viewed scope, one Back path, Review, More; search when invoked. Show cast/settings live above the episode. |
| Document strip | Listen/Arrange, with no stack entry or playback change. Local Arrange controls appear with the timeline. |
| Episode score | Readable speech and truthful source envelopes, focus, notes, overview and explicit Play here. Imports work with clip/source/time when no transcript exists. |
| Passage detail | Before/selected/after dialogue, pinned current take and candidates, model-supported direction, gain/timing, adoption consequences. Unsupported provider controls must not become fake sliders. |
| One transport | Named playback target, time, play/pause/resume, seek, Locate, Fix/Praise. Frequent actions stay reachable at the bottom. |
| Review / History routes | Notes and delivery receipts / reversible audio revisions and activity. Visiting a note is not evidence it was addressed. |
| Sheets | Send preflight, Export, precise range, Import and other short scoped forms; dismissal cancels uncommitted form changes. |
| More menu | Outline, Find, History, Export, return to start and less frequent editing operations. |

On Mac, the same model becomes a collapsible library at left, score in the center
and the passage component at right when wide. Narrow windows push the detail.
Use native title/toolbar projection and discoverable menu/keyboard actions. This
review does not establish that Exact's split projection or shortcuts behave as desired.

## Navigation and audio contracts

1. **Identity belongs to the document.** Route state carries show/episode plus stable
   passage/clip, note, receipt or revision identity where needed. A time-span link
   includes source/revision context. Hydrate and validate before enabling edits.
   Missing or stale audio gets an explicit recovery state. An internal route is not
   automatically an OS universal link, authorization mechanism or synchronization model.
2. **Focus, playhead and range remain separate.** Opening or focusing a passage never
   seeks, in either playback state. Play here and transport seek are explicit.
   Listen/Arrange preserves the same focus, range and audio session, with separate
   viewport bookmarks. Locate reveals what is heard in the current representation.
3. **Normal Back preserves listening.** Restore the score's reading anchor, selection
   and local timeline window. Playback continues at its advancing position. Back
   does not adopt, undo, send, publish or start playback.
4. **Audition has one owner.** An explicit source preview parks episode position,
   names the target and takes over the same playback owner. End audition restores
   the episode paused. A completed Back leaving the audition's scope does the same;
   a cancelled interactive swipe changes nothing. Next review item stops the old
   audition without starting the next. Until contextual audio exists, say **Preview
   full source**; neighboring text is not proof of neighboring audio playback.
5. **Markers preserve what was heard.** During episode playback, Fix and Praise use
   playhead source context; paused, use an explicit review range or playhead. Show
   the captured anchor. Preserve take/source, offsets, quote when available and
   listening revision through later edits. Disable marks during candidate auditions
   until their anchors are supported. Overlaps need the audible source set; do not
   invent a single speaker or word alignment.
6. **Browsing is not activation.** Keep the current episode labeled while browsing
   Shows. Explicitly opening another saves/archives the old document, ends its
   playback and activates the new document paused at its saved place. Drafts and
   view state are episode-owned. Restore the last episode on launch with real parents.
7. **Audio edits and external facts differ.** A gain gesture is one history step;
   Back is no history step. Use locally, Publish and Send are separate. Send stores
   exact note versions in a durable receipt; comment edits become changed-since-send.
   Restoring audio history does not unsend a review or reverse paid generation.

## Exact feasibility boundaries

The local Exact contract guide documents native `header` projection, segmented
header titles, search and menus; see `vendor/exact/docs/contract-for-agents.md`
around 2207–2343. Root sibling content and Mac/tab projection are documented around
3365–3405. These are starting points, not runtime results for our proposed composition.

No direct Contract word was found for a native iOS bottom toolbar, undimmed sheet
detents or a navigation-title menu. Native tab accessories require the documented
native-code hatch. None is necessary for the chosen design. Mac menu/shortcut
syntax should be checked and exercised rather than described as unavailable.

The highest-risk unknowns are a root transport during completed/cancelled native
Back, cold route reconstruction, split-detail state, and timeline drags near the
left-edge Back gesture. Do not attach audition cleanup to a tentative navigation
event before establishing its cancellation semantics.

## Implementation slices and functionality gates

Each slice ends with working checks on iPhone and Mac. Keep changes small enough
that a failed check identifies the responsible layer; repeat audio parity tests when
playback ownership or edit scheduling changes.

| Gate | Work | Must pass before continuing |
|---|---|---|
| N0 — header projection | Clean semantic headers, inline editing titles, one native Back, scoped Export presentation. | Actual native bar inspection, one Back on Export/Connection, long titles/largest text, keyboard and sheet dismissal. No claim that header cleanup created previously missing bars. |
| N1 — document identity | Show/episode parents, stable detail routes, episode-scoped drafts/view state and cold hydration. | Two episodes offline; reopen a passage/note after restart; missing-source recovery; stale route cannot act on the newly active document. |
| N2 — continuous shell | One root playback owner/transport, focus without seek, keep listening through navigation, viewport restoration. | Play → Passage → Review → Shows → return; one audible stream and one accessible transport. Completed **and cancelled** interactive Back preserve the defined audio state. |
| N3 — local editing depth | Unified passage surface, neighbor context, local Arrange, insets and numeric alternatives for trim/move. | Edge trim versus Back gesture on UIKit; one gesture/one undo; short turns/overlaps and 600-passage fixture; largest text, VoiceOver and keyboard alternatives. Stop if gestures conflict. |
| N4 — audition return | Explicit isolated source target first; contextual A/B only after real audio support. | Park/resume exact position, finished and cancelled auditions, completed/cancelled pop, cached offline adoption, missing reference cannot substitute new audio, notes keep heard take after undo. |
| N5 — review and time machine | Addressable review/history, replace-in-place queue traversal, sheets and exact send receipts. | Send/edit/offline reopen; original package unchanged; notes remain bound after replacement; restoring audio does not send or publish. |
| N6 — desktop and release | Wide split/narrow push, native toolbar/menu actions, same document semantics. | 700/1000/1440-point windows, Back/Forward, focus restoration, keyboard; rerun native interactions and relevant audio/export parity. Physical-phone gesture/latency checks remain explicit. |

N0's native bars/menu/Export slice is shipped in build 8. Begin N1 next. Do not compress all route, playback and
identity changes into a visual rewrite. No new paid generation is needed to prove
navigation; keep using bundled/cached Maya/Eli material for these checks.

## Study validation and limits

The study passes headless workflow checks for playback across navigation, heard
speaker marker anchoring, audition return, library continuity, exact send snapshots,
local adoption versus Back/Undo, one gain gesture, paused range, both bar treatments
and search. It has no horizontal overflow at 320, 390 or 728 pixels and makes no
network requests. Parent inspected dark phone and light desktop-width renders.

It demonstrates the proposed grammar with four bundled passages. It does not
validate UIKit bars, edge swipes, system sheets, sound, source alignment at overlaps,
persistent storage, offline hydration, large-project performance, native accessibility
or delivery. Its simulated comments and history exist only until the study reloads.
