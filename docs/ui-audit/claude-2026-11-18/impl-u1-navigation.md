# U1 implementation record: navigation model

Scope: `navigation.md` WP1 (episode shell, P0-1, P2-1), WP2 (`visit` vs `follow`, P0-2, P2-3, the "keep the stack" half of P2-6), the launch half of WP4 (P1-2), and the three vacuous `expect tree missing` assertions (architecture review F5). Line numbers refer to the working tree when this record was written.

## What changed

### Routes (`studio/app.contract:4-41`)
- `produce`, `review` and `agent` are now siblings of `home` under `show` (`:17`, `:21`, `:31`), not children of `home`. All four sections therefore sit at the same depth, `[shows, show, <section>]`, and a section switch can be a `replace` of one entry.
- Each section's tools moved under it: `storage`/`pronunciation`/`music` under `produce`; `note`/`receipt`/`send`/`transcription`/`quality`/`history`/`revision`/`sync`/`syncCompare` under `review`; `providerTask`/`approval`/`proposal` under `agent`. `performance` (and `generation`, `clipMix`), `range`, `import`, `outline` and `export` stay under `home`. A deep link to any of these still builds a canonical chain through its own section.
- Deleted the `actions` route, its sheet view, `openEpisodeActions`, and every `top(nav).name == "actions" ? back(nav) : nav` guard (`browseShows`, `repairCurrentAudio`, `openSync`, `menuHistory`, `openOutline`, `openExport`).
- Deleted the `launch "/"` route and its "Opening your workspace…" view. Added a bare `notfound` fallback route (`:41`, view at `:3288`) for links that match nothing. The workspace-load error and "Try again" moved into the Library list.

### Episode shell (WP1)
- One route element draws all four sections: the `if [...].includes(e.name)` block at `app.contract:3424` now includes `produce`. The old separate Produce element is gone. Its body is the `else if e.name == "produce"` branch at `:3766`.
- `EpisodeSections` is drawn once inside the shell (`:3456-3457`) for produce, review, agent, home (height ≥ 600) and wide performance.
- `chooseEpisodeSection` (`:2444`) and `openProduce`, `openReview`, `openAgent`, `showPlayhead`, `locateReviewMarker`, and the paused `addReview` all call `openSection(url)` (`:2431`). `openSection` pops to the episode's shell entry if something is pushed above it, then `replace`s it, so the entry keeps its id and the host does not animate. If no shell entry is on the stack (for example, the Library mini player opening the episode), it falls back to `follow`.
- `studio/workflow-ui.contract:9-` `EpisodeSections`: removed the books/"Open library" button and its `library` prop. Back (and its long-press menu) reaches the show and Library. A wide window still has its sidebar.

### `visit` vs `follow` (WP2)
- New `action visit(url)` (`app.contract:2419`). If the URL is already on the stack, it returns there with `go`. If the destination has no document (`source == ""`, e.g. Settings, Voices or Background work) or is in the open episode, it `push`es over the invoker. Otherwise (another document) it defers to `follow`.
- `follow` (`:2392`) is unchanged in its disposition logic and now serves only the root's `navigate=` (native Back/links, `:3257`), launch restore (`restoreLaunchPlace`), activation redirects (`afterRouteOpen`, `afterEpisodeOpen`), and cross-document opens (`browseEpisode :1180`, `recoverEpisode :1149`, `openSection`'s fallback).
- Callers moved to `visit`: `openNewShow`, draft-open and draft-create/copy completions, `browseShow`, `chooseCatalog` (work), `openPassageControls`, `openVoiceWorkshop`, `openProviderSettings`, `openAgentConnections`, `openApprovalRules`, `openProviderWork`, `openStorage`, `openTranscription`, provider task open, `openSync`, `openQuality`, `openPronunciations`, `openMusic`, `openClipMix`, `menuConnection`, `openProposal`, `menuHistory`, `showHistoryRevision`, `openOutline`, `editPassage`/`comparePassage`/`openTakes` (compact branch), `showReviewMarker`, `togglePendingPackage`, `showDelivery`, `afterReviewPrepared`, `toggleRangeEditor`, `chooseRecording`, `openExport`, and the draft screen's "Service address & pairing" button.
- `afterDraftSaved` (`:1071`) retargets the draft entry with `replace`, not a navigation.
- `openEpisodeScript` (`:2993`) never targets the show URL. With a linked draft, it opens that draft, pushed over Produce. Without one, the row reads "New script & cast" and creates a draft (pushed over Produce). The show's existing drafts are listed as "Script & cast · <title>" rows above it.

