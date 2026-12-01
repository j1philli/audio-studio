# Astra — navigation as a return contract for spoken audio

Independent design review · 2026-11-16 · no implementation

**Recommendation:** make Show → Episode the native navigation hierarchy, keep Listen/Arrange as two representations of one document, and use a passage detail route to enter a bounded editing context. The useful invention is a reliable return from an audio detour: inspecting, auditioning and changing a performance must not erase where the listener was working. The navigation bar names the scope of work; it is not the playback console.

## 1. Diagnosis and evidence limits

I read the current `studio/app.contract`, `studio/app.ts`, `studio/listening.ts`, `studio/AGENTS.md`, Exact's start-here guide and targeted native projection documentation, the audit README and my previous report. I inspected all four supplied `nav-review-*.png` captures, the three workbench captures, and the real iOS build-6 Listen capture. I did not operate a device, run verification, make audio/provider requests or change implementation.

| Evidence | Finding | Design implication |
|---|---|---|
| **Observed:** latest native home has an inline episode title, Library and service settings; Listen/Arrange, Review and History occupy the next row. | The native bar already exists. Adding another bar would solve the wrong problem. The app puts document ownership, representation, work delivery and history beside one another without a clear hierarchy. | Give the native stack ownership and bounded detail; keep representation local. |
| **Observed:** Library opens “Shows & episodes” with show/draft selectors, Script selected and New/Save in its bar. **Source:** `/production` has all three panels. | The library destination is actually a preparation form. A listener goes down into the episode's supposed parent. “Save” means cloud preparation although local drafts autosave. | Show lists and episode lists should precede the episode. Call the cloud operation “Prepare cloud draft,” in preparation context. |
| **Observed:** Export has native Back and another Editor button, plus a large title. **Source:** its header has a button that navigates to home and no modal presentation. | Two exits express different navigation operations. Export spends more hierarchy than its bounded task requires. | Native export sheet, one close action, explicit file creation and share. |
| **Observed:** Review outbox retains transport; the empty state clearly distinguishes local review. **Source:** receipts/pending payload/versioned notes are now persisted. | The prior audit's “transient delivery only” finding is outdated. This is a useful durable destination, but its relationship to the episode should be explicit. | Episode-owned outbox with addressable note/receipt details; no global assistant mode required. |
| **Source:** seven flat paths, including `/takes` and `/performance`, carry no episode/passage identity. `stack(nav)` preserves mounted entries, but selected passage and project are root state. | A route address cannot independently identify the performance it displays. A mounted route is not a durable document identity. | Parameterized routes plus document hydration and identity guards, not merely new labels. |
| **Source:** `pickLine` seeks and sets a review range when paused; while playing it only selects and turns Follow off. `showPlayhead` forces Listen/home. | “Inspect” changes meaning depending on playback. “Show current passage” also changes representation. | Focus must not seek in either playback state; Locate should reveal in the current representation. |
| **Source:** `openTakes`/`comparePassage` pause the session; previews play a full isolated source before timeline trim/gain. | Takes are still a destination detached from pacing. | Give passage detail neighboring dialogue and an explicit audition target. Contextual A/B is future work, not a native-bar feature. |

The workbench captures show local range geometry, precision controls and a long synthetic score. `workbench-phone.png` is Mac at phone dimensions, **not UIKit evidence**. The synthetic hour capture establishes that content is displayed, not acceptable physical-iPhone performance. The first iOS workbench report's 18/20 and overlaps precede the correction pass. Current source includes viewport clipping, inspector bounds and larger accessibility geometry; I have not verified their effect. Milestone B is unreleased; streaming parameter continuity, undo coalescing and export parity remain under functional verification. Build 6 is the published baseline.

**Change from my previous opinion:** I still support the spoken score, but no longer recommend a detented sheet as the default home for all performance work. A 30–60 minute session needs room to read neighbors, compare, edit direction and inspect consequences. Native pushes are better for that sustained work; sheets are better for short, bounded operations. Also, the old integrity findings must not obscure the new receipts, anchors and show-owned drafts already represented in source.

## 2. Common grammar for both concepts

There are four different coordinates, and none should be hidden inside the title:

- **Source:** immutable asset/take and source offsets. A note can refer to an older source even if the current timeline no longer contains it.
- **Focus:** the passage/clip being inspected. Tapping text or a waveform selects it without seeking, paused or playing.
- **Playhead:** the current listening position in the active playback target. Only Play here, seek, audition or transport changes it.
- **Range:** an explicitly chosen interval with visible bounds and Clear. It does not arise merely from inspecting a passage. A review range and a trim boundary must have different labels and controls.

