# Sol: revised UI final review

2026-11-18. Independent source review of the working tree, read-only except this report. Reviewed both initial audit reports, the complete route/view/action structure of `studio/app.contract`, the extracted workflow and library components, `navigation.ts`, the relevant controller paths in `app.ts`, and the experience, passage, continuity, navigation guard and pure policy tests. No native apps, builds, providers, credentials, process control, index or commits were used. Parent is collecting fresh native evidence and implementing fixes concurrently; the findings below describe the reviewed snapshot, not certification of later changes.

The redesign materially improves the original UI: one selected compact clip summary replaces selected/playing duplication; route clip identity wins on both widths; waveform paths reject noncurrent reads; native list containers expose named shows/drafts; episode tools are visible outside overflow; the player is a sibling of each route's flexing content; idle Settings/Library lose editing transport; the keyboard accessory renders Done only. The remaining defects are behavioral ownership/navigation gaps, not a request for another architecture exercise.

## Must fix

### P1 — late episode opens can override the latest navigation intent

`hydrateRoute` stores the requested URL in the shared mutable `routeAttempt`, then sends queued `locationOpened`; `afterRouteOpen` compares the completed result against that shared latest value rather than the request that produced it. If opening A is pending and B is requested, A can finish with `r.location == A` while `routeAttempt == B` and `top(nav).url == B`; the callback then calls `follow(A)`. The older request wins. Separately, `afterEpisodeOpen` unconditionally follows the new `episodeURL` on success, even after the person has backed out of a download or moved to another task.

Evidence: `app.contract` actions `hydrateRoute`, `afterRouteOpen`, `openEpisode`, `afterEpisodeOpen`; `app.ts` `activateRoute` returns the request's canonical location but no UI intent token. This is a source-confirmed incorrect branch; actual visible timing requires the delayed-read native gate.

Fix: give each open request its own URL/route-entry or monotonic intent token, echo it in the result, and require that exact intent to remain current before navigation. A stale operation may retain a downloaded asset without moving the person. Test A→B with A resolving first/last, plus Back during an uncached download.

### P1 — Generate switches to a panel that no longer exists

`generateDraft` still sets `productionTab = "episodes"`. The revised draft screen only renders `script`, `cast` and `generate`. Its progress row, Refresh progress and Open in editor are all inside the `generate` branch. Starting generation therefore hides the useful progress/result controls immediately, including on an error.

Evidence: `app.contract` `generateDraft` and production view branches around lines 4168–4253 of the reviewed snapshot. Existing local tests do not exercise successful fixture generation followed by its visible result.

Fix: retain the Generate/progress panel, or navigate to the exact job progress screen after explicit submission. A fixture must prove that the queued episode title, progress, receipt and eventual Open in editor remain reachable without backing out and rediscovering the row.

### P1 — Produce's Script & cast does not identify the current episode's draft

`openProduction` chooses only the current route's show and calls `openDraft(show, "")`. The controller interprets an empty draft as that show's globally selected local draft. Consequently an episode's Produce → Script & cast can open a different episode's most recently selected script. Even the Show resource labeled Script & cast always opens the Script panel rather than Cast. The catalog has explicit `draftId`/`episodeId` relationships that this action ignores.

Evidence: `app.contract` `openProduction`, `openProduce`, `episode-script-cast` and `show-cast`; `app.ts` `openDraft`; `navigation.ts` catalog item joining.

Fix: open the unique local draft explicitly bound to the episode; when absent, offer an explicitly labeled cloud-script copy or explain that an imported session has no generation draft. Show-level cast entry should select Cast and name its show. Test two drafts in the same show with the other draft selected immediately before opening the episode's Produce destination.

### P1 — job detail loses its result when generation becomes ready

`catalogWorkItem` filters `navigation.items` to `kind == "job"`. `navigation.ts` changes ready-for-review entries to `kind == "audio"`. The Work view puts its Download & edit button inside that filtered job loop and additionally requires status `Ready for review`; that ready case cannot render. Refreshing a generating job to ready removes the episode title/progress/action banner rather than delivering its result. A cloud draft with no local `draftId` is also sent into this generic Work route rather than a real draft destination.

Evidence: `navigation.ts` `playable`/`kind`, `app.contract` `catalogWorkItem`, `chooseCatalog` and providerWork view around lines 5064–5079.

Fix: retain the addressed episode independently of its lifecycle kind. Render draft, running, failed and ready states for that stable episode ID; ready must expose Download & edit, and cloud-only draft must offer a labeled copy/open operation. Test lifecycle refresh in place with the same route entry and Back target.

## Navigation and interaction defects

### P2 — ordinary global tools discard their caller

`follow` computes canonical ancestry for every destination. When Show → Voice library or Produce → Voice library has no `/connection` already in the stack, `navigationDisposition` chooses `canonical`; the declared chain is only Connection → Voices, so Back cannot restore the invoking show/episode. Production's bottom Service address & pairing uses `follow("/connection")` with the same issue. Conversely `menuConnection` directly uses `go`, so different entry points to the same Settings screen have different return behavior. Job rows entering providerWork suffer the same global canonical ancestry issue.

Evidence: `app.contract` `follow`, `navigationDisposition`, `openVoiceWorkshop`, `menuConnection`, `production-connection`; route declarations put connection outside shows. Existing tests cover only Library → Settings → Back.

