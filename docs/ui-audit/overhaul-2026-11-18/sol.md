# Sol: Audio Studio UI and navigation overhaul audit

Date: 2026-11-18. Report only; no app, test, SDK, build, driver, provider, deployment, process, index or commit changes.

## Conclusion

The app needs a workflow and ownership redesign. The current UI is a large editor shell with many auxiliary routes attached to its overflow menu. A single global transport and a single mutable active document are projected into almost every screen. Phone and desktop use different selection rules, while navigation repeatedly constructs and conditionally removes route content. These choices explain the reported disorientation even when the underlying edits and route-state tests pass.

The smallest credible overhaul is an app-level Library / Work / Settings structure, a clearly scoped episode workspace, a single explicit selected clip identity, stable retained navigation roots, and transport presentation chosen by screen context. Existing audio, history, receipts, provider safeguards and document persistence can stay behind those new boundaries. Cosmetic menu rearrangement will not resolve the reported problems.

## What I inspected

Read `studio/AGENTS.md`, `app.json`, the complete route/view/action structure in `app.contract`, `app.ts`, navigation and listening helpers, workspace and playback-index projection, episode project identity, relevant contract tests and `service/navigation.test.ts`. Read Exact's `start-here.md`, `recipes/navigation-stack.md`, `list-rows.md`, `responsive-columns.md`, and the native route and safe-area sections of `contract-for-agents.md`.

Viewed the current `navigation-n9-*` evidence set, including main editor, passage/header/menu, keyboard, real long recording, mix/solo, transcription, pronunciation, music, retention and voice workshop screens on both platforms. These are prior captures, not fresh proof of the current working tree. The parent is collecting fresh UI flows. The captured main phone editor already shows a 132-point bottom transport, an icon-heavy header with no visible episode title, and a selected/playing detail section competing with the timeline. Research, settings-like storage and the Voice workshop all carry the same episode transport. Desktop support screens abandon the workspace sidebar and become narrow centered forms with an unrelated full-width episode player below.

## Source causes and confidence

### 1. The first passage before the selected passage is authored behavior

At `app.contract:3355`, the compact Arrange view filters `workspace.clips` with `c.id == selected or c.id == playingPassage`. It preserves workspace order. At playhead zero, `playingPassage` resolves to passage 1, even while paused, because the playback lookup maps position to a passage; it does not mean audio is currently playing. Selecting passage 3 therefore renders passage 1 before passage 3. The section itself says “Selected and playing passages,” but neither entry is given a sufficiently explicit role. This precisely explains the user's description without requiring an asynchronous bug.

Fix the presentation contract: one selected passage summary immediately follows the timeline, or selection opens the passage destination on phone. If a separate now-playing reference is useful, make it a small explicitly labeled reference in the transport, never a competing full passage detail above selection. Selecting a clip must not seek; Play from here is a separate command.

There is a second identity weakness: `focusedClip` at 1004 uses the route clip on compact screens and global `selected` on wide screens. Deep-link focus is copied by the deferred `restoreRouteFocus` task at 1031. Thus a wide `/passage/3` route can initially read global selection 1, and a resize changes the authority for identity. Resource-backed waveforms are used directly without consistently checking the returned clip ID against the current target. These are source-supported transition risks; fresh frame captures should determine whether they visibly flash in this build.

### 2. Back and Library rely on several navigation mechanisms

`follow` at 2243 repeatedly calls `go` to synthesize Shows, Show, Episode and selected intermediate parents. Some commands call `follow`; others directly use `go`, `replace` or `back`. `browseShows` at 1071 saves listening place and pops to the root through `go`, with special logic for an `actions` sheet. `editPassage` / `comparePassage` go to the episode root on desktop but push the passage route on phone. `openProduction` first mutates the shared active draft, then navigates after completion. Cloud episode opening likewise activates before routing; cached episode selection routes first and activates afterward. These paths provide different loading and transition behavior for equivalent user choices.