Keep Fix/Praise's source-anchored capture rule consistent: during episode playback capture what is heard; paused, use the explicit review range, otherwise the focused passage. Display the captured identity immediately. If a range is selected while playback continues elsewhere, show “Marking what you hear” by the review actions rather than suggesting the range is their target. At overlaps, capture the audible source set; do not manufacture a single speaker or word alignment.

A candidate/reference audition is a named playback target, never a second invisible player. Until candidate-note anchoring is implemented, disable Fix/Praise during that audition with a reason, as the current UI does. Preserve original-reference audition's current single-source limitation; a multi-source note must not get a misleading “Original” button that previews only one speaker.

## 3. Concept A — the episode with an editing depth

The native stack answers “which work am I inside?” The continuous score remains the main surface. Passage detail is a closer view into the same episode, not a separate takes application.

```text
LIBRARY / SHOW ROOT                  EPISODE DOCUMENT
┌──────────────────────────┐        ┌────────────────────────────┐
│ Shows                 +  │ [N]    │ ‹ Signal & Sound   Ep 12 ⋯ │ [N]
│ Search shows             │        ├────────────────────────────┤
│ Signal & Sound        ›  │        │ Listen | Arrange   Review 3│ [V]
│ Field recordings      ›  │        │ 24:00 ── overview ── 60:00 │ [D]
└──────────────────────────┘        │ Eli · 24:10   [2 notes]    │
            ↓                       │ “What changed when…”       │
┌──────────────────────────┐        │ truthful passage waveform  │
│ ‹ Shows  Signal & Sound ⋯│ [N]    │ Play here   Edit performance│
│ Search episodes          │        │ Maya · 24:17 …             │
│ Resume Ep 12 · 24:18   ›  │        ├────────────────────────────┤
│ Ep 12 · On this device › │        │ 24:18 Maya · Locate        │ [T]
│ Ep 13 · Generating     › │        │ −5   Play/Pause  +5 Fix Praise│
│ New episode           + │        └────────────────────────────┘
└──────────────────────────┘
```

**Annotations:** N = native navigation bar, V = compact document view/action strip, D = document content, T = persistent audio transport. The show list may use a collapsing large title and native search. The episode editor uses an inline title so its content geometry stays stable; no large-title collapse is needed while trimming. Episode menu: Find passage, History, Export, Episode details. The show menu holds Cast & voices and show settings. Connection setup belongs in library/settings context, not a prime episode bar item. Long episode titles remain available in details and accessibility labels; do not shrink typography to fit all metadata in the bar.

Listen/Arrange uses a native content segmented control, not root tabs. The visible Review action enters the episode outbox. History becomes a route instead of replacing the score behind `panel == history`. Show search is local library search; episode Find is text/speaker/time navigation, not semantic audio search. For imports lacking text, search only known names/metadata and provide Go to time.

```text
PASSAGE DETAIL — pushed from “Edit performance”
┌────────────────────────────────────┐
│ ‹ Ep 12     Eli · 24:10          ⋯ │ [N: scope, native Back]
├────────────────────────────────────┤
│ Listening in episode · Maya 24:18  │ [separate from focus]
│ Before: Maya “Did it feel…”        │ [context, not disabled filler]
│ FOCUS Eli “What changed when…”     │
│ [waveform]  Position / source trim │
│ After: Maya “At first…”            │
│ Current take · cached             │
│ Candidate 2 · cached · +0.8 s      │
│ Audition: Current / Candidate     │ [future contextual playback]
│ Context: with neighbors / isolated│
│ Direction draft …                 │
│ Use locally · +0.8s; later clips… │ [consequences before commit]
├────────────────────────────────────┤
│ Episode 24:18 · Locate             │ [T: same playback owner]
│ −5    Play/Pause   +5   Fix Praise │
└────────────────────────────────────┘
```

Opening this detail does not stop episode playback. An explicit audition temporarily parks the episode listening position and plays the selected target. The transport then says “Candidate 2 with neighbors,” with **End audition** returning to the parked position, paused; an explicit Resume continues playback. Back during audition stops that audition and restores the parked target/position without unexpected autoplay. Back without audition leaves episode playback advancing normally. It restores the score's viewport and focus, not its old playback time.

One performance surface contains candidates, direction and timing; do not push Takes from Performance from Inspector. Short precision entry can be a sheet. Local adoption and cloud publication remain separate explicit actions. Until contextual playback is built, keep the same detail architecture but label its existing action “Preview full source”; do not simulate neighboring playback with decorative rows.

