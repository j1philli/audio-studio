# N1 document-identity review — Fable

2026-11-16 · independent full-project review at the N1 milestone · no code changes made

Scope inspected: `studio/app.contract` (routes, follow/parent reconstruction, hydration,
view-state tasks, every route render), `studio/app.ts` and the data modules
(`navigation.ts`, `listening.ts`, `model.ts`, `production.ts`, `review.ts`, `workspace.ts`,
`arrangement.ts`), native Swift audio (`LiveAudio.swift`, `StudioAudio.swift`), the service
(`server.ts`, `production.ts`), the Bun suites, the UI test contract, the N1 logs in
`.tools/navigation-n1-*`, the roadmap and the navigation README. Checks I ran myself:
`bun test service` (57 pass, 363 assertions). I did not drive UI, build native targets or
touch provider credits.

## Verdict

N1 is close but not passable yet. The data layer (source-qualified routes, guarded writes,
per-episode view state, missing-audio refusal) is sound and well tested at the unit level.
Three things block the gate: the native UI suites are red on both platforms, the cold-link
path is overridden by the saved bookmark, and build-8 sessions migrate to an ownership that
the new link validator rejects. The rest are real but smaller defects, plus roadmap gaps
that are correctly deferred.

## N1 blockers

### B1. Native UI suites fail 3 of 23 on Mac and iOS (latest logs)

Evidence: `.tools/navigation-n1-mac-tests-final.log` (23:29) and
`.tools/navigation-n1-ios-tests.log` (23:31) both end `20 passed, 3 failed`. The brief
describes the suites as running; the newest artifacts on disk are red, so the gate is not
met until a later run passes and is recorded.

Two independent root causes:

- **Split test broken by the "focus never seeks" change.** `studio/app.test.contract:184-196`
  taps `clip-2`, then `forward`, then `split-clip`. Before N1, `pickLine` while paused seeked
  to the passage start (removed in the diff at `studio/app.contract:753-756`), so `at` became
  5.436 + 5 = 10.4, inside clip 2 (5.436–11.256 in `studio/fixture.json`). Now `at` stays 0,
  `forward` gives 5.0, which is outside clip 2, and `splitClip` throws
  `Place the playhead inside the clip…` (`studio/model.ts:72`). The test was not updated to the
  new contract, but the failure also exposes a product regression (see D1).
- **Production tests lack a data tick after the new `library-prepare` tap.**
  `studio/app.test.contract:216`, `:240`, `:278` tap `library-prepare`, which now sends the
  `openDraft` mutation and only reaches the production route in `afterDraftOpen`
  (`studio/app.contract:1029-1033`, `:354-357`). No `clock data` follows, so `production-cast`
  / `episode-script` are absent when tapped. On Mac the first block fails, on iOS the
  post-reload block fails, so this is timing, not platform behavior.

Fix: add `clock data` after each `tap "library-prepare"`; for the split test either tap
`audition` (Play passage) before `forward`, or seek explicitly. Rerun both suites and keep the
logs.

### B2. Cold links are overridden by the saved bookmark