Exact's documented `open` already creates the declared route chain for deep links; its keyed `stack(nav)` keeps covered screens mounted. The app instead manually assembles chains and further gates wide workspace rendering with `e.id == workspaceTop` at 3115. Covered home/performance/review route roots disappear when another workspace route becomes top. Returning rebuilds their visible subtrees. This is the opposite of the retention benefit of `for e in stack(nav)`. It is a credible source of Back scroll/layout jank, especially with large lists and independent panes.

Changing the active project also replaces every route belonging to the previous episode with an “Open episode” fallback, because route visibility is coupled to the one global `project` / `workspace` / `listeningLoadedSource`. Project, workspace, listening restoration and asset validation arrive separately. Even a local episode switch must pass all four gates before stable content returns. Do not weaken ownership checks; make route loading and active editor ownership explicit and atomic from the UI's perspective.

### 3. Lists deliberately discard native navigation affordances

Shows at 3081 renders sections containing an “Episodes & show” button and every episode directly underneath. Show detail at 3100 repeats those episodes. Desktop's workspace sidebar repeats a third library. Both main lists use `appearance="none"` and navigation buttons rather than row links. They have no search, meaningful empty state, sort/filter affordance or clear distinction between drafts, ready recordings and cloud work. Section headers are show names, but the actual navigation row is a generic label. That is weak information architecture and weak platform row behavior, independently of scroll performance.

The desktop shell appears at 1100 points; below that it disappears wholesale (`wide`, 2051). Every accessibility text-size setting also forces compact layout. The 216-point library plus 360–560-point inspector creates a sharp layout transition. Prefer explicit pane collapse and disclosure rather than changing the entire navigation language at one threshold.

### 4. The transport is global in layout and semantics

At 4822 the sole visibility condition is `viewport.keyboardHeight == 0`. It appears on launch, unavailable episode, Shows, Show, script/cast production, service connection, provider keys, external agent credentials, receipts, storage, music and research, even when idle. Nearly every route reserves `bottom=transportSpace`, initially 156 points and later measured by `fitTransport`; changes in labels, errors, notices and preview state change the measured size and all route heights. The transport itself can scroll up to 32% of the viewport.

`transportEditable` only hides undo/redo. Fix/Praise eligibility depends on current mix readiness, not whether this screen is an episode listening context. The continuity tests explicitly require marking praise from Library. Many settings forms add a keyboard toolbar with episode Play, too. This makes document actions seem globally applicable and obscures which audio is controlled.

The transport is an absolute sibling outside every route with `bottom=0`, ordinary 8-point bottom padding, and no `var(--exact-safe-area-inset-bottom)` protection. Exact's docs distinguish route automatic safe-area clearance from an outside-route sibling: the route is cleared by the host, but an outside-route box must use its own safe-area geometry. `env()` can remain zero under native auto viewport fit; blindly adding `env()` is not enough. The sibling must clear the actual container bottom inset, and the route must reserve only the transport's occupied content space once. Current screenshots do not prove exact inset values, but the source lacks the needed ownership contract. Validate on a real home-indicator layout, landscape and keyboard transitions before calling this fixed.

### 5. Important functionality is buried and conceptually mixed

The episode menu at 3164 contains Library, service setup, repair, storage, transcription, pronunciation, generation parameters, music, clip mixing, quality, cloud state, agents, history, outline and export. These are primary destinations, maintenance actions and clip tools in one ungrouped sequence. The passage menu repeats episode-scoped quality/music and show-scoped pronunciation alongside generation and mix controls. Moving to a native-looking popover only changes the container; the discovery problem remains.

The Inspector at 4881 puts gain, source peak, future-generation direction, trim, split, duplicate, remove and current-take metadata in one long column. Choosing Performance versus Timing does not fully separate these tools: TimingEditor is always included in Inspector. Compare takes expands a substantial nested workbench ahead of that same inspector. Users must scroll past unrelated editing domains, while navigation labels sometimes call the same thing Listen/Arrange and elsewhere Performance/Timing.

There is also scope leakage: the pronunciation page says “the show's spoken vocabulary” but hangs under an episode route and offers a generic “selected passage” audition. Music placement uses the global playhead, which is not prominent beside the placement form. Provider receipts can refer to another episode while the bottom player continues to show the last active episode. These need explicit owner names at the point of action.