**30-minute flow:** open the show's cached episode → resume → mark a Fix without leaving the score → inspect another passage while audio continues → edit gain → audition a cached candidate → use locally after seeing timing consequences → Back returns to the score's previous reading location → Locate returns to what is heard → Review opens the exact send package. This is a small, repeatable grammar rather than a new mode for every task.

## 4. Concept B — a review queue with a preserved listening place

This concept optimizes repeated problem-solving across an hour. The episode still has a normal score and Arrange; its Review destination becomes an ordered set of anchored stops. A user can work through ten notes without ten independent journeys back through the episode.

```text
EPISODE → REVIEW                    REVIEW STOP — pushed detail
┌───────────────────────────┐       ┌─────────────────────────────────┐
│ ‹ Ep 12      Review    ⋯  │ [N]   │ ‹ Review   Eli · 24:10        ⋯ │ [N]
│ Search notes              │       ├─────────────────────────────────┤
├───────────────────────────┤       │ 3 of 8 · Not yet visited         │
│ Unsent | All              │ [F]   │ Fix: “Response feels rushed”    │
│ 18:04 Maya · Fix        › │       │ Heard: Take 1 · revision 12      │
│ 24:10 Eli  · Fix        › │       │ Current: Take 3 · previous audio │
│ 26:11 Maya · Praise     › │       │ [Original] [Current location]    │
│ Deliveries             › │       │ neighbors / local waveform      │
│ Preview send package   › │       │ Edit performance / Arrange here │
├───────────────────────────┤       │ Comment …                       │
│ Episode 32:08 · Locate    │ [T]   │ Previous note       Next note   │ [W]
│ −5 Play/Pause +5 Fix Praise│      ├─────────────────────────────────┤
└───────────────────────────┘       │ Episode parked 32:08 · Resume   │ [T]
                                    └─────────────────────────────────┘
```

F = local filter; W = contextual work controls, not app tabs. Queue order defaults to timeline order, with invalid/previous references labeled. “Visited” is a local navigation fact, not “addressed by agent.” Next/Previous updates the current detail location without adding another Back level; native Back always returns to the queue with its filter and scroll preserved. A stable route must still identify the current note. Native title stays about that note's passage, not a rapidly changing playback timestamp.

The innovation is **two explicit places**: the listening place parked at 32:08 and the review stop at 24:10. Opening the queue alone need not pause. Starting Original/Current audition parks the episode and switches the transport target; Next stops that audition and never starts another automatically. Resume is a deliberate exit from the detour, not the meaning of native Back. Every stop can expose Listen/Arrange for its local region, sharing the episode's underlying edits and history. This is a scoped editing view, not a second copy of the episode.

Future agent proposals attach to these same stops with actual reported status, before/after context and accept/reject actions. A proposal must not automatically mark its originating Fix as satisfied. External MCP and a future in-app agent use the same identity/receipt model. Global chat, auto-generated chapters, inferred emotional sliders and word-level alignment are not prerequisites.

A send package is a bounded sheet from the queue: exact notes, versions, revision and source references, explicit Send, then immutable receipt. Pending delivery retries reconcile the saved package; newer edits remain unsent. Merely visiting a stop, closing a sheet or pressing Back cannot send, publish, accept or generate.

**Why this is strong:** it reduces repeated navigation for a producer reviewing many scattered notes or agent proposals. **Why it is not my first choice:** two audio places demand exceptionally clear target labeling, and a task queue can turn an expressive listening session into checklist administration. Start with existing notes, not an invented workflow/status taxonomy. This concept does not justify a permanent Review tab unless review across several episodes becomes a demonstrated daily need.

## 5. Preferred architecture and state continuity

Choose **A as the product spine**, with B's Previous/Next note traversal inside the outbox when needed. For 30–60 minutes and multiple speakers, continuity of dialogue matters more than optimizing note throughput. A keeps the editor useful for supplied scripts, generated speech and imported recordings without transcripts. B becomes more compelling when returned agent proposals dominate the workday; it should not define the initial home screen.

Persist state by stable episode/session identity: view, focus, source-qualified range, reading anchor, Arrange window/span, follow setting and listening position. Preserve local drafts independently of these view coordinates. Existing `listening.ts` persists only source/at/selected/mode; range, viewport and audition return state require additional modeling. Global `persist` values must not leak a range from one episode into another.

