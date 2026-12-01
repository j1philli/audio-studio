# UI and navigation overhaul — implementation record

This work replaces the original global editor/menu shell with an audio document hierarchy. It preserves the editing, generation, review, cloud and agent capabilities. The earlier N9 release report describes the previous interface, not acceptance of this redesign.

The overhaul is verified on source `7eb3b32f6f2382a0a6d88632aeefb77b2f3281ace3f89d2a6e53380fe584ff9e` (302 first-party files). The current development build is installed and launched on the iPhone 16 Pro. The [Mac development build](../../../.tools/releases/Audio-Studio-UI-overhaul-macOS.zip) is packaged and its extracted signature verified. The already-running owner Mac instance was preserved.

## Navigation and placement

| Surface | Visible work | Return behavior | Playback |
|---|---|---|---|
| Library | Continue editing, show list, search, New show, Settings | Native root | Named mini-player only while episode audio continues |
| Show | Audio, drafts, generating jobs, script/cast and voice library | Back to Library | Playing episode mini-player only |
| Episode | Edit, Produce, Review, Agents | Back to its show; sections replace one another | Full player in Edit; compact continuing playback elsewhere |
| Clip | Selected speaker/words/waveform, Performance, Timing, Mix, Takes | Back to the episode; neighbor visits replace the clip entry | Episode or explicitly named audition |
| Produce | Selected clip generation, bound script/cast, voices, music, pronunciation, import, offline files | Named tool returns to its invoking screen | No stopped editor player |
| Review | Notes, audio checks, transcripts, history, cloud versions | Note, delivery and comparison detail retain their parent | Explicit heard-audio/A–B audition, or continuing playback mini-player |
| Agents | Assistant, proposals, approval rules, background work and connections | Proposals and receipts retain their owner | Explicit proposal audition or continuing playback mini-player |
| Draft | Script, Cast, Generate | Back to its show | No stopped editor player |
| Settings | Generation service, providers and agents, device storage | Native Back to its caller | No stopped editor player; keyboard Done only |

## Resolved findings

- The Library and Show lists use native grouped rows with whole-row targets, status, ownership, search and separate draft/audio entries. Prepared jobs retain their identity and ready-audio action across lifecycle changes.
- An addressed clip determines the inspected speaker and editable fields at every width. Playing another passage does not silently replace that inspection. Full passage text scrolls; its fixed identity has a bounded excerpt.
- The episode sections are peers, so Back does not replay a series of section visits. Shared Settings, Voices and Background work preserve the invoking route. A selected clip remains addressable when a wide window narrows.
- The player is an ordinary sibling footer inside its native route. It does not reserve an absolute band under unrelated screens. Stopped browsing/forms have no player; continuing audio always has Pause/Return; keyboard accessories contain Done.
- Retained player metadata is scoped to its audition owner. Departing auditions cannot lend their label or time range to the underlying episode player.
- Delayed opening requests carry their route entry, URL, target and monotonic intent. The data layer checks current intent and document identity under the writer lock. Back, a newer open, or newer edits can invalidate a late activation while completed immutable downloads remain cached.
- Produce opens the canonical recording’s linked draft. A remote episode without a local draft offers an explicit copy of that episode’s script and cast, with local-copy wording and surfaced errors. It never guesses another draft. Cloud-only shows do not offer an invalid local creation action.
- Generate remains on its progress stage. Switching clip tools closes the take workbench. Background work and receipts have named destinations, and cross-episode receipts retain their episode/show context.
- The wide inspector no longer receives a zero flex basis. Its controls occupy an actual pane, and only one visible editing toolbar owns document Undo/Redo shortcuts. Modified Fix/Praise shortcuts are retained.
- Accessibility sizes and short viewports replace crowded segmented strips with native named pickers. All controls remain part of the same workflows.
- Timing and Fades & ducking mount their editable fields only after the addressed clip and revision have loaded. A previous clip's numbers cannot appear beneath the next clip's identity. Preview and Apply enforce the same ownership check.
- Retained native Back screens keep their layout but expose background control IDs. The current page alone owns canonical agent targets, including player buttons, catalog rows, local timeline handles and keyboard controls. A hidden ancestor cannot intercept a visible action.
- Scroll restoration and follow-playback run only while the active page contains the score. Locate targets the actual timeline on narrow screens rather than a removed passage-detail element. Provider pickers use a readable accent, and New Show leaves its explanatory footer out while the keyboard is open.
- Settings has an explicit Connect service action that saves pairing credentials and refreshes shows and provider readiness. Generate uses its native bar for Refresh, so returning from Fish sign-in has an obvious status/progress action. A successful connection does not require a finished recording.
- Audio-only return controls say End audition. The browsing mini-player's Open episode action still navigates to the editor; ending a comparison preserves the decision screen and restores episode audio ownership.

## Validation record