## Proposed coherent architecture

### Application destinations

Use three stable application destinations: **Library**, **Work**, **Settings**. On phone these are native root tabs with separate retained stacks; on desktop they are sidebar destinations. Each destination has a meaningful title. Do not place root navigation behind an overflow menu.

Library opens **Shows**. A show row has its name, episode/draft count and concise availability status; the whole row navigates. A Show screen has **Episodes**, **Drafts**, and a visible **Show settings** link. New episode is a clear primary action. Episodes distinguish downloaded edits, cloud-ready recordings and generation still in progress. Rows expose title, status and useful secondary metadata. Search and native row selection matter more than decorative cards. Empty and offline states offer one appropriate next action.

Work is a cross-show task queue with pending, needs attention and completed filters. It owns provider work, billing receipts and long-running research/generation/transcription task status. A task opens its receipt and then its episode or result through an explicit link. The parent episode identity stays visible. Never silently activate a different episode merely to inspect a receipt.

Settings owns service pairing, provider credentials and limits, external agent connections and device storage. These are grouped forms and lists. Voice Library belongs at show/cast configuration, with a visible route from show settings; provider-specific workshop operations can be a child there. App settings must not show idle episode transport or audio keyboard actions.

### Episode workspace

Use **Editor**, **Review**, **Resources**, **Activity** as visible episode destinations. On phone a compact labeled section control or episode home list can expose these; do not cram four text buttons beside Back and overflow in the native navigation bar. On desktop an episode navigation column can coexist with the Library sidebar or replace it at medium widths. Keep the episode name and a visible return-to-show affordance.

Editor contains Listen / Arrange as two views of one editing context. A phone selecting a passage shows exactly its summary and a prominent Edit passage action; opening it produces one passage detail screen. Desktop selection updates one stable inspector beside the unchanged score/timeline. Give passage detail clear **Performance**, **Timing**, **Mix** tools. Performance owns takes, delivery instructions and model controls; Timing owns trim/move/split; Mix owns volume/fades/ducking/role. Keep the current passage speaker, excerpt and interval at the top of each tool. Destructive or uncommon actions can remain in overflow. Import and Export are visible editor actions, not footer discoveries after the last score row.

Review owns the note list, note detail, package preflight and delivered packages. The list should not automatically insert the last note's full editor above all rows. A new Fix/Praise opens or focuses its note detail with captured audio clearly named; Back restores the note list scroll. Package send remains explicit. Note transport controls the captured reference only after the user requests it.

Resources has visible cards/list rows for **Transcript**, **Pronunciation**, **Music** and **Audio check** with last-result status and next action. Transcript and audio-check results link directly to an offending passage. Pronunciation maintains show ownership while clearly naming the episode/passsage being auditioned. Music includes an explicit insertion position and target episode adjacent to Place; selected result, license and source preview remain together. Results and long lists should replace explanatory paragraphs with concise task-oriented headers and expandable supporting information.

Activity separates **Audio history**, **Agent proposals** and **Cloud versions**, each with its own retained list/detail stack. Proposal and version comparison use the same A/B interaction vocabulary and show before/after, owner, revision and acceptance action together. Accepted proposals link to their history event. Approval rules are a settings sheet from proposals. Task receipts link to Work; they do not duplicate a second navigation hierarchy hidden under Agents. Existing retained evidence and explicit approval semantics should survive intact.

Script preparation becomes **Draft editor**, titled with its episode draft, entered from Show → Drafts. Script, Cast and Generate are visible steps. Cast is explicitly shared show configuration; draft overrides identify themselves. Avoid nesting another Shows & episodes browser with show and draft pickers inside a screen already under those owners. The existing production resource can still serve the data initially; the UI no longer makes its globally selected show the navigation authority.

### Transport presentation rules