### Remembering the place when leaving an episode
Back from the episode no longer goes through `browseShows`, which used to save the listening place. `follow` and `visit` now call `noteLeavingEpisode` (`:2341`). When the move leaves the open episode, that action records the left URL in `leftPlace`. The `rememberLeftPlace` task (`:2332-2340`) saves it in its own action through `saveListeningPlace` (`:2325`), so it reads the playhead and selection after the move's writes. **Fixed in this pass:** the interrupted version called `rememberListeningPlace()` directly inside `follow`/`visit`, which produced five new `analyze-read-after-assign` warnings.

### Launch (WP4, launch half)
- `studio/app.json:6-7,48`: `"start_url": "/shows"`, `"userInterfaceStyle": "dark"`, and the file handler's action is `/shows`. Removed `task launch mount` / `configure` / `setScheme("dark")`.
- `bootstrap` (`:1105`) and `restoreListeningPlace` call `restoreLaunchPlace` (`:2437`). On a bare `[shows]` stack with a saved location, it `follow`s that location: one canonical push from Library. With a link, it keeps the linked stack.

### Tests
- New `studio/navigation-model.test.contract` (5 tests):
  - all four sections switch on one entry (`stack.length == 3`, `stack.2 .id == 2` after every switch; Back goes to the show);
  - Produce → Generation controls → Back returns to Produce, and Produce → Script & cast pushes the draft above Produce;
  - Agents → Settings → Storage → Back → Back keeps `connection` and then the Agents entry;
  - a cold launch is `[shows]` with no placeholder;
  - a relaunch restores `[shows, show, home, performance]`.
- `tap "episode-library"` steps are now `back` steps in `app.test`, `continuity`, `activation-intent` and `experience`. Reviewflow stack depths dropped by one (note is now `[shows, show, review, note]`). "a timeline note" returns to Edit with `section-edit`.
- F5: `experience.test.contract` now checks real testIds:
  - `:44-45` and `:82-83`: `missing "play"` / `"stop"` instead of `"global-transport"`;
  - `:272-273`: `missing "play"` / `"mini-pause"` instead of `"keyboard-play"`;
  - `:373`: `missing "episode-sections"` instead of `"episode-library"`, which no longer exists.
  
  `service/contract-refs.test.ts` `knownVacuous` is empty, and the guard passes (6/6).
- `service/ui-policy.test.ts`: `launch` dropped from the no-player route list.

## Navigation rule for future code

1. **Peer views inside one screen** (episode sections, and later clip tabs or the wide clip inspector): one route element, switched with `replace` that keeps the entry id. In the episode, call `openSection(url)`. Never `push` or `go` between peers.
2. **In-app forward navigation** (a row, button or menu item that opens a tool, a detail or Settings): `visit(url)`. It pushes over the invoker, so Back returns to the invoker, or it returns to the entry if it is already on the stack. A `replace` between siblings of the same detail (next/previous note, revision or proposal) stays a `replace`.
3. **`follow(url)` only** for the root's `navigate=`, launch restore, activation redirects, and opening another document (an episode from Library or the show, recovery). These build the canonical chain from the route tree.
4. **Sheets** close with `back(nav)`. Do not combine a dismissal and a push in one assignment (WP3 removes the remaining ones).
5. Adding a section tool route: declare it under its section in `routes nav`, so a deep link rebuilds `[shows, show, <section>, tool]`, and add it to `episodeSectionFor`.

## Episode shell shape (for U2 / layout.md WP-A)

One `column navigationKey=${e.id}` at `app.contract:3424`, for `home | produce | review | agent | performance | note | receipt | history | revision | proposal | providerTask` of the open episode:

```
column navigationKey=e.id  (position absolute, bottom=transportSpace)
  header                                  :3426  title per e.name + trailing items per section
                                                 (home: Export + ⋯ menu; produce: Export; performance: Takes;
                                                  review: Send…; note: prev/next chevrons)
  column popover "episode-menu-<id>"      :3451  Repair audio · Storage & offline files
  EpisodeSections(...)                    :3456  produce/review/agent; home if height ≥ 600; wide performance
  row "editor-toolbar"                    :3458  home / wide performance: short-height picker, Script|Timeline,
                                                 Insert, Find, Undo, Redo
  approved-edit banner                    :3486  home only
  row (body)                              :3495
    wide sidebar "workspace-library"      :3496  (WP4 decides its fate)
    score / timeline                      :3511  home, wide performance
    content switch                        :3654  performance | produce (:3766) | agent | review | note |
                                                 receipt | history | revision
  KeyboardDone / arrange extras           :4098-4114
  audition failure                        :4115
  ScreenPlayer(...)                       :4121  transport; mode from transportPresentation(e.name, …)
```

For U2: the header, toolbar and `ScreenPlayer` are shared by every section, so header, transport and player work happens in one place. Keep `navigationKey=${e.id}`, and keep section switches as `replace` through `openSection`. Section-specific header items hang off `e.name`. The Produce body is still inline. Moving it into a `ProduceSection` component in `workflow-ui.contract` is a safe refactor if `app.contract` needs room.