The source freezes and native logs are recorded under `.tools/ui-overhaul/`. Superseded or stopped runs are diagnostic evidence, not green acceptance. Astra and Sol’s independent reports and portrait visual reviews are in this directory.

- Data suite: 357 passed, 7,220 assertions; TypeScript passed.
- Frozen-source full Mac regression: 75 passed, zero failed, three iPhone-only checks skipped.
- Frozen-source strict iPhone verification: 75 passed, zero failed; no layout, contrast or runtime-call findings. All 77 visited screen states fit the largest accessibility text size (53-point body). The two compiler notes concern platform-owned appearances and are not app findings. Desktop-sized test viewports scaled onto the simulator are not treated as physical-phone target-size evidence; actual portrait and landscape captures provide that evidence.
- Twenty-six native service-backed workflow cases passed across both platforms, including the new Maya/Eli script-to-episode check. The earlier approval-driver failures and their explicitly addressed reruns remain in the logs. Per-case source freezes and results are recorded in `.tools/ui-overhaul/accepted-workflows.json`.
- Race, navigation and repair probes also cover Back during opening, newer edits during delayed downloads, and same-document preservation.
- Actual portrait captures show clip 2’s Eli text/waveform and clip 3’s Maya text/waveform independently of a 0:00 playhead. The captured 44-point player controls end near y=832 in an 874-point screen, clear of the bottom safe band.
- Native Back was exercised through Clip → Episode → Show → Library, Settings → Library, and section replacement. The recording and native frames are retained with the captures.
- On the final build, a cancelled edge gesture stayed on Eli's addressed clip at a 0:00 playhead. A completed swipe returned to the episode, then native Back returned to Signal & Sound and Library, with one Back control at each nested level and none at the root. [Selected Eli clip](clip2-final-ios.png) · [Current show](show-final-ios.png)
- The wide before/after captures expose and correct the collapsed inspector. Targeted native checks cover keyboard editing, deletion and narrowing an addressed clip.
- Post-correction focused native checks passed: Mac 4/4; iPhone 3/3 plus the Mac-only short-window check skipped. These include first-use creation, Review Pause, take-workbench dismissal, a single short-wide workspace picker and first-paint mix-field ownership.
- Actual landscape geometry preserves a visible timeline and a compact player above the bottom safe band. The Settings capture includes the real software keyboard and Done accessory without borrowed playback controls.
- The playing Library mini-player was inspected beside native bottom search. Its Pause target is 44 points tall, the player and search are separate, and an actual Pause removes the player. [Playing Library](library-playing-final-ios.png) · [Keyboard form](new-show-keyboard-final-ios.png)
- The frozen iPhone 16 Pro development build has been installed and launched over Wi-Fi without removing app data. The Mac development archive is signed and packaged separately from the earlier N9 interface.
- Repeated-selection checks completed twenty removals each on a 100-clip project and a 1,950-clip, 451-state hour fixture. Every selection retained depth four, completion returned to depth three, and undo/redo and history remained correct. These ran alongside iPhone verification and establish stack reliability, not an isolated performance benchmark. At the stress size, complete edit settlement was about three seconds; that remains a performance limit.
- All four final native Send/recovery variants passed on the frozen source: normal and lost-reply delivery on both Mac and iPhone. Generation and approval fixtures were also rerun successfully on this source; the Maya/Eli sample produces two separate speaker recordings, finishes with the native client closed, and reopens offline without resubmission.

The native iPhone automation used the iPhone 18 Pro simulator on iOS 27.2; installation and launch were separately verified on the physical iPhone 16 Pro. These checks cover navigation, rendered geometry and functional audio workflows. Live-provider output quality, physical speaker/Bluetooth behavior and VoiceOver gesture traversal were not exercised by this UI pass.

## Review closure and evidence

[Astra's initial audit](astra.md) and [Sol's initial audit](sol.md) led the redesign. Their [geometry](astra-geometry-final.md) and [navigation/source](sol-navigation-final.md) follow-ups remain historical reports on their stated freezes. The final candidate resolves the duplicate short-window picker, stale Timing/Mix fields, player ownership and collapsed inspector findings, with the executed native evidence above. The strict run also exposed and verified the subsequent scroll-target, provider-contrast and keyboard-form corrections.

The machine-readable [final acceptance record](../../../.tools/ui-overhaul/release-acceptance.json) contains ten successful final-source runs: generation and approval on both platforms, both complete native suites, and four Send variants. [Workflow results](../../../.tools/ui-overhaul/accepted-workflows.json) retain each source freeze. [Artifact metadata](../../../.tools/ui-overhaul/release-artifacts.json) records the archive hash and physical install. Superseded failures remain in `.tools/ui-overhaul/` and are not counted as passing evidence.

No real provider request or paid generation was made for this UI work. The existing owner Mac process and Git index were preserved.