- **Back is navigation, not undo.** Save local drafts continuously; display save failures. Gesture cancellation must not commit timing changes. An explicit Apply sheet may discard its temporary fields on Cancel/swipe; an autosaved comment sheet should use Close, with swipe also preserving the text. Do not label autosave dismissal Cancel.
- **A completed edge swipe and a button Back must have identical audio cleanup.** A cancelled interactive swipe must leave the detail/audition intact. Validate when Exact calls the navigate/back handler before attaching destructive cleanup to it.
- **View switching preserves intent.** Listen ↔ Arrange carries focus, playhead and explicit range without seeking or adding Back entries. Reveal focus when switching; if Follow is enabled, reveal playback instead. Keep separate viewport bookmarks for the representations. Locate changes the viewport, not the representation or focus.
- **Library browsing does not activate another document.** Keep the current episode's mini transport labeled while browsing. Opening a different episode ends the old playback, archives/saves it, then activates the new one paused at its saved position. It must not rebind an old editor route to a new project.
- **Deep route examples:** `/shows/:showId/episodes/:episodeId`, its `/passages/:clipId`, `/review/:noteId`, `/deliveries/:receiptId`, and `/history/:revisionId`. These are proposed identity contracts, not existing paths. On cold open, hydrate and validate the document before enabling actions; recover the owner hierarchy for Back. A missing clip opens a useful unavailable/previous-source state, never a neighboring clip by index. A local-only deep link remains unavailable on another device until its data exists there; route support is not sync.
- **Long lists:** preserve a stable passage ID plus offset, not only scroll pixels. Do not assume a fragment scroll can reveal a virtualized row that has not mounted. Implement and verify a data-backed reveal path.

## 6. Responsibility and Exact feasibility

| Surface | Responsibility | Exact grounding / boundary |
|---|---|---|
| Native navigation bar | Owner/detail title; Back; sparse scope actions/menu; search for list destinations. Inline episode title; optionally collapsing large library titles. | Route's first-child `header`, semantic heading level, `navigationKey`, `navigationScroll`, header buttons, search and `popovertarget` menu already project to UIKit. No custom Swift bar needed. |
| Native stack | Show → Episode → Passage/Review/History; addressable context and return. | `routes`, `push`/`go`/`back`, `navigate`, `for e in stack(nav)`. Mounted routes preserve scroll; app must still own identity, loading, semantic bookmarks and cold-start reconstruction. |
| Document toolbar | Listen/Arrange; local zoom/focus/range tools in Arrange; review entry; scope-sensitive editing. | Native content segmented controls and normal authored action rows. A header tablist can project too, but do not replace the episode identity with segments just to save a row. A bottom action row is not automatically a UIKit `UIToolbar`. |
| Persistent transport | One playback owner, target/time, seek, play/pause, Locate, Fix/Praise. | Existing ListeningBar/root audio state are a foundation. Reserve layout space rather than overlaying the last passage. No claim of system Now Playing/background playback support from this review. |
| Sheet | Export, short precision form, send preflight, temporary new-episode inputs. | `navigationPresentation="modal"`, `navigationDetent="medium large"`, initial detent and grabber are documented Contract features. Use actual sheet routes, no painted bottom-sheet imitation. |
| Tab bar | Only genuine peer destinations used independently, e.g. Library and cross-episode Activity if later justified. | Root tablist projects to `UITabBarController`; separate stacks persist; Mac projects it to sidebar. Listen/Arrange are not such destinations. Do not add tabs to manufacture a desktop sidebar. |
| Contextual A/B | Temporary mix target with neighbors, return position and duration/trim consequences. | Application/audio work still required. Native navigation projection does not provide it; current preview is isolated source audio. |
| Advanced native behavior | Optional tab minimization/accessory; programmatic custom collapse behavior. | Tab `bottomAccessory`/`tabBarMinimizeBehavior` are explicitly not Contract words in the docs; require a native hatch. Neither is necessary here. Use ordinary projected bars and reserved transport space first. |

Primary local references: [Exact start-here](../../../vendor/exact/docs/start-here.md); [native controls, bars, routes, tabs and sheets](../../../vendor/exact/docs/contract-for-agents.md) especially lines 2233–2380, 3250–3495; [route/modal syntax](../../../vendor/exact/docs/card.md); [current contract](../../../studio/app.contract); [data operations](../../../studio/app.ts). Current source is authoritative for feasibility; these wireframes are design notation, not an HTML or native prototype.

**Phone accessibility and one-handed use:** keep frequent Play/Fix/Praise low; infrequent owner navigation stays in the native bar with edge-swipe as an optional shortcut. Remove the current persistent Stop-to-zero button from the compact transport; expose Return to start in a menu. Give Undo/Redo an accessible edit action group rather than consuming the time readout row indefinitely. Retain visible labels and at least 44-point targets. At accessibility sizes, let transport take two rows and allow content to scroll; never shrink speech or promise the entire current passage fits. Speak focus, playback target and source-reference status separately in VoiceOver; don't announce every playback tick. Provide numeric time/range fields and previous/next passage actions as alternatives to drag. Keep left-edge native Back gestures free of trim handles; inset interactive timeline handles and provide explicit alternatives. Keyboard appearance must leave the edited field and a clear dismissal path reachable.