| Context | Presentation |
| --- | --- |
| Episode Editor / passage | One full editor transport, stable height; position, Play/Pause, scrub/skip, selected range; Fix/Praise secondary; undo in editor toolbar/menu |
| Episode Review while listening | Compact episode player or explicit captured-reference audition; clear audio owner and Return to episode |
| Quality / transcript / music / pronunciation / proposal / history / sync comparison | Local named audition controls; shared engine, one active audition; expand transport only while a preview is active |
| Library / Work / Settings / Draft / unavailable route | No idle editor transport; if episode audio continues, optional single-line mini player with episode title, Pause and Open episode; no Fix/Praise/undo |
| Sheet / keyboard | Sheet owns its controls and Done; show audio controls only when central to this sheet's task |

One audio engine does not require one universal toolbar. Preserve audio continuity when intentionally browsing; transport visibility and engine lifetime are separate. A single central preview manager can retain the parked episode position and enforce one active audition without projecting editing affordances into settings.

## Minimal implementation boundaries

1. **Presentation policy and shell**: add pure route classification / screen ownership helpers and small app-shell, editor-toolbar and mini-player components. Remove unconditional route-wide transport reservation. Scope keyboard audio controls. Correct safe-area use at the component that owns the bottom edge. Do this before tuning individual screens.
2. **Canonical navigation**: define root destinations and episode sections in the route table. Use one explicit API each for canonical/deep-link open, ordinary push, sibling replacement and Back. Use Exact's declared ancestry instead of manually synthesizing every chain in `follow`. Keep retained route roots mounted; route-local screen components own list scroll/query state. Desktop may reuse a stable workspace shell with route-selected pane content rather than remounting the full workspace for every detail. Both approaches must preserve native controller identities.
3. **Selection**: represent episode-plus-clip identity once. Route identity wins when a route contains a clip; editor home selection is per episode. Derive it synchronously for both widths. Validate missing selection explicitly. Distinguish selection, playhead passage and audition target. Render selected detail only; check every clip-bound resource owner/ID before drawing it. Keep source/revision guards in mutations.
4. **Library and Drafts**: replace repeated plain buttons with native navigable rows and true grouped forms. Have one show/episode browser. Keep row ownership stable across asynchronous activation and show a single target-specific loading state, not a mixture of previous document content and fallback routes. Add explicit empty/search/offline states.
5. **Feature destinations**: relocate existing view blocks with minimal data changes into Resources, Activity, Work and Settings; split the Inspector into actual tools. Preserve audio algorithms, storage formats, receipt semantics and provider authorization behavior. This is the main legitimate view rewrite; avoid unrelated SDK changes or compatibility work.
6. **Acceptance tests**: replace assumptions that encode the broken UI; add actual visible-node, frame, scroll and transition evidence. Retain service tests for ownership and edits, but stop treating them as UI signoff.

This can be staged in separate patches, but a release candidate should include all six boundaries. Fixing only selection or transport leaves the original discovery/navigation complaint unresolved.

## Why passing tests missed this

`continuity.test.contract` explicitly asserts that global transport exists and Fix/Praise work while browsing Library. That test enforces the problematic design. It should instead test continued engine playback plus the context-appropriate mini player and absence of editing actions. The test called “one transport” conflates engine ownership with toolbar placement.

`navigation-guards.test.contract` repeatedly asserts stack length 3 and internal `selected`, but does not show what is first below the timeline, whether the inspector flashes the wrong clip, whether Back restores the same list position, or whether repeated details produce a stable native transition. A test can pass while the UI clearly renders both passage 1 and passage 3.

Tree presence is insufficient: Exact explicitly retains hidden and inactive routes in the tree. Shared test IDs such as `workspace-menu`, `line-1`, `performance-panel`, `volume`, `audition`, `note-notice` and common scroller IDs occur across retained route instances. Tests must target the active visible context or use route-scoped IDs and validate their frames. A successful driver tap may reveal/scroll an offscreen control that a person cannot initially discover.

The N9 screenshots mostly exercise fixture passage 1 and settled destinations. They are useful proof of content rendering but weak proof of a real selection change. The long-recording capture still begins at passage 1. The generic responsive recipe's tree-presence tests likewise prove existence, not usable pane widths. Settled static images cannot certify Back smoothness, loading transitions or safe touch geometry.

## Required actual UI acceptance gates