Fix: distinguish an ordinary visit from a cold link. A contextual global visit pushes once and preserves the exact caller; only external entry constructs canonical ancestors. Cover Show→Voices→Back, Produce→Voices→Back, Draft→Settings→Providers→Back twice, and Show→job→receipt→Back twice.

### P2 — episode section choices accumulate as a visit history

`chooseEpisodeSection` dispatches to `follow`. For same-episode destinations without special parents, the disposition is `visit`, so Edit→Produce→Review→Agents forms a stack of peer section visits. Native Back replays sections before reaching the show, although the control presents these as peer episode tabs. Returning to an existing Edit root pops and destroys visited sections. The pure policy tests currently permit this; the experience test only checks labels, not the subsequent Back chain or retained section scroll.

Fix: use an explicit section-switch operation that changes the episode destination without growing the document ancestry; keep local section state/scroll retained. Test repeated section switches followed by Back to the same show, and each section's detail→Back returning to its own list.

### P2 — playback can continue without an onscreen Pause

`transportPresentation` returns no player for Review, note, History, revision, Quality, Transcript, Pronunciation, Music, sync and proposal routes when an episode is playing and no audition has started: they are neither editor routes nor browser routes. Navigation intentionally leaves episode playback running. Review has note preview actions but no episode Pause; History's local actions start another audition. This makes continuing episode audio uncontrollable until another navigation choice.

Evidence: `browserTransportRoute`, `auditionTransportRoute`, `transportPresentation` and `openReview`; continuity test explicitly requires `paused == false` on Review without asserting any Pause control. This is deterministic route policy, independent of safe-area measurement.

Fix: ongoing ordinary episode audio gets a compact named Pause/Return player on nonmodal listening/support surfaces; an explicit audition replaces it. Preserve no idle player and no feedback/undo on those routes. Exercise each route class with stopped, playing and preview states.

### P2 — selecting Timing or Mix can leave the full Performance workbench above it

`setPassageView` changes only `passageView` (and may end preview). `takesExpanded` stays true. The TakeWorkbench branch is independent of `passageView`, so after Compare performance takes → Mix/Timing, takes, generation text, request controls and comparison settings remain ahead of the chosen tool. Inspector separation alone does not complete tool separation.

Evidence: `app.contract` `setPassageView`, `takesExpanded` branch around lines 3635–3651 and Inspector tool branches. This occurs after settling; it needs no delayed resource race.

Fix: render the workbench only under Performance, retaining its internal comparison state if desired. Verify the active Timing/Mix surface contains the relevant tool first and no retake-generation form.

### P2 — a global provider receipt does not identify its episode/show

The Background work row identifies `work.title` and `work.show`, but the receipt destination drops both. `TaskDetail` and ProviderReceipt render operation/provider/revision and receipt data, with a generic Provider receipt title. Inspecting episode B's receipt while episode A remains active therefore has no visible B owner. `canCompare` safely disables comparison for another active episode, but only offers generic instructions to open this episode from its show; there is no direct named result/episode link.

Fix: carry the immutable task owner into TaskDetail and the receipt header, plus an explicit named Open episode/result action. Receipt inspection itself must not activate it. Test two same-titled episodes in distinct shows with one playing while the other's receipt is inspected.

## Smaller gaps and native gates

- **Background work discovery:** `openProviderWork` is exposed only inside Providers. Agents has no Background work entry, despite being the episode's task surface. Add the named task destination there (with the episode filter) and a clear global route from Library/Settings. This is existing capability buried behind setup, not absent backend functionality.
- **Cold draft first paint:** the production route's title and fields read the globally active production resource while a different addressed draft hydrates; `inert=(not draftReady)` prevents editing but still exposes the previous draft's title/words. Gate identity/content on matching route ownership and use a target-specific loading state. Mix controls similarly render old fields/speaker before `mixLoaded` matches; Apply should require that ownership key as well as current resources. These are source-supported first-paint risks, requiring delayed-resource captures for visible duration.
- **Retained-route player ownership:** each retained root passes raw global `auditionActive` to ScreenPlayer, whereas the top-level `transportMode` also checks `previewOwner == top(nav).url`. On native Back/interactive swipe, the revealed underlying root can describe the departing audition until the deferred leavePreview task runs. Bind presentation to each route owner and test canceled/completed interactive Back while auditioning. Exact physical frames are unverified.
- **macOS and accessibility:** there is no authored standard Settings command, and wide layout still disappears wholesale at 1,100 points or accessibility text. EpisodeSections and ClipTools have no text-size reflow branch. Native large-text, medium-width and keyboard traversal captures must establish whether the new rows fit and remain operable; source alone does not prove clipping.
- **Safe area:** moving the player inside the route and removing its absolute overlay/height reservation addresses the original ownership defect. I have no new evidence of a remaining home-indicator overlap and do not claim one. Full device-frame checks remain required at portrait/landscape, keyboard transitions and sheet detents, including the selected-clip-summary plus player taking their combined height from the flexing timeline.
- **Tests:** current tests are useful behavioral evidence and explicitly disclaim frame certification. They still rely on duplicate IDs across retained roots and largely settled state. Final native gates need the visible owner/title, actual active control frames, scroll restoration, interrupted Back, first and settled selection frames and delayed A/B activation. Do not infer signoff from pure route policy tests or tree presence alone.

Parent was notified of each actionable finding during review. No fresh native result or post-fix gate has been claimed in this report.