`restoreListeningPlace` (`studio/app.contract:622-625`) runs `follow(listeningState.location
or episodeURL)` whenever `bootstrapped` is false. `bootstrapped` only becomes true inside
`follow` (`:689`) or that same action. At a true cold launch from a link (Exact starts at the
link's URL without a `navigate` event; `vendor/exact/docs/contract-for-agents.md:3209`),
nothing calls `follow`, so the first `restorePlace` tick replaces the link destination with
the last saved place. `go` pops to an existing entry, so `/…/passage/3` opened from a link
collapses to the saved `/…/episodes/X` and the clip focus is lost.

The "cold reopening" test (`studio/app.test.contract:607-627`) cannot see this because it uses
`reload` at the same URL that was just saved as the bookmark; link and bookmark coincide.

For a cold link to a *different* cached episode the same action fires again after
`activateRoute` succeeds, because `restorePlace` is keyed on `project.src` and `bootstrapped`
is still false, so the new episode's bookmark replaces the linked passage. Also plausible,
not driven: `restoreRouteFocus` (`:394-397`) and `restoreListeningPlace` both schedule
`after(1)` on the same tick after hydration, and the latter writes `selected` from the
bookmark, so the linked `clip` can be overwritten depending on order.

Fix: treat a non-`launch`, non-`legacy` initial location as already bootstrapped (set
`bootstrapped = true` when `top(nav).params.source != ""` at first render, or make
`restoreListeningPlace` follow the bookmark only when `top(nav).name == "launch"`), and let
route params win over the bookmark for `selected` when `params.clip != ""`. Add a UI test
that saves a bookmark at the score, then `type "root"` to a passage link and `reload`
from that link.

### B3. Build-8 sessions migrate to an owner the link validator rejects

Two defaults disagree. `navigationIndex` lists a legacy session (no `showId`) under show
`'1'` (`studio/navigation.ts:8`), but `migrateProject` gives a legacy *project* whose title is
not "Signal & Sound" the owner `'on-device'` (`studio/model.ts:28`), and `ownerOf` then falls
back to a name match (`studio/navigation.ts:3-5`). `activateRoute` requires the listed show to
equal `ownerOf(saved project)` (`studio/app.ts:103`). So every build-8 archived episode whose
show is not the default show appears under "Signal & Sound" in Shows, and opening it fails
with "Saved episode identity does not match this link." The only working path is the
production page's `saved-session-*` button (`studio/app.contract:1688`), which bypasses all
the new checks (see D3). Build 8 is on the user's phone, so this is a real upgrade path.
No test covers a session entry without `showId`.

Fix: derive the owner for legacy sessions the same way `ownerOf` does (read the saved
document's title, or run a one-time library migration that fills `showId`/`showName` from each
session file), and add a unit test with a `Session` lacking `showId`.

## Other current defects (implemented scope)

### D1. Split on the Performance page now silently depends on an unrelated playhead

With focus no longer seeking, `splitSelected` splits `selected` at the global `at`
(`studio/app.contract:975-978`) and the Inspector's Split button is never disabled
(`:1863`). A user taps a passage, opens Edit performance and Split, and gets the model's
"Place the playhead inside the clip" error for a clip that is visibly focused. Either disable
Split when `at` is outside the focused clip, show the split position in the Inspector, or
split at a passage-relative position. Severity: medium (editing regression introduced by N1).

### D2. Cloud episodes lose their show identity on refresh

`prepareProduction` records `showId` on the local episode entry (`studio/app.ts:201`), but
`refreshProduction` replaces `episodes` wholesale with the service list (`:192`), and
`/v1/library` only returns `showName` (`service/production.ts:93`, `service/server.ts`
library route). Ownership then degrades to a name match or a synthetic `remote:<name>` show
(`studio/navigation.ts:9`). Renaming a local show, or two shows sharing a name, misfiles its
episodes. Fix: return the remote show id from `list()` and map it to the local show through
`remoteId`. Severity: medium.

### D3. Two activation paths with different guarantees

`activateRoute` checks ownership and stats cached audio (`studio/app.ts:96-107`), while
`openSession` (`:241-247`, still wired from the production page at `studio/app.contract:1688`)
and `openProduction`'s cached branch (`:219-220`) activate a document without either check.
A session whose `app:/data/*.wav` was removed activates and then fails only in native
playback. Route all activations through the same validator. Severity: medium.

### D4. Passage route renders `selected`, not its own `clip` parameter

The performance heading, Inspector and missing-passage notice all read `selected`
(`studio/app.contract:1446`, `:1448`, `:1455`), while the route carries `params.clip`. After
a take adoption, a wide-layout `pickLine`, or two stacked passage entries (perf 2 under
perf 4, which `go` allows because the URLs differ), the URL and the shown passage diverge.
Stable detail identity is the N1 promise; bind the page to `e.params.clip` and keep `selected`
as the score's focus. Severity: medium-low.

### D5. Declared routes with no screen

`note`, `receipt`, `revision`, `precise`, `outline` and `send` are declared
(`studio/app.contract:14-22`) but no `if e.name == …` block renders them. A typed or shared
link such as `/shows/1/episodes/assets%2Ftrial.wav/review/3` yields an empty route with only a
native Back. Either remove them until N5 or render a placeholder that redirects to the
parent. Severity: low-medium (reachable from links today).

### D6. Draft links fail silently

`hydrateDraft` sends `openDraft` (`:350-353`); a wrong draft id throws
`Episode draft not found.` (`studio/production.ts:22`), but no derive surfaces `draftOpened`'s
error and the form stays `inert` (`:1613`) with no recovery control. Also `selectShow` on the
production page only `replace`s the top URL (`:358-362`), leaving the `show` parent beneath
pointing at the previous show, so Back lands on the wrong show. Severity: low-medium.

### D7. Hydration pauses playback before the link is validated

`hydrateRoute` sets `paused = true` (`:389-391`) before `activateRoute` can refuse the link.
A mistyped or stale link therefore stops the current episode and shows the recovery screen.
Contract 6 only asks that *explicitly opening another* episode ends playback. Pause after
`locationOpened` succeeds, or on `chooseEpisode` only. Severity: low.

### D8. Bookmark can restore into the Export modal

`rememberListeningPlace` saves `top(nav).url` whenever the top route belongs to the episode
(`:647-650`), including `/export`. Relaunch then opens the Export sheet and immediately
enables `renderMix` (`:439`). Exclude sheet routes from `location`. Severity: low.

### D9. Device-persisted view state competes with episode-owned view state

`selected`, `viewMode`, `rangeStart`, `rangeEnd`, `zoom` are still `persist`
(`:457`, `:490-492`, `:501`) while also restored per episode. The device value shows until
`restorePlace` fires, and the cold-reopen test's `selected`/`viewMode`/`zoom` assertions pass
through `persist` alone, so they do not prove per-episode restore (see T2). Drop `persist`
from episode-owned fields. Severity: low.

### D10. Import side effect precedes the source guard

`importRecording` copies the file through the native engine before `edit` asserts the source
(`studio/app.ts:303-308`). A stale import leaves an orphan in `app:/data`. Severity: low.

## Test and architecture objections

- **T1.** No UI test exercises two cached episodes, a cross-episode link, or a legacy session.
  The only multi-episode coverage is `service/navigation.test.ts:26-41`, which passes the
  stale `source` explicitly; in the app every mutation passes `project.src`, so the guard is a
  race protector, not what the UI test suggests. Add a UI test that opens episode B from Shows,
  returns to A via Back, and checks that A's bookmark and B's bookmark are distinct.
- **T2.** `cold reopening restores…` asserts `persist`ed values (D9) and uses `reload` at the
  bookmarked URL (B2). Rewrite it to clear or vary the bookmark before the link.
- **T3.** `episode passage links…` checks the stack shape but not that `at` is unchanged after
  a cross-passage link while playing; add a playing variant once N2 lands.
- **A1.** `follow` reconstructs parents only for `home`-bearing destinations and treats `takes`
  as a child of `home`, not of its passage. Cold `/passage/2/takes` gives Back to the score,
  not the passage. Acceptable if intentional; document it.
- **A2.** `go` pops to any existing matching entry (`vendor/exact/docs/contract-grammar.md:1163`).
  `openProduction` therefore pops the episode off the stack to reach Shows → Show → Drafts.
  Returning re-hydrates (cheap for the same source), but the N2 "keep listening through
  navigation" gate will need `production` to be reachable without unwinding the episode.
- **A3.** `saveListening` now accepts any cached episode, not just the active one
  (`studio/app.ts:110-113`). This is what per-episode bookmarks need, but the contract only ever
  passes `project.src`, so the extra freedom is untested surface.

## Known later roadmap gaps (not defects)

- One root transport, continuous playback across Shows browsing, cancelled-swipe semantics:
  N2. `LiveAudio.swift:150-163` already parks a new source paused at 0, which matches contract 6.
- Unified passage surface, neighbor context, pinned takes: N3.
- Audition park/return and `audio` preview element ownership: N4 (`studio/app.contract:1203`).
- Addressable notes/receipts/revisions (D5's routes), send preflight sheet: N5.
- Mac split library, menus, keyboard: N6.
- Provider/cloud/music/pronunciation work: roadmap items 7–9.
- Live `/health` returns Cloudflare 403/1010; recorded for the agent milestone, not an app defect.

## Summary table

| ID | Severity | Area | One line |
|---|---|---|---|
| B1 | blocker | tests | Native suites 20/3 red on Mac and iOS; split test and missing `clock data` |
| B2 | blocker | contract | Cold link replaced by saved bookmark in `restoreListeningPlace` |
| B3 | blocker | data | Legacy sessions listed under show 1 but validated as `on-device` |
| D1 | medium | editing | Split uses unrelated playhead; button never disabled |
| D2 | medium | service/data | Refresh drops `showId`; service list omits show id |
| D3 | medium | data | `openSession`/`openProduction` skip ownership and audio checks |
| D4 | medium-low | contract | Passage route shows `selected`, not `params.clip` |
| D5 | low-medium | contract | Six declared routes render nothing |
| D6 | low-medium | contract | Draft link errors unsurfaced; parent show stale after `selectShow` |
| D7 | low | contract | Pause before link validation |
| D8 | low | contract | Bookmark can reopen Export modal |
| D9 | low | contract | `persist` competes with episode view state |
| D10 | low | data | Import copies before source guard |