Run on iPhone portrait and landscape, iPad compact/wide, macOS at medium and wide window sizes, and accessibility text. Use a long realistic project and at least two shows with two episodes each; titles should repeat across shows to expose identity mistakes. Parent should retain fresh screen recordings or sequential screenshots plus active native/UI trees. No provider calls are needed for these gates; use cached results/fixtures.

1. **Selected identity at every frame**: pause at passage 1, select passage 3 in Arrange, then passage 2, then a passage hundreds of rows away. First selected-detail heading, excerpt, waveform and enabled editing target must all name that clip. Passage 1 must never appear ahead of it as a competing detail. Capture immediately after touch, during loading, and after settle. Editing gain affects only that clip. Repeat via score, outline, deep link and resize across 1100 points.
2. **Back means the visible parent**: scroll Shows → Show → Episode → passage → Mix; Back returns one visible level at a time with previous scroll offset, selection and title restored. Repeat by native Back button, edge swipe, sheet swipe-down and Mac Back. Repeat editor ↔ Review ↔ note ↔ package and editor ↔ Activity ↔ proposal/history/version. No blank frame, unrelated title or old episode detail may appear. Cancel an interactive Back gesture and confirm the editor stays usable.
3. **Library access and return**: from each episode section, Library/Show is reachable without overflow. Return to a prior long list preserves its query and first visible row. Choosing a different episode never shows the previous episode's inspector, error or notes under the new title. Rapid alternating cached selections leave the latest intended episode visible. Missing audio shows a targeted recovery state and leaves the library navigable.
4. **Native list quality**: actual finger scroll of long Shows/Episodes/Work lists; full-row press feedback and disclosure, stable title/search collapse, no nested scroll trap, no “Episodes & show” duplication, no layout jump after async status refresh. Verify row hit targets and visible name/status hierarchy at largest text size. Record the first visible row before/after a round trip.
5. **Transport context**: visit every route class with playback stopped, playing and preview active. Settings, providers, connection credentials, storage, Draft and idle Library must not show the full editor toolbar or Fix/Praise/undo. If playback continues during browsing, a mini player identifies its episode and pauses/returns correctly. Start a research/voice/music preview and prove it controls that preview, then restores the parked episode position. Only one engine plays.
6. **Safe area and keyboard**: inspect full device frame including status bar, navigation bar, home indicator and software keyboard. Bottommost control's visible and tappable frame must clear the home indicator and landscape side insets. Last list/form control scrolls fully above the player or keyboard, without double padding. Focus/blur provider and numeric fields: no idle episode Play appears in settings keyboard accessories, no title/content jump, no detached bottom gap. Test sheet detents separately because their inset owner differs from the root.
7. **Feature discovery**: from Show/Draft, find cast/providers/generation; from episode, find transcript/pronunciation/music/audio check, review/history/agents/cloud state and export using visible destinations. These should be reachable in one or two deliberate choices without overflow hunting. Overflow contains only secondary commands. Capture the navigation labels themselves, not merely the destination after a test-ID jump.
8. **Task/results ownership**: open a Work receipt for episode B while episode A was last active; title and content identify B, player behavior remains explicit, Back returns to the same Work filter/scroll. Research result opens its source item; transcript/quality result opens the correct passage; music insertion shows target time before Place. Review note audition identifies captured revision rather than implying current mix.
9. **Workspace productivity**: on desktop, switch selected passages, Review, Resources and Activity while retaining score/timeline scroll and a stable editor shell. At narrower sizes, collapse panes rather than compressing all controls or dropping context. Passage tabs genuinely change tool content; no full trim form below Performance, no unrelated generation direction below Mix.
10. **No test-id-only signoff**: every gate needs visible title/owner assertions, active control frame checks and human-readable captures. For selection/Back/keyboard gates include transition frames, not only `clock settle`. State assertions support those observations; stack length alone cannot pass a UI gate.

## Remaining uncertainty for fresh capture

The exact duration and visual form of wide deep-link selection flashes, native controller churn on `workspaceTop`, and bottom safe-area overlap require live transition evidence. The selected/playing ordering, overflow concentration, unconditional transport, list duplication and mixed Inspector domains are definite source behavior and visible in prior evidence. None should be dismissed because a fresh settled screenshot looks tidy.