**Mac adaptation:** the same semantic route header becomes the AppKit title/toolbar, with its native Back/Forward pair, menu and search. A wide document can expose show/episode navigation at left, score/Arrange centrally and the same passage detail at right; use Exact's list-detail/split pattern and bounded independent scrollers. Do not simply stack the full inspector below a phone timeline. A narrow window pushes the same detail as phone. Mac contextual selection must update the same stable detail identity without pushing hundreds of focus changes into Back history. Full keyboard access, discoverable shortcuts and parity in cached editing/export/history matter more than identical chrome. Sheets' detents are ignored on Mac; use a sensibly bounded form. Avoid pressable/custom title constructions that Exact documents as causing the whole Mac header to remain authored in-page.

## 7. Staging and frequent functionality gates

These are gates for the parent/implementation team, **not checks run or passed in this review**. Keep the current milestone-B native correction/verification separate from navigation acceptance.

1. **Identity before chrome.** Introduce stable owner/detail routes and document-scoped view state; keep existing audio behavior. Gate: open two episodes and return offline; restart at a passage deep link; unavailable source is explicit; unsaved draft failure is visible; no stale action targets another episode.
2. **Project existing native bars deliberately.** Show/episode lists, inline episode title/menu, one Back path, real export sheet. Gate on actual iOS and Mac: native bar controls are operable; long titles/largest text and keyboard remain usable; edge swipe, cancelled swipe and sheet dismissal agree with buttons; no duplicate Editor exit. Check each destination as it lands.
3. **Unify editing context.** Passage route/desktop detail, focus-without-seek, view/viewport restoration and one playback owner. Gate after each slice: focus a different speaker during playback and paused; switch Listen/Arrange; Back without audio jump; inspect while gain changes; one gain gesture yields one undo step; transport never targets a hidden player.
4. **Bounded audition, then contextual A/B.** First honest source preview with explicit return; then neighboring-dialogue preview and consequence summary. Gate: original/current/candidate labels remain correct after trim, ripple, replacement and undo; Back ends audition once; cached audition/adoption works offline; source unavailable does not substitute current audio; no unexpected cloud publish.
5. **Review traversal and future agent work.** Note detail and receipt routes, send sheet, then Previous/Next and later actual proposals. Gate: source anchors survive edits; next-note traversal does not grow Back history; send is explicit; retry preserves exact package; edited-after-send stays unsent; proposal status is not inferred from a delivery receipt.
6. **Long-session acceptance throughout.** Repeat the relevant navigation loop on short demo and 600-passage/60-minute fixture, with multiple speakers and overlaps. Confirm stable reveals, bounded memory and acceptable physical-phone response while audio advances; measure instead of declaring performance from screenshots. Export parity/offline history remain gates, not design assumptions. Do not require live paid generation to validate native navigation.

## 8. Objections and open decisions

A deep stack can conceal the document as easily as a sheet can. Keep only one passage work surface and a nearby neighbor context; do not nest separate timing, direction and takes destinations. Conversely, a giant passage detail can become today's inspector in a new container: prioritize audition and the active operation, with source precision disclosed on demand.

A permanent transport outside the episode makes ownership harder. Its title/target must survive library navigation, and opening another episode must be an explicit activation. If that cannot be made clear initially, pause on leaving the episode and explain it; do not silently let background state follow whichever library row is selected.

The previous audit's promise that current speech, all timing and every review action fit without scrolling is too absolute at accessibility sizes. Preserve essential actions and truthful labels; give the document the remaining space. Do not solve density by borrowing the navigation bar for continuously changing audio readouts.

Only three product questions remain consequential:

1. Is the dominant long-session activity uninterrupted listening with occasional corrections, or processing many agent-returned alternatives? This determines whether Concept B should later become a first-class entry rather than an outbox refinement.
2. Should an explicit End audition restore the parked episode paused (my recommendation), or resume the prior playing state? Back should never unexpectedly start playback; test the explicit Resume wording with producers.
3. When one source passage has been split into multiple clips, should performance adoption replace only the focused clip or offer replacement across all related uses? The route must name the clip, and the precommit summary must make the chosen scope unambiguous.

The strongest differentiator is not bespoke navigation chrome. It is being able to leave the listening flow to judge a performance, make a precise change, and return with the audio identity, reading place and creative context intact.