## Gates

| Gate | Result |
|---|---|
| `contract build app.contract --json` | exit 0. No errors. The only warnings are the 2 pre-existing `tamber-unreachable` (app.tamber:4, workflow-ui.contract:18). The 5 `analyze-read-after-assign` warnings the interrupted pass introduced are fixed. |
| `tools/native.sh test macos` (full) | 80 passed, 0 failed, 3 skipped across 13 files; exit 0 (`.tools/claude-pass/u1/mac-full-3.log`). The baseline before U1 was 75; the 5 new tests are `navigation-model`'s. |
| `tools/native.sh test ios --sim 9B3701AE…` (navigation-model, experience, activation-intent, continuity, reviewflow, app) | 55 passed, 0 failed, 1 skipped; exit 0 (`.tools/claude-pass/u1/ios-targeted-2.log`): 5 + 13 + 1 + 5 + 6 + 25 |
| `bun test service` | 411 pass, 0 fail (`.tools/claude-pass/u1/bun-service-2.log`) |
| `bun x tsc --noEmit` | exit 0 (`.tools/claude-pass/u1/tsc-2.log`) |
| `bun test service/contract-refs.test.ts` | 6 pass, `knownVacuous` empty |

## Visual evidence (iPhone 18 Pro, `--timing platform`, `simctl recordVideo`)

All files are under `.tools/claude-pass/u1/rec/`. The drive script is `drive.sh`, which records while driving and writes logs with timestamps since recording start. `sheet.sh` cuts contact sheets with the video timestamp burned in. `navsum.py` prints the stack after each step. Video time ≈ log time − 0.4 s.

- `rec1-sections.mp4` / `.log`: fresh store; Library → show → episode; Edit → Produce → Review → Agents → Edit; clip; Back ×3.
  - `rec1-edit-to-produce.png` and `rec1-switches-3.png`: every section switch swaps content between two consecutive frames (50 ms apart). The Back chevron and segmented control stay put, and nothing slides. Only the bar's trailing items cross-fade (UIKit's item update). The stack stays `shows#0 > show#1 > <section>#2` throughout.
  - `rec1-backs.png`: Clip → Episode, Episode → Show and Show → Library are each one ~250 ms pop slide.
  - `rec1-cold-launch.png`: cold launch with an empty store goes from the black launch screen to Library fading in. There is no light frame, no placeholder and no Back chevron.
- `rec2-relaunch.mp4`, `rec2-restore.png`: a relaunch with a saved place shows black, then Library for about 0.4 s, then one push into the episode (`shows > show > home`). There is no placeholder and no light frame.
- `rec3-tools.mp4`:
  - `rec3-generation-and-back.png`: Produce → Generation controls is one push, and Back is one pop to Produce (`produce#2 > generation#3` → `produce#2`).
  - `rec3-settings-round-trip.png`: Agents → Settings is a push and Settings → Offline storage is a push. Back pops to Settings, and Back again pops to Agents (`agent#2 > connection#4 > storage#5` → `agent#2`).

Compare with the before recordings in `.tools/claude-pass/nav/` (`r2-produce.png`, `r2-agents.png`, `r2-edit.png`, `r5-edit-produce.png`, `r2-launch.png`, `31-back-from-generation.png`, `34-back-from-storage.png`).

## Deferred / not done

- **Restore is one push from Library, not a direct landing.** The saved place comes from the data module, which answers after the first frame, so `restoreLaunchPlace` runs after Library is drawn, and UIKit animates the canonical `open`. `navigation.md` P1-2 accepts this alternative. Landing directly would need either the stack decided before the first frame (a `persist` launch location, plus an episode view that draws before its document loads; see P2-5) or a host option to apply a navigation unanimated. Exact feedback is set to `never` in this checkout, so no feedback note was filed.
- Settings from an episode is still a push into the episode's stack, now without teleports. Presenting it as a sheet and adding a device-level `/connection/storage` (P2-6 remainder) are deferred. Settings → "Storage & offline files" opens the open episode's storage route.
- Outside U1, untouched: WP3 (Outline sheet → search, `outlinePassage`'s dismiss-plus-push, inline Mix/`clipMix`, clip neighbour chevrons, sheet-then-push completions at `afterCatalogShowCreated` / `afterReviewSent` / `afterReviewResolved`); WP4's wide/Mac model (`editPassage`/`comparePassage`/`openTakes` still `go`/pop on wide, the in-episode SHOWS sidebar); P2-5 loading placeholder.
- Visual: Produce's grouped list draws on the black grouped background while the other sections use `studio.canvas`, so a switch to or from Produce changes the ground. This belongs to the visual ground package.
- `workspaceTop` (unreferenced, F6) does not list `produce`. It is dead code and should be deleted with F6.
